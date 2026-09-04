// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

/// @notice What a SIPA sweep does beyond bridging, as the sweep's own implementation declares it. The deposit
///         subsidy prices a sweep against this, because the intents cost very different amounts of L1 gas: a
///         registration also claims a name, writes a metadata record, notifies the name portal and deploys a 4337
///         account.
///
///         Declared rather than derived: `Pool` already authenticates its caller as a factory-deployed clone of a
///         blessed implementation, and a clone runs that implementation's code, so what the caller declares is fixed
///         by the code the resolution module blessed. Deriving it instead would mean a second CREATE2 re-derivation
///         on the sweep's hot path for a value the caller cannot forge either way.
enum SIPAIntent {
  Deposit,
  Registration
}
