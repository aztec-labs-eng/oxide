// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

import {OxidePortalBase} from "@test/core/OxidePortalBase.t.sol";
import {AccountRegistry} from "@periphery/AccountRegistry.sol";
import {RegistrationSIPA} from "@periphery/RegistrationSIPA.sol";
import {RegistrationTerms} from "@periphery/RegistrationTerms.sol";
import {DomainAuth, IAccountRegistry} from "@periphery/interfaces/IAccountRegistry.sol";
import {FeeWaiver} from "@periphery/interfaces/IRegistrationTerms.sol";
import {SIPABase} from "@periphery/SIPABase.sol";
import {DepositFeeStore} from "@periphery/DepositFeeStore.sol";
import {OxideAccountFactory} from "@periphery/OxideAccountFactory.sol";
import {IOxideAccountFactory} from "@periphery/interfaces/IOxideAccountFactory.sol";
import {IERC20 as IERC20OZ} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";

abstract contract RegistrationTestBase is OxidePortalBase {
  uint256 internal constant G_X = 0x79be667ef9dcbbac55a06295ce870b07029bfcdb2dce28d959f2815b16f81798;
  uint256 internal constant G_Y = 0x483ada7726a3c4655da4fbfc0e1108a8fd17b448a68554199c47d08ffb10d4b8;

  bytes32 internal constant EIP712_DOMAIN_TYPEHASH =
    keccak256("EIP712Domain(string name,string version,uint256 chainId,address verifyingContract)");
  bytes32 internal constant NAME_CLAIM_TYPEHASH =
    keccak256("NameClaim(bytes32 nameHash,address userAddress,uint256 nonce,uint256 deadline)");
  bytes32 internal constant FEE_WAIVER_TYPEHASH =
    keccak256("FeeWaiver(bytes32 nameHash,address owner,uint256 nonce,uint256 deadline)");

  bytes32 internal constant NAME_HASH = keccak256("namehash(alice.oxide.eth)");
  bytes32 internal constant L2_ADDRESS = bytes32(uint256(0xA11CE12));
  bytes32 internal constant RECIPIENT_COMMITMENT = keccak256("recipientCommitment");

  address internal constant FEE_BENEFICIARY = address(0xD819);
  uint256 internal constant REGISTRATION_MIN = 10 ether;
  uint256 internal constant REGISTRATION_FEE = 1 ether;

  RegistrationTerms internal registrationTerms;
  address internal registrationSIPAImplementation;
  DepositFeeStore internal feeStore;
  address internal relayer = makeAddr("relayer");
  address internal nameResolver = makeAddr("nameResolver");

  address internal regDomainOwner;
  uint256 internal regDomainOwnerKey;

  address internal bootstrap;
  uint256 internal bootstrapKey;
  address internal defaultOwner;

  uint256 internal nextNonce = 1;

  function setUp() public virtual override {
    super.setUp();
    _initialize();
    feeStore = new DepositFeeStore();

    registrationSIPAImplementation = address(new RegistrationSIPA());
    vm.prank(OWNER);
    accountRegistry.addSIPAImplementation(registrationSIPAImplementation);
    registrationTerms = new RegistrationTerms(
      IAccountRegistry(address(accountRegistry)),
      registrationSIPAImplementation,
      IERC20OZ(address(underlying)),
      REGISTRATION_MIN,
      REGISTRATION_FEE,
      FEE_BENEFICIARY
    );
    vm.prank(OWNER);
    accountRegistry.setRegistrationTerms(address(registrationTerms));

    (regDomainOwner, regDomainOwnerKey) = makeAddrAndKey("regDomainOwner");
    vm.prank(OWNER);
    accountRegistry.transferDomainOwnership(regDomainOwner);

    (bootstrap, bootstrapKey) = makeAddrAndKey("bootstrap");
    defaultOwner = accountFactory.predictAccountAddress(bootstrap);
  }

  function _deployAccountFactory() internal override returns (IOxideAccountFactory) {
    return new OxideAccountFactory();
  }

  function _ownerOf(uint256 _bootstrapKey) internal view returns (address) {
    return accountFactory.predictAccountAddress(vm.addr(_bootstrapKey));
  }

  function _record(bytes32 nameHash, address owner)
    internal
    view
    returns (AccountRegistry.RegistrationRecord memory r)
  {
    r.nameHash = nameHash;
    r.owner = owner;
    r.publicKey = AccountRegistry.K1Point(G_X, G_Y);
    r.l2Address = L2_ADDRESS;
    r.resolver = nameResolver;
    r.rollupVersion = ROLLUP_VERSION;
    r.beneficiaryId = 0;
    r.recipientCommitment = RECIPIENT_COMMITMENT;
    r.terms = address(registrationTerms);
  }

  function _registrationData(bytes32 nameHash, address owner) internal view returns (bytes memory) {
    return abi.encode(_record(nameHash, owner));
  }

  function _consentSig(uint256 _bootstrapKey, bytes memory registrationData) internal view returns (bytes memory) {
    bytes32 digest = keccak256(abi.encode(registrationData, block.chainid, address(accountRegistry)));
    (uint8 v, bytes32 r, bytes32 s) = vm.sign(_bootstrapKey, digest);
    return abi.encodePacked(r, s, v);
  }

  function _domainSeparator() internal view returns (bytes32) {
    return keccak256(
      abi.encode(
        EIP712_DOMAIN_TYPEHASH,
        keccak256(bytes("Oxide AccountRegistry")),
        keccak256(bytes("1")),
        block.chainid,
        address(accountRegistry)
      )
    );
  }

  function _domainAuth(bytes32 nameHash, address owner, uint256 nonce, uint256 deadline)
    internal
    view
    returns (DomainAuth memory)
  {
    return _domainAuthSignedBy(regDomainOwnerKey, nameHash, owner, nonce, deadline);
  }

  function _domainAuthSignedBy(uint256 signerKey, bytes32 nameHash, address owner, uint256 nonce, uint256 deadline)
    internal
    view
    returns (DomainAuth memory)
  {
    bytes32 structHash = keccak256(abi.encode(NAME_CLAIM_TYPEHASH, nameHash, owner, nonce, deadline));
    bytes32 digest = keccak256(abi.encodePacked("\x19\x01", _domainSeparator(), structHash));
    (uint8 v, bytes32 r, bytes32 s) = vm.sign(signerKey, digest);
    return DomainAuth({nonce: nonce, deadline: deadline, signature: abi.encodePacked(r, s, v)});
  }

  function _deployRegistrationSIPA(bytes memory registrationData) internal returns (SIPABase) {
    return SIPABase(
      accountRegistry.deploySIPAContract(
        registrationSIPAImplementation,
        keccak256(registrationData),
        makeAddr("recovery"),
        ROLLUP_VERSION,
        address(pool),
        address(feeStore),
        true
      )
    );
  }

  function _deployAndFund(bytes memory registrationData, uint256 amount) internal returns (SIPABase sipa) {
    sipa = _deployRegistrationSIPA(registrationData);
    underlying.mint(address(sipa), amount);
  }

  function _noWaiver() internal pure returns (FeeWaiver memory) {
    return FeeWaiver({nonce: 0, deadline: 0, signature: ""});
  }

  function _termsDomainSeparator() internal view returns (bytes32) {
    return keccak256(
      abi.encode(
        EIP712_DOMAIN_TYPEHASH,
        keccak256(bytes("Oxide RegistrationTerms")),
        keccak256(bytes("1")),
        block.chainid,
        address(registrationTerms)
      )
    );
  }

  function _waiver(bytes32 nameHash, address owner, uint256 nonce, uint256 deadline)
    internal
    view
    returns (FeeWaiver memory)
  {
    return _waiverSignedBy(regDomainOwnerKey, nameHash, owner, nonce, deadline);
  }

  function _waiverSignedBy(uint256 signerKey, bytes32 nameHash, address owner, uint256 nonce, uint256 deadline)
    internal
    view
    returns (FeeWaiver memory)
  {
    bytes32 structHash = keccak256(abi.encode(FEE_WAIVER_TYPEHASH, nameHash, owner, nonce, deadline));
    bytes32 digest = keccak256(abi.encodePacked("\x19\x01", _termsDomainSeparator(), structHash));
    (uint8 v, bytes32 r, bytes32 s) = vm.sign(signerKey, digest);
    return FeeWaiver({nonce: nonce, deadline: deadline, signature: abi.encodePacked(r, s, v)});
  }

  function _regProofs(bytes memory consentSig, DomainAuth memory domainAuth, FeeWaiver memory feeWaiver)
    internal
    pure
    returns (bytes memory)
  {
    return abi.encode(consentSig, domainAuth, feeWaiver);
  }

  function _sweepRegistration(
    SIPABase sipa,
    bytes memory registrationData,
    bytes memory consentSig,
    DomainAuth memory domainAuth,
    FeeWaiver memory feeWaiver
  ) internal {
    sipa.sweep(
      address(underlying),
      relayer,
      address(depositSubsidyManager),
      registrationData,
      _regProofs(consentSig, domainAuth, feeWaiver)
    );
  }
}
