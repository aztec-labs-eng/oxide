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

  address public $beneficiary;

  mapping(address token => Row row) public $rows;

  mapping(address token => bool listed) public $everListed;

  mapping(address token => PendingRow pending) private $pendingRows;

  PendingBeneficiary private $pendingBeneficiary;

  constructor(address _owner, uint256 _rollupVersion, uint256 _changeDelay, address _beneficiary) Ownable(_owner) {
    ROLLUP_VERSION = _rollupVersion;
    CHANGE_DELAY = _changeDelay;
    _applyBeneficiary(_beneficiary);
  }

  function rowFor(address _token)
    external
    view
    returns (IOxidePortal portal, uint256 tip, uint256 depositFee, uint256 withdrawalFee, address beneficiary)
  {
    Row memory row = $rows[_token];
    require(_isListed(row), Errors.ForwardingTable__TokenNotListed(_token));
    return (row.portal, row.tip, row.depositFee, row.withdrawalFee, $beneficiary);
  }

  function pendingRowFor(address _token) external view returns (Row memory row, uint256 readyAt) {
    PendingRow memory pending = $pendingRows[_token];
    return (pending.row, pending.readyAt);
  }

  function pendingBeneficiary() external view returns (address beneficiary, uint256 readyAt) {
    return ($pendingBeneficiary.beneficiary, $pendingBeneficiary.readyAt);
  }

  function setRow(address _token, IOxidePortal _portal, uint256 _tip, uint256 _depositFee, uint256 _withdrawalFee)
    external
    onlyOwner
  {
    require(address(_portal) != address(0), Errors.ForwardingTable__ZeroPortal());
    require(_tip > 0, Errors.ForwardingTable__ZeroTip());
    address underlying = address(_portal.UNDERLYING());
    require(underlying == _token, Errors.ForwardingTable__TokenNotPortalUnderlying(_token, underlying));
    uint256 portalVersion = _portal.ROLLUP_VERSION();
    require(
      portalVersion == ROLLUP_VERSION, Errors.ForwardingTable__RollupVersionMismatch(portalVersion, ROLLUP_VERSION)
    );

    Row memory row = Row({portal: _portal, tip: _tip, depositFee: _depositFee, withdrawalFee: _withdrawalFee});
    if (CHANGE_DELAY == 0 || !$everListed[_token]) {
      _applyRow(_token, row);
      return;
    }

    uint256 readyAt = block.timestamp + CHANGE_DELAY;
    $pendingRows[_token] = PendingRow({row: row, readyAt: readyAt});
    emit RowChangeQueued(_token, address(_portal), _tip, _depositFee, _withdrawalFee, readyAt);
  }

  function applyRowChange(address _token) external {
    PendingRow memory pending = $pendingRows[_token];
    require(pending.readyAt != 0, Errors.ForwardingTable__NoPendingRowChange(_token));
    require(block.timestamp >= pending.readyAt, Errors.ForwardingTable__ChangeNotReady(pending.readyAt));
    _applyRow(_token, pending.row);
  }

  function cancelRowChange(address _token) external onlyOwner {
    require($pendingRows[_token].readyAt != 0, Errors.ForwardingTable__NoPendingRowChange(_token));
    delete $pendingRows[_token];
    emit RowChangeCancelled(_token);
  }

  function removeRow(address _token) external onlyOwner {
    require(_isListed($rows[_token]), Errors.ForwardingTable__TokenNotListed(_token));
    delete $rows[_token];
    delete $pendingRows[_token];
    emit RowRemoved(_token);
  }

  function setBeneficiary(address _beneficiary) external onlyOwner {
    require(_beneficiary != address(0), Errors.ForwardingTable__ZeroBeneficiary());
    if (CHANGE_DELAY == 0) {
      _applyBeneficiary(_beneficiary);
      return;
    }

    uint256 readyAt = block.timestamp + CHANGE_DELAY;
    $pendingBeneficiary = PendingBeneficiary({beneficiary: _beneficiary, readyAt: readyAt});
    emit BeneficiaryChangeQueued(_beneficiary, readyAt);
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

  function _applyRow(address _token, Row memory _row) private {
    delete $pendingRows[_token];
    $everListed[_token] = true;
    $rows[_token] = _row;
    emit RowSet(_token, address(_row.portal), _row.tip, _row.depositFee, _row.withdrawalFee);
  }

  function _applyBeneficiary(address _beneficiary) private {
    require(_beneficiary != address(0), Errors.ForwardingTable__ZeroBeneficiary());
    delete $pendingBeneficiary;
    emit BeneficiaryUpdated($beneficiary, _beneficiary);
    $beneficiary = _beneficiary;
  }

  function _isListed(Row memory _row) private pure returns (bool) {
    return address(_row.portal) != address(0);
  }
}
