// SPDX-License-Identifier: MIT
pragma solidity >=0.8.24;

import { Hook, HookLib } from "@latticexyz/store/src/Hook.sol";
import { ResourceId } from "@latticexyz/store/src/ResourceId.sol";
import { ResourceIds } from "@latticexyz/store/src/codegen/tables/ResourceIds.sol";

import { System } from "../../../System.sol";
import { WorldContextConsumer, IWorldContextConsumer } from "../../../WorldContext.sol";
import { WorldResourceIdLib, WorldResourceIdInstance } from "../../../WorldResourceId.sol";
import { SystemCall } from "../../../SystemCall.sol";
import { ROOT_NAMESPACE_ID, ROOT_NAME } from "../../../constants.sol";
import { RESOURCE_NAMESPACE, RESOURCE_SYSTEM } from "../../../worldResourceTypes.sol";
import { AccessControl } from "../../../AccessControl.sol";
import { Delegation } from "../../../Delegation.sol";
import { requireInterface } from "../../../requireInterface.sol";
import { NamespaceOwner } from "../../../codegen/tables/NamespaceOwner.sol";
import { ResourceAccess } from "../../../codegen/tables/ResourceAccess.sol";
import { UserDelegationControl } from "../../../codegen/tables/UserDelegationControl.sol";
import { NamespaceDelegationControl } from "../../../codegen/tables/NamespaceDelegationControl.sol";
import { ISystemHook } from "../../../ISystemHook.sol";
import { IWorldErrors } from "../../../IWorldErrors.sol";
import { IWorldEvents } from "../../../IWorldEvents.sol";
import { IDelegationControl } from "../../../IDelegationControl.sol";

import { SystemHooks } from "../../../codegen/tables/SystemHooks.sol";
import { SystemRegistry } from "../../../codegen/tables/SystemRegistry.sol";
import { Systems } from "../../../codegen/tables/Systems.sol";
import { FunctionSelectors } from "../../../codegen/tables/FunctionSelectors.sol";
import { FunctionSignatures } from "../../../codegen/tables/FunctionSignatures.sol";
import { requireNamespace } from "../../../requireNamespace.sol";
import { requireValidNamespace } from "../../../requireValidNamespace.sol";

import { LimitedCallContext } from "../LimitedCallContext.sol";
import { ACCESS_MANAGEMENT_SYSTEM_ID, BALANCE_TRANSFER_SYSTEM_ID, BATCH_CALL_SYSTEM_ID, REGISTRATION_SYSTEM_ID } from "../constants.sol";
import { createDelegation } from "./createDelegation.sol";

/**
 * @title WorldRegistrationSystem
 * @author MUD (https://mud.dev) by Lattice (https://lattice.xyz)
 * @dev This contract provides functions related to registering resources other than tables in the World.
 */
