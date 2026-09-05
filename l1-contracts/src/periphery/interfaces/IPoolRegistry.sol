// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

import {SIPAFactory} from "../SIPAFactory.sol";

/// @notice The deployment plumbing other periphery reads off the Pool it is bound to: the registry whose pointers a
///         registration follows, and the factory that admits a sweep.
/// TODO(benesjan): Purge this nightmare by just using the Pool type.
interface IPoolRegistry {
  function NAME_REGISTRY() external view returns (address);

  function SIPA_FACTORY() external view returns (SIPAFactory);
}
