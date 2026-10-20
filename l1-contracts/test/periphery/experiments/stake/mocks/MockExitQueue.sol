// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

import {IERC20} from "@oz/token/ERC20/IERC20.sol";
import {IERC4626} from "@oz/interfaces/IERC4626.sol";

contract MockExitQueue {
  struct Request {
    address receiver;
    uint256 shares;
  }

  IERC4626 public immutable VAULT;
  Request[] public requests;
  uint256 public head;

  constructor(IERC4626 _vault) {
    VAULT = _vault;
  }

  function request(uint256 _shares, address _receiver) external returns (uint256 id) {
    IERC20(address(VAULT)).transferFrom(msg.sender, address(this), _shares);
    id = requests.length;
    requests.push(Request({receiver: _receiver, shares: _shares}));
  }

  function fulfill(uint256 _maxCount) external returns (uint256 count) {
    while (head < requests.length && count < _maxCount) {
      Request memory r = requests[head];
      VAULT.redeem(r.shares, r.receiver, address(this));
      head++;
      count++;
    }
  }
}
