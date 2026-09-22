// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

import {Errors} from "@periphery/Errors.sol";
import {OxideConstants} from "@generated/OxideConstants.gen.sol";
import {RecoveryCommitmentLib} from "@periphery/RecoveryCommitmentLib.sol";
import {Resolver} from "@periphery/Resolver.sol";
import {SIPABase} from "@periphery/SIPABase.sol";
import {SIPAFactory} from "@periphery/SIPAFactory.sol";
import {HashToG1} from "@periphery/lib/bn254/HashToG1.sol";
import {Pairing} from "@periphery/lib/bn254/Pairing.sol";
import {NonCanonicalInput, R} from "@periphery/lib/bn254/Fp.sol";
import {InvalidDleqProof} from "@periphery/lib/dleq/Dleq.sol";
import {HashToScalar} from "@periphery/lib/rfc9380/HashToScalar.sol";
import {Poseidon2} from "@periphery/lib/poseidon2/Poseidon2.sol";
import {AccountMetadataRegistry} from "@periphery/AccountMetadataRegistry.sol";
import {DepositSIPA} from "@periphery/DepositSIPA.sol";
import {IOxidePortal} from "@core/interfaces/IOxidePortal.sol";
import {IERC20} from "@oz/token/ERC20/IERC20.sol";
import {MockPortal} from "@test/mocks/MockPortal.sol";
import {ResolverTestBase} from "./ResolverTestBase.sol";

