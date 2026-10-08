// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

import {Ownable} from "@openzeppelin/contracts/access/Ownable.sol";
import {IOxidePortal} from "@core/interfaces/IOxidePortal.sol";
import {IForwardingTable} from "@periphery/interfaces/IForwardingTable.sol";
import {Errors} from "@periphery/Errors.sol";

contract ForwardingTable is IForwardingTable, Ownable {
  struct PendingRow {
    Row row;
    uint256 readyAt;
  }

  struct PendingBeneficiary {
    address beneficiary;
    uint256 readyAt;
  }

  uint256 public immutable ROLLUP_VERSION;

  uint256 public immutable CHANGE_DELAY;

  address public beneficiary;

  mapping(address token => Row row) public rows;

  mapping(address token => bool listed) public everListed;

  mapping(address token => PendingRow pending) private $pendingRows;

  PendingBeneficiary private $pendingBeneficiary;

  constructor(address owner, uint256 rollupVersion, uint256 changeDelay, address beneficiary_) Ownable(owner) {
    ROLLUP_VERSION = rollupVersion;
    CHANGE_DELAY = changeDelay;
    _applyBeneficiary(beneficiary_);
  }

  function rowFor(address token)
    external
    view
    returns (IOxidePortal portal, uint256 tip, uint256 depositFee, uint256 withdrawalFee, address beneficiary_)
  {
    Row memory row = rows[token];
    require(_isListed(row), Errors.ForwardingTable__TokenNotListed(token));
    return (row.portal, row.tip, row.depositFee, row.withdrawalFee, beneficiary);
  }

  function pendingRowFor(address token) external view returns (Row memory row, uint256 readyAt) {
    PendingRow memory pending = $pendingRows[token];
    return (pending.row, pending.readyAt);
  }

  function pendingBeneficiary() external view returns (address beneficiary_, uint256 readyAt) {
    return ($pendingBeneficiary.beneficiary, $pendingBeneficiary.readyAt);
  }

  function setRow(address token, IOxidePortal portal, uint256 tip, uint256 depositFee, uint256 withdrawalFee)
    external
    onlyOwner
  {
    require(address(portal) != address(0), Errors.ForwardingTable__ZeroPortal());
    require(tip > 0, Errors.ForwardingTable__ZeroTip());
    address underlying = address(portal.UNDERLYING());
    require(underlying == token, Errors.ForwardingTable__TokenNotPortalUnderlying(token, underlying));
    uint256 portalVersion = portal.ROLLUP_VERSION();
    require(
      portalVersion == ROLLUP_VERSION, Errors.ForwardingTable__RollupVersionMismatch(portalVersion, ROLLUP_VERSION)
    );

    Row memory row = Row({portal: portal, tip: tip, depositFee: depositFee, withdrawalFee: withdrawalFee});
    if (CHANGE_DELAY == 0 || !everListed[token]) {
      _applyRow(token, row);
      return;
    }

    uint256 readyAt = block.timestamp + CHANGE_DELAY;
    $pendingRows[token] = PendingRow({row: row, readyAt: readyAt});
    emit RowChangeQueued(token, address(portal), tip, depositFee, withdrawalFee, readyAt);
  }

  function applyRowChange(address token) external {
    PendingRow memory pending = $pendingRows[token];
    require(pending.readyAt != 0, Errors.ForwardingTable__NoPendingRowChange(token));
    require(block.timestamp >= pending.readyAt, Errors.ForwardingTable__ChangeNotReady(pending.readyAt));
    _applyRow(token, pending.row);
  }

  function cancelRowChange(address token) external onlyOwner {
    require($pendingRows[token].readyAt != 0, Errors.ForwardingTable__NoPendingRowChange(token));
    delete $pendingRows[token];
    emit RowChangeCancelled(token);
  }

  function removeRow(address token) external onlyOwner {
    require(_isListed(rows[token]), Errors.ForwardingTable__TokenNotListed(token));
    delete rows[token];
    delete $pendingRows[token];
    emit RowRemoved(token);
  }

  function setBeneficiary(address beneficiary_) external onlyOwner {
    require(beneficiary_ != address(0), Errors.ForwardingTable__ZeroBeneficiary());
    if (CHANGE_DELAY == 0) {
      _applyBeneficiary(beneficiary_);
      return;
    }

    uint256 readyAt = block.timestamp + CHANGE_DELAY;
    $pendingBeneficiary = PendingBeneficiary({beneficiary: beneficiary_, readyAt: readyAt});
    emit BeneficiaryChangeQueued(beneficiary_, readyAt);
  }

  function applyBeneficiaryChange() external {
    PendingBeneficiary memory pending = $pendingBeneficiary;
    require(pending.readyAt != 0, Errors.ForwardingTable__NoPendingBeneficiaryChange());
    require(block.timestamp >= pending.readyAt, Errors.ForwardingTable__ChangeNotReady(pending.readyAt));
    _applyBeneficiary(pending.beneficiary);
  }

  function cancelBeneficiaryChange() external onlyOwner {
    address queued = $pendingBeneficiary.beneficiary;
    require($pendingBeneficiary.readyAt != 0, Errors.ForwardingTable__NoPendingBeneficiaryChange());
    delete $pendingBeneficiary;
    emit BeneficiaryChangeCancelled(queued);
  }

  function _applyRow(address token, Row memory row) private {
    delete $pendingRows[token];
    everListed[token] = true;
    rows[token] = row;
    emit RowSet(token, address(row.portal), row.tip, row.depositFee, row.withdrawalFee);
  }

  function _applyBeneficiary(address beneficiary_) private {
    require(beneficiary_ != address(0), Errors.ForwardingTable__ZeroBeneficiary());
    delete $pendingBeneficiary;
    emit BeneficiaryUpdated(beneficiary, beneficiary_);
    beneficiary = beneficiary_;
  }

  function _isListed(Row memory row) private pure returns (bool) {
    return address(row.portal) != address(0);
  }
}
