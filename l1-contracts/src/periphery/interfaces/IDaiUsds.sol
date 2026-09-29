// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Aztec Labs.
pragma solidity >=0.8.27;

interface IDaiUsds {
  function usdsToDai(address _usr, uint256 _wad) external;
}
