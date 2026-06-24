// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

import {Test} from "forge-std/Test.sol";

import {WebAuthn} from "@openzeppelin/contracts/utils/cryptography/WebAuthn.sol";
import {Base64} from "@openzeppelin/contracts/utils/Base64.sol";
import {Account as OZAccount} from "@openzeppelin/contracts/account/Account.sol";
import {ERC4337Utils} from "@openzeppelin/contracts/account/utils/draft-ERC4337Utils.sol";
import {PackedUserOperation} from "@openzeppelin/contracts/interfaces/draft-IERC4337.sol";
import {MessageHashUtils} from "@openzeppelin/contracts/utils/cryptography/MessageHashUtils.sol";

import {OxideAccount} from "@periphery/OxideAccount.sol";
import {OxideAccountFactory} from "@periphery/OxideAccountFactory.sol";

contract OxideAccountTest is Test {
  // secp256r1 group order; OZ's P256.verify rejects malleable (high) `s` values.
  uint256 internal constant P256_N = 0xffffffff00000000ffffffffffffffffbce6faada7179e84f3b9cac2fc632551;

  bytes32 internal constant UPGRADE_TYPEHASH =
    keccak256("OxideAccountUpgrade(uint256 chainId,address account,bytes32 qx,bytes32 qy,bytes metadata)");
  bytes32 internal constant DEPLOY_TYPEHASH =
    keccak256("OxideAccountDeploy(uint256 chainId,address factory,address bootstrap)");

  address internal constant ENTRY_POINT = 0x4337084D9E255Ff0702461CF8895CE9E3b5Ff108;

  OxideAccountFactory internal factory;

  address internal bootstrap;
  uint256 internal bootstrapKey;

  // P-256 keypairs used as r1 auth keys.
  uint256 internal p256Key1;
  uint256 internal p256Key2;
  OxideAccount.R1Key internal r1Key1;
  OxideAccount.R1Key internal r1Key2;

  function setUp() public {
    vm.warp(1_770_000_000);
    factory = new OxideAccountFactory();
    (bootstrap, bootstrapKey) = makeAddrAndKey("bootstrap");

    p256Key1 = uint256(keccak256("p256-key-1")) % P256_N;
    p256Key2 = uint256(keccak256("p256-key-2")) % P256_N;
    r1Key1 = _r1Key(p256Key1);
    r1Key2 = _r1Key(p256Key2);
  }

  // ---------------------------------------------------------------------------
  // Signing helpers
  // ---------------------------------------------------------------------------

  function _r1Key(uint256 privateKey) internal pure returns (OxideAccount.R1Key memory key) {
    (uint256 x, uint256 y) = vm.publicKeyP256(privateKey);
    key.qx = bytes32(x);
    key.qy = bytes32(y);
  }

  /// @dev Builds a minimal valid WebAuthn assertion over `challenge`, then prefixes it with
  ///      `keyIndex` to form the account's UserOp signature encoding.
  function _r1Signature(uint256 keyIndex, uint256 privateKey, bytes32 challenge) internal pure returns (bytes memory) {
    WebAuthn.WebAuthnAuth memory auth;
    auth.clientDataJSON =
      string.concat('{"type":"webauthn.get","challenge":"', Base64.encodeURL(abi.encodePacked(challenge)), '"}');
    auth.typeIndex = 1;
    auth.challengeIndex = 23;
    auth.authenticatorData = abi.encodePacked(keccak256("rpIdHash"), bytes1(0x01), bytes4(0));

    bytes32 messageHash = sha256(abi.encodePacked(auth.authenticatorData, sha256(bytes(auth.clientDataJSON))));
    (bytes32 r, bytes32 s) = vm.signP256(privateKey, messageHash);
    if (uint256(s) > P256_N / 2) {
      s = bytes32(P256_N - uint256(s));
    }
    auth.r = r;
    auth.s = s;

    // `tryDecodeAuth` reads the struct tuple directly, so encode the fields flat (no struct-wrapping
    // offset word) and prefix the key index.
    bytes memory encodedAuth =
      abi.encode(auth.r, auth.s, auth.challengeIndex, auth.typeIndex, auth.authenticatorData, auth.clientDataJSON);
    return abi.encodePacked(bytes32(keyIndex), encodedAuth);
  }

  function _deploySig(address bootstrap_) internal view returns (bytes memory) {
    bytes32 digest = keccak256(abi.encode(DEPLOY_TYPEHASH, block.chainid, address(factory), bootstrap_));
    (uint8 v, bytes32 r, bytes32 s) = vm.sign(bootstrapKey, MessageHashUtils.toEthSignedMessageHash(digest));
    return abi.encodePacked(r, s, v);
  }

  function _upgradeSig(address account, OxideAccount.R1Key memory key, bytes memory metadata)
    internal
    view
    returns (bytes memory)
  {
    bytes32 digest =
      keccak256(abi.encode(UPGRADE_TYPEHASH, block.chainid, account, key.qx, key.qy, keccak256(metadata)));
    (uint8 v, bytes32 r, bytes32 s) = vm.sign(bootstrapKey, MessageHashUtils.toEthSignedMessageHash(digest));
    return abi.encodePacked(r, s, v);
  }

  function _deploy() internal returns (OxideAccount) {
    return OxideAccount(payable(factory.deploy(bootstrap, _deploySig(bootstrap))));
  }

  function _deployAndUpgrade() internal returns (OxideAccount account) {
    account = _deploy();
    account.upgradeToR1(r1Key1, "passkey:alice", _upgradeSig(address(account), r1Key1, "passkey:alice"));
  }

  // ---------------------------------------------------------------------------
  // Factory
  // ---------------------------------------------------------------------------

  function test_deploy_matchesPredictionAndSetsBootstrapOwner() public {
    address predicted = factory.predictAccountAddress(bootstrap);

    vm.expectEmit(address(factory));
    emit OxideAccountFactory.AccountDeployed(bootstrap, predicted);
    OxideAccount account = _deploy();

    assertEq(address(account), predicted);
    assertEq(account.bootstrapOwner(), bootstrap);
    assertFalse(account.upgraded());
  }

  function test_deploy_revertsOnInvalidSignature() public {
    (, uint256 wrongKey) = makeAddrAndKey("wrong");
    bytes32 digest = keccak256(abi.encode(DEPLOY_TYPEHASH, block.chainid, address(factory), bootstrap));
    (uint8 v, bytes32 r, bytes32 s) = vm.sign(wrongKey, MessageHashUtils.toEthSignedMessageHash(digest));

    vm.expectRevert(OxideAccountFactory.InvalidDeploySignature.selector);
    factory.deploy(bootstrap, abi.encodePacked(r, s, v));
  }

  function test_deploy_revertsOnRedeploy() public {
    _deploy();
    vm.expectRevert(); // CREATE2 collision
    factory.deploy(bootstrap, _deploySig(bootstrap));
  }

  // ---------------------------------------------------------------------------
  // upgradeToR1 (one-way handover)
  // ---------------------------------------------------------------------------

  function test_upgrade_installsKeyAndFlips() public {
    OxideAccount account = _deploy();

    vm.expectEmit(address(account));
    emit OxideAccount.Upgraded();
    vm.expectEmit(address(account));
    emit OxideAccount.AuthKeyAdded(r1Key1);
    account.upgradeToR1(r1Key1, "passkey:alice", _upgradeSig(address(account), r1Key1, "passkey:alice"));

    assertTrue(account.upgraded());
    assertEq(account.getAuthKeys().length, 1);
  }

  function test_upgrade_revertsOnInvalidSignature() public {
    OxideAccount account = _deploy();
    (, uint256 wrongKey) = makeAddrAndKey("wrong");
    bytes32 digest =
      keccak256(abi.encode(UPGRADE_TYPEHASH, block.chainid, address(account), r1Key1.qx, r1Key1.qy, keccak256("")));
    (uint8 v, bytes32 r, bytes32 s) = vm.sign(wrongKey, MessageHashUtils.toEthSignedMessageHash(digest));

    vm.expectRevert(OxideAccount.InvalidUpgradeSignature.selector);
    account.upgradeToR1(r1Key1, "", abi.encodePacked(r, s, v));
  }

  function test_upgrade_revertsOnSecondUpgrade() public {
    OxideAccount account = _deployAndUpgrade();
    vm.expectRevert(OxideAccount.AlreadyUpgraded.selector);
    account.upgradeToR1(r1Key2, "", _upgradeSig(address(account), r1Key2, ""));
  }

  function test_upgrade_revertsOnInvalidR1Key() public {
    OxideAccount account = _deploy();
    OxideAccount.R1Key memory badKey = OxideAccount.R1Key({qx: bytes32(uint256(1)), qy: bytes32(uint256(1))});
    vm.expectRevert(OxideAccount.InvalidR1Key.selector);
    account.upgradeToR1(badKey, "", _upgradeSig(address(account), badKey, ""));
  }

  // The upgrade signature is bound to the account address, so it cannot be replayed elsewhere.
  function test_upgrade_signatureBoundToAccount() public {
    OxideAccount account = _deploy();
    // Signature computed for a different account address.
    bytes memory wrongSig = _upgradeSig(makeAddr("otherAccount"), r1Key1, "");
    vm.expectRevert(OxideAccount.InvalidUpgradeSignature.selector);
    account.upgradeToR1(r1Key1, "", wrongSig);
  }

  // The signature is bound to the metadata, so a relayer cannot front-run with substituted metadata.
  function test_upgrade_signatureBoundToMetadata() public {
    OxideAccount account = _deploy();
    bytes memory sig = _upgradeSig(address(account), r1Key1, "passkey:alice");
    vm.expectRevert(OxideAccount.InvalidUpgradeSignature.selector);
    account.upgradeToR1(r1Key1, "passkey:attacker", sig);
  }

  // ---------------------------------------------------------------------------
  // validateUserOp (r1, EntryPoint-gated)
  // ---------------------------------------------------------------------------

  function _validateAs(OxideAccount account, bytes memory signature, bytes32 userOpHash) internal returns (uint256) {
    PackedUserOperation memory op;
    op.sender = address(account);
    op.signature = signature;
    vm.prank(ENTRY_POINT);
    return account.validateUserOp(op, userOpHash, 0);
  }

  function test_validateUserOp_succeedsWithHeldKey() public {
    OxideAccount account = _deployAndUpgrade();
    bytes32 userOpHash = keccak256("op");
    uint256 result = _validateAs(account, _r1Signature(0, p256Key1, userOpHash), userOpHash);
    assertEq(result, ERC4337Utils.SIG_VALIDATION_SUCCESS);
  }

  function test_validateUserOp_failsWithWrongKey() public {
    OxideAccount account = _deployAndUpgrade();
    bytes32 userOpHash = keccak256("op");
    // Key 2 is not held; signing with it over index 0 must fail (no revert).
    uint256 result = _validateAs(account, _r1Signature(0, p256Key2, userOpHash), userOpHash);
    assertEq(result, ERC4337Utils.SIG_VALIDATION_FAILED);
  }

  function test_validateUserOp_failsOnOutOfBoundsKeyIndex() public {
    OxideAccount account = _deployAndUpgrade();
    bytes32 userOpHash = keccak256("op");
    uint256 result = _validateAs(account, _r1Signature(5, p256Key1, userOpHash), userOpHash);
    assertEq(result, ERC4337Utils.SIG_VALIDATION_FAILED);
  }

  function test_validateUserOp_failsBeforeUpgrade() public {
    OxideAccount account = _deploy();
    bytes32 userOpHash = keccak256("op");
    uint256 result = _validateAs(account, _r1Signature(0, p256Key1, userOpHash), userOpHash);
    assertEq(result, ERC4337Utils.SIG_VALIDATION_FAILED);
  }

  function test_validateUserOp_revertsForNonEntryPoint() public {
    OxideAccount account = _deployAndUpgrade();
    PackedUserOperation memory op;
    op.sender = address(account);
    op.signature = _r1Signature(0, p256Key1, keccak256("op"));
    vm.expectRevert(abi.encodeWithSelector(OZAccount.AccountUnauthorized.selector, address(this)));
    account.validateUserOp(op, keccak256("op"), 0);
  }

  // ---------------------------------------------------------------------------
  // Key rotation (EntryPoint or self)
  // ---------------------------------------------------------------------------

  function test_addAuthKey_appendsAndNewKeyValidates() public {
    OxideAccount account = _deployAndUpgrade();

    vm.expectEmit(address(account));
    emit OxideAccount.AuthKeyAdded(r1Key2);
    vm.prank(ENTRY_POINT);
    account.addAuthKey(r1Key2, "passkey:backup");

    assertEq(account.getAuthKeys().length, 2);
    bytes32 userOpHash = keccak256("op");
    assertEq(
      _validateAs(account, _r1Signature(1, p256Key2, userOpHash), userOpHash), ERC4337Utils.SIG_VALIDATION_SUCCESS
    );
  }

  function test_addAuthKey_revertsForUnauthorizedCaller() public {
    OxideAccount account = _deployAndUpgrade();
    vm.expectRevert(abi.encodeWithSelector(OZAccount.AccountUnauthorized.selector, address(this)));
    account.addAuthKey(r1Key2, "");
  }

  function test_removeAuthKey_cannotRemoveLast() public {
    OxideAccount account = _deployAndUpgrade();
    vm.prank(ENTRY_POINT);
    vm.expectRevert(OxideAccount.CannotRemoveLastKey.selector);
    account.removeAuthKey(0, r1Key1);
  }

  function test_removeAuthKey_removesAndKeyStopsValidating() public {
    OxideAccount account = _deployAndUpgrade();
    vm.prank(ENTRY_POINT);
    account.addAuthKey(r1Key2, "passkey:backup"); // [key1, key2]

    vm.expectEmit(address(account));
    emit OxideAccount.AuthKeyRemoved(r1Key2);
    vm.prank(ENTRY_POINT);
    account.removeAuthKey(1, r1Key2);

    assertEq(account.getAuthKeys().length, 1);
    bytes32 userOpHash = keccak256("op");
    // Index 1 is now out of bounds.
    assertEq(
      _validateAs(account, _r1Signature(1, p256Key2, userOpHash), userOpHash), ERC4337Utils.SIG_VALIDATION_FAILED
    );
  }

  function test_removeAuthKey_revertsOnIndexOutOfBounds() public {
    OxideAccount account = _deployAndUpgrade();
    vm.prank(ENTRY_POINT);
    vm.expectRevert(OxideAccount.AuthKeyIndexOutOfBounds.selector);
    account.removeAuthKey(5, r1Key1);
  }

  function test_removeAuthKey_revertsOnKeyMismatch() public {
    OxideAccount account = _deployAndUpgrade();
    vm.prank(ENTRY_POINT);
    account.addAuthKey(r1Key2, "passkey:backup"); // [key1, key2]

    vm.prank(ENTRY_POINT);
    vm.expectRevert(OxideAccount.AuthKeyMismatch.selector);
    account.removeAuthKey(0, r1Key2);
  }
}
