// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

import {Test} from "forge-std/Test.sol";

import {MockJobRace} from "./MockJobRace.sol";

contract MockJobRaceTest is Test {
  MockJobRace internal jobRace;

  function setUp() public {
    jobRace = new MockJobRace();
  }

  function test_firstCallerWinsAndEmitsEvent() public {
    bytes32 jobId = keccak256("job-1");
    address caller = address(0xbeef);

    vm.expectEmit(address(jobRace));
    emit MockJobRace.JobCompleted(jobId, caller, block.number);

    vm.prank(caller);
    jobRace.runJob(jobId);

    assertEq(jobRace.winnerOf(jobId), caller);
  }

  function test_duplicateJobReverts() public {
    bytes32 jobId = keccak256("job-1");
    address winner = address(0xbeef);
    address loser = address(0xdead);

    vm.prank(winner);
    jobRace.runJob(jobId);

    vm.expectRevert(abi.encodeWithSelector(MockJobRace.JobAlreadyRun.selector, jobId, winner));
    vm.prank(loser);
    jobRace.runJob(jobId);
  }

  function test_independentJobsBothSucceedInSameBlock() public {
    bytes32 jobA = keccak256("job-a");
    bytes32 jobB = keccak256("job-b");
    address caller = address(0xbeef);

    vm.prank(caller);
    jobRace.runJob(jobA);
    vm.prank(caller);
    jobRace.runJob(jobB);

    assertEq(jobRace.winnerOf(jobA), caller);
    assertEq(jobRace.winnerOf(jobB), caller);
  }

  function test_winnerIsQueryableAfterCompletion() public {
    bytes32 jobId = keccak256("job-1");
    address caller = address(0xbeef);

    assertEq(jobRace.winnerOf(jobId), address(0));

    vm.prank(caller);
    jobRace.runJob(jobId);

    assertEq(jobRace.winnerOf(jobId), caller);
  }
}
