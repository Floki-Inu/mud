// SPDX-License-Identifier: MIT
pragma solidity >=0.8.24;

import { Test } from "forge-std/Test.sol";

import { ResourceIds } from "@latticexyz/store/src/codegen/tables/ResourceIds.sol";
import { StoreSwitch } from "@latticexyz/store/src/StoreSwitch.sol";
import { IStoreEvents } from "@latticexyz/store/src/IStoreEvents.sol";

import { System } from "../src/System.sol";
import { SystemHook } from "../src/SystemHook.sol";
import { IWorldContextConsumer } from "../src/WorldContext.sol";
import { ResourceId, WorldResourceIdLib, WorldResourceIdInstance } from "../src/WorldResourceId.sol";
import { RESOURCE_SYSTEM } from "../src/worldResourceTypes.sol";
import { BEFORE_CALL_SYSTEM } from "../src/systemHookTypes.sol";
import { ROOT_NAME } from "../src/constants.sol";
import { AccessControl } from "../src/AccessControl.sol";
import { requireInterface } from "../src/requireInterface.sol";

import { IWorldErrors } from "../src/IWorldErrors.sol";
import { IWorldEvents } from "../src/IWorldEvents.sol";
import { IBaseWorld } from "../src/codegen/interfaces/IBaseWorld.sol";
import { IWorldRegistrationSystem } from "../src/codegen/interfaces/IWorldRegistrationSystem.sol";

import { FunctionSelectors } from "../src/codegen/tables/FunctionSelectors.sol";
import { FunctionSignatures } from "../src/codegen/tables/FunctionSignatures.sol";
import { ResourceAccess } from "../src/codegen/tables/ResourceAccess.sol";
import { SystemHooks } from "../src/codegen/tables/SystemHooks.sol";
import { SystemRegistry } from "../src/codegen/tables/SystemRegistry.sol";
import { Systems } from "../src/codegen/tables/Systems.sol";

import { ACCESS_MANAGEMENT_SYSTEM_ID, BALANCE_TRANSFER_SYSTEM_ID, BATCH_CALL_SYSTEM_ID, REGISTRATION_SYSTEM_ID } from "../src/modules/init/constants.sol";
import { RegistrationSystem } from "../src/modules/init/RegistrationSystem.sol";
import { LimitedCallContext } from "../src/modules/init/LimitedCallContext.sol";
import { SystemCallData } from "../src/modules/init/types.sol";

import { createWorld } from "./createWorld.sol";

contract MigrationTestSystem is System {
  address private immutable implementationAddress = address(this);

  function implementation() public view returns (address) {
    return implementationAddress;
  }

  function alternateImplementation() public view returns (address) {
    return implementationAddress;
  }
}

/**
 * @dev Minimal pre-2.1 RegistrationSystem fixture. It intentionally exposes only
 * the legacy, unconditional registerSystem primitive needed to bootstrap the new
 * implementation. The implementation matches the 2.0.2 registration semantics.
 */
contract LegacyMigrationRegistrationSystem is System, IWorldErrors, LimitedCallContext {
  using WorldResourceIdInstance for ResourceId;

  function registerSystem(ResourceId systemId, System system, bool publicAccess) public onlyDelegatecall {
    if (systemId.getType() != RESOURCE_SYSTEM) {
      revert World_InvalidResourceType(RESOURCE_SYSTEM, systemId, systemId.toString());
    }

    ResourceId namespaceId = systemId.getNamespaceId();
    AccessControl._requireExistence(namespaceId);
    AccessControl._requireOwner(namespaceId, _msgSender());
    requireInterface(address(system), type(IWorldContextConsumer).interfaceId);
    if (systemId.getName() == ROOT_NAME) revert World_InvalidResourceId(systemId, systemId.toString());

    ResourceId existingSystemId = SystemRegistry._get(address(system));
    if (
      ResourceId.unwrap(existingSystemId) != 0 && ResourceId.unwrap(existingSystemId) != ResourceId.unwrap(systemId)
    ) {
      revert World_SystemAlreadyExists(address(system));
    }

    address existingSystem = Systems._getSystem(systemId);
    if (existingSystem != address(0)) {
      SystemRegistry._deleteRecord(existingSystem);
      ResourceAccess._deleteRecord(namespaceId, existingSystem);
    } else {
      ResourceIds._setExists(systemId, true);
    }

    Systems._set(systemId, address(system), publicAccess);
    SystemRegistry._set(address(system), systemId);
    ResourceAccess._set(namespaceId, address(system), true);
  }
}

contract RevertingMigrationHook is SystemHook {
  function onBeforeCallSystem(address, ResourceId, bytes memory) public pure {
    revert("retired system hook executed");
  }

  function onAfterCallSystem(address, ResourceId, bytes memory) public pure {}
}

