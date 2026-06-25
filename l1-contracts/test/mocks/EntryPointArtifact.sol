// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

// Pulls the canonical ERC-4337 EntryPoint v0.8 into the build so its ABI + bytecode are emitted for
// e2e tests, which deploy it on anvil to exercise the full UserOp path. Not used by production code.
import {EntryPoint} from "@account-abstraction/contracts/core/EntryPoint.sol";
