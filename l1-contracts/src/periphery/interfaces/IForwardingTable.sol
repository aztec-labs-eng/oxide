// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

import {IOxidePortal} from "@core/interfaces/IOxidePortal.sol";

interface IForwardingTable {
  struct Row {
    IOxidePortal portal;
    uint256 tip;
    uint256 depositFee;
    uint256 withdrawalFee;
  }

  event RowSet(address indexed token, address indexed portal, uint256 tip, uint256 depositFee, uint256 withdrawalFee);

  event RowChangeQueued(
    address indexed token,
    address indexed portal,
    uint256 tip,
    uint256 depositFee,
    uint256 withdrawalFee,
    uint256 readyAt
  );

  event RowChangeCancelled(address indexed token);

  event RowRemoved(address indexed token);

  event BeneficiaryUpdated(address indexed previous, address indexed current);

  event BeneficiaryChangeQueued(address indexed beneficiary, uint256 readyAt);

  event BeneficiaryChangeCancelled(address indexed beneficiary);

  function ROLLUP_VERSION() external view returns (uint256);

  function CHANGE_DELAY() external view returns (uint256);

  function $beneficiary() external view returns (address);

  function $everListed(address _token) external view returns (bool);

  function rowFor(address _token)
    external
    view
    returns (IOxidePortal portal, uint256 tip, uint256 depositFee, uint256 withdrawalFee, address beneficiary);

  function pendingRowFor(address _token) external view returns (Row memory row, uint256 readyAt);

  function pendingBeneficiary() external view returns (address beneficiary, uint256 readyAt);

  function setRow(address _token, IOxidePortal _portal, uint256 _tip, uint256 _depositFee, uint256 _withdrawalFee)
    external;

  function applyRowChange(address _token) external;

  function cancelRowChange(address _token) external;

  function removeRow(address _token) external;

  function setBeneficiary(address _beneficiary) external;

  function applyBeneficiaryChange() external;

  function cancelBeneficiaryChange() external;
}
