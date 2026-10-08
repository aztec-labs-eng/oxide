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

  function beneficiary() external view returns (address);

  function everListed(address token) external view returns (bool);

  function rowFor(address token)
    external
    view
    returns (IOxidePortal portal, uint256 tip, uint256 depositFee, uint256 withdrawalFee, address beneficiary);

  function pendingRowFor(address token) external view returns (Row memory row, uint256 readyAt);

  function pendingBeneficiary() external view returns (address beneficiary, uint256 readyAt);

  function setRow(address token, IOxidePortal portal, uint256 tip, uint256 depositFee, uint256 withdrawalFee) external;

  function applyRowChange(address token) external;

  function cancelRowChange(address token) external;

  function removeRow(address token) external;

  function setBeneficiary(address beneficiary) external;

  function applyBeneficiaryChange() external;

  function cancelBeneficiaryChange() external;
}
