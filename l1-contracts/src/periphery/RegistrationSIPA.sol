// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

import {SIPABase} from "./SIPABase.sol";
import {AccountMetadataRegistry} from "./AccountMetadataRegistry.sol";
import {OxideAccount} from "./OxideAccount.sol";
import {INameRegistry, DomainAuth} from "./interfaces/INameRegistry.sol";
import {INamePortal} from "./interfaces/INamePortal.sol";
import {IOxideAccountFactory} from "./interfaces/IOxideAccountFactory.sol";
import {IRegistrationController, Registration, SignedTerms} from "./interfaces/IRegistrationController.sol";
import {SwapOnDepositLib} from "./SwapOnDepositLib.sol";
import {IForwardingTable} from "./interfaces/IForwardingTable.sol";
import {ERC4337Utils} from "@openzeppelin/contracts/account/utils/draft-ERC4337Utils.sol";
import {
  ERC7579Utils,
  Mode,
  ModeSelector,
  ModePayload
} from "@openzeppelin/contracts/account/utils/draft-ERC7579Utils.sol";
import {ERC7821} from "@openzeppelin/contracts/account/extensions/draft-ERC7821.sol";
import {IEntryPoint, PackedUserOperation} from "@openzeppelin/contracts/interfaces/draft-IERC4337.sol";
import {Execution} from "@openzeppelin/contracts/interfaces/draft-IERC7579.sol";
import {IERC1271} from "@openzeppelin/contracts/interfaces/IERC1271.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {Errors} from "@periphery/Errors.sol";
import {R1Install} from "./RegistrationSIPATypes.sol";

contract RegistrationSIPA is SIPABase {
  IEntryPoint public constant ENTRY_POINT = ERC4337Utils.ENTRYPOINT_V08;
  uint256 public constant R1_INSTALL_VERIFICATION_GAS = 155_000;
  uint256 public constant R1_INSTALL_CALL_GAS_BASE = 390_000;
  uint256 public constant R1_INSTALL_CALL_GAS_PER_WORD = 145_000;
  uint256 public constant R1_INSTALL_BATCH_CALL_GAS = 20_000;
  uint256 public constant R1_INSTALL_MAX_KEYS = 2;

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
    routing.token = SwapOnDepositLib.settle(token);
    bytes memory recordData;
    bytes32 namePortalRecipient;
    (recordData, routing.fee, routing.remainderRecipient, namePortalRecipient) =
      abi.decode(intentData, (bytes, uint256, bytes32, bytes32));
    _register(_buildRegistration(routing, recordData), recordData, namePortalRecipient, proofs);
  }

  function _buildRegistration(Routing memory routing, bytes memory recordData)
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
    registration.balanceAfterBeneficiaryFee = balance - beneficiaryFee;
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

    _installR1Keys(registration.owner, r1);
  }

  function _verifyConsent(bytes memory recordData, bytes memory consentSig, address bootstrap, address owner) internal {
    address account = ACCOUNT_FACTORY.deploy(bootstrap);
    require(account == owner, Errors.RegistrationSIPA__AccountMismatch(account, owner));
    bytes32 digest =
      keccak256(abi.encode(recordData, block.chainid, NAME_REGISTRY.accountMetadataRegistry(), address(this)));
    bytes4 result = IERC1271(owner).isValidSignature(digest, consentSig);
    require(result == IERC1271.isValidSignature.selector, Errors.RegistrationSIPA__InvalidConsent(owner));
  }

  function _installR1Keys(address owner, R1Install memory r1) internal {
    require(
      r1.keys.length <= R1_INSTALL_MAX_KEYS, Errors.RegistrationSIPA__TooManyR1Keys(r1.keys.length, R1_INSTALL_MAX_KEYS)
    );
    OxideAccount account = OxideAccount(payable(owner));
    if (account.authKeyCount() != 0) {
      return;
    }
    require(r1.keys.length != 0, Errors.RegistrationSIPA__R1KeyNotInstalled());
    PackedUserOperation[] memory ops = new PackedUserOperation[](1);
    ops[0] = _r1InstallUserOp(owner, r1);
    ENTRY_POINT.handleOps(ops, payable(owner));
    require(account.authKeyCount() == r1.keys.length, Errors.RegistrationSIPA__R1KeyNotInstalled());
  }

  function _r1InstallUserOp(address owner, R1Install memory r1) internal view returns (PackedUserOperation memory op) {
    op.sender = owner;
    op.nonce = ENTRY_POINT.getNonce(owner, 0);
    op.signature = r1.signature;
    uint256 callGas = R1_INSTALL_BATCH_CALL_GAS;
    Execution[] memory batch = new Execution[](r1.keys.length);
    for (uint256 i = 0; i < r1.keys.length; i++) {
      batch[i] = Execution(owner, 0, abi.encodeCall(OxideAccount.addAuthKey, (r1.keys[i].key, r1.keys[i].metadata)));
      callGas += _r1InstallCallGas(r1.keys[i].metadata.length);
    }
    Mode mode = ERC7579Utils.encodeMode(
      ERC7579Utils.CALLTYPE_BATCH, ERC7579Utils.EXECTYPE_DEFAULT, ModeSelector.wrap(0x00000000), ModePayload.wrap(0x00)
    );
    op.callData = abi.encodeCall(ERC7821.execute, (Mode.unwrap(mode), abi.encode(batch)));
    op.accountGasLimits = bytes32((R1_INSTALL_VERIFICATION_GAS << 128) | callGas);
  }

  function _r1InstallCallGas(uint256 metadataLength) internal pure returns (uint256) {
    uint256 words = (metadataLength + 31) / 32;
    if (metadataLength >= 32) {
      words += 1;
    }
    return R1_INSTALL_CALL_GAS_BASE + R1_INSTALL_CALL_GAS_PER_WORD * words;
  }
}
