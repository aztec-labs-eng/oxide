// SPDX-License-Identifier: Apache-2.0
pragma solidity ^0.8.27;

contract GasProbe {
    mapping(uint256 => uint256) public s;

    function seed(uint256 start, uint256 n) external {
        for (uint256 i; i < n; ++i) {
            s[start + i] = 1;
        }
    }

    function grow(uint256 start, uint256 n) external {
        for (uint256 i; i < n; ++i) {
            s[start + i] = 1;
        }
    }

    function reset(uint256 start, uint256 m) external {
        for (uint256 i; i < m; ++i) {
            uint256 k = start + i;
            uint256 v = s[k];
            s[k] = v + 1;
        }
    }

    function clear(uint256 start, uint256 m) external {
        for (uint256 i; i < m; ++i) {
            s[start + i] = 0;
        }
    }

    function pay(address to) external payable {
        payable(to).transfer(msg.value);
    }

    function noop() external {}
}

contract Blob {
    constructor(uint256 size) {
        assembly {
            return(0, size)
        }
    }
}
