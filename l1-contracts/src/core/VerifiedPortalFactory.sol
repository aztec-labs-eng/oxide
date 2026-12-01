// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.28;
import {IVerifier} from "@aztec/core/interfaces/IVerifier.sol";
import {IRegistry} from "@aztec/governance/interfaces/IRegistry.sol";
import {Ownable} from "@oz/access/Ownable.sol";
import {IERC20} from "@oz/token/ERC20/IERC20.sol";
import {Create2} from "@oz/utils/Create2.sol";
import {VerifiedOxidePortal} from "./VerifiedOxidePortal.sol";
import {IPortalFactory} from "./interfaces/IPortalFactory.sol";
import {ITeeRegistry} from "@core/interfaces/ITeeRegistry.sol";
import {Errors} from "@core/lib/Errors.sol";

contract VerifiedPortalFactory is Ownable, IPortalFactory {
  ITeeRegistry public immutable TEE_REGISTRY;
  IRegistry public immutable REGISTRY;
  uint256 public immutable ROLLUP_VERSION;
  IVerifier public immutable FROZEN_NOTES_REFUND_VERIFIER;
  IVerifier public immutable FROZEN_DEPOSITS_REFUND_VERIFIER;
  IVerifier public immutable UNPROCESSED_DEPOSIT_REFUND_VERIFIER;

  bytes32 public constant PORTAL_SALT = bytes32(0);

  // solhint-disable-next-line oxide/no-comments
  /**
   * @dev The portal's constructor reads its L2 token from here. A constructor argument would change the portal's
   * address, which the L2 token's address commits to.
   */
  bytes32 internal transient $pendingL2Token;

  event PortalDeployed(
    address indexed portal, IERC20 indexed underlying, bytes32 l2Token, uint128 txAmountCap, bytes32 depositAuth
  );

  constructor(
    address _owner,
    ITeeRegistry _teeRegistry,
    IRegistry _registry,
    uint256 _rollupVersion,
    VerifiedOxidePortal.RefundVerifiers memory _verifiers
  ) Ownable(_owner) {
    require(_teeRegistry.ROLLUP_VERSION() == _rollupVersion, Errors.PortalFactory__RollupVersionMismatch());
    TEE_REGISTRY = _teeRegistry;
    REGISTRY = _registry;
    ROLLUP_VERSION = _rollupVersion;
    FROZEN_NOTES_REFUND_VERIFIER = _verifiers.frozenNotes;
    FROZEN_DEPOSITS_REFUND_VERIFIER = _verifiers.frozenDeposits;
    UNPROCESSED_DEPOSIT_REFUND_VERIFIER = _verifiers.unprocessedDeposit;
  }

  function pendingL2Token() external view override(IPortalFactory) returns (bytes32) {
    return $pendingL2Token;
  }

  function deployPortal(IERC20 _underlying, bytes32 _l2Token, uint128 _txAmountCap, bytes32 _depositAuth)
    external
    onlyOwner
    returns (VerifiedOxidePortal portal)
  {
    require(_l2Token != bytes32(0), Errors.PortalFactory__ZeroL2Token());
    $pendingL2Token = _l2Token;
    portal = VerifiedOxidePortal(Create2.deploy(0, PORTAL_SALT, _initCode(_underlying, _txAmountCap, _depositAuth)));
    $pendingL2Token = bytes32(0);
    emit PortalDeployed(address(portal), _underlying, _l2Token, _txAmountCap, _depositAuth);
  }

  function predictPortalAddress(IERC20 _underlying, uint128 _txAmountCap, bytes32 _depositAuth)
    external
    view
    returns (address)
  {
    return Create2.computeAddress(PORTAL_SALT, keccak256(_initCode(_underlying, _txAmountCap, _depositAuth)));
  }

  function _initCode(IERC20 _underlying, uint128 _txAmountCap, bytes32 _depositAuth)
    internal
    view
    returns (bytes memory)
  {
    return abi.encodePacked(
      type(VerifiedOxidePortal).creationCode,
      abi.encode(
        TEE_REGISTRY,
        _underlying,
        REGISTRY,
        ROLLUP_VERSION,
        VerifiedOxidePortal.RefundVerifiers({
          frozenNotes: FROZEN_NOTES_REFUND_VERIFIER,
          frozenDeposits: FROZEN_DEPOSITS_REFUND_VERIFIER,
          unprocessedDeposit: UNPROCESSED_DEPOSIT_REFUND_VERIFIER
        }),
        _txAmountCap,
        _depositAuth
      )
    );
  }
}
