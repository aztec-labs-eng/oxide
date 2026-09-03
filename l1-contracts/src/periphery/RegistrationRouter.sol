// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {SIPAFactory} from "./SIPAFactory.sol";
import {SIPABase} from "./SIPABase.sol";
import {IPoolRegistry} from "./interfaces/IPoolRegistry.sol";
import {INameRegistry, DomainAuth} from "./interfaces/INameRegistry.sol";
import {IRegistrationController, SignedTerms} from "./interfaces/IRegistrationController.sol";
import {Errors} from "@periphery/Errors.sol";

/// @notice A permissionless one-transaction helper for a self-custody registration deposit: it pulls the tokens,
///         deploys the registration SIPA clone, and sweeps it with the caller as relayer. It holds no authority — the
///         controller re-verifies the SIPA and the consent, and the name registry the claim — so it is a convenience
/// only. EIP-7702 batching can replace it.
///         Fallback only: registration SIPAs are normally swept by a relayer that watches the L2 broadcast (like
///         deposits), so the relayer serves the registration intent too. This is the self-sweep for when none does.
contract RegistrationRouter {
  using SafeERC20 for IERC20;

  /// @dev The SIPA plumbing (`recoveryAddress` + version/pool/fee-store/resweepable), the funding token and amount,
  ///      and the registration payload the sweep forwards. `registrationData` is the intent record the SIPA commits to
  ///      (its `intentHash` is `keccak256(registrationData)`);
  /// `consentSig`/`domainAuth`/`signedTerms`/`bindingUserOpSig` are the sweep's revealed proofs.
  struct RegisterParams {
    address recoveryAddress;
    uint256 rollupVersion;
    address depositPool;
    address depositFeeStore;
    bool resweepable;
    address token;
    uint256 amount;
    address subsidyManager;
    bytes registrationData;
    bytes consentSig;
    DomainAuth domainAuth;
    SignedTerms signedTerms;
    bytes bindingUserOpSig;
  }

  /// @notice Deploy the registration SIPA, fund it from `msg.sender`, and sweep it with `msg.sender` as relayer, so
  ///         the sender both funds and is paid the relayer fee. The SIPA is deployed through the factory and
  ///         implementation pinned by the controller the name registry blesses, so `register` authenticates it as its
  /// own registration clone by construction.
  function register(RegisterParams calldata p) external returns (address sipa) {
    require(p.amount > 0, Errors.RegistrationRouter__ZeroAmount());

    INameRegistry nameRegistry = INameRegistry(IPoolRegistry(p.depositPool).NAME_REGISTRY());
    IRegistrationController controller = IRegistrationController(nameRegistry.registrationController());
    sipa = SIPAFactory(controller.SIPA_FACTORY())
      .deploySIPA(
        controller.REGISTRATION_SIPA_IMPLEMENTATION(),
        keccak256(p.registrationData),
        p.recoveryAddress,
        p.rollupVersion,
        p.depositPool,
        p.depositFeeStore,
        p.resweepable
      );

    IERC20(p.token).safeTransferFrom(msg.sender, sipa, p.amount);
    SIPABase(sipa)
      .sweep(
        p.token,
        msg.sender,
        p.subsidyManager,
        p.registrationData,
        abi.encode(p.consentSig, p.domainAuth, p.signedTerms, p.bindingUserOpSig)
      );
  }
}
