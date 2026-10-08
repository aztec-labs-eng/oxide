// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

import {Ownable} from "@openzeppelin/contracts/access/Ownable.sol";
import {IOxidePortal} from "@core/interfaces/IOxidePortal.sol";
import {IForwardingTable} from "@periphery/interfaces/IForwardingTable.sol";
import {Errors} from "@periphery/Errors.sol";

contract ForwardingTable is IForwardingTable, Ownable {
  uint256 public immutable ROLLUP_VERSION;

  address public $beneficiary;

  mapping(address token => Row row) public $rows;

  constructor(address _owner, uint256 _rollupVersion, address _beneficiary, InitialRow[] memory _rows) Ownable(_owner) {
    ROLLUP_VERSION = _rollupVersion;
    _setBeneficiary(_beneficiary);
    for (uint256 i = 0; i < _rows.length; i++) {
      _setRow(_rows[i].token, _rows[i].portal, _rows[i].tip, _rows[i].depositFee);
    }
  }

  function rowFor(address _token)
    external
    view
    returns (IOxidePortal portal, uint128 tip, uint128 depositFee, address beneficiary)
  {
    Row memory row = $rows[_token];
    require(address(row.portal) != address(0), Errors.ForwardingTable__TokenNotListed(_token));
    return (row.portal, row.tip, row.depositFee, $beneficiary);
  }

  function setRow(address _token, IOxidePortal _portal, uint128 _tip, uint128 _depositFee) external onlyOwner {
    _setRow(_token, _portal, _tip, _depositFee);
  }

  function removeRow(address _token) external onlyOwner {
    require(address($rows[_token].portal) != address(0), Errors.ForwardingTable__TokenNotListed(_token));
    delete $rows[_token];
    emit RowRemoved(_token);
  }

  function setBeneficiary(address _beneficiary) external onlyOwner {
    _setBeneficiary(_beneficiary);
  }

  function _setRow(address _token, IOxidePortal _portal, uint128 _tip, uint128 _depositFee) private {
    require(address(_portal) != address(0), Errors.ForwardingTable__ZeroPortal());
    require(_tip > 0, Errors.ForwardingTable__ZeroTip());
    address underlying = address(_portal.UNDERLYING());
    require(underlying == _token, Errors.ForwardingTable__TokenNotPortalUnderlying(_token, underlying));
    uint256 portalVersion = _portal.ROLLUP_VERSION();
    require(
      portalVersion == ROLLUP_VERSION, Errors.ForwardingTable__RollupVersionMismatch(portalVersion, ROLLUP_VERSION)
    );

    $rows[_token] = Row({portal: _portal, tip: _tip, depositFee: _depositFee});
    emit RowSet(_token, address(_portal), _tip, _depositFee);
  }

  function _setBeneficiary(address _beneficiary) private {
    require(_beneficiary != address(0), Errors.ForwardingTable__ZeroBeneficiary());
    emit BeneficiaryUpdated($beneficiary, _beneficiary);
    $beneficiary = _beneficiary;
  }
}
