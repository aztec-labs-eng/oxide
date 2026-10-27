// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

import {IOxidePortal} from "@core/interfaces/IOxidePortal.sol";

interface IWithdrawalPortalTable {
  struct InitialRow {
    IOxidePortal portal;
    uint128 fee;
  }

  event RowAdded(address indexed portal, uint128 fee);

  event BeneficiaryUpdated(address indexed previous, address indexed current);

  function rowFor(IOxidePortal _portal) external view returns (uint128 fee, address beneficiary);

  function addRow(IOxidePortal _portal, uint128 _fee) external;

  function setBeneficiary(address _beneficiary) external;
}
