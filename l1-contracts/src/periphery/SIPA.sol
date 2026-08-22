// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

import {IDepositPool} from "./interfaces/IDepositPool.sol";
import {IPoolRegistry} from "./interfaces/IPoolRegistry.sol";
import {IAccountRegistry, DomainAuth, FeeWaiver} from "./interfaces/IAccountRegistry.sol";
import {Clones} from "@openzeppelin/contracts/proxy/Clones.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {ECDSA} from "@openzeppelin/contracts/utils/cryptography/ECDSA.sol";
import {MessageHashUtils} from "@openzeppelin/contracts/utils/cryptography/MessageHashUtils.sol";
import {Errors} from "@periphery/Errors.sol";

/// @notice A SIPA (Segregated Incoming Payment Address) is the counterfactual L1 address a sender pays into; the
/// resolver predicts it and a relayer deploys this contract there. The SIPA contract holds the received funds until
/// it is swept into the Aztec L2 by a relayer.
///
/// Each SIPA is an ERC-1167 clone of a single implementation with `Args` embedded in the clone's bytecode as immutable
/// args (deployed by SIPAFactory), so the CREATE2 address commits to all seven values while deployment pays only for
/// the small proxy.
contract SIPA {
  using SafeERC20 for IERC20;

  /// @notice The seven per-SIPA values baked into each clone's bytecode.
  struct Args {
    bytes32 recipientCommitment;
    address recoveryAddress;
    uint256 rollupVersion;
    IDepositPool depositPool;
    address depositFeeStore;
    bool resweepable;
    /// @notice `0` for a plain deposit; otherwise `keccak256(registrationData)`, committing this SIPA to a name
    ///         registration. A nonzero `registration` makes the plain `sweep` revert, so only the registration
    ///         sweep can consume it — a front-runner cannot mark the SIPA swept and brick the name.
    bytes32 registration;
  }

  /// @dev Clones run this code via delegatecall, so `address(this)` only equals this on the bare implementation.
  address private immutable IMPLEMENTATION = address(this);

  /// @notice Recovery nonces already spent, so a recovery signature cannot be replayed.
  mapping(bytes32 nonce => bool used) public usedNonces;

  /// @notice Set on the first successful sweep of a non-resweepable SIPA; blocks further sweeps.
  bool public swept;

  /// @notice Emitted on a successful sweep so the recipient can discover the deposit from L1 logs:
  ///         `index` is the inbox leaf index and `amount` is the L2-credited amount the portal reports.
  event Sweep(uint256 index, uint256 amount);

  function recipientCommitment() external view returns (bytes32) {
    return _args().recipientCommitment;
  }

  function recoveryAddress() external view returns (address) {
    return _args().recoveryAddress;
  }

  function rollupVersion() external view returns (uint256) {
    return _args().rollupVersion;
  }

  function depositPool() external view returns (IDepositPool) {
    return _args().depositPool;
  }

  function depositFeeStore() external view returns (address) {
    return _args().depositFeeStore;
  }

  function resweepable() external view returns (bool) {
    return _args().resweepable;
  }

  function registration() external view returns (bytes32) {
    return _args().registration;
  }

  /// @notice Deposit the entire `token` balance into the portal via the deposit pool. The relayer is paid the
  ///         per-token fee from the sweep amount (fee amount defined in SIPA's `depositFeeStore`) plus
  ///         whatever subsidy the `subsidyManager` grants.
  ///
  ///         A registration SIPA (nonzero `registration`) MUST be swept through the registration overload; this
  ///         plain path reverts on it, so a front-runner cannot mark it swept and permanently brick the name.
  function sweep(address token, address relayer, address subsidyManager) public {
    Args memory args = _args();
    require(args.registration == bytes32(0), Errors.SIPA__RegistrationSweepRequired());
    _forwardDeposit(args, token, relayer, subsidyManager);
  }

  /// @notice Registration sweep: register the name committed to `registration`, pay the fee to the beneficiary its
  ///         record selects, then forward the remaining balance through the same `relayedDeposit` a plain sweep makes.
  ///
  ///         `registrationData` is the full record the registry writes and MUST hash to this SIPA's `registration`,
  ///         so the routing keys the payer funded cannot be swapped. `consentSig` and `domainAuth` gate the write in
  ///         the registry (see `AccountRegistry.register`); `feeWaiver` is an optional operator waiver that skips the
  ///         fee — an empty signature means none. The registry is read from the SIPA's own deposit pool, so the fee
  ///         approval only ever reaches the registry the pool trusts.
  function sweep(
    address token,
    address relayer,
    address subsidyManager,
    bytes calldata registrationData,
    bytes calldata consentSig,
    DomainAuth calldata domainAuth,
    FeeWaiver calldata feeWaiver
  ) external {
    Args memory args = _args();
    require(args.registration != bytes32(0), Errors.SIPA__NotRegistrationSIPA());
    require(keccak256(registrationData) == args.registration, Errors.SIPA__RegistrationDataMismatch());

    IAccountRegistry registry = IAccountRegistry(IPoolRegistry(address(args.depositPool)).ACCOUNT_REGISTRY());
    IERC20(token).forceApprove(address(registry), registry.REGISTRATION_FEE());
    registry.register(token, registrationData, consentSig, domainAuth, feeWaiver);
    // Drop any allowance the registry did not pull (waived fee), so no standing approval lingers.
    IERC20(token).forceApprove(address(registry), 0);

    _forwardDeposit(args, token, relayer, subsidyManager);
  }

  /// @dev The shared deposit tail: version + single-sweep gate, then hand the whole balance to `relayedDeposit`.
  function _forwardDeposit(Args memory args, address token, address relayer, address subsidyManager) private {
    require(args.depositPool.rollupVersion() == args.rollupVersion, Errors.SIPA__RollupVersionMismatch());
    if (!args.resweepable) {
      require(!swept, Errors.SIPA__AlreadySwept());
      swept = true;
    }

    uint256 balance = IERC20(token).balanceOf(address(this));
    require(balance > 0, Errors.SIPA__EmptyBalance());

    IERC20(token).forceApprove(address(args.depositPool), balance);
    (, uint256 index, uint256 creditedAmount) = args.depositPool
      .relayedDeposit(token, relayer, balance, args.recipientCommitment, subsidyManager, args.depositFeeStore);

    emit Sweep(index, creditedAmount);
  }

  /// @notice Escape hatch for ERC20 funds that cannot be swept (e.g. deposit pool might not accept that fund type).
  ///
  ///         The holder of the recovery key signs (`target`, `token`, `nonce`) and the contract's entire
  ///         `token` balance is sent to `target`. `nonce` is stored in storage and prevents signature replay.
  function recoverERC20(bytes calldata signature, address target, address token, bytes32 nonce) public {
    uint256 balance = IERC20(token).balanceOf(address(this));
    require(balance > 0, Errors.SIPA__EmptyBalance());
    require(!usedNonces[nonce], Errors.SIPA__NonceAlreadyUsed());

    bytes32 digest = MessageHashUtils.toEthSignedMessageHash(
      keccak256(abi.encode(address(this), block.chainid, target, token, nonce))
    );
    require(ECDSA.recover(digest, signature) == _args().recoveryAddress, Errors.SIPA__InvalidSignature());

    usedNonces[nonce] = true;
    IERC20(token).safeTransfer(target, balance);
  }

  /// @notice Just like recoverERC20 but for ETH.
  function recoverETH(bytes calldata signature, address target, bytes32 nonce) public {
    uint256 balance = address(this).balance;
    require(balance > 0, Errors.SIPA__EmptyBalance());
    require(!usedNonces[nonce], Errors.SIPA__NonceAlreadyUsed());

    bytes32 digest =
      MessageHashUtils.toEthSignedMessageHash(keccak256(abi.encode(address(this), block.chainid, target, nonce)));
    require(ECDSA.recover(digest, signature) == _args().recoveryAddress, Errors.SIPA__InvalidSignature());

    usedNonces[nonce] = true;
    (bool success,) = target.call{value: balance}("");
    require(success, Errors.SIPA__EthTransferFailed());
  }

  /// @dev Decode the clone's immutable args from its own bytecode. The bare implementation has none (and never
  ///      holds funds), so it reverts.
  function _args() private view returns (Args memory) {
    require(address(this) != IMPLEMENTATION, Errors.SIPA__NotClone());
    return abi.decode(Clones.fetchCloneArgs(address(this)), (Args));
  }
}
