// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {IDepositPool} from "./interfaces/IDepositPool.sol";
import {SIPAFactory} from "./SIPAFactory.sol";
import {SIPABase} from "./SIPABase.sol";
import {INameRegistry, DomainAuth} from "./interfaces/INameRegistry.sol";
import {IRegistrationController, SignedTerms} from "./interfaces/IRegistrationController.sol";
import {Errors} from "@periphery/Errors.sol";

/// @title RegistrationRouter
/// @notice Permissionless one-transaction helper for a self-custody registration: it pulls the funding tokens,
///         deploys the registration SIPA, and sweeps it with the caller as relayer. A registration SIPA is normally
///         swept by a relayer watching the L2 broadcast; this is the fallback for when none does.
/// @dev Holds no authority of its own. The controller re-verifies the SIPA and the owner's consent and the name
///      registry re-verifies the claim, so nothing here is trusted.
contract RegistrationRouter {
  using SafeERC20 for IERC20;

  /// @notice Registry this helper reads the blessed registration controller off. Pinned at deployment.
  INameRegistry public immutable NAME_REGISTRY;

  /// @param nameRegistry The name registry to register against. Reverts if zero.
  constructor(INameRegistry nameRegistry) {
    require(address(nameRegistry) != address(0), Errors.RegistrationRouter__ZeroNameRegistry());
    NAME_REGISTRY = nameRegistry;
  }

  /// @notice Arguments to `register`.
  /// @param recoveryAddress Holder of the SIPA's recovery key.
  /// @param pool Deposit pool whose blessed registration implementation the SIPA clones.
  /// @param resweepable Whether the SIPA may be swept more than once.
  /// @param token Token pulled from the caller to fund the SIPA.
  /// @param amount Amount of `token` to pull; must be non-zero.
  /// @param registrationData The committed registration payload. The SIPA's `intentHash` is its keccak256.
  /// @param consentSig Owner's consent signature over the record and the settling SIPA address.
  /// @param domainAuth Domain owner's NameClaim authorization, consumed by the name registry.
  /// @param signedTerms Optional operator-signed fee schedule; an empty `signature` selects the immutable schedule.
  /// @dev The rollup version is read off `pool` rather than supplied, since the sweep requires the two to agree.
  struct RegisterParams {
    address recoveryAddress;
    address pool;
    bool resweepable;
    address token;
    uint256 amount;
    bytes registrationData;
    bytes consentSig;
    DomainAuth domainAuth;
    SignedTerms signedTerms;
  }

  /// @notice Deploy the registration SIPA, fund it from the caller, and sweep it with the caller as relayer, so the
  ///         caller both funds the registration and collects the relayer fee.
  /// @param p Plumbing, funding and payload for the registration.
  /// @return sipa The deployed registration SIPA.
  /// @dev Reverts on a zero amount, or when `p.pool` has no blessed registration implementation. The clone is
  ///      deployed through the factory the blessed controller pins, so it passes that controller's caller check by
  ///      construction.
  function register(RegisterParams calldata p) external returns (address sipa) {
    require(p.amount > 0, Errors.RegistrationRouter__ZeroAmount());

    IRegistrationController controller = IRegistrationController(NAME_REGISTRY.registrationController());
    SIPAFactory factory = SIPAFactory(controller.SIPA_FACTORY());
    address implementation = factory.implementationFor(p.pool, SIPABase.Intent.Registration);
    require(implementation != address(0), Errors.RegistrationRouter__NoImplementationForPool(p.pool));
    sipa = factory.deploySIPA(
      implementation,
      keccak256(p.registrationData),
      p.recoveryAddress,
      IDepositPool(p.pool).rollupVersion(),
      p.resweepable
    );

    IERC20(p.token).safeTransferFrom(msg.sender, sipa, p.amount);
    SIPABase(sipa).sweep(p.token, msg.sender, p.registrationData, abi.encode(p.consentSig, p.domainAuth, p.signedTerms));
  }
}
