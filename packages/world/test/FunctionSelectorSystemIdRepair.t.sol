// SPDX-License-Identifier: MIT
pragma solidity >=0.8.24;

import { Test } from "forge-std/Test.sol";
import { StoreSwitch } from "@latticexyz/store/src/StoreSwitch.sol";

import { IBaseWorld } from "../src/codegen/interfaces/IBaseWorld.sol";
import { FunctionSelectors } from "../src/codegen/tables/FunctionSelectors.sol";
import { IWorldErrors } from "../src/IWorldErrors.sol";
import { System } from "../src/System.sol";
import { ResourceId, WorldResourceIdLib, WorldResourceIdInstance } from "../src/WorldResourceId.sol";
import { RESOURCE_SYSTEM } from "../src/worldResourceTypes.sol";
import { createWorld } from "./createWorld.sol";

contract StaleRouteSystem is System {
  function routedValue() external pure returns (uint256) {
    return 1;
  }
}

contract TargetRouteSystem is System {
  function routedValue() external pure returns (uint256) {
    return 2;
  }
}

contract FunctionSelectorSystemIdRepairTest is Test {
  using WorldResourceIdInstance for ResourceId;

  IBaseWorld internal world;
  ResourceId internal staleSystemId;
  ResourceId internal targetSystemId;
  bytes4 internal worldFunctionSelector;

  function setUp() public {
    world = createWorld();
    StoreSwitch.setStoreAddress(address(world));

    staleSystemId = WorldResourceIdLib.encode({ typeId: RESOURCE_SYSTEM, namespace: "repair", name: "stale" });
    targetSystemId = WorldResourceIdLib.encode({ typeId: RESOURCE_SYSTEM, namespace: "repair", name: "target" });

    world.registerNamespace(staleSystemId.getNamespaceId());
    world.registerSystem(staleSystemId, new StaleRouteSystem(), true);
    world.registerSystem(targetSystemId, new TargetRouteSystem(), true);
    worldFunctionSelector = world.registerFunctionSelector(staleSystemId, "routedValue()");
  }

  function testWorldOwnerCanRepairOnlyFunctionSelectorSystemId() public {
    assertEq(world.worldVersion(), bytes32("2.0.2"));
    assertEq(_callRoutedValue(), 1);

    bytes4 systemFunctionSelector = FunctionSelectors.getSystemFunctionSelector(worldFunctionSelector);
    assertEq(ResourceId.unwrap(FunctionSelectors.getSystemId(worldFunctionSelector)), ResourceId.unwrap(staleSystemId));
    assertEq(systemFunctionSelector, StaleRouteSystem.routedValue.selector);

    bytes32[] memory keyTuple = _functionSelectorKeyTuple();
    bytes memory targetSystemIdData = abi.encodePacked(ResourceId.unwrap(targetSystemId));

    address unauthorizedCaller = address(0xBEEF);
    vm.prank(unauthorizedCaller);
    vm.expectRevert(
      abi.encodeWithSelector(
        IWorldErrors.World_AccessDenied.selector,
        FunctionSelectors._tableId.toString(),
        unauthorizedCaller
      )
    );
    world.setField(FunctionSelectors._tableId, keyTuple, 0, targetSystemIdData);

    assertEq(ResourceId.unwrap(FunctionSelectors.getSystemId(worldFunctionSelector)), ResourceId.unwrap(staleSystemId));
    assertEq(FunctionSelectors.getSystemFunctionSelector(worldFunctionSelector), systemFunctionSelector);

    world.setField(FunctionSelectors._tableId, keyTuple, 0, targetSystemIdData);

    assertEq(
      ResourceId.unwrap(FunctionSelectors.getSystemId(worldFunctionSelector)),
      ResourceId.unwrap(targetSystemId)
    );
    assertEq(FunctionSelectors.getSystemFunctionSelector(worldFunctionSelector), systemFunctionSelector);
    assertEq(_callRoutedValue(), 2);
  }

  function _functionSelectorKeyTuple() internal view returns (bytes32[] memory keyTuple) {
    keyTuple = new bytes32[](1);
    keyTuple[0] = bytes32(worldFunctionSelector);
  }

  function _callRoutedValue() internal returns (uint256 value) {
    (bool success, bytes memory returnData) = address(world).call(abi.encodePacked(worldFunctionSelector));
    assertTrue(success, "World dispatch failed");
    value = abi.decode(returnData, (uint256));
  }
}
