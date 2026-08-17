// SPDX-License-Identifier: MIT
pragma solidity >=0.8.24;

import { IWorldErrors } from "./IWorldErrors.sol";
import { IModule } from "./IModule.sol";
import { ResourceId } from "./WorldResourceId.sol";

/**
 * @title IWorldEvents
 * @author MUD (https://mud.dev) by Lattice (https://lattice.xyz)
 * @dev We bundle these events in an interface (instead of at the file-level or in their corresponding library) so they can be inherited by IWorldKernel.
 * This ensures that all events are included in the IWorldKernel ABI for proper decoding in the frontend.
 */
interface IWorldEvents {
  /**
   * @notice Emitted when the World is created.
   * @param worldVersion The protocol version of the World.
   */
  event HelloWorld(bytes32 indexed worldVersion);

  /**
   * @notice Emitted when a World function selector's complete route is replaced.
   */
  event WorldFunctionRouteReplaced(
    bytes4 indexed worldFunctionSelector,
    ResourceId indexed oldSystemId,
    ResourceId indexed newSystemId,
    bytes4 oldSystemFunctionSelector,
    bytes4 newSystemFunctionSelector
  );

  /**
   * @notice Emitted when a World function selector is unregistered.
   */
  event WorldFunctionSelectorUnregistered(
    bytes4 indexed worldFunctionSelector,
    ResourceId indexed systemId,
    bytes4 systemFunctionSelector
  );

  /**
   * @notice Emitted when a system is registered or replaced through the compare-and-swap registration primitive.
   */
  event WorldSystemReplaced(
    ResourceId indexed systemId,
    address indexed oldSystem,
    address indexed newSystem,
    bool publicAccess
  );

  /**
   * @notice Emitted when a system is permanently retired.
   */
  event WorldSystemRetired(ResourceId indexed systemId, address indexed system);
}
