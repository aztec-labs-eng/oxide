// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

import {Test} from "forge-std/Test.sol";
import {TestERC20} from "@aztec/mock/TestERC20.sol";
import {Clones} from "@openzeppelin/contracts/proxy/Clones.sol";

import {DepositSIPA} from "@periphery/DepositSIPA.sol";
import {RegistrationSIPA} from "@periphery/RegistrationSIPA.sol";
import {UpdateMetadataSIPA} from "@periphery/UpdateMetadataSIPA.sol";
import {SIPAFactory} from "@periphery/SIPAFactory.sol";
import {SIPABase} from "@periphery/SIPABase.sol";
import {OxideAccountFactory} from "@periphery/OxideAccountFactory.sol";
import {IForwardingTable} from "@periphery/interfaces/IForwardingTable.sol";
import {INameRegistry} from "@periphery/interfaces/INameRegistry.sol";
import {RecoveryCommitmentLib} from "@periphery/RecoveryCommitmentLib.sol";
import {AccountSignatures} from "@test/helpers/AccountSignatures.sol";

contract SIPACrossChainRecoveryForkTest is Test {
  bytes internal constant CREATE2_PROXY_CODE =
    hex"7fffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffe03601600081602082378035828234f58015156039578182fd5b8082525050506014600cf3";

  address internal constant OWNER = address(0x8c5EE3f90cA6D24eD2e2c1817f0caEE89e521601);
  address internal constant MAINNET_FORWARDING_TABLE = address(0xF7AB);
  address internal constant MAINNET_NAME_REGISTRY = address(0x4A3E);
  uint256 internal constant ROLLUP_VERSION = 4_248_422_647;
  string internal constant ACCOUNTS_MIXER = "oxide/prod/acc-v1";
  string internal constant NAME_CORE_MIXER = "oxide/prod/nc-v1";

  bytes32 internal constant SHARED_SECRET_SALT = keccak256("shared-secret");
  bytes32 internal constant INTENT_HASH = keccak256("deposit-intent");
  uint256 internal constant BOOTSTRAP_KEY = 0xB007;
  uint256 internal constant AMOUNT = 1000e18;

  function test_GivenArbitrum_WhenReplayingTheGeneration_ThenRecoverERC20Succeeds() external {
    _replayAndRecover(42_161, "ARBITRUM_FORK_RPC_URL");
  }

  function test_GivenBase_WhenReplayingTheGeneration_ThenRecoverERC20Succeeds() external {
    _replayAndRecover(8453, "BASE_FORK_RPC_URL");
  }

  function test_GivenOptimism_WhenReplayingTheGeneration_ThenRecoverERC20Succeeds() external {
    _replayAndRecover(10, "OPTIMISM_FORK_RPC_URL");
  }

  function _replayAndRecover(uint256 chainId, string memory rpcEnv) internal {
    _selectChain(chainId, rpcEnv);
    assertEq(MAINNET_FORWARDING_TABLE.code.length, 0, "the mainnet forwarding table must not exist on the other chain");
    assertEq(MAINNET_NAME_REGISTRY.code.length, 0, "the mainnet name registry must not exist on the other chain");

    SIPAFactory sipaFactory = SIPAFactory(_create2("sipaFactory", _sipaFactoryInitcode()));
    OxideAccountFactory accountFactory = OxideAccountFactory(_create2("accountFactory", _accountFactoryInitcode()));
    address deposit = _create2("depositSIPAImplementation", _depositInitcode());
    _create2("registrationSIPAImplementation", _registrationInitcode());
    _create2("updateMetadataSIPAImplementation", _updateMetadataInitcode());

    address account = accountFactory.deploy(vm.addr(BOOTSTRAP_KEY));
    bytes32 recoveryCommitment = RecoveryCommitmentLib.deriveRecoveryCommitment(SHARED_SECRET_SALT, account);
    address sipa = sipaFactory.deploySIPA(
      deposit, INTENT_HASH, recoveryCommitment, ROLLUP_VERSION, false, IForwardingTable(MAINNET_FORWARDING_TABLE)
    );
    assertEq(sipa, _mainnetSIPA(), "the replayed SIPA must sit at its mainnet address");

    TestERC20 token = new TestERC20("Stuck", "STK", address(this));
    token.mint(sipa, AMOUNT);

    address target = makeAddr("target");
    bytes32 nonce = keccak256("nonce");
    bytes32 digest = keccak256(abi.encode(sipa, block.chainid, target, address(token), nonce));
    bytes memory signature = AccountSignatures.k1(BOOTSTRAP_KEY, AccountSignatures.personalSignDigest(account, digest));

    SIPABase(sipa).recoverERC20(SHARED_SECRET_SALT, account, signature, target, address(token), nonce);

    assertEq(token.balanceOf(target), AMOUNT);
    assertEq(token.balanceOf(sipa), 0);
  }

  function _selectChain(uint256 chainId, string memory rpcEnv) internal {
    string memory rpc = vm.envOr(rpcEnv, string(""));
    if (bytes(rpc).length != 0) {
      vm.createSelectFork(rpc);
      assertEq(block.chainid, chainId, "the fork RPC serves another chain");
      assertGt(CREATE2_FACTORY.code.length, 0, "the chain has no CREATE2 proxy");
      return;
    }
    vm.chainId(chainId);
    if (CREATE2_FACTORY.code.length == 0) {
      vm.etch(CREATE2_FACTORY, CREATE2_PROXY_CODE);
    }
  }

  function _create2(string memory name, bytes memory initcode) internal returns (address deployed) {
    bytes32 salt = _salt(name);
    (bool ok, bytes memory ret) = CREATE2_FACTORY.call(abi.encodePacked(salt, initcode));
    assertTrue(ok, string.concat(name, " did not deploy through the CREATE2 proxy"));
    deployed = address(bytes20(ret));
    assertEq(deployed, _predict(name, initcode), name);
  }

  function _mainnetSIPA() internal pure returns (address) {
    address account = Clones.predictDeterministicAddressWithImmutableArgs(
      vm.computeCreateAddress(_predict("accountFactory", _accountFactoryInitcode()), 1),
      abi.encode(vm.addr(BOOTSTRAP_KEY)),
      bytes32(0),
      _predict("accountFactory", _accountFactoryInitcode())
    );
    return Clones.predictDeterministicAddressWithImmutableArgs(
      _predict("depositSIPAImplementation", _depositInitcode()),
      abi.encode(
        SIPABase.Args({
          intentHash: INTENT_HASH,
          recoveryCommitment: RecoveryCommitmentLib.deriveRecoveryCommitment(SHARED_SECRET_SALT, account),
          rollupVersion: ROLLUP_VERSION,
          resweepable: false,
          table: IForwardingTable(MAINNET_FORWARDING_TABLE)
        })
      ),
      bytes32(0),
      _predict("sipaFactory", _sipaFactoryInitcode())
    );
  }

  function _predict(string memory name, bytes memory initcode) internal pure returns (address) {
    return vm.computeCreate2Address(_salt(name), keccak256(initcode), CREATE2_FACTORY);
  }

  function _salt(string memory name) internal pure returns (bytes32) {
    bytes32 key = keccak256(bytes(name));
    if (key == keccak256("accountFactory")) return keccak256(bytes(ACCOUNTS_MIXER));
    if (key == keccak256("sipaFactory")) return keccak256(bytes(string.concat(NAME_CORE_MIXER, ":sipa-factory")));
    return keccak256(bytes(NAME_CORE_MIXER));
  }

  function _sipaFactoryInitcode() internal pure returns (bytes memory) {
    return abi.encodePacked(type(SIPAFactory).creationCode, abi.encode(OWNER));
  }

  function _accountFactoryInitcode() internal pure returns (bytes memory) {
    return type(OxideAccountFactory).creationCode;
  }

  function _depositInitcode() internal pure returns (bytes memory) {
    return type(DepositSIPA).creationCode;
  }

  function _registrationInitcode() internal pure returns (bytes memory) {
    return abi.encodePacked(type(RegistrationSIPA).creationCode, abi.encode(INameRegistry(MAINNET_NAME_REGISTRY)));
  }

  function _updateMetadataInitcode() internal pure returns (bytes memory) {
    return abi.encodePacked(type(UpdateMetadataSIPA).creationCode, abi.encode(INameRegistry(MAINNET_NAME_REGISTRY)));
  }
}
