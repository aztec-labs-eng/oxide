// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {IForwardingTable} from "./interfaces/IForwardingTable.sol";
import {ISIPAFactory} from "./interfaces/ISIPAFactory.sol";
import {SIPABase} from "./SIPABase.sol";
import {DomainAuth} from "./interfaces/INameRegistry.sol";
import {SignedTerms, R1Install} from "./interfaces/IRegistrationController.sol";
import {Errors} from "@periphery/Errors.sol";

contract RegistrationRouter {
  using SafeERC20 for IERC20;

  struct RegisterParams {
    ISIPAFactory sipaFactory;
    bytes32 recoveryCommitment;
    IForwardingTable forwardingTable;
    bool resweepable;
    address token;
    uint256 amount;
    bytes registrationData;
    bytes consentSig;
    address bootstrap;
    DomainAuth domainAuth;
    SignedTerms signedTerms;
    R1Install r1Install;
  }

  function register(RegisterParams calldata p) external returns (address sipa) {
    require(p.amount > 0, Errors.RegistrationRouter__ZeroAmount());

    sipa = p.sipaFactory
      .deploySIPA(
        keccak256(p.registrationData),
        p.recoveryCommitment,
        p.forwardingTable.ROLLUP_VERSION(),
        p.resweepable,
        p.forwardingTable
      );

    IERC20(p.token).safeTransferFrom(msg.sender, sipa, p.amount);
    SIPABase(sipa)
      .sweep(
        p.token,
        msg.sender,
        p.registrationData,
        abi.encode(p.consentSig, p.bootstrap, p.domainAuth, p.signedTerms, p.r1Install)
      );
  }
}