contract SystemMigrationTest is Test {
  using WorldResourceIdInstance for ResourceId;

  struct LegacyMigrationFixture {
    ResourceId sourceSystemId;
    ResourceId targetSystemId;
    MigrationTestSystem sourceSystem;
    MigrationTestSystem targetSystem;
    LegacyMigrationRegistrationSystem legacyRegistrationSystem;
    RegistrationSystem newRegistrationSystem;
    bytes4 worldFunctionSelector;
    bytes4 systemFunctionSelector;
    string[4] nativeSignatures;
  }

  IBaseWorld internal world;

  function setUp() public {
    world = createWorld();
    StoreSwitch.setStoreAddress(address(world));
  }

  function testReplaceFunctionRoute() public {
    (
      ResourceId fromSystemId,
      ResourceId toSystemId,
      ,
      MigrationTestSystem toSystem,
      bytes4 worldFunctionSelector,
      bytes4 systemFunctionSelector
    ) = _registerSystemPairAndSelector();
    string memory newSystemFunctionSignature = "alternateImplementation()";
    bytes4 newSystemFunctionSelector = MigrationTestSystem.alternateImplementation.selector;

    vm.expectEmit(true, true, true, true);
    emit IWorldEvents.WorldFunctionRouteReplaced(
      worldFunctionSelector,
      fromSystemId,
      toSystemId,
      systemFunctionSelector,
      newSystemFunctionSelector
    );
    world.replaceFunctionRoute(
      worldFunctionSelector,
      fromSystemId,
      systemFunctionSelector,
      toSystemId,
      newSystemFunctionSignature
    );

    (ResourceId registeredSystemId, bytes4 registeredSystemSelector) = FunctionSelectors.get(worldFunctionSelector);
    assertEq(ResourceId.unwrap(registeredSystemId), ResourceId.unwrap(toSystemId));
    assertEq(registeredSystemSelector, newSystemFunctionSelector);

    (bool success, bytes memory returnData) = address(world).call(abi.encodeWithSelector(worldFunctionSelector));
    assertTrue(success);
    assertEq(abi.decode(returnData, (address)), address(toSystem));
  }

  function testReplaceFunctionRouteRetryReconcilesSignatureMetadata() public {
    (
      ResourceId fromSystemId,
      ResourceId toSystemId,
      ,
      ,
      bytes4 worldFunctionSelector,
      bytes4 systemFunctionSelector
    ) = _registerSystemPairAndSelector();
    string memory newSystemFunctionSignature = "alternateImplementation()";
    bytes4 newSystemFunctionSelector = MigrationTestSystem.alternateImplementation.selector;

    world.replaceFunctionRoute(
      worldFunctionSelector,
      fromSystemId,
      systemFunctionSelector,
      toSystemId,
      newSystemFunctionSignature
    );

    // A retry leaves the route unchanged but repairs missing offchain signature metadata.
    FunctionSignatures.deleteRecord(newSystemFunctionSelector);
    _expectFunctionSignatureSet(newSystemFunctionSelector, newSystemFunctionSignature);
    world.replaceFunctionRoute(
      worldFunctionSelector,
      fromSystemId,
      systemFunctionSelector,
      toSystemId,
      newSystemFunctionSignature
    );
    (ResourceId registeredSystemId, bytes4 registeredSystemSelector) = FunctionSelectors.get(worldFunctionSelector);
    assertEq(ResourceId.unwrap(registeredSystemId), ResourceId.unwrap(toSystemId));
    assertEq(registeredSystemSelector, newSystemFunctionSelector);
  }

  function _expectFunctionSignatureSet(bytes4 selector, string memory signature) internal {
    bytes32[] memory signatureKey = new bytes32[](1);
    signatureKey[0] = bytes32(selector);
    vm.expectEmit(true, false, false, true, address(world));
    emit IStoreEvents.Store_SetRecord(
      FunctionSignatures._tableId,
      signatureKey,
      new bytes(0),
      FunctionSignatures.encodeLengths(signature),
      FunctionSignatures.encodeDynamic(signature)
    );
  }

  function testReplaceFunctionRouteRequiresRootOwner() public {
    (
      ResourceId fromSystemId,
      ResourceId toSystemId,
      ,
      ,
      bytes4 worldFunctionSelector,
      bytes4 systemFunctionSelector
    ) = _registerSystemPairAndSelector();
    address unauthorized = makeAddr("unauthorized");

    vm.prank(unauthorized);
    vm.expectRevert(
      abi.encodeWithSelector(
        IWorldErrors.World_AccessDenied.selector,
        WorldResourceIdLib.encodeNamespace("").toString(),
        unauthorized
      )
    );
    world.replaceFunctionRoute(
      worldFunctionSelector,
      fromSystemId,
      systemFunctionSelector,
      toSystemId,
      "implementation()"
    );
  }

  function testReplaceFunctionRouteRejectsUnexpectedRoute() public {
    (
      ResourceId fromSystemId,
      ResourceId toSystemId,
      ,
      ,
      bytes4 worldFunctionSelector,
      bytes4 systemFunctionSelector
    ) = _registerSystemPairAndSelector();
    ResourceId unexpectedSystemId = WorldResourceIdLib.encode({
      typeId: RESOURCE_SYSTEM,
      namespace: "source",
      name: "unexpected"
    });

    vm.expectRevert(
      abi.encodeWithSelector(
        IWorldErrors.World_FunctionSelectorMismatch.selector,
        worldFunctionSelector,
        unexpectedSystemId,
        systemFunctionSelector,
        fromSystemId,
        systemFunctionSelector
      )
    );
    world.replaceFunctionRoute(
      worldFunctionSelector,
      unexpectedSystemId,
      systemFunctionSelector,
      toSystemId,
      "implementation()"
    );

    bytes4 unexpectedSystemSelector = bytes4(keccak256("unexpected()"));
    vm.expectRevert(
      abi.encodeWithSelector(
        IWorldErrors.World_FunctionSelectorMismatch.selector,
        worldFunctionSelector,
        fromSystemId,
        unexpectedSystemSelector,
        fromSystemId,
        systemFunctionSelector
      )
    );
    world.replaceFunctionRoute(
      worldFunctionSelector,
      fromSystemId,
      unexpectedSystemSelector,
      toSystemId,
      "implementation()"
    );
  }

  function testReplaceFunctionRouteBatchRollbackOnCasMismatch() public {
    (
      ResourceId fromSystemId,
      ResourceId toSystemId,
      ,
      ,
      bytes4 worldFunctionSelector,
      bytes4 systemFunctionSelector
    ) = _registerSystemPairAndSelector();

    SystemCallData[] memory calls = new SystemCallData[](2);
    calls[0] = SystemCallData({
      systemId: REGISTRATION_SYSTEM_ID,
      callData: abi.encodeCall(
        IWorldRegistrationSystem.replaceFunctionRoute,
        (worldFunctionSelector, fromSystemId, systemFunctionSelector, toSystemId, "implementation()")
      )
    });
    calls[1] = SystemCallData({
      systemId: REGISTRATION_SYSTEM_ID,
      callData: abi.encodeCall(
        IWorldRegistrationSystem.unregisterFunctionSelector,
        (worldFunctionSelector, fromSystemId, systemFunctionSelector)
      )
    });

    vm.expectRevert(
      abi.encodeWithSelector(
        IWorldErrors.World_FunctionSelectorMismatch.selector,
        worldFunctionSelector,
        fromSystemId,
        systemFunctionSelector,
        toSystemId,
        systemFunctionSelector
      )
    );
    world.batchCall(calls);

    (ResourceId registeredSystemId, bytes4 registeredSystemSelector) = FunctionSelectors.get(worldFunctionSelector);
    assertEq(ResourceId.unwrap(registeredSystemId), ResourceId.unwrap(fromSystemId));
    assertEq(registeredSystemSelector, systemFunctionSelector);
  }

  function testUnregisterFunctionSelector() public {
    (
      ResourceId fromSystemId,
      ,
      ,
      ,
      bytes4 worldFunctionSelector,
      bytes4 systemFunctionSelector
    ) = _registerSystemPairAndSelector();

    vm.expectEmit(true, true, true, true);
    emit IWorldEvents.WorldFunctionSelectorUnregistered(worldFunctionSelector, fromSystemId, systemFunctionSelector);
    world.unregisterFunctionSelector(worldFunctionSelector, fromSystemId, systemFunctionSelector);

    (ResourceId registeredSystemId, bytes4 registeredSystemSelector) = FunctionSelectors.get(worldFunctionSelector);
    assertEq(ResourceId.unwrap(registeredSystemId), bytes32(0));
    assertEq(registeredSystemSelector, bytes4(0));

    (bool success, bytes memory returnData) = address(world).call(abi.encodeWithSelector(worldFunctionSelector));
    assertFalse(success);
    assertEq(
      returnData,
      abi.encodeWithSelector(IWorldErrors.World_FunctionSelectorNotFound.selector, worldFunctionSelector)
    );

    // A retry after the record was removed is an idempotent no-op.
    world.unregisterFunctionSelector(worldFunctionSelector, fromSystemId, systemFunctionSelector);
  }

  function testUnregisterFunctionSelectorRequiresRootOwnerAndMatchingRoute() public {
    (
      ResourceId fromSystemId,
      ResourceId toSystemId,
      ,
      ,
      bytes4 worldFunctionSelector,
      bytes4 systemFunctionSelector
    ) = _registerSystemPairAndSelector();
    address unauthorized = makeAddr("unauthorized");

    vm.prank(unauthorized);
    vm.expectRevert(
      abi.encodeWithSelector(
        IWorldErrors.World_AccessDenied.selector,
        WorldResourceIdLib.encodeNamespace("").toString(),
        unauthorized
      )
    );
    world.unregisterFunctionSelector(worldFunctionSelector, fromSystemId, systemFunctionSelector);

    vm.expectRevert(
      abi.encodeWithSelector(
        IWorldErrors.World_FunctionSelectorMismatch.selector,
        worldFunctionSelector,
        toSystemId,
        systemFunctionSelector,
        fromSystemId,
        systemFunctionSelector
      )
    );
    world.unregisterFunctionSelector(worldFunctionSelector, toSystemId, systemFunctionSelector);
  }

  function testUnregisterFunctionSelectorOnlyTreatsExactZeroRouteAsAbsent() public {
    bytes4 worldFunctionSelector = bytes4(keccak256("partiallyDeleted()"));
    bytes4 actualSystemFunctionSelector = bytes4(keccak256("stale()"));
    ResourceId expectedSystemId = WorldResourceIdLib.encode({
      typeId: RESOURCE_SYSTEM,
      namespace: "source",
      name: "system"
    });
    FunctionSelectors.set(worldFunctionSelector, ResourceId.wrap(bytes32(0)), actualSystemFunctionSelector);

    vm.expectRevert(
      abi.encodeWithSelector(
        IWorldErrors.World_FunctionSelectorMismatch.selector,
        worldFunctionSelector,
        expectedSystemId,
        actualSystemFunctionSelector,
        ResourceId.wrap(bytes32(0)),
        actualSystemFunctionSelector
      )
    );
    world.unregisterFunctionSelector(worldFunctionSelector, expectedSystemId, actualSystemFunctionSelector);
  }

  function testReplaceSystemRegistersNeverUsedId() public {
    ResourceId systemId = WorldResourceIdLib.encode({ typeId: RESOURCE_SYSTEM, namespace: "cas", name: "new" });
    ResourceId namespaceId = systemId.getNamespaceId();
    world.registerNamespace(namespaceId);
    MigrationTestSystem system = new MigrationTestSystem();

    vm.expectEmit(true, true, true, true);
    emit IWorldEvents.WorldSystemReplaced(systemId, address(0), address(system), true);
    world.replaceSystem(systemId, address(0), false, system, true);

    (address registeredSystem, bool publicAccess) = Systems.get(systemId);
    assertEq(registeredSystem, address(system));
    assertTrue(publicAccess);
    assertTrue(ResourceIds.getExists(systemId));
    assertEq(ResourceId.unwrap(SystemRegistry.get(address(system))), ResourceId.unwrap(systemId));
    assertTrue(ResourceAccess.get(namespaceId, address(system)));
  }

  function testReplaceSystemUpgradesOnlyExpectedImplementation() public {
    ResourceId systemId = WorldResourceIdLib.encode({ typeId: RESOURCE_SYSTEM, namespace: "cas", name: "upgrade" });
    ResourceId namespaceId = systemId.getNamespaceId();
    world.registerNamespace(namespaceId);
    MigrationTestSystem oldSystem = new MigrationTestSystem();
    MigrationTestSystem newSystem = new MigrationTestSystem();
    world.registerSystem(systemId, oldSystem, true);

    vm.expectEmit(true, true, true, true);
    emit IWorldEvents.WorldSystemReplaced(systemId, address(oldSystem), address(newSystem), false);
    world.replaceSystem(systemId, address(oldSystem), true, newSystem, false);

    (address registeredSystem, bool publicAccess) = Systems.get(systemId);
    assertEq(registeredSystem, address(newSystem));
    assertFalse(publicAccess);
    assertEq(ResourceId.unwrap(SystemRegistry.get(address(oldSystem))), bytes32(0));
    assertEq(ResourceId.unwrap(SystemRegistry.get(address(newSystem))), ResourceId.unwrap(systemId));
    assertFalse(ResourceAccess.get(namespaceId, address(oldSystem)));
    assertTrue(ResourceAccess.get(namespaceId, address(newSystem)));

    // Retrying the original transition is an exact no-op after the desired state is reached.
    world.replaceSystem(systemId, address(oldSystem), true, newSystem, false);
  }

  function testReplaceSystemRejectsStateMismatchWithoutWrites() public {
    ResourceId systemId = WorldResourceIdLib.encode({ typeId: RESOURCE_SYSTEM, namespace: "cas", name: "mismatch" });
    ResourceId namespaceId = systemId.getNamespaceId();
    world.registerNamespace(namespaceId);
    MigrationTestSystem currentSystem = new MigrationTestSystem();
    MigrationTestSystem newSystem = new MigrationTestSystem();
    world.registerSystem(systemId, currentSystem, true);
    address unexpectedSystem = makeAddr("unexpected system");

    vm.expectRevert(
      abi.encodeWithSelector(
        IWorldErrors.World_SystemStateMismatch.selector,
        systemId,
        unexpectedSystem,
        true,
        address(currentSystem),
        true
      )
    );
    world.replaceSystem(systemId, unexpectedSystem, true, newSystem, false);

    vm.expectRevert(
      abi.encodeWithSelector(
        IWorldErrors.World_SystemStateMismatch.selector,
        systemId,
        address(currentSystem),
        false,
        address(currentSystem),
        true
      )
    );
    world.replaceSystem(systemId, address(currentSystem), false, newSystem, false);

    (address registeredSystem, bool publicAccess) = Systems.get(systemId);
    assertEq(registeredSystem, address(currentSystem));
    assertTrue(publicAccess);
    assertEq(ResourceId.unwrap(SystemRegistry.get(address(currentSystem))), ResourceId.unwrap(systemId));
    assertEq(ResourceId.unwrap(SystemRegistry.get(address(newSystem))), bytes32(0));
    assertTrue(ResourceAccess.get(namespaceId, address(currentSystem)));
    assertFalse(ResourceAccess.get(namespaceId, address(newSystem)));
  }

  function testReplaceSystemRequiresNamespaceOwner() public {
    ResourceId systemId = WorldResourceIdLib.encode({ typeId: RESOURCE_SYSTEM, namespace: "cas", name: "owned" });
    ResourceId namespaceId = systemId.getNamespaceId();
    world.registerNamespace(namespaceId);
    MigrationTestSystem currentSystem = new MigrationTestSystem();
    MigrationTestSystem newSystem = new MigrationTestSystem();
    world.registerSystem(systemId, currentSystem, true);
    address unauthorized = makeAddr("unauthorized replacement");

    vm.prank(unauthorized);
    vm.expectRevert(
      abi.encodeWithSelector(IWorldErrors.World_AccessDenied.selector, namespaceId.toString(), unauthorized)
    );
    world.replaceSystem(systemId, address(currentSystem), true, newSystem, false);

    assertEq(Systems.getSystem(systemId), address(currentSystem));
    assertEq(ResourceId.unwrap(SystemRegistry.get(address(newSystem))), bytes32(0));
  }

  function testReplaceSystemReconcilesAccessForExpectedImplementation() public {
    ResourceId systemId = WorldResourceIdLib.encode({ typeId: RESOURCE_SYSTEM, namespace: "cas", name: "access" });
    ResourceId namespaceId = systemId.getNamespaceId();
    world.registerNamespace(namespaceId);
    MigrationTestSystem system = new MigrationTestSystem();
    world.registerSystem(systemId, system, true);

    ResourceAccess.set(namespaceId, address(system), false);

    vm.expectEmit(true, true, true, true);
    emit IWorldEvents.WorldSystemReplaced(systemId, address(system), address(system), false);
    world.replaceSystem(systemId, address(system), true, system, false);

    (address registeredSystem, bool publicAccess) = Systems.get(systemId);
    assertEq(registeredSystem, address(system));
    assertFalse(publicAccess);
    assertTrue(ResourceAccess.get(namespaceId, address(system)));
  }

  function testReplaceSystemRejectsRetiredId() public {
    ResourceId systemId = WorldResourceIdLib.encode({ typeId: RESOURCE_SYSTEM, namespace: "cas", name: "retired" });
    world.registerNamespace(systemId.getNamespaceId());
    MigrationTestSystem system = new MigrationTestSystem();
    world.registerSystem(systemId, system, true);
    world.retireSystem(systemId, address(system), true);
    MigrationTestSystem replacement = new MigrationTestSystem();

    vm.expectRevert(
      abi.encodeWithSelector(IWorldErrors.World_SystemAlreadyRetired.selector, systemId, systemId.toString())
    );
    world.replaceSystem(systemId, address(0), false, replacement, true);

    assertEq(Systems.getSystem(systemId), address(0));
    assertEq(ResourceId.unwrap(SystemRegistry.get(address(replacement))), bytes32(0));
    assertTrue(ResourceIds.getExists(systemId));
  }

  function testReplaceSystemRejectsInconsistentReverseRegistry() public {
    ResourceId systemId = WorldResourceIdLib.encode({ typeId: RESOURCE_SYSTEM, namespace: "cas", name: "corrupt" });
    world.registerNamespace(systemId.getNamespaceId());
    MigrationTestSystem currentSystem = new MigrationTestSystem();
    MigrationTestSystem replacement = new MigrationTestSystem();
    world.registerSystem(systemId, currentSystem, true);
    ResourceId inconsistentSystemId = WorldResourceIdLib.encode({
      typeId: RESOURCE_SYSTEM,
      namespace: "cas",
      name: "other"
    });
    SystemRegistry.set(address(currentSystem), inconsistentSystemId);

    vm.expectRevert(
      abi.encodeWithSelector(
        IWorldErrors.World_SystemRegistryMismatch.selector,
        address(currentSystem),
        systemId,
        inconsistentSystemId
      )
    );
    world.replaceSystem(systemId, address(currentSystem), true, replacement, false);

    assertEq(Systems.getSystem(systemId), address(currentSystem));
    assertEq(ResourceId.unwrap(SystemRegistry.get(address(currentSystem))), ResourceId.unwrap(inconsistentSystemId));
    assertEq(ResourceId.unwrap(SystemRegistry.get(address(replacement))), bytes32(0));
  }

  function testReplaceSystemRejectsImplementationRegisteredElsewhere() public {
    ResourceId firstSystemId = WorldResourceIdLib.encode({ typeId: RESOURCE_SYSTEM, namespace: "cas", name: "first" });
    ResourceId secondSystemId = WorldResourceIdLib.encode({
      typeId: RESOURCE_SYSTEM,
      namespace: "cas",
      name: "second"
    });
    world.registerNamespace(firstSystemId.getNamespaceId());
    MigrationTestSystem firstSystem = new MigrationTestSystem();
    MigrationTestSystem secondSystem = new MigrationTestSystem();
    world.registerSystem(firstSystemId, firstSystem, true);
    world.registerSystem(secondSystemId, secondSystem, false);

    vm.expectRevert(abi.encodeWithSelector(IWorldErrors.World_SystemAlreadyExists.selector, address(secondSystem)));
    world.replaceSystem(firstSystemId, address(firstSystem), true, secondSystem, false);

    assertEq(Systems.getSystem(firstSystemId), address(firstSystem));
    assertEq(Systems.getSystem(secondSystemId), address(secondSystem));
    assertEq(ResourceId.unwrap(SystemRegistry.get(address(firstSystem))), ResourceId.unwrap(firstSystemId));
    assertEq(ResourceId.unwrap(SystemRegistry.get(address(secondSystem))), ResourceId.unwrap(secondSystemId));
  }

  function testRetireSystemClearsActiveStateAndLeavesTombstone() public {
    bytes14 namespace = "retirement";
    ResourceId systemId = WorldResourceIdLib.encode({ typeId: RESOURCE_SYSTEM, namespace: namespace, name: "system" });
    world.registerNamespace(systemId.getNamespaceId());
    MigrationTestSystem system = new MigrationTestSystem();
    world.registerSystem(systemId, system, true);

    RevertingMigrationHook hook = new RevertingMigrationHook();
    world.registerSystemHook(systemId, hook, BEFORE_CALL_SYSTEM);

    vm.expectEmit(true, true, true, true);
    emit IWorldEvents.WorldSystemRetired(systemId, address(system));
    world.retireSystem(systemId, address(system), true);

    (address registeredSystem, bool publicAccess) = Systems.get(systemId);
    assertEq(registeredSystem, address(0));
    assertFalse(publicAccess);
    assertEq(ResourceId.unwrap(SystemRegistry.get(address(system))), bytes32(0));
    assertFalse(ResourceAccess.get(systemId.getNamespaceId(), address(system)));
    assertEq(SystemHooks.get(systemId).length, 0);
    assertTrue(ResourceIds.getExists(systemId));

    // The hook must be deleted before any subsequent call attempts to resolve the retired system.
    vm.expectRevert(
      abi.encodeWithSelector(IWorldErrors.World_ResourceNotFound.selector, systemId, systemId.toString())
    );
    world.call(systemId, abi.encodeCall(MigrationTestSystem.implementation, ()));

    // Repeated retirement is an idempotent no-op.
    world.retireSystem(systemId, address(system), true);

    MigrationTestSystem replacementSystem = new MigrationTestSystem();
    vm.expectRevert(
      abi.encodeWithSelector(IWorldErrors.World_SystemAlreadyRetired.selector, systemId, systemId.toString())
    );
    world.registerSystem(systemId, replacementSystem, true);
  }

  function testRetireSystemRequiresNamespaceOwnerAndExpectedState() public {
    bytes14 namespace = "retirement";
    ResourceId systemId = WorldResourceIdLib.encode({ typeId: RESOURCE_SYSTEM, namespace: namespace, name: "system" });
    world.registerNamespace(systemId.getNamespaceId());
    MigrationTestSystem system = new MigrationTestSystem();
    world.registerSystem(systemId, system, true);
    address unauthorized = makeAddr("unauthorized");

    vm.prank(unauthorized);
    vm.expectRevert(
      abi.encodeWithSelector(IWorldErrors.World_AccessDenied.selector, systemId.toString(), unauthorized)
    );
    world.retireSystem(systemId, address(system), true);

    address unexpectedSystem = makeAddr("unexpected system");
    vm.expectRevert(
      abi.encodeWithSelector(
        IWorldErrors.World_SystemStateMismatch.selector,
        systemId,
        unexpectedSystem,
        true,
        address(system),
        true
      )
    );
    world.retireSystem(systemId, unexpectedSystem, true);

    vm.expectRevert(
      abi.encodeWithSelector(
        IWorldErrors.World_SystemStateMismatch.selector,
        systemId,
        address(system),
        false,
        address(system),
        true
      )
    );
    world.retireSystem(systemId, address(system), false);

    assertEq(Systems.getSystem(systemId), address(system));
  }

  function testRetireSystemRejectsInconsistentReverseRegistry() public {
    ResourceId systemId = WorldResourceIdLib.encode({
      typeId: RESOURCE_SYSTEM,
      namespace: "retirement",
      name: "system"
    });
    world.registerNamespace(systemId.getNamespaceId());
    MigrationTestSystem system = new MigrationTestSystem();
    world.registerSystem(systemId, system, true);

    ResourceId inconsistentSystemId = WorldResourceIdLib.encode({
      typeId: RESOURCE_SYSTEM,
      namespace: "retirement",
      name: "other"
    });
    SystemRegistry.set(address(system), inconsistentSystemId);

    vm.expectRevert(
      abi.encodeWithSelector(
        IWorldErrors.World_SystemRegistryMismatch.selector,
        address(system),
        systemId,
        inconsistentSystemId
      )
    );
    world.retireSystem(systemId, address(system), true);

    assertEq(Systems.getSystem(systemId), address(system));
    assertEq(ResourceId.unwrap(SystemRegistry.get(address(system))), ResourceId.unwrap(inconsistentSystemId));
  }

  function testRetireSystemRejectsNeverRegisteredSystem() public {
    ResourceId systemId = WorldResourceIdLib.encode({
      typeId: RESOURCE_SYSTEM,
      namespace: "retirement",
      name: "missing"
    });
    world.registerNamespace(systemId.getNamespaceId());

    vm.expectRevert(
      abi.encodeWithSelector(IWorldErrors.World_ResourceNotFound.selector, systemId, systemId.toString())
    );
    world.retireSystem(systemId, makeAddr("missing system"), false);
  }

  function testRetireSystemRejectsCoreSystems() public {
    ResourceId[4] memory coreSystemIds = [
      ACCESS_MANAGEMENT_SYSTEM_ID,
      BALANCE_TRANSFER_SYSTEM_ID,
      BATCH_CALL_SYSTEM_ID,
      REGISTRATION_SYSTEM_ID
    ];

    for (uint256 i; i < coreSystemIds.length; i++) {
      ResourceId coreSystemId = coreSystemIds[i];
      (address coreSystem, bool corePublicAccess) = Systems.get(coreSystemId);

      vm.expectRevert(
        abi.encodeWithSelector(IWorldErrors.World_SystemCannotBeRetired.selector, coreSystemId, coreSystemId.toString())
      );
      world.retireSystem(coreSystemId, coreSystem, corePublicAccess);

      assertEq(Systems.getSystem(coreSystemId), coreSystem);
      assertEq(ResourceId.unwrap(SystemRegistry.get(coreSystem)), ResourceId.unwrap(coreSystemId));
      assertTrue(ResourceIds.getExists(coreSystemId));
    }
  }

  function testRetiredSystemCannotReceiveHooksFunctionsOrMovedSelectors() public {
    (
      ResourceId fromSystemId,
      ResourceId retiredSystemId,
      ,
      MigrationTestSystem retiredSystem,
      bytes4 worldFunctionSelector,
      bytes4 systemFunctionSelector
    ) = _registerSystemPairAndSelector();
    world.retireSystem(retiredSystemId, address(retiredSystem), true);

    RevertingMigrationHook hook = new RevertingMigrationHook();
    vm.expectRevert(
      abi.encodeWithSelector(IWorldErrors.World_ResourceNotFound.selector, retiredSystemId, retiredSystemId.toString())
    );
    world.registerSystemHook(retiredSystemId, hook, BEFORE_CALL_SYSTEM);

    vm.expectRevert(
      abi.encodeWithSelector(IWorldErrors.World_ResourceNotFound.selector, retiredSystemId, retiredSystemId.toString())
    );
    world.registerFunctionSelector(retiredSystemId, "implementation()");

    vm.expectRevert(
      abi.encodeWithSelector(IWorldErrors.World_ResourceNotFound.selector, retiredSystemId, retiredSystemId.toString())
    );
    world.registerRootFunctionSelector(retiredSystemId, "retiredImplementation()", "implementation()");

    vm.expectRevert(
      abi.encodeWithSelector(IWorldErrors.World_ResourceNotFound.selector, retiredSystemId, retiredSystemId.toString())
    );
    world.replaceFunctionRoute(
      worldFunctionSelector,
      fromSystemId,
      systemFunctionSelector,
      retiredSystemId,
      "implementation()"
    );

    (ResourceId registeredSystemId, bytes4 registeredSystemSelector) = FunctionSelectors.get(worldFunctionSelector);
    assertEq(ResourceId.unwrap(registeredSystemId), ResourceId.unwrap(fromSystemId));
    assertEq(registeredSystemSelector, systemFunctionSelector);
  }

  function testLegacyWorldBootstrapAtomicallyMigratesSelectorAndRetiresSource() public {
    LegacyMigrationFixture memory fixture = _createLegacyMigrationFixture();

    (bool success, bytes memory returnData) = address(world).call(
      abi.encodeWithSelector(fixture.worldFunctionSelector)
    );
    assertTrue(success);
    assertEq(abi.decode(returnData, (address)), address(fixture.sourceSystem));

    // A stale plan failing after the core replacement and target registration
    // must roll back the entire batch, including the bootstrap itself.
    bytes4 unexpectedSystemSelector = bytes4(keccak256("unexpected()"));
    SystemCallData[] memory staleCalls = _legacyBootstrapCalls(fixture, unexpectedSystemSelector);

    vm.expectRevert(
      abi.encodeWithSelector(
        IWorldErrors.World_FunctionSelectorMismatch.selector,
        fixture.worldFunctionSelector,
        fixture.sourceSystemId,
        unexpectedSystemSelector,
        fixture.sourceSystemId,
        fixture.systemFunctionSelector
      )
    );
    world.batchCall(staleCalls);
    _assertLegacyMigrationRollback(fixture);

    SystemCallData[] memory migrationCalls = _legacyBootstrapCalls(fixture, fixture.systemFunctionSelector);
    world.batchCall(migrationCalls);
    _assertLegacyMigrationApplied(fixture);

    // Native lifecycle retries remain harmless after the CLI replans against
    // the already-migrated selector and the source tombstone.
    SystemCallData[] memory retryCalls = new SystemCallData[](2);
    retryCalls[0] = SystemCallData({
      systemId: REGISTRATION_SYSTEM_ID,
      callData: abi.encodeCall(
        IWorldRegistrationSystem.replaceFunctionRoute,
        (
          fixture.worldFunctionSelector,
          fixture.sourceSystemId,
          fixture.systemFunctionSelector,
          fixture.targetSystemId,
          "implementation()"
        )
      )
    });
    retryCalls[1] = SystemCallData({
      systemId: REGISTRATION_SYSTEM_ID,
      callData: abi.encodeCall(
        IWorldRegistrationSystem.retireSystem,
        (fixture.sourceSystemId, address(fixture.sourceSystem), true)
      )
    });
    world.batchCall(retryCalls);
  }

  function _createLegacyMigrationFixture() internal returns (LegacyMigrationFixture memory fixture) {
    fixture.sourceSystemId = WorldResourceIdLib.encode({
      typeId: RESOURCE_SYSTEM,
      namespace: "",
      name: "LegacySource"
    });
    fixture.targetSystemId = WorldResourceIdLib.encode({
      typeId: RESOURCE_SYSTEM,
      namespace: "",
      name: "DesiredTarget"
    });
    fixture.sourceSystem = new MigrationTestSystem();
    fixture.targetSystem = new MigrationTestSystem();
    world.registerSystem(fixture.sourceSystemId, fixture.sourceSystem, true);

    fixture.worldFunctionSelector = world.registerRootFunctionSelector(
      fixture.sourceSystemId,
      "migratedImplementation()",
      "implementation()"
    );
    fixture.systemFunctionSelector = MigrationTestSystem.implementation.selector;

    // Recreate the relevant 2.0.2 state: a legacy core implementation, none of
    // the native lifecycle routes, and a selector still routed to its old System.
    fixture.nativeSignatures[0] = "replaceFunctionRoute(bytes4,bytes32,bytes4,bytes32,string)";
    fixture.nativeSignatures[1] = "unregisterFunctionSelector(bytes4,bytes32,bytes4)";
    fixture.nativeSignatures[2] = "retireSystem(bytes32,address,bool)";
    fixture.nativeSignatures[3] = "replaceSystem(bytes32,address,bool,address,bool)";
    for (uint256 i; i < fixture.nativeSignatures.length; i++) {
      if (i == 1) continue;
      bytes4 selector = bytes4(keccak256(bytes(fixture.nativeSignatures[i])));
      world.unregisterFunctionSelector(selector, REGISTRATION_SYSTEM_ID, selector);
    }

    // Remove unregisterFunctionSelector last because this call uses that route.
    bytes4 unregisterSelector = bytes4(keccak256(bytes(fixture.nativeSignatures[1])));
    world.unregisterFunctionSelector(unregisterSelector, REGISTRATION_SYSTEM_ID, unregisterSelector);

    fixture.legacyRegistrationSystem = new LegacyMigrationRegistrationSystem();
    world.registerSystem(REGISTRATION_SYSTEM_ID, fixture.legacyRegistrationSystem, true);
    fixture.newRegistrationSystem = new RegistrationSystem();
  }

  function _assertLegacyMigrationRollback(LegacyMigrationFixture memory fixture) internal {
    assertEq(Systems.getSystem(REGISTRATION_SYSTEM_ID), address(fixture.legacyRegistrationSystem));
    assertEq(Systems.getSystem(fixture.sourceSystemId), address(fixture.sourceSystem));
    assertEq(Systems.getSystem(fixture.targetSystemId), address(0));
    assertFalse(ResourceIds.getExists(fixture.targetSystemId));
    for (uint256 i; i < fixture.nativeSignatures.length; i++) {
      (ResourceId nativeSystemId, bytes4 nativeSystemSelector) = FunctionSelectors.get(
        bytes4(keccak256(bytes(fixture.nativeSignatures[i])))
      );
      assertEq(ResourceId.unwrap(nativeSystemId), bytes32(0));
      assertEq(nativeSystemSelector, bytes4(0));
    }
  }

  function _assertLegacyMigrationApplied(LegacyMigrationFixture memory fixture) internal {
    (address registeredCore, bool corePublicAccess) = Systems.get(REGISTRATION_SYSTEM_ID);
    assertEq(registeredCore, address(fixture.newRegistrationSystem));
    assertTrue(corePublicAccess);
    assertEq(ResourceId.unwrap(SystemRegistry.get(address(fixture.legacyRegistrationSystem))), bytes32(0));

    for (uint256 i; i < fixture.nativeSignatures.length; i++) {
      bytes4 selector = bytes4(keccak256(bytes(fixture.nativeSignatures[i])));
      (ResourceId nativeSystemId, bytes4 nativeSystemSelector) = FunctionSelectors.get(selector);
      assertEq(ResourceId.unwrap(nativeSystemId), ResourceId.unwrap(REGISTRATION_SYSTEM_ID));
      assertEq(nativeSystemSelector, selector);
    }

    (ResourceId migratedSystemId, bytes4 migratedSystemSelector) = FunctionSelectors.get(fixture.worldFunctionSelector);
    assertEq(ResourceId.unwrap(migratedSystemId), ResourceId.unwrap(fixture.targetSystemId));
    assertEq(migratedSystemSelector, fixture.systemFunctionSelector);

    (address registeredTarget, bool targetPublicAccess) = Systems.get(fixture.targetSystemId);
    assertEq(registeredTarget, address(fixture.targetSystem));
    assertTrue(targetPublicAccess);
    assertEq(
      ResourceId.unwrap(SystemRegistry.get(address(fixture.targetSystem))),
      ResourceId.unwrap(fixture.targetSystemId)
    );

    (address registeredSource, bool sourcePublicAccess) = Systems.get(fixture.sourceSystemId);
    assertEq(registeredSource, address(0));
    assertFalse(sourcePublicAccess);
    assertTrue(ResourceIds.getExists(fixture.sourceSystemId));
    assertEq(ResourceId.unwrap(SystemRegistry.get(address(fixture.sourceSystem))), bytes32(0));
    assertFalse(ResourceAccess.get(fixture.sourceSystemId.getNamespaceId(), address(fixture.sourceSystem)));

    (bool success, bytes memory returnData) = address(world).call(
      abi.encodeWithSelector(fixture.worldFunctionSelector)
    );
    assertTrue(success);
    assertEq(abi.decode(returnData, (address)), address(fixture.targetSystem));
  }

  function _legacyBootstrapCalls(
    LegacyMigrationFixture memory fixture,
    bytes4 expectedSystemFunctionSelector
  ) internal pure returns (SystemCallData[] memory calls) {
    calls = new SystemCallData[](8);
    calls[0] = SystemCallData({
      systemId: REGISTRATION_SYSTEM_ID,
      callData: abi.encodeCall(
        LegacyMigrationRegistrationSystem.registerSystem,
        (REGISTRATION_SYSTEM_ID, System(address(fixture.newRegistrationSystem)), true)
      )
    });

    for (uint256 i; i < fixture.nativeSignatures.length; i++) {
      calls[i + 1] = SystemCallData({
        systemId: REGISTRATION_SYSTEM_ID,
        callData: abi.encodeCall(
          IWorldRegistrationSystem.registerRootFunctionSelector,
          (REGISTRATION_SYSTEM_ID, fixture.nativeSignatures[i], fixture.nativeSignatures[i])
        )
      });
    }

    calls[5] = SystemCallData({
      systemId: REGISTRATION_SYSTEM_ID,
      callData: abi.encodeCall(
        IWorldRegistrationSystem.replaceSystem,
        (fixture.targetSystemId, address(0), false, System(address(fixture.targetSystem)), true)
      )
    });
    calls[6] = SystemCallData({
      systemId: REGISTRATION_SYSTEM_ID,
      callData: abi.encodeCall(
        IWorldRegistrationSystem.replaceFunctionRoute,
        (
          fixture.worldFunctionSelector,
          fixture.sourceSystemId,
          expectedSystemFunctionSelector,
          fixture.targetSystemId,
          "implementation()"
        )
      )
    });
    calls[7] = SystemCallData({
      systemId: REGISTRATION_SYSTEM_ID,
      callData: abi.encodeCall(
        IWorldRegistrationSystem.retireSystem,
        (fixture.sourceSystemId, address(fixture.sourceSystem), true)
      )
    });

    // Keep this parameter explicit: it documents that the first direct call is
    // executed by the legacy implementation before the in-batch replacement.
    assert(address(fixture.legacyRegistrationSystem) != address(fixture.newRegistrationSystem));
  }

  function _registerSystemPairAndSelector()
    internal
    returns (
      ResourceId fromSystemId,
      ResourceId toSystemId,
      MigrationTestSystem fromSystem,
      MigrationTestSystem toSystem,
      bytes4 worldFunctionSelector,
      bytes4 systemFunctionSelector
    )
  {
    fromSystemId = WorldResourceIdLib.encode({ typeId: RESOURCE_SYSTEM, namespace: "source", name: "system" });
    toSystemId = WorldResourceIdLib.encode({ typeId: RESOURCE_SYSTEM, namespace: "target", name: "system" });
    world.registerNamespace(fromSystemId.getNamespaceId());
    world.registerNamespace(toSystemId.getNamespaceId());

    fromSystem = new MigrationTestSystem();
    toSystem = new MigrationTestSystem();
    world.registerSystem(fromSystemId, fromSystem, true);
    world.registerSystem(toSystemId, toSystem, true);

    string memory worldFunctionSignature = "migrationImplementation()";
    worldFunctionSelector = world.registerRootFunctionSelector(
      fromSystemId,
      worldFunctionSignature,
      "implementation()"
    );
    systemFunctionSelector = MigrationTestSystem.implementation.selector;
  }
}
