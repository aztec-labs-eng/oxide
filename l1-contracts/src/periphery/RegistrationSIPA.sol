// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

import {SIPABase} from "./SIPABase.sol";
import {AccountMetadataRegistry} from "./AccountMetadataRegistry.sol";
import {OxideAccount} from "./OxideAccount.sol";
import {INameRegistry, DomainAuth} from "./interfaces/INameRegistry.sol";
import {INamePortal} from "./interfaces/INamePortal.sol";
import {IOxideAccountFactory} from "./interfaces/IOxideAccountFactory.sol";
import {IRegistrationController, Registration, SignedTerms} from "./interfaces/IRegistrationController.sol";
import {ThreePoolLib} from "./ThreePoolLib.sol";
import {IForwardingTable} from "./interfaces/IForwardingTable.sol";
import {ERC4337Utils} from "@openzeppelin/contracts/account/utils/draft-ERC4337Utils.sol";
import {IEntryPoint, PackedUserOperation} from "@openzeppelin/contracts/interfaces/draft-IERC4337.sol";
import {IERC1271} from "@openzeppelin/contracts/interfaces/IERC1271.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {Errors} from "@periphery/Errors.sol";

struct R1Install {
  bytes32 qx;
  bytes32 qy;
  bytes metadata;
  bytes signature;
}

contract RegistrationSIPA is SIPABase {
  IEntryPoint public constant ENTRY_POINT = ERC4337Utils.ENTRYPOINT_V08;
  uint256 public constant R1_INSTALL_VERIFICATION_GAS = 155_000;
  uint256 public constant R1_INSTALL_CALL_GAS_BASE = 390_000;
  uint256 public constant R1_INSTALL_CALL_GAS_PER_WORD = 145_000;

  IOxideAccountFactory public immutable ACCOUNT_FACTORY;
  INameRegistry public immutable NAME_REGISTRY;
  INamePortal public immutable NAME_PORTAL;

  constructor(
    IOxideAccountFactory accountFactory,
    INameRegistry nameRegistry,
    INamePortal namePortal,
    IForwardingTable table
  ) SIPABase(table) {
    require(address(accountFactory) != address(0), Errors.RegistrationSIPA__ZeroAccountFactory());
    require(address(nameRegistry) != address(0), Errors.RegistrationSIPA__ZeroNameRegistry());
    require(address(namePortal) != address(0), Errors.RegistrationSIPA__ZeroNamePortal());
    ACCOUNT_FACTORY = accountFactory;
    NAME_REGISTRY = nameRegistry;
    NAME_PORTAL = namePortal;
  }

  function _execute(address token, bytes calldata intentData, bytes calldata proofs)
    internal
    override
    returns (Routing memory routing)
  {
    routing.token = ThreePoolLib.swapToDai(token);
    bytes memory recordData;
    bytes32 namePortalRecipient;
    (recordData, routing.fee, routing.remainderRecipient, namePortalRecipient) =
      abi.decode(intentData, (bytes, uint256, bytes32, bytes32));
    _register(_registration(routing, recordData), recordData, namePortalRecipient, proofs);
  }

  function _registration(Routing memory routing, bytes memory recordData)
    internal
    view
    returns (Registration memory registration)
  {
    (registration.owner, registration.nameHash, registration.record) =
      abi.decode(recordData, (address, bytes32, AccountMetadataRegistry.UserRecord));
    (,, uint128 beneficiaryFee, uint128 sweepTip) = FORWARDING_TABLE.rowFor(routing.token, SIPA_FACTORY);
    uint256 balance = IERC20(routing.token).balanceOf(address(this));
    require(balance >= beneficiaryFee, Errors.RegistrationSIPA__BalanceBelowBeneficiaryFee(balance, beneficiaryFee));
    registration.token = routing.token;
    registration.balance = balance - beneficiaryFee;
    registration.fee = routing.fee;
    registration.sweepTip = sweepTip;
  }

  function _register(
    Registration memory registration,
    bytes memory recordData,
    bytes32 namePortalRecipient,
    bytes calldata proofs
  ) internal {
    (
      bytes memory consentSig,
      address bootstrap,
      DomainAuth memory domainAuth,
      SignedTerms memory terms,
      R1Install memory r1
    ) = abi.decode(proofs, (bytes, address, DomainAuth, SignedTerms, R1Install));

    _verifyConsent(recordData, consentSig, bootstrap, registration.owner);

    IRegistrationController(NAME_REGISTRY.registrationController()).register(registration, domainAuth, terms);

    if (namePortalRecipient != bytes32(0)) {
      NAME_PORTAL.notify(registration.owner, namePortalRecipient, registration.record.rollupVersion);
    }

    _installR1Key(registration.owner, r1);
  }

  function _verifyConsent(bytes memory recordData, bytes memory consentSig, address bootstrap, address owner) internal {
    address account = ACCOUNT_FACTORY.deploy(bootstrap);
    require(account == owner, Errors.RegistrationSIPA__AccountMismatch(account, owner));
    bytes32 digest =
      keccak256(abi.encode(recordData, block.chainid, NAME_REGISTRY.accountMetadataRegistry(), address(this)));
    bytes4 result = IERC1271(owner).isValidSignature(digest, consentSig);
    require(result == IERC1271.isValidSignature.selector, Errors.RegistrationSIPA__InvalidConsent(owner));
  }

  function _installR1Key(address owner, R1Install memory r1) internal {
    OxideAccount account = OxideAccount(payable(owner));
    if (account.authKeyCount() != 0) {
      return;
    }
    PackedUserOperation[] memory ops = new PackedUserOperation[](1);
    ops[0] = _r1InstallUserOp(owner, r1);
    ENTRY_POINT.handleOps(ops, payable(owner));
    require(account.authKeyCount() != 0, Errors.RegistrationSIPA__R1KeyNotInstalled());
  }

  function _r1InstallUserOp(address owner, R1Install memory r1) internal view returns (PackedUserOperation memory op) {
    op.sender = owner;
    op.nonce = ENTRY_POINT.getNonce(owner, 0);
    op.callData = abi.encodeCall(OxideAccount.addAuthKey, (OxideAccount.R1Key({qx: r1.qx, qy: r1.qy}), r1.metadata));
    op.accountGasLimits = bytes32((R1_INSTALL_VERIFICATION_GAS << 128) | _r1InstallCallGas(r1.metadata.length));
    op.signature = r1.signature;
  }

  function _r1InstallCallGas(uint256 metadataLength) internal pure returns (uint256) {
    uint256 words = (metadataLength + 31) / 32;
    if (metadataLength >= 32) {
      words += 1;
    }
    return R1_INSTALL_CALL_GAS_BASE + R1_INSTALL_CALL_GAS_PER_WORD * words;
  }
}
