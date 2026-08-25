// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

import {IERC20} from "@oz/token/ERC20/IERC20.sol";
import {SafeERC20} from "@oz/token/ERC20/utils/SafeERC20.sol";
import {IAccountRegistry} from "./interfaces/IAccountRegistry.sol";
import {IRegistrationController} from "./interfaces/IRegistrationController.sol";
import {IDepositPool} from "./interfaces/IDepositPool.sol";
import {Errors} from "@periphery/Errors.sol";

/**
 * @title RegistrationController
 * @notice Registration by deposit. The user funds their predicted 4337 account with the fee token, then one
 *         sponsored UserOp calls `registerAndDeposit`: the registration fee goes to `feeRecipient`, the name is
 *         written into the `AccountRegistry`, and the remainder bridges to L2 through the deposit pool. The fee is
 *         the sybil gate on sponsored signups; the UserOp signature is the owner's consent (`msg.sender` is the
 *         owner account by construction, because only the account's signed op reaches this call).
 *
 *         The flow lives here rather than in the registry because the registry must never be redeployed once names
 *         exist (a redeploy would re-pin every record). Everything likely to change — fee schedule, token support,
 *         deposit routing — sits in this replaceable contract: the domain owner swaps controllers with one
 *         `setRegistrationController` call and the registry only ever trusts the current one.
 */
contract RegistrationController is IRegistrationController {
  using SafeERC20 for IERC20;

  IAccountRegistry public immutable REGISTRY;
  IDepositPool public immutable POOL;
  /// @notice The only accepted fee token (mainnet DAI; a test mock elsewhere).
  IERC20 public immutable FEE_TOKEN;
  /// @notice Minimum amount bridged to L2, on top of the registration fee.
  uint256 public immutable REGISTRATION_MIN;
  /// @notice Fee paid to `feeRecipient`, sized to cover the paymaster gas and the sponsorship subsidy.
  uint256 public immutable REGISTRATION_FEE;
  /// @notice Dedicated, unfunded subsidy manager: `relayedDeposit` requires a nonzero one, and an unfunded
  ///         manager quotes a zero subsidy, so registration deposits draw no relayer subsidy.
  address public immutable SUBSIDY_MANAGER;
  /// @notice Canonical deposit fee store; `REGISTRATION_MIN` is sized above its fee.
  address public immutable DEPOSIT_FEE_STORE;

  /// @notice Receives the registration fee and the pool's deposit fee (the FPC funder); settable for an FPC roll.
  address public feeRecipient;

  event FeeRecipientChange(address oldFeeRecipient, address newFeeRecipient);

  constructor(
    IAccountRegistry _registry,
    IDepositPool _pool,
    IERC20 _feeToken,
    uint256 _registrationMin,
    uint256 _registrationFee,
    address _subsidyManager,
    address _depositFeeStore,
    address _feeRecipient
  ) {
    require(
      address(_registry) != address(0) && address(_pool) != address(0) && address(_feeToken) != address(0)
        && _subsidyManager != address(0) && _depositFeeStore != address(0),
      Errors.RegistrationController__ZeroAddress()
    );
    require(_feeRecipient != address(0), Errors.RegistrationController__ZeroFeeRecipient());
    REGISTRY = _registry;
    POOL = _pool;
    FEE_TOKEN = _feeToken;
    REGISTRATION_MIN = _registrationMin;
    REGISTRATION_FEE = _registrationFee;
    SUBSIDY_MANAGER = _subsidyManager;
    DEPOSIT_FEE_STORE = _depositFeeStore;
    feeRecipient = _feeRecipient;
  }

  /// @inheritdoc IRegistrationController
  function setFeeRecipient(address recipient) external override {
    require(msg.sender == REGISTRY.domainOwner(), Errors.RegistrationController__NotDomainOwner());
    require(recipient != address(0), Errors.RegistrationController__ZeroFeeRecipient());
    emit FeeRecipientChange(feeRecipient, recipient);
    feeRecipient = recipient;
  }

  /// @inheritdoc IRegistrationController
  function registerAndDeposit(
    uint256 amount,
    IAccountRegistry.RegistrationRecord calldata record,
    IAccountRegistry.DomainAuth calldata domainAuth
  ) external override {
    uint256 floor = REGISTRATION_MIN + REGISTRATION_FEE;
    require(amount >= floor, Errors.RegistrationController__BelowFloor(amount, floor));

    address recipient = feeRecipient;
    FEE_TOKEN.safeTransferFrom(msg.sender, recipient, REGISTRATION_FEE);
    uint256 depositAmount = amount - REGISTRATION_FEE;
    FEE_TOKEN.safeTransferFrom(msg.sender, address(this), depositAmount);

    REGISTRY.writeRegistration(msg.sender, record, domainAuth);

    FEE_TOKEN.forceApprove(address(POOL), depositAmount);
    // `feeRecipient` doubles as the deposit relayer, so the pool's deposit fee lands there too.
    POOL.relayedDeposit(
      address(FEE_TOKEN), recipient, depositAmount, record.recipientCommitment, SUBSIDY_MANAGER, DEPOSIT_FEE_STORE
    );
  }
}
