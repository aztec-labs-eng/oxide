// SPDX-License-Identifier: Apache-2.0
// Copyright 2025 Aztec Labs.
pragma solidity >=0.8.27;

import {Ownable} from "@oz/access/Ownable.sol";
import {IERC20} from "@oz/token/ERC20/IERC20.sol";
import {SafeERC20} from "@oz/token/ERC20/utils/SafeERC20.sol";
import {ISubsidyManager} from "./interfaces/ISubsidyManager.sol";
import {ITippedPortal} from "@core/interfaces/ITippedPortal.sol";
import {Errors} from "@periphery/Errors.sol";

/**
 * @title CappedTipMatchSubsidyManager
 * @notice Subsidy policy that tops each processor / prover reward up by a flat base plus a
 *         proportional match of the operation's tip, capped and drawn from a per-selector budget:
 *         `subsidy = min(base + tip * matchBps / 10_000, max)`, paid only while the budget covers it.
 */
contract CappedTipMatchSubsidyManager is ISubsidyManager, Ownable {
  using SafeERC20 for IERC20;

  struct Config {
    uint256 base;
    uint256 matchBps;
    uint256 max;
  }

  address public immutable PORTAL;
  address public immutable POOL;
  IERC20 public immutable TOKEN;

  mapping(bytes4 selector => Config config) public $processorConfig;
  mapping(bytes4 selector => Config config) public $proverConfig;

  event ProcessorConfigSet(bytes4 indexed selector, uint256 base, uint256 matchBps, uint256 max);
  event ProverConfigSet(bytes4 indexed selector, uint256 base, uint256 matchBps, uint256 max);

  constructor(address _owner, address _portal) Ownable(_owner) {
    ITippedPortal portal = ITippedPortal(_portal);
    PORTAL = _portal;
    POOL = portal.POOL();
    TOKEN = portal.UNDERLYING();
  }

  function setProcessorConfig(bytes4 _selector, uint256 _base, uint256 _matchBps, uint256 _max) external onlyOwner {
    $processorConfig[_selector] = Config({base: _base, matchBps: _matchBps, max: _max});
    emit ProcessorConfigSet(_selector, _base, _matchBps, _max);
  }

  function setProverConfig(bytes4 _selector, uint256 _base, uint256 _matchBps, uint256 _max) external onlyOwner {
    $proverConfig[_selector] = Config({base: _base, matchBps: _matchBps, max: _max});
    emit ProverConfigSet(_selector, _base, _matchBps, _max);
  }

  // TODO(GK-804): deposit subsidies are unimplemented and always 0.
  // https://linear.app/aztec-labs/issue/GK-804
  function depositSubsidy(
    address, /* _portal */
    IERC20, /* _token */
    uint256 /* _fee */
  )
    external
    pure
    override
    returns (uint256)
  {
    return 0;
  }

  function withdrawalSubsidy(
    address _portal,
    ITippedPortal.RewardContext calldata _context,
    uint256 _totalProcessorSubsidy
  ) external view override returns (uint256) {
    return _computeSubsidy(_portal, $processorConfig[_context.operationSelector], _context.tip, _totalProcessorSubsidy);
  }

  function proverSubsidy(address _portal, ITippedPortal.RewardContext calldata _context, uint256 _totalProverSubsidy)
    external
    view
    override
    returns (uint256)
  {
    return _computeSubsidy(_portal, $proverConfig[_context.operationSelector], _context.tip, _totalProverSubsidy);
  }

  function batchWithdrawalSubsidy(address, ITippedPortal.RewardContext[] memory, bool, address)
    external
    pure
    override
    returns (uint256)
  {
    return 0;
  }

  function batchProverSubsidy(address, ITippedPortal.RewardContext[] memory, bool, address)
    external
    pure
    override
    returns (uint256)
  {
    return 0;
  }

  function release(IERC20 _token, uint256 _amount, address _to) external override {
    require(msg.sender == POOL, Errors.CappedTipMatchSubsidyManager__UnauthorizedPool());
    require(address(_token) == address(TOKEN), Errors.CappedTipMatchSubsidyManager__WrongToken());
    _token.safeTransfer(_to, _amount);
  }

  function _computeSubsidy(address _portal, Config storage _cfg, uint256 _tip, uint256 _totalAlreadyAllocated)
    internal
    view
    returns (uint256)
  {
    require(_portal == PORTAL, Errors.CappedTipMatchSubsidyManager__WrongPortal());
    uint256 computed = _cfg.base + (_tip * _cfg.matchBps) / 10_000;
    if (computed > _cfg.max) {
      computed = _cfg.max;
    }
    uint256 availableBudget = TOKEN.balanceOf(address(this));
    if (availableBudget >= _totalAlreadyAllocated + computed) {
      return computed;
    }
    return 0;
  }
}
