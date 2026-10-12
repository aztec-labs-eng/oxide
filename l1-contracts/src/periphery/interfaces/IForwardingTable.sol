// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

import {IOxidePortal} from "@core/interfaces/IOxidePortal.sol";

interface IForwardingTable {
  struct Row {
    IOxidePortal portal;
    uint128 tip;
    uint128 depositFee;
  }

  struct InitialRow {
    address token;
    IOxidePortal portal;
    uint128 tip;
    uint128 depositFee;
  }

  event RowSet(address indexed token, address indexed portal, uint128 tip, uint128 depositFee);

  event RowRemoved(address indexed token);

  event BeneficiaryUpdated(address indexed previous, address indexed current);

  function ROLLUP_VERSION() external view returns (uint256);

  function $beneficiary() external view returns (address);

  function rowFor(address _token)
    external
    view
    returns (IOxidePortal portal, uint128 tip, uint128 depositFee, address beneficiary);

  function setRow(address _token, IOxidePortal _portal, uint128 _tip, uint128 _depositFee) external;

  function removeRow(address _token) external;

  function setBeneficiary(address _beneficiary) external;
}
