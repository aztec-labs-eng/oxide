// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

import {AccountSignatures} from "@test/helpers/AccountSignatures.sol";
import {Test} from "forge-std/Test.sol";
import {CompatibleRegistrationController} from "@periphery/CompatibleRegistrationController.sol";
import {RegistrationController} from "@periphery/RegistrationController.sol";
import {NameRegistry} from "@periphery/NameRegistry.sol";
import {AccountMetadataRegistry} from "@periphery/AccountMetadataRegistry.sol";
import {OxideAccount} from "@periphery/OxideAccount.sol";
import {SIPAFactory} from "@periphery/SIPAFactory.sol";
import {SIPABase} from "@periphery/SIPABase.sol";
import {DomainAuth} from "@periphery/interfaces/INameRegistry.sol";
import {SignedTerms, R1Install} from "@periphery/interfaces/IRegistrationController.sol";
import {EntryPoint} from "@account-abstraction/contracts/core/EntryPoint.sol";
import {PackedUserOperation} from "@account-abstraction/contracts/interfaces/PackedUserOperation.sol";

interface LegacyStagingFactory {
  function deploySIPA(address, bytes32, address, uint256, bool) external returns (address);
}

contract StagingRegistrationForkTest is Test {
  RegistrationController internal LEGACY;
  address internal IMPLEMENTATION;
  uint256 internal constant DOMAIN_KEY = uint256(keccak256("local-fork-domain-owner"));
  uint256 internal constant BOOTSTRAP_KEY = uint256(keccak256("local-fork-registration-bootstrap"));
  uint256 internal ROLLUP;

  function _signature(uint256 key, bytes32 digest) internal pure returns (bytes memory) {
    (uint8 v, bytes32 r, bytes32 s) = vm.sign(key, digest);
    return abi.encodePacked(r, s, v);
  }

  function _auth(NameRegistry registry, address owner, bytes32 nameHash) internal view returns (DomainAuth memory) {
    bytes32 separator = keccak256(
      abi.encode(
        keccak256("EIP712Domain(string name,string version,uint256 chainId,address verifyingContract)"),
        keccak256("Oxide NameRegistry"),
        keccak256("1"),
        block.chainid,
        address(registry)
      )
    );
    uint256 deadline = block.timestamp + 1 days;
    bytes32 claim = keccak256(
      abi.encode(
        keccak256("NameClaim(bytes32 nameHash,address userAddress,uint256 nonce,uint256 deadline)"),
        nameHash,
        owner,
        uint256(777),
        deadline
      )
    );
    DomainAuth memory auth = DomainAuth({
      nonce: 777,
      deadline: deadline,
      signature: _signature(DOMAIN_KEY, keccak256(abi.encodePacked(hex"1901", separator, claim)))
    });
    return auth;
  }

  function _r1(address owner) internal view returns (R1Install memory) {
    (uint256 x, uint256 y) = vm.publicKeyP256(12_345);
    R1Install memory r1;
    r1.qx = bytes32(x);
    r1.qy = bytes32(y);
    PackedUserOperation memory op;
    op.sender = owner;
    op.nonce = LEGACY.ENTRY_POINT().getNonce(owner, 0);
    op.callData = abi.encodeCall(OxideAccount.addAuthKey, (OxideAccount.R1Key(r1.qx, r1.qy), bytes("")));
    op.accountGasLimits = bytes32((LEGACY.R1_INSTALL_VERIFICATION_GAS() << 128) | LEGACY.R1_INSTALL_CALL_GAS_BASE());
    r1.signature = _signature(BOOTSTRAP_KEY, EntryPoint(payable(address(LEGACY.ENTRY_POINT()))).getUserOpHash(op));
    return r1;
  }

  function _proofs(
    NameRegistry registry,
    address owner,
    bytes32 nameHash,
    bytes memory recordData,
    address sipa,
    bool currentProtocol
  ) internal view returns (bytes memory) {
    bytes32 digest = keccak256(abi.encode(recordData, block.chainid, registry.accountMetadataRegistry(), sipa));
    if (currentProtocol) {
      return abi.encode(
        AccountSignatures.k1(BOOTSTRAP_KEY, AccountSignatures.personalSignDigest(owner, digest)),
        vm.addr(BOOTSTRAP_KEY),
        _auth(registry, owner, nameHash),
        SignedTerms(0, 0, 0, 0, bytes("")),
        _r1(owner)
      );
    }
    return abi.encode(
      _signature(BOOTSTRAP_KEY, digest),
      _auth(registry, owner, nameHash),
      SignedTerms(0, 0, 0, 0, bytes("")),
      _r1(owner)
    );
  }

  function test_newProtocolKeepsAccountFactory() external {
    _run(false, true);
  }

  function _recordData(address owner, bytes32 nameHash) internal view returns (bytes memory) {
    AccountMetadataRegistry.UserRecord memory record = AccountMetadataRegistry.UserRecord({
      l2Address: bytes32(uint256(0x12345)),
      rollupVersion: ROLLUP,
      publicKey: AccountMetadataRegistry.K1Point(
        0x79be667ef9dcbbac55a06295ce870b07029bfcdb2dce28d959f2815b16f81798,
        0x483ada7726a3c4655da4fbfc0e1108a8fd17b448a68554199c47d08ffb10d4b8
      ),
      resolverOperator: address(0)
    });
    return abi.encode(owner, nameHash, record);
  }

  function _selectFork() internal virtual {
    string memory rpc = vm.envOr("STAGING_FORK_RPC_URL", string(""));
    vm.skip(bytes(rpc).length == 0);
    vm.createSelectFork(rpc, vm.envUint("STAGING_FORK_BLOCK"));
    assertEq(block.chainid, 11_155_111);
    LEGACY = RegistrationController(0x7D61076510b02878a3D3E2D210F50b86bA391A66);
    IMPLEMENTATION = 0x7393016b1FC10Bb07c530F40fA70270c4A23eBFe;
    ROLLUP = 1_821_665_230;
  }

  function _run(bool lateFunding, bool currentProtocol) internal {
    _selectFork();
    NameRegistry registry = NameRegistry(address(LEGACY.NAME_REGISTRY()));
    address owner = LEGACY.ACCOUNT_FACTORY().predictAccountAddress(vm.addr(BOOTSTRAP_KEY));
    bytes32 nameHash = keccak256("local-fork-staging-registration");
    vm.prank(registry.owner());
    registry.updateDomainOwner(vm.addr(DOMAIN_KEY));
    bytes memory recordData = _recordData(owner, nameHash);
    bytes memory data = abi.encode(
      recordData,
      LEGACY.REGISTRATION_FEE(),
      LEGACY.beneficiaries(0),
      bytes32(uint256(123)),
      bytes32(uint256(0x01dba520d1cdb04044e9d46483ad39aeb4280fc7866e9fcaba6c60980f0273538))
    );
    SIPAFactory nextFactory = new SIPAFactory(address(this));
    nextFactory.bless(IMPLEMENTATION);
    address sipa = currentProtocol
      ? nextFactory.deploySIPA(IMPLEMENTATION, keccak256(data), bytes32(uint256(0x123)), ROLLUP, true)
      : LegacyStagingFactory(LEGACY.SIPA_FACTORY())
        .deploySIPA(IMPLEMENTATION, keccak256(data), address(0x123), ROLLUP, true);
    bytes memory proofs = _proofs(registry, owner, nameHash, recordData, sipa, currentProtocol);
    address token = address(LEGACY.FEE_TOKEN());
    if (!lateFunding) deal(token, sipa, LEGACY.REGISTRATION_FEE() + LEGACY.REGISTRATION_MIN() + 1 ether);
    CompatibleRegistrationController next = new CompatibleRegistrationController(LEGACY, nextFactory);
    vm.prank(registry.owner());
    registry.updateRegistrationController(address(next));
    if (lateFunding) deal(token, sipa, LEGACY.REGISTRATION_FEE() + LEGACY.REGISTRATION_MIN() + 1 ether);
    SIPABase(sipa).sweep(token, address(this), data, proofs);
    assertEq(registry.nameOf(owner), nameHash);
    assertGt(owner.code.length, 0);
    assertGt(OxideAccount(payable(owner)).authKeyCount(), 0);
    assertEq(next.ACCOUNT_FACTORY().predictAccountAddress(vm.addr(BOOTSTRAP_KEY)), owner);
  }

  function test_existingDepositFundedBeforeSwitch() external {
    _run(false, false);
  }

  function test_existingDepositFundedAfterSwitch() external {
    _run(true, false);
  }
}
