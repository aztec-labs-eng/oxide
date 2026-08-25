// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

struct DomainAuth {
  uint256 nonce;
  uint256 deadline;
  bytes signature;
}

interface IAccountRegistry {
  function domainOwner() external view returns (address);

  function registrationTerms() external view returns (address);

  function writeRegistration(
    bytes calldata registrationData,
    bytes calldata consentSig,
    DomainAuth calldata domainAuth
  ) external;
}