abstract contract WorldRegistrationSystem is System, IWorldErrors, LimitedCallContext {
  using WorldResourceIdInstance for ResourceId;

  /**
   * @notice Registers a new namespace
   * @dev Creates a new namespace resource with the given ID
   * @param namespaceId The unique identifier for the new namespace
   */
  function registerNamespace(ResourceId namespaceId) public virtual onlyDelegatecall {
    // Ensure namespace resource is a namespace
    requireNamespace(namespaceId);
    // and is valid (does not include reserved characters)
    requireValidNamespace(namespaceId);

    // Require namespace to not exist yet
    if (ResourceIds._getExists(namespaceId)) {
      revert World_ResourceAlreadyExists(namespaceId, namespaceId.toString());
    }

    // Register namespace resource ID
    ResourceIds._setExists(namespaceId, true);

    // Register caller as the namespace owner
    NamespaceOwner._set(namespaceId, _msgSender());

    // Give caller access to the new namespace
    ResourceAccess._set(namespaceId, _msgSender(), true);
  }

  /**
   * @notice Registers a new system hook
   * @dev Adds a new hook for the system at the provided system ID
   * @param systemId The ID of the system
   * @param hookAddress The address of the hook being registered
   * @param enabledHooksBitmap Bitmap indicating which hooks are enabled
   */
  function registerSystemHook(
    ResourceId systemId,
    ISystemHook hookAddress,
    uint8 enabledHooksBitmap
  ) public virtual onlyDelegatecall {
    // Require the provided system ID to have type RESOURCE_SYSTEM
    if (systemId.getType() != RESOURCE_SYSTEM) {
      revert World_InvalidResourceType(RESOURCE_SYSTEM, systemId, systemId.toString());
    }

    // Require the provided address to implement the ISystemHook interface
    requireInterface(address(hookAddress), type(ISystemHook).interfaceId);

    // Require the system to be active (retired system IDs remain registered as tombstones)
    _requireActiveSystem(systemId);

    // Require the system's namespace to exist
    AccessControl._requireExistence(systemId.getNamespaceId());

    // Require caller to own the namespace
    AccessControl._requireOwner(systemId, _msgSender());

    // Register the hook
    SystemHooks.push(systemId, Hook.unwrap(HookLib.encode(address(hookAddress), enabledHooksBitmap)));
  }

  /**
   * @notice Unregisters a system hook
   * @dev Removes a hook for the system at the provided system ID
   * @param systemId The ID of the system
   * @param hookAddress The address of the hook being unregistered
   */
  function unregisterSystemHook(ResourceId systemId, ISystemHook hookAddress) public virtual onlyDelegatecall {
    // Require caller to own the namespace
    AccessControl._requireOwner(systemId, _msgSender());

    // Remove the hook from the list of hooks for this system in the system hooks table
    HookLib.filterListByAddress(SystemHooks._tableId, systemId, address(hookAddress));
  }

  /**
   * @notice Registers a system
   * @dev Registers or upgrades a system at the given ID
   * If the namespace doesn't exist yet, it is registered.
   * The system is granted access to its namespace, so it can write to any
   * table in the same namespace.
   * If publicAccess is true, no access control check is performed for calling the system.
   * This function doesn't check whether a system already exists at the given selector,
   * making it possible to upgrade systems.
   * @param systemId The unique identifier for the system
   * @param system The system being registered
   * @param publicAccess Flag indicating if access control check is bypassed
   */
  function registerSystem(ResourceId systemId, System system, bool publicAccess) public virtual onlyDelegatecall {
    ResourceId namespaceId = _validateSystemRegistration(systemId, system);

    // Check if a system already exists at this system ID
    address existingSystem = Systems._getSystem(systemId);

    // A resource ID without an active system is a permanent retirement tombstone
    if (existingSystem == address(0) && ResourceIds._getExists(systemId)) {
      revert World_SystemAlreadyRetired(systemId, systemId.toString());
    }

    _requireSystemAddressAvailable(systemId, system);
    _setSystemRegistration(systemId, namespaceId, existingSystem, system, publicAccess);
  }

  /**
   * @notice Registers or replaces a system only if its current state matches the expected state.
   * @dev This compare-and-swap primitive prevents a deployment planned against stale state from replacing a
   * concurrently upgraded system. An expected zero address is only valid for a never-used system ID; retired IDs
   * remain permanent tombstones. Repeating an already-applied replacement is a no-op when all desired state matches.
   * If the expected and new implementation are the same, `publicAccess` and the system's default namespace access
   * are safely reconciled.
   * @param systemId The unique identifier for the system
   * @param expectedSystem The implementation expected to be registered, or zero for a never-used ID
   * @param expectedPublicAccess The public access flag expected in the current registration
   * @param newSystem The new implementation to register
   * @param publicAccess Flag indicating if access control checks are bypassed when calling the system
   */
  function replaceSystem(
    ResourceId systemId,
    address expectedSystem,
    bool expectedPublicAccess,
    System newSystem,
    bool publicAccess
  ) public virtual onlyDelegatecall {
    ResourceId namespaceId = _validateSystemRegistration(systemId, newSystem);
    (address actualSystem, bool actualPublicAccess) = Systems._get(systemId);

    if (actualSystem != address(0)) {
      // Fail closed if the forward and reverse registries disagree about the implementation being replaced.
      ResourceId registrySystemId = SystemRegistry._get(actualSystem);
      if (ResourceId.unwrap(registrySystemId) != ResourceId.unwrap(systemId)) {
        revert World_SystemRegistryMismatch(actualSystem, systemId, registrySystemId);
      }
    }

    // An exact retry of a completed replacement is a no-op even though its original expectation is now stale.
    if (
      actualSystem == address(newSystem) &&
      actualPublicAccess == publicAccess &&
      ResourceAccess._get(namespaceId, address(newSystem))
    ) return;

    if (actualSystem != expectedSystem || actualPublicAccess != expectedPublicAccess) {
      revert World_SystemStateMismatch(
        systemId,
        expectedSystem,
        expectedPublicAccess,
        actualSystem,
        actualPublicAccess
      );
    }

    if (actualSystem == address(0) && ResourceIds._getExists(systemId)) {
      // A registered resource without an active implementation is a permanent retirement tombstone.
      revert World_SystemAlreadyRetired(systemId, systemId.toString());
    }

    _requireSystemAddressAvailable(systemId, newSystem);

    _setSystemRegistration(systemId, namespaceId, actualSystem, newSystem, publicAccess);

    emit IWorldEvents.WorldSystemReplaced(systemId, actualSystem, address(newSystem), publicAccess);
  }

  /**
   * @notice Permanently retires an active system.
   * @dev The resource ID remains registered as a tombstone and can never be reused.
   * Core init Systems cannot be retired; replace their implementations at the stable IDs instead.
   * Repeated calls for an already retired system are no-ops.
   * @param systemId The ID of the system to retire
   * @param expectedSystem The system address expected to be registered at the ID
   * @param expectedPublicAccess The public access flag expected in the current registration
   */
  function retireSystem(
    ResourceId systemId,
    address expectedSystem,
    bool expectedPublicAccess
  ) public virtual onlyDelegatecall {
    // Require the provided system ID to have type RESOURCE_SYSTEM
    if (systemId.getType() != RESOURCE_SYSTEM) {
      revert World_InvalidResourceType(RESOURCE_SYSTEM, systemId, systemId.toString());
    }

    // Core init System IDs are permanent protocol entrypoints. They may be
    // compare-and-swap replaced, but a tombstone would make them unrecoverable.
    bytes32 unwrappedSystemId = ResourceId.unwrap(systemId);
    if (
      unwrappedSystemId == ResourceId.unwrap(ACCESS_MANAGEMENT_SYSTEM_ID) ||
      unwrappedSystemId == ResourceId.unwrap(BALANCE_TRANSFER_SYSTEM_ID) ||
      unwrappedSystemId == ResourceId.unwrap(BATCH_CALL_SYSTEM_ID) ||
      unwrappedSystemId == ResourceId.unwrap(REGISTRATION_SYSTEM_ID)
    ) {
      revert World_SystemCannotBeRetired(systemId, systemId.toString());
    }

    ResourceId namespaceId = systemId.getNamespaceId();

    // Require the system's namespace to exist and the caller to own it
    AccessControl._requireExistence(namespaceId);
    AccessControl._requireOwner(systemId, _msgSender());

    (address actualSystem, bool actualPublicAccess) = Systems._get(systemId);

    // A registered system resource without an active address is already retired
    if (actualSystem == address(0)) {
      if (ResourceIds._getExists(systemId)) return;
      revert World_ResourceNotFound(systemId, systemId.toString());
    }

    // Compare-and-swap guard against retiring a replacement system
    if (actualSystem != expectedSystem || actualPublicAccess != expectedPublicAccess) {
      revert World_SystemStateMismatch(
        systemId,
        expectedSystem,
        expectedPublicAccess,
        actualSystem,
        actualPublicAccess
      );
    }

    // Verify the reverse registry before deleting it, so inconsistent state fails closed
    ResourceId registrySystemId = SystemRegistry._get(actualSystem);
    if (ResourceId.unwrap(registrySystemId) != ResourceId.unwrap(systemId)) {
      revert World_SystemRegistryMismatch(actualSystem, systemId, registrySystemId);
    }

    // Remove all state that makes the system active, but keep ResourceIds as a permanent tombstone
    SystemHooks._deleteRecord(systemId);
    SystemRegistry._deleteRecord(actualSystem);
    ResourceAccess._deleteRecord(namespaceId, actualSystem);
    Systems._deleteRecord(systemId);

    emit IWorldEvents.WorldSystemRetired(systemId, actualSystem);
  }

  /**
   * @notice Registers a new World function selector
   * @dev Creates a mapping between a World function and its associated system function
   * @param systemId The system ID
   * @param systemFunctionSignature The signature of the system function
   * @return worldFunctionSelector The selector of the World function
   */
  function registerFunctionSelector(
    ResourceId systemId,
    string memory systemFunctionSignature
  ) public onlyDelegatecall returns (bytes4 worldFunctionSelector) {
    // Require the provided system ID to have type RESOURCE_SYSTEM
    if (systemId.getType() != RESOURCE_SYSTEM) {
      revert World_InvalidResourceType(RESOURCE_SYSTEM, systemId, systemId.toString());
    }

    // Require the system to be active (retired system IDs remain registered as tombstones)
    _requireActiveSystem(systemId);

    // Require the caller to own the namespace
    AccessControl._requireOwner(systemId, _msgSender());

    // Compute global function selector
    string memory namespaceString = WorldResourceIdLib.toTrimmedString(systemId.getNamespace());
    string memory worldFunctionSignature = string.concat(namespaceString, "__", systemFunctionSignature);
    worldFunctionSelector = bytes4(keccak256(bytes(worldFunctionSignature)));

    // Require the function selector to be globally unique
    ResourceId existingSystemId = FunctionSelectors._getSystemId(worldFunctionSelector);

    if (ResourceId.unwrap(existingSystemId) != 0) revert World_FunctionSelectorAlreadyExists(worldFunctionSelector);

    // Register the function selector
    bytes4 systemFunctionSelector = bytes4(keccak256(bytes(systemFunctionSignature)));
    FunctionSelectors._set(worldFunctionSelector, systemId, systemFunctionSelector);

    // Register the function signatures for offchain use
    FunctionSignatures._set(systemFunctionSelector, systemFunctionSignature);
    FunctionSignatures._set(worldFunctionSelector, worldFunctionSignature);
  }

  /**
   * @notice Registers a root World function selector
   * @dev Creates a mapping for a root World function without namespace or name prefix
   * @param systemId The system ID
   * @param worldFunctionSignature The signature of the World function
   * @param systemFunctionSignature The signature of the system function
   * @return worldFunctionSelector The selector of the World function
   */
  function registerRootFunctionSelector(
    ResourceId systemId,
    string memory worldFunctionSignature,
    string memory systemFunctionSignature
  ) public onlyDelegatecall returns (bytes4 worldFunctionSelector) {
    // Require the caller to own the root namespace
    AccessControl._requireOwner(ROOT_NAMESPACE_ID, _msgSender());

    // Root aliases must still resolve to an active system. In particular, a
    // retired resource ID is a tombstone and must not become callable again.
    if (systemId.getType() != RESOURCE_SYSTEM) {
      revert World_InvalidResourceType(RESOURCE_SYSTEM, systemId, systemId.toString());
    }
    _requireActiveSystem(systemId);

    // Compute the function selector from the provided signature
    worldFunctionSelector = bytes4(keccak256(bytes(worldFunctionSignature)));
    bytes4 systemFunctionSelector = bytes4(keccak256(bytes(systemFunctionSignature)));

    // Require the function selector to be globally unique
    ResourceId existingSystemId = FunctionSelectors._getSystemId(worldFunctionSelector);

    if (ResourceId.unwrap(existingSystemId) != 0) revert World_FunctionSelectorAlreadyExists(worldFunctionSelector);

    // Register the function selector
    FunctionSelectors._set(worldFunctionSelector, systemId, systemFunctionSelector);

    // Register the function signatures for offchain use
    FunctionSignatures._set(systemFunctionSelector, systemFunctionSignature);
    FunctionSignatures._set(worldFunctionSelector, worldFunctionSignature);
  }

  /**
   * @notice Replaces the complete route for an existing World function selector.
   * @dev This is a root-owner recovery primitive. Both sides of the transition are explicit so a migration can
   * safely change the destination System ID, the destination function selector, or both. Destination signature
   * metadata is written from the supplied signature, including on an idempotent route retry.
   * @param worldFunctionSelector The World function selector whose route is replaced
   * @param expectedSystemId The system ID expected in the current route
   * @param expectedSystemFunctionSelector The system function selector expected in the current route
   * @param newSystemId The active destination system ID
   * @param newSystemFunctionSignature The destination system function signature; its selector is derived onchain
   */
  function replaceFunctionRoute(
    bytes4 worldFunctionSelector,
    ResourceId expectedSystemId,
    bytes4 expectedSystemFunctionSelector,
    ResourceId newSystemId,
    string memory newSystemFunctionSignature
  ) public virtual onlyDelegatecall {
    // Raw selector routing is global, so only the root namespace owner may change it
    AccessControl._requireOwner(ROOT_NAMESPACE_ID, _msgSender());

    // Require the destination to be an active system
    if (newSystemId.getType() != RESOURCE_SYSTEM) {
      revert World_InvalidResourceType(RESOURCE_SYSTEM, newSystemId, newSystemId.toString());
    }
    _requireActiveSystem(newSystemId);

    bytes4 newSystemFunctionSelector = bytes4(keccak256(bytes(newSystemFunctionSignature)));

    (ResourceId actualSystemId, bytes4 actualSystemFunctionSelector) = FunctionSelectors._get(worldFunctionSelector);

    // Idempotent retry after a successful replacement. Reconcile the offchain signature metadata as well.
    if (
      ResourceId.unwrap(actualSystemId) == ResourceId.unwrap(newSystemId) &&
      actualSystemFunctionSelector == newSystemFunctionSelector
    ) {
      FunctionSignatures._set(newSystemFunctionSelector, newSystemFunctionSignature);
      return;
    }

    // Compare-and-swap guard against overwriting an unexpected route
    if (
      ResourceId.unwrap(actualSystemId) != ResourceId.unwrap(expectedSystemId) ||
      actualSystemFunctionSelector != expectedSystemFunctionSelector
    ) {
      revert World_FunctionSelectorMismatch(
        worldFunctionSelector,
        expectedSystemId,
        expectedSystemFunctionSelector,
        actualSystemId,
        actualSystemFunctionSelector
      );
    }

    FunctionSelectors._set(worldFunctionSelector, newSystemId, newSystemFunctionSelector);
    FunctionSignatures._set(newSystemFunctionSelector, newSystemFunctionSignature);

    emit IWorldEvents.WorldFunctionRouteReplaced(
      worldFunctionSelector,
      expectedSystemId,
      newSystemId,
      expectedSystemFunctionSelector,
      newSystemFunctionSelector
    );
  }

  /**
   * @notice Unregisters a World function selector if it still matches the expected route.
   * @dev This is a root-owner recovery primitive. FunctionSignatures metadata is intentionally
   * retained because signatures are globally keyed and can be shared by other routes.
   * Repeated calls after a successful unregister are no-ops.
   * @param worldFunctionSelector The World function selector to unregister
   * @param expectedSystemId The system ID expected in the current route
   * @param expectedSystemFunctionSelector The system function selector expected in the current route
   */
  function unregisterFunctionSelector(
    bytes4 worldFunctionSelector,
    ResourceId expectedSystemId,
    bytes4 expectedSystemFunctionSelector
  ) public virtual onlyDelegatecall {
    // Raw selector routing is global, so only the root namespace owner may change it
    AccessControl._requireOwner(ROOT_NAMESPACE_ID, _msgSender());

    (ResourceId actualSystemId, bytes4 actualSystemFunctionSelector) = FunctionSelectors._get(worldFunctionSelector);

    // Idempotent retry after a successful unregister
    if (ResourceId.unwrap(actualSystemId) == 0 && actualSystemFunctionSelector == bytes4(0)) return;

    // Compare-and-swap guard against deleting an unexpected route
    if (
      ResourceId.unwrap(actualSystemId) != ResourceId.unwrap(expectedSystemId) ||
      actualSystemFunctionSelector != expectedSystemFunctionSelector
    ) {
      revert World_FunctionSelectorMismatch(
        worldFunctionSelector,
        expectedSystemId,
        expectedSystemFunctionSelector,
        actualSystemId,
        actualSystemFunctionSelector
      );
    }

    FunctionSelectors._deleteRecord(worldFunctionSelector);

    emit IWorldEvents.WorldFunctionSelectorUnregistered(
      worldFunctionSelector,
      expectedSystemId,
      expectedSystemFunctionSelector
    );
  }

  /**
   * @notice Registers a delegation for the caller
   * @dev Creates a new delegation from the caller to the specified delegatee
   * @param delegatee The address of the delegatee
   * @param delegationControlId The ID controlling the delegation
   * @param initCallData The initialization data for the delegation
   */
  function registerDelegation(
    address delegatee,
    ResourceId delegationControlId,
    bytes memory initCallData
  ) public onlyDelegatecall {
    createDelegation(_msgSender(), delegatee, delegationControlId, initCallData);
  }

  /**
   * @notice Unregisters a delegation
   * @dev Deletes the new delegation from the caller to the specified delegatee
   * @param delegatee The address of the delegatee
   */
  function unregisterDelegation(address delegatee) public onlyDelegatecall {
    // Delete the delegation control contract address
    UserDelegationControl.deleteRecord({ delegator: _msgSender(), delegatee: delegatee });
  }

  /**
   * @notice Registers a delegation for a namespace
   * @dev Sets up a new delegation control for a specific namespace
   * @param namespaceId The ID of the namespace
   * @param delegationControlId The ID controlling the delegation
   * @param initCallData The initialization data for the delegation
   */
  function registerNamespaceDelegation(
    ResourceId namespaceId,
    ResourceId delegationControlId,
    bytes memory initCallData
  ) public onlyDelegatecall {
    // Ensure namespace resource is a namespace
    requireNamespace(namespaceId);

    // Require the delegation to not be unlimited
    if (!Delegation.isLimited(delegationControlId)) {
      revert World_UnlimitedDelegationNotAllowed();
    }

    // Require the caller to own the namespace
    AccessControl._requireOwner(namespaceId, _msgSender());

    // Require the delegationControl contract to implement the IDelegationControl interface
    address delegationControl = Systems._getSystem(delegationControlId);
    requireInterface(delegationControl, type(IDelegationControl).interfaceId);

    // Register the delegation control
    NamespaceDelegationControl._set(namespaceId, delegationControlId);

    // Call the delegation control contract's init function
    if (initCallData.length > 0) {
      SystemCall.callWithHooksOrRevert({
        caller: _msgSender(),
        systemId: delegationControlId,
        callData: initCallData,
        value: 0
      });
    }
  }

  /**
   * @notice Unregisters a delegation for a namespace
   * @dev Deletes the delegation control for a specific namespace
   * @param namespaceId The ID of the namespace
   */
  function unregisterNamespaceDelegation(ResourceId namespaceId) public onlyDelegatecall {
    // Ensure namespace resource is a namespace
    requireNamespace(namespaceId);

    // Require the namespace to exist
    AccessControl._requireExistence(namespaceId);

    // Require the caller to own the namespace
    AccessControl._requireOwner(namespaceId, _msgSender());

    // Delete the delegation control
    NamespaceDelegationControl.deleteRecord(namespaceId);
  }

  /**
   * @dev Validate the invariant and authorization checks shared by system registration primitives.
   */
  function _validateSystemRegistration(
    ResourceId systemId,
    System system
  ) internal view returns (ResourceId namespaceId) {
    if (systemId.getType() != RESOURCE_SYSTEM) {
      revert World_InvalidResourceType(RESOURCE_SYSTEM, systemId, systemId.toString());
    }

    namespaceId = systemId.getNamespaceId();
    AccessControl._requireExistence(namespaceId);
    AccessControl._requireOwner(namespaceId, _msgSender());

    requireInterface(address(system), type(IWorldContextConsumer).interfaceId);

    if (systemId.getName() == ROOT_NAME) revert World_InvalidResourceId(systemId, systemId.toString());
  }

  /**
   * @dev Require an implementation address to be unused or already associated with the target system ID.
   */
  function _requireSystemAddressAvailable(ResourceId systemId, System system) internal view {
    ResourceId existingSystemId = SystemRegistry._get(address(system));
    if (
      ResourceId.unwrap(existingSystemId) != 0 && ResourceId.unwrap(existingSystemId) != ResourceId.unwrap(systemId)
    ) {
      revert World_SystemAlreadyExists(address(system));
    }
  }

  /**
   * @dev Apply the forward registry, reverse registry, resource ID, and default namespace access atomically.
   */
  function _setSystemRegistration(
    ResourceId systemId,
    ResourceId namespaceId,
    address existingSystem,
    System newSystem,
    bool publicAccess
  ) internal {
    if (existingSystem == address(0)) {
      ResourceIds._setExists(systemId, true);
    } else if (existingSystem != address(newSystem)) {
      SystemRegistry._deleteRecord(existingSystem);
      ResourceAccess._deleteRecord(namespaceId, existingSystem);
    }

    Systems._set(systemId, address(newSystem), publicAccess);
    SystemRegistry._set(address(newSystem), systemId);
    ResourceAccess._set(namespaceId, address(newSystem), true);
  }

  /**
   * @dev Require a system ID to currently resolve to an implementation address.
   */
  function _requireActiveSystem(ResourceId systemId) internal view {
    if (Systems._getSystem(systemId) == address(0)) {
      revert World_ResourceNotFound(systemId, systemId.toString());
    }
  }
}
