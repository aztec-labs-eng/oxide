// SPDX-License-Identifier: Apache-2.0
pragma solidity ^0.8.27;

import {GasProbe} from "../src/GasProbe.sol";

contract ProbeTest {
    function test_grow() external {
        GasProbe p = new GasProbe();
        uint256 g0 = gasleft();
        p.grow(1000, 1);
        uint256 g1 = gasleft();
        p.grow(2000, 10);
        uint256 g2 = gasleft();
        emit Gas(g0 - g1, g1 - g2);
    }

    event Gas(uint256 one, uint256 ten);
}
