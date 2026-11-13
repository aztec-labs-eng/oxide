// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

import {console2} from "forge-std/console2.sol";

import {RegistrationTestBase} from "./RegistrationTestBase.sol";
import {DomainAuth} from "@periphery/interfaces/INameRegistry.sol";
import {SignedTerms, R1Install, BackupR1Key} from "@periphery/interfaces/IRegistrationController.sol";
import {SIPABase} from "@periphery/SIPABase.sol";
import {OxideAccount} from "@periphery/OxideAccount.sol";
import {Errors} from "@periphery/Errors.sol";
import {IEntryPoint} from "@account-abstraction/contracts/interfaces/IEntryPoint.sol";
import {PackedUserOperation} from "@account-abstraction/contracts/interfaces/PackedUserOperation.sol";
import {ERC7821} from "@openzeppelin/contracts/account/extensions/draft-ERC7821.sol";
import {Execution} from "@openzeppelin/contracts/interfaces/draft-IERC7579.sol";
import {
  ERC7579Utils,
  Mode,
  ModeSelector,
  ModePayload
} from "@openzeppelin/contracts/account/utils/draft-ERC7579Utils.sol";

contract RegisterBackupsTest is RegistrationTestBase {
  uint256 internal constant DEPOSIT = 100 ether;
  uint256 internal constant GENEROUS_GAS = 5_000_000;
  uint256 internal constant ONES = type(uint256).max / 0xff;

  function _backupKey(uint256 i, bytes memory metadata) internal pure returns (BackupR1Key memory b) {
    OxideAccount.R1Key memory key = _r1KeyOf(uint256(keccak256(abi.encode("backup", i))) % P256_N);
    b = BackupR1Key({qx: key.qx, qy: key.qy, metadata: metadata});
  }

  function _backups(uint256 n, bytes memory metadata) internal pure returns (BackupR1Key[] memory bs) {
    bs = new BackupR1Key[](n);
    for (uint256 i = 0; i < n; i++) {
      bs[i] = _backupKey(i, metadata);
    }
  }

  function _batchCallData(OxideAccount.R1Key memory key, bytes memory metadata, BackupR1Key[] memory backups)
    internal
    view
    returns (bytes memory)
  {
    return _batchCallDataFor(defaultOwner, key, metadata, backups);
  }

  function _batchCallDataFor(
    address owner,
    OxideAccount.R1Key memory key,
    bytes memory metadata,
    BackupR1Key[] memory backups
  ) internal pure returns (bytes memory) {
    Execution[] memory batch = new Execution[](backups.length + 1);
    batch[0] = Execution(owner, 0, abi.encodeCall(OxideAccount.addAuthKey, (key, metadata)));
    for (uint256 i = 0; i < backups.length; i++) {
      batch[i + 1] = Execution(
        owner,
        0,
        abi.encodeCall(
          OxideAccount.addAuthKey, (OxideAccount.R1Key({qx: backups[i].qx, qy: backups[i].qy}), backups[i].metadata)
        )
      );
    }
    Mode mode = ERC7579Utils.encodeMode(
      ERC7579Utils.CALLTYPE_BATCH, ERC7579Utils.EXECTYPE_DEFAULT, ModeSelector.wrap(0x00000000), ModePayload.wrap(0x00)
    );
    return abi.encodeCall(ERC7821.execute, (Mode.unwrap(mode), abi.encode(batch)));
  }

  function _batchCallGas(bytes memory metadata, BackupR1Key[] memory backups) internal view returns (uint256 gas) {
    gas = _r1InstallCallGas(metadata.length) + registrationController.R1_INSTALL_BATCH_CALL_GAS();
    for (uint256 i = 0; i < backups.length; i++) {
      gas += _r1InstallCallGas(backups[i].metadata.length);
    }
  }

  function _signedInstall(bytes memory callData, uint256 callGas) internal view returns (bytes memory) {
    PackedUserOperation memory op;
    op.sender = defaultOwner;
    op.nonce = entryPoint.getNonce(defaultOwner, 0);
    op.callData = callData;
    op.accountGasLimits = bytes32((registrationController.R1_INSTALL_VERIFICATION_GAS() << 128) | callGas);
    (uint8 v, bytes32 r, bytes32 s) = vm.sign(bootstrapKey, entryPoint.getUserOpHash(op));
    return abi.encodePacked(r, s, v);
  }

  function _installWithBackups(bytes memory metadata, BackupR1Key[] memory backups)
    internal
    view
    returns (R1Install memory r1)
  {
    r1.qx = r1Key.qx;
    r1.qy = r1Key.qy;
    r1.metadata = metadata;
    r1.signature = _signedInstall(_batchCallData(r1Key, metadata, backups), _batchCallGas(metadata, backups));
  }

  function _fundedRegistration(R1Install memory r1, BackupR1Key[] memory backups)
    internal
    returns (SIPABase sipa, bytes memory registrationData, bytes memory proofs)
  {
    registrationData = _registrationData(NAME_HASH, defaultOwner);
    sipa = _deployAndFund(registrationData, DEPOSIT);
    bytes memory consent = _consentSig(bootstrapKey, registrationData);
    DomainAuth memory auth = _domainAuth(NAME_HASH, defaultOwner, nextNonce++, block.timestamp + 1 days);
    proofs = abi.encode(consent, bootstrap, auth, _noTerms(), r1, backups);
  }

  function _sweepWithBackups(R1Install memory r1, BackupR1Key[] memory backups) internal {
    (SIPABase sipa, bytes memory registrationData, bytes memory proofs) = _fundedRegistration(r1, backups);
    sipa.sweep(address(underlying), relayer, registrationData, proofs);
  }

  function _assertKey(OxideAccount.AuthKeyEntry memory entry, BackupR1Key memory expected) internal pure {
    assertEq(entry.key.qx, expected.qx);
    assertEq(entry.key.qy, expected.qy);
    assertEq(entry.metadata, expected.metadata);
  }

  function test_batchCallDataMatchesTheTypeScriptGoldenValue() external pure {
    BackupR1Key[] memory backups = new BackupR1Key[](1);
    backups[0] =
      BackupR1Key({qx: bytes32(uint256(0x33) * ONES), qy: bytes32(uint256(0x44) * ONES), metadata: hex"0102"});
    OxideAccount.R1Key memory key =
      OxideAccount.R1Key({qx: bytes32(uint256(0x11) * ONES), qy: bytes32(uint256(0x22) * ONES)});
    assertEq(
      keccak256(_batchCallDataFor(address(1), key, "", backups)),
      0x909dcc1bc05a41d954ef03d28d13fefbf78f9350338c8daf11d1fd02ecc08e29
    );
  }

  function test_proofsWithoutBackupsInstallTheSignUpKeyAloneAsBefore() external {
    bytes memory registrationData = _registrationData(NAME_HASH, defaultOwner);
    SIPABase sipa = _deployAndFund(registrationData, DEPOSIT);
    bytes memory consent = _consentSig(bootstrapKey, registrationData);
    DomainAuth memory auth = _domainAuth(NAME_HASH, defaultOwner, nextNonce++, block.timestamp + 1 days);
    _sweepRegistration(sipa, registrationData, consent, auth, _noTerms());

    OxideAccount.AuthKeyEntry[] memory keys = OxideAccount(payable(defaultOwner)).getAuthKeys();
    assertEq(keys.length, 1);
    assertEq(keys[0].key.qx, r1Key.qx);
    assertEq(nameRegistry.ownerOf(NAME_HASH), defaultOwner);
  }

  function test_oneBackupInstallsAtIndexOneBesideTheSignUpKey() external {
    BackupR1Key[] memory backups = _backups(1, hex"0102");
    _sweepWithBackups(_installWithBackups(hex"aa", backups), backups);

    OxideAccount.AuthKeyEntry[] memory keys = OxideAccount(payable(defaultOwner)).getAuthKeys();
    assertEq(keys.length, 2);
    assertEq(keys[0].key.qx, r1Key.qx, "the sign-up key keeps index 0");
    assertEq(keys[0].metadata, hex"aa");
    _assertKey(keys[1], backups[0]);
    assertEq(nameRegistry.ownerOf(NAME_HASH), defaultOwner);
    assertEq(entryPoint.getNonce(defaultOwner, 0), 1);
    assertEq(defaultOwner.balance, 0);
  }

  function test_aSecondBackupReverts() external {
    uint256 max = registrationController.MAX_BACKUP_KEYS();
    BackupR1Key[] memory backups = _backups(max + 1, "");
    (SIPABase sipa, bytes memory registrationData, bytes memory proofs) =
      _fundedRegistration(_installWithBackups("", backups), backups);
    vm.expectRevert(abi.encodeWithSelector(Errors.RegistrationController__TooManyBackupKeys.selector, max + 1, max));
    sipa.sweep(address(underlying), relayer, registrationData, proofs);
  }

  function test_aBackupTheBootstrapDidNotSignReverts() external {
    BackupR1Key[] memory signed = _backups(1, "");
    BackupR1Key[] memory swapped = new BackupR1Key[](1);
    swapped[0] = _backupKey(99, "");
    (SIPABase sipa, bytes memory registrationData, bytes memory proofs) =
      _fundedRegistration(_installWithBackups("", signed), swapped);
    vm.expectPartialRevert(IEntryPoint.FailedOp.selector);
    sipa.sweep(address(underlying), relayer, registrationData, proofs);
  }

  function test_aBackupAppendedToAnInstallSignedWithoutBackupsReverts() external {
    (SIPABase sipa, bytes memory registrationData, bytes memory proofs) =
      _fundedRegistration(defaultR1Install, _backups(1, ""));
    vm.expectPartialRevert(IEntryPoint.FailedOp.selector);
    sipa.sweep(address(underlying), relayer, registrationData, proofs);
  }

  function test_batchCallGasCoversTheInstall() external {
    accountFactory.deploy(bootstrap);
    bytes[3] memory metadatas = [bytes(""), new bytes(64), new bytes(256)];
    uint256 max = registrationController.MAX_BACKUP_KEYS();
    for (uint256 m = 0; m < metadatas.length; m++) {
      BackupR1Key[] memory backups = _backups(max, metadatas[m]);
      uint256 measured = _minBatchCallGas(metadatas[m], backups);
      uint256 allotted = _batchCallGas(metadatas[m], backups);
      console2.log("backups", max, "metadata bytes", metadatas[m].length);
      console2.log("  batch call gas measured", measured, "allotted", allotted);
      assertGe(allotted, measured, "the batch call gas sits under the install: it runs out of gas");
    }
  }

  function _minBatchCallGas(bytes memory metadata, BackupR1Key[] memory backups) internal returns (uint256 lo) {
    uint256 hi = GENEROUS_GAS;
    require(_batchInstalls(hi, metadata, backups), "generous gas must install");
    while (lo < hi) {
      uint256 mid = (lo + hi) / 2;
      if (_batchInstalls(mid, metadata, backups)) {
        hi = mid;
      } else {
        lo = mid + 1;
      }
    }
  }

  function _batchInstalls(uint256 callGas, bytes memory metadata, BackupR1Key[] memory backups)
    internal
    returns (bool ok)
  {
    uint256 snapshot = vm.snapshotState();
    PackedUserOperation[] memory ops = new PackedUserOperation[](1);
    ops[0].sender = defaultOwner;
    ops[0].nonce = entryPoint.getNonce(defaultOwner, 0);
    ops[0].callData = _batchCallData(r1Key, metadata, backups);
    ops[0].accountGasLimits = bytes32((GENEROUS_GAS << 128) | callGas);
    (uint8 v, bytes32 r, bytes32 s) = vm.sign(bootstrapKey, entryPoint.getUserOpHash(ops[0]));
    ops[0].signature = abi.encodePacked(r, s, v);
    try entryPoint.handleOps(ops, payable(defaultOwner)) {
      ok = OxideAccount(payable(defaultOwner)).authKeyCount() == backups.length + 1;
    } catch {
      ok = false;
    }
    vm.revertToState(snapshot);
  }
}
