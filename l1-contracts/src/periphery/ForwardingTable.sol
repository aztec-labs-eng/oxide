// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

import {Ownable} from "@openzeppelin/contracts/access/Ownable.sol";
import {IOxidePortal} from "@core/interfaces/IOxidePortal.sol";
import {IForwardingTable} from "@periphery/interfaces/IForwardingTable.sol";
import {SIPABase} from "@periphery/SIPABase.sol";
import {Errors} from "@periphery/Errors.sol";

contract ForwardingTable is IForwardingTable, Ownable {
  struct Fees {
    uint128 beneficiaryFee;
    uint128 sweepTip;
  }

  struct Row {
    IOxidePortal portal;
    mapping(SIPABase.Intent intent => Fees fees) intents;
  }

  uint256 public immutable ROLLUP_VERSION;

  address public $beneficiary;

  mapping(address token => Row row) public $rows;

  constructor(address _owner, uint256 _rollupVersion, address _beneficiary, bytes memory _initialRows) Ownable(_owner) {
    ROLLUP_VERSION = _rollupVersion;
    _setBeneficiary(_beneficiary);
    InitialRow[] memory rows = abi.decode(_initialRows, (InitialRow[]));
    for (uint256 i = 0; i < rows.length; i++) {
      _setRow(rows[i].token, rows[i].portal, rows[i].intents);
    }
  }

  function rowFor(address _token, SIPABase.Intent _intent)
    external
    view
    returns (IOxidePortal portal, address beneficiary, uint128 beneficiaryFee, uint128 sweepTip)
  {
    Row storage row = $rows[_token];
    require(address(row.portal) != address(0), Errors.ForwardingTable__TokenNotListed(_token));
    Fees memory fees = row.intents[_intent];
    require(fees.sweepTip > 0, Errors.ForwardingTable__IntentNotListed(_token, uint8(_intent)));
    return (row.portal, $beneficiary, fees.beneficiaryFee, fees.sweepTip);
  }

  function setRow(address _token, IOxidePortal _portal, IntentFees[] calldata _intents) external onlyOwner {
    _setRow(_token, _portal, _intents);
  }

  function removeRow(address _token) external onlyOwner {
    require(address($rows[_token].portal) != address(0), Errors.ForwardingTable__TokenNotListed(_token));
    _clearIntents(_token);
    delete $rows[_token];
    emit RowRemoved(_token);
  }

  function setBeneficiary(address _beneficiary) external onlyOwner {
    _setBeneficiary(_beneficiary);
  }

  function _setRow(address _token, IOxidePortal _portal, IntentFees[] memory _intents) private {
    _checkPortal(_token, _portal);
    _clearIntents(_token);
    $rows[_token].portal = _portal;
    _writeIntents(_token, _intents);
    emit RowSet(_token, address(_portal), _intents);
  }

  function _checkPortal(address _token, IOxidePortal _portal) private view {
    require(address(_portal) != address(0), Errors.ForwardingTable__ZeroPortal());
    address underlying = address(_portal.UNDERLYING());
    require(underlying == _token, Errors.ForwardingTable__TokenNotPortalUnderlying(_token, underlying));
    uint256 portalVersion = _portal.ROLLUP_VERSION();
    require(
      portalVersion == ROLLUP_VERSION, Errors.ForwardingTable__RollupVersionMismatch(portalVersion, ROLLUP_VERSION)
    );
  }

  function _writeIntents(address _token, IntentFees[] memory _intents) private {
    Row storage row = $rows[_token];
    bool[] memory seen = new bool[](uint256(type(SIPABase.Intent).max) + 1);
    for (uint256 i = 0; i < _intents.length; i++) {
      IntentFees memory entry = _intents[i];
      require(entry.intent != SIPABase.Intent.None, Errors.ForwardingTable__NoneIntent());
      require(!seen[uint8(entry.intent)], Errors.ForwardingTable__DuplicateIntent(uint8(entry.intent)));
      require(entry.sweepTip > 0, Errors.ForwardingTable__ZeroSweepTip());
      seen[uint8(entry.intent)] = true;
      row.intents[entry.intent] = Fees({beneficiaryFee: entry.beneficiaryFee, sweepTip: entry.sweepTip});
    }
  }

  function _clearIntents(address _token) private {
    Row storage row = $rows[_token];
    for (uint256 i = 0; i <= uint256(type(SIPABase.Intent).max); i++) {
      delete row.intents[SIPABase.Intent(i)];
    }
  }

  function _setBeneficiary(address _beneficiary) private {
    require(_beneficiary != address(0), Errors.ForwardingTable__ZeroBeneficiary());
    emit BeneficiaryUpdated($beneficiary, _beneficiary);
    $beneficiary = _beneficiary;
  }
}