contract ResolverTest is ResolverTestBase {
  function test_resolveWithProof_acceptsEveryFixtureCase() public {
    for (uint256 i = 0; i < _caseCount(); i++) {
      Case memory c_ = _case(i);
      _registerCase(c_, i);
      bytes memory result = resolver.resolveWithProof(c_.response, abi.encode(c_.node));
      assertEq(result, abi.encode(c_.expectedSipa), string.concat("case ", vm.toString(i)));
    }
  }

  function test_transcriptsMatchTheReference() public {
    for (uint256 i = 0; i < _caseCount(); i++) {
      Case memory c_ = _case(i);
      string memory at = string.concat("case ", vm.toString(i));

      bytes memory prefix = resolver.transcriptPrefix(c_.node, c_.a1, c_.b2);
      assertEq(resolver.indexMessage(prefix, c_.day, c_.nonce), c_.msg, string.concat(at, " msg"));

      Resolver.Response memory r = resolver.decodeResponse(c_.response);
      assertEq(resolver.proofContext(prefix, c_.p, c_.v, r), c_.ctx, string.concat(at, " ctx"));
    }
  }

  function test_derivationMatchesTheReference() public view {
    for (uint256 i = 0; i < _caseCount(); i++) {
      Case memory c_ = _case(i);
      string memory at = string.concat("case ", vm.toString(i));

      uint256[2] memory p = HashToG1.hashToG1(c_.msg, OxideConstants.DST_INDEX);
      assertEq(p[0], c_.p[0], string.concat(at, " p.x"));
      assertEq(p[1], c_.p[1], string.concat(at, " p.y"));

      bytes memory gtBytes = Pairing.pairingSerialized(c_.v, resolver.pairingKey(c_.b2));
      assertEq(gtBytes, c_.gtBytes, string.concat(at, " gtBytes"));

      uint256 sharedSecretSalt = HashToScalar.hashToScalar(gtBytes, OxideConstants.DST_BN254, R);
      assertEq(sharedSecretSalt, c_.sharedSecretSalt, string.concat(at, " sharedSecretSalt"));

      uint256 commitment =
        Poseidon2.hashWithSeparator(OxideConstants.DOM_SEP__SECRET_HASH, sharedSecretSalt, uint256(c_.l2Address));
      assertEq(bytes32(commitment), c_.recipientCommitment, string.concat(at, " recipientCommitment"));

      bytes32 recoveryCommitment = RecoveryCommitmentLib.deriveRecoveryCommitment(bytes32(sharedSecretSalt), c_.account);
      assertEq(recoveryCommitment, c_.recoveryCommitment, string.concat(at, " recoveryCommitment"));

      bytes memory intentData = abi.encode(c_.recipientCommitment, c_.day, c_.nonce);
      assertEq(intentData, c_.intentData, string.concat(at, " intentData"));
      assertEq(keccak256(intentData), c_.intentHash, string.concat(at, " intentHash"));

      address sipa = SIPAFactory(FACTORY_ADDR)
        .predictSIPA(DEPOSIT_SIPA_IMPL, c_.intentHash, recoveryCommitment, ROLLUP_VERSION, true);
      assertEq(sipa, c_.expectedSipa, string.concat(at, " sipa"));
    }
  }

  function _registeredCaseZero() private returns (Case memory c_) {
    c_ = _case(0);
    _registerCase(c_, 0);
  }

  function _response(Case memory c_, uint256 vx, uint256 vy, uint256 c, uint256 z, uint256 day, uint256 nonce)
    private
    pure
    returns (bytes memory)
  {
    return abi.encode(vx, vy, c, z, day, nonce, c_.expectedSipa);
  }

  function test_resolveWithProof_revertsOnUnknownName() public {
    Case memory c_ = _registeredCaseZero();
    vm.expectRevert(Errors.Resolver__UserNotFound.selector);
    resolver.resolveWithProof(c_.response, abi.encode(keccak256("unknown-node")));
  }

  function test_resolveWithProof_revertsOnTruncatedResponse() public {
    Case memory c_ = _registeredCaseZero();
    bytes memory truncated = new bytes(223);
    for (uint256 i = 0; i < 223; i++) {
      truncated[i] = c_.response[i];
    }
    vm.expectRevert(abi.encodeWithSelector(Errors.Resolver__MalformedResponse.selector, 223));
    resolver.resolveWithProof(truncated, abi.encode(c_.node));
  }

  function test_resolveWithProof_revertsOnAppendedByte() public {
    Case memory c_ = _registeredCaseZero();
    vm.expectRevert(abi.encodeWithSelector(Errors.Resolver__MalformedResponse.selector, 225));
    resolver.resolveWithProof(bytes.concat(c_.response, hex"00"), abi.encode(c_.node));
  }

  function test_resolveWithProof_revertsOnNonZeroPadding() public {
    Case memory c_ = _registeredCaseZero();
    bytes memory dirty = c_.response;
    dirty[4 * 32] = 0x01;
    vm.expectRevert();
    resolver.resolveWithProof(dirty, abi.encode(c_.node));
  }

  function test_resolveWithProof_revertsOnNonceAtMax() public {
    Case memory c_ = _registeredCaseZero();
    bytes memory mutated = _response(c_, c_.v[0], c_.v[1], c_.c, c_.z, c_.day, OxideConstants.MAX_NONCE);
    vm.expectRevert(abi.encodeWithSelector(Errors.Resolver__NonceOutOfRange.selector, OxideConstants.MAX_NONCE));
    resolver.resolveWithProof(mutated, abi.encode(c_.node));
  }

  function test_resolveWithProof_revertsOnStaleDay() public {
    Case memory c_ = _registeredCaseZero();
    vm.warp((uint256(c_.day) + 2) * SECONDS_PER_DAY);
    // forge-lint: disable-next-line(unsafe-typecast)
    vm.expectRevert(abi.encodeWithSelector(Errors.Resolver__StaleProof.selector, c_.day, uint32(c_.day + 2)));
    resolver.resolveWithProof(c_.response, abi.encode(c_.node));
  }

  function test_resolveWithProof_revertsOnTamperedDayInsideWindow() public {
    Case memory c_ = _registeredCaseZero();
    vm.warp((uint256(c_.day) + 1) * SECONDS_PER_DAY + 10 minutes);
    resolver.resolveWithProof(c_.response, abi.encode(c_.node));

    bytes memory mutated = _response(c_, c_.v[0], c_.v[1], c_.c, c_.z, uint256(c_.day) + 1, c_.nonce);
    vm.expectRevert(InvalidDleqProof.selector);
    resolver.resolveWithProof(mutated, abi.encode(c_.node));
  }

  function test_resolveWithProof_revertsOnTamperedNonce() public {
    Case memory c_ = _registeredCaseZero();
    bytes memory mutated = _response(c_, c_.v[0], c_.v[1], c_.c, c_.z, c_.day, uint256(c_.nonce) + 1);
    vm.expectRevert(InvalidDleqProof.selector);
    resolver.resolveWithProof(mutated, abi.encode(c_.node));
  }

  function test_resolveWithProof_revertsOnTamperedV() public {
    Case memory c_ = _registeredCaseZero();
    bytes memory mutated = _response(c_, c_.v[0] ^ 1, c_.v[1], c_.c, c_.z, c_.day, c_.nonce);
    vm.expectRevert(Pairing.InvalidG1Point.selector);
    resolver.resolveWithProof(mutated, abi.encode(c_.node));
  }

  function test_resolveWithProof_revertsOnTamperedChallenge() public {
    Case memory c_ = _registeredCaseZero();
    bytes memory mutated = _response(c_, c_.v[0], c_.v[1], addmod(c_.c, 1, R), c_.z, c_.day, c_.nonce);
    vm.expectRevert(InvalidDleqProof.selector);
    resolver.resolveWithProof(mutated, abi.encode(c_.node));
  }

  function test_resolveWithProof_revertsOnNonCanonicalChallenge() public {
    Case memory c_ = _registeredCaseZero();
    bytes memory mutated = _response(c_, c_.v[0], c_.v[1], R, c_.z, c_.day, c_.nonce);
    vm.expectRevert(abi.encodeWithSelector(NonCanonicalInput.selector, R));
    resolver.resolveWithProof(mutated, abi.encode(c_.node));
  }

  function test_resolveWithProof_revertsOnNonCanonicalResponseScalar() public {
    Case memory c_ = _registeredCaseZero();
    bytes memory mutated = _response(c_, c_.v[0], c_.v[1], c_.c, R, c_.day, c_.nonce);
    vm.expectRevert(abi.encodeWithSelector(NonCanonicalInput.selector, R));
    resolver.resolveWithProof(mutated, abi.encode(c_.node));
  }

  function test_resolveWithProof_revertsOnTamperedExpectedSipa() public {
    Case memory c_ = _registeredCaseZero();
    bytes memory mutated =
      abi.encode(c_.v[0], c_.v[1], c_.c, c_.z, uint256(c_.day), uint256(c_.nonce), makeAddr("wrongSipa"));
    vm.expectRevert(InvalidDleqProof.selector);
    resolver.resolveWithProof(mutated, abi.encode(c_.node));
  }

  function test_resolveWithProof_revertsOnRollupVersionMismatch() public {
    Case memory c_ = _registeredCaseZero();
    MockPortal(POOL_ADDR).setRollupVersion(ROLLUP_VERSION + 1);
    vm.expectRevert(
      abi.encodeWithSelector(Errors.Resolver__RollupVersionMismatch.selector, ROLLUP_VERSION + 1, ROLLUP_VERSION)
    );
    resolver.resolveWithProof(c_.response, abi.encode(c_.node));
  }

  function test_resolveWithProof_revertsOnReplayAgainstAnotherRecord() public {
    Case memory c0 = _case(0);
    _registerCase(c0, 0);
    Case memory c1 = _case(1);
    _registerCase(c1, 1);
    vm.warp(uint256(c0.day) * SECONDS_PER_DAY + 12 hours);
    vm.expectRevert(InvalidDleqProof.selector);
    resolver.resolveWithProof(c0.response, abi.encode(c1.node));
  }

  function test_resolveWithProof_revertsWhenNoImplementationServesThePortal() public {
    Case memory c_ = _case(0);
    (, address operatorAddr) = _registerCase(c_, 0);

    address unpointed = address(new MockPortal(IERC20(makeAddr("underlying")), ROLLUP_VERSION));
    AccountMetadataRegistry.ResolverOperator memory updated = metadataRegistry.getResolverOperator(operatorAddr);
    updated.oxidePortal = unpointed;
    vm.prank(operatorAddr);
    metadataRegistry.setResolverOperator(updated);

    vm.expectRevert(abi.encodeWithSelector(Errors.Resolver__NoImplementationForPortal.selector, unpointed));
    resolver.resolveWithProof(c_.response, abi.encode(c_.node));
  }

  function test_resolveWithProof_revertsWhenThePortalPointsAtAnotherImplementation() public {
    Case memory c_ = _case(0);
    (, address operatorAddr) = _registerCase(c_, 0);

    MockPortal nextPortal = new MockPortal(IERC20(makeAddr("underlying")), ROLLUP_VERSION);
    DepositSIPA nextDeposit = new DepositSIPA(IOxidePortal(address(nextPortal)), SWEEP_FEE);
    vm.prank(makeAddr("factoryOwner"));
    SIPAFactory(FACTORY_ADDR).bless(address(nextDeposit));

    AccountMetadataRegistry.ResolverOperator memory updated = metadataRegistry.getResolverOperator(operatorAddr);
    updated.oxidePortal = address(nextPortal);
    vm.prank(operatorAddr);
    metadataRegistry.setResolverOperator(updated);

    address live = SIPAFactory(FACTORY_ADDR)
      .predictSIPA(address(nextDeposit), c_.intentHash, c_.recoveryCommitment, ROLLUP_VERSION, true);
    assertNotEq(live, c_.expectedSipa, "the rolled portal must derive a different SIPA");

    vm.expectRevert(abi.encodeWithSelector(Errors.Resolver__SIPAMismatch.selector, c_.expectedSipa, live));
    resolver.resolveWithProof(c_.response, abi.encode(c_.node));
  }

  function test_gasResolveWithProof() public {
    Case memory c_ = _registeredCaseZero();
    uint256 before = gasleft();
    resolver.resolveWithProof(c_.response, abi.encode(c_.node));
    emit log_named_uint("resolveWithProof gas", before - gasleft());
  }
}

contract ResolverBlessedIntentTest is ResolverTestBase {
  SIPAFactory private factory;

  function setUp() public override {
    super.setUp();
    factory = SIPAFactory(FACTORY_ADDR);
  }

  function test_portalPointsAtTheDepositImplementation() public view {
    assertEq(factory.implementationFor(POOL_ADDR, SIPABase.Intent.Deposit), DEPOSIT_SIPA_IMPL);
  }

  function test_cloneCarriesTheDepositIntent() public {
    address clone =
      factory.deploySIPA(DEPOSIT_SIPA_IMPL, keccak256("intent"), _recoveryCommitment("recovery"), ROLLUP_VERSION, true);
    assertEq(uint8(factory.sipaIntentOf(clone)), uint8(SIPABase.Intent.Deposit));
  }

  function test_foreignImplementationCloneCarriesNoIntent() public {
    address clone = factory.deploySIPA(
      makeAddr("foreignImplementation"), keccak256("intent"), _recoveryCommitment("recovery"), ROLLUP_VERSION, true
    );
    assertEq(uint8(factory.sipaIntentOf(clone)), uint8(SIPABase.Intent.None));
  }
}
