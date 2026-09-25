// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

import {Test} from "forge-std/Test.sol";
import {OxideConstants} from "@generated/OxideConstants.gen.sol";
import {Errors} from "@core/lib/Errors.sol";
import {CapsHarness} from "@test/core/Caps.t.sol";

contract CapsRefillTest is Test {
  string internal constant VECTORS = "test/fixtures/caps_refill_vectors.json";
  uint256 internal constant NO_WAIT_SUFFICES = 1000 * 365 days;

  function test_refillVectors() public {
    string memory json = vm.readFile(VECTORS);
    uint256 count;
    while (vm.keyExistsJson(json, _case(count))) {
      _check(json, _case(count));
      count++;
    }
    assertGt(count, 0);
  }

  function _case(uint256 _index) internal pure returns (string memory) {
    return string.concat(".cases[", vm.toString(_index), "]");
  }

  function _check(string memory _json, string memory _key) internal {
    string memory name = vm.parseJsonString(_json, string.concat(_key, ".name"));
    uint256 amount = vm.parseJsonUint(_json, string.concat(_key, ".amount"));
    CapsHarness caps = new CapsHarness(
      vm.parseJsonUint(_json, string.concat(_key, ".rate")),
      vm.parseJsonUint(_json, string.concat(_key, ".globalLimit"))
    );
    uint256 available = vm.parseJsonUint(_json, string.concat(_key, ".available"));
    _markDownTo(caps, available);
    assertEq(caps.getCurrentAvailable(), available, name);

    uint256 start = block.timestamp;
    if (!vm.keyExistsJson(_json, string.concat(_key, ".seconds"))) {
      vm.warp(start + NO_WAIT_SUFFICES);
      _assertRefused(caps, amount, name);
      return;
    }
    uint256 wait = vm.parseJsonUint(_json, string.concat(_key, ".seconds"));
    if (wait > 0) {
      vm.warp(start + wait - 1);
      _assertRefused(caps, amount, name);
    }
    vm.warp(start + wait);
    _assertAccepted(caps, amount, name);
  }

  function _markDownTo(CapsHarness _caps, uint256 _available) internal {
    uint256 used = _caps.GLOBAL_LIMIT() - _available;
    while (used > 0) {
      uint256 chunk = used < OxideConstants.TX_AMOUNT_CAP ? used : OxideConstants.TX_AMOUNT_CAP;
      _caps.markUsage(chunk);
      used -= chunk;
    }
  }

  function _assertRefused(CapsHarness _caps, uint256 _amount, string memory _name) internal {
    assertLt(_caps.getCurrentAvailable(), _amount, _name);
    if (_amount <= OxideConstants.TX_AMOUNT_CAP) {
      vm.expectRevert(Errors.Caps__GlobalLimitSurpassed.selector);
      _caps.markUsage(_amount);
    }
  }

  function _assertAccepted(CapsHarness _caps, uint256 _amount, string memory _name) internal {
    assertGe(_caps.getCurrentAvailable(), _amount, _name);
    if (_amount <= OxideConstants.TX_AMOUNT_CAP) {
      _caps.markUsage(_amount);
    }
  }
}
