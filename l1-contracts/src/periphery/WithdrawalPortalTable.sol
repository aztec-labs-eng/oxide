// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

import {Ownable} from "@oz/access/Ownable.sol";
import {IOxidePortal} from "@core/interfaces/IOxidePortal.sol";
import {IWithdrawalPortalTable} from "@periphery/interfaces/IWithdrawalPortalTable.sol";
import {Errors} from "@periphery/Errors.sol";

contract WithdrawalPortalTable is IWithdrawalPortalTable, Ownable {
  struct Row {
    uint128 fee;
    bool listed;
  }

  address public $beneficiary;

  mapping(IOxidePortal portal => Row row) internal $rows;

  constructor(address _owner, address _beneficiary, InitialRow[] memory _rows) Ownable(_owner) {
    _setBeneficiary(_beneficiary);
    for (uint256 i = 0; i < _rows.length; i++) {
      _addRow(_rows[i].portal, _rows[i].fee);
    }
  }

  function rowFor(IOxidePortal _portal) external view returns (uint128 fee, address beneficiary) {
    Row memory row = $rows[_portal];
    require(row.listed, Errors.WithdrawalPortalTable__PortalNotListed(address(_portal)));
    return (row.fee, $beneficiary);
  }

  function addRow(IOxidePortal _portal, uint128 _fee) external onlyOwner {
    _addRow(_portal, _fee);
  }

  function setBeneficiary(address _beneficiary) external onlyOwner {
    _setBeneficiary(_beneficiary);
  }

  function _addRow(IOxidePortal _portal, uint128 _fee) private {
    require(address(_portal) != address(0), Errors.WithdrawalPortalTable__ZeroPortal());
    require(!$rows[_portal].listed, Errors.WithdrawalPortalTable__PortalAlreadyListed(address(_portal)));
    $rows[_portal] = Row({fee: _fee, listed: true});
    emit RowAdded(address(_portal), _fee);
  }

  function _setBeneficiary(address _beneficiary) private {
    require(_beneficiary != address(0), Errors.WithdrawalPortalTable__ZeroBeneficiary());
    emit BeneficiaryUpdated($beneficiary, _beneficiary);
    $beneficiary = _beneficiary;
  }
}
