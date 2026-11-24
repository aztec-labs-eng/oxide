// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

import {Ownable} from "@openzeppelin/contracts/access/Ownable.sol";
import {IOxidePortal} from "@core/interfaces/IOxidePortal.sol";
import {IForwardingTable} from "@periphery/interfaces/IForwardingTable.sol";
import {Errors} from "@periphery/Errors.sol";

// solhint-disable oxide/no-comments
/**
 * @notice Routes SIPA funds to the correct token portal. With multi-token support, a SIPA commits to a table instead
 * of a portal, allowing the SIPA address to accept any token on that table's list. Each row on ForwardingTable maps to
 * the portal that holds it. For each SIPA factory that a token row lists, the row also sets a sweep tip for relayers
 * and a fee for a 'beneficiary', as fixed amounts of the token. When a SIPA is swept, it reads the row with the factory
 * that made it. If the token or the SIPA's factory does not have a row, the sweep reverts and the funds stay in the
 * SIPA to be recovered.
 *
 * @notice The table owner can list a new token, a SIPA factory for a listed token, and change the fee beneficiary. The
 * beneficiary also gets the registration fee of each registration SIPA, minus the sweep tip. So a change of the
 * beneficiary also changes who gets the fee of a funded registration SIPA that is waiting to be swept. The table is
 * append-only, meaning the values of a row that already exists cannot change after a SIPA has already been funded and
 * is waiting to be swept. A new portal or a change in fees for a listed row would need a new table, and therefore new
 * SIPA addresses would be generated.
 * NOTE: The owner fully controls the beneficiary address and fee terms for new tokens that don't yet have a row
 * on the table. Anyone can deploy a table.
 */
// solhint-enable oxide/no-comments

contract ForwardingTable is IForwardingTable, Ownable {
  struct Fees {
    uint128 beneficiaryFee;
    uint128 sweepTip;
  }

  struct Row {
    IOxidePortal portal;
    mapping(address sipaFactory => Fees fees) fees;
  }

  uint256 public immutable ROLLUP_VERSION;

  address public $beneficiary;

  mapping(address token => Row row) public $rows;

  constructor(ConstructorArgs memory _args) Ownable(_args.owner) {
    ROLLUP_VERSION = _args.rollupVersion;
    _setBeneficiary(_args.beneficiary);
    for (uint256 i = 0; i < _args.rows.length; i++) {
      _addRow(_args.rows[i].token, _args.rows[i].portal, _args.rows[i].factories);
    }
  }

  function rowFor(address _token, address _sipaFactory)
    external
    view
    returns (IOxidePortal portal, address beneficiary, uint128 beneficiaryFee, uint128 sweepTip)
  {
    Row storage row = $rows[_token];
    portal = row.portal;
    require(address(portal) != address(0), Errors.ForwardingTable__TokenNotListed(_token));
    Fees memory fees = row.fees[_sipaFactory];
    require(fees.sweepTip > 0, Errors.ForwardingTable__FactoryNotListed(_token, _sipaFactory));
    return (portal, $beneficiary, fees.beneficiaryFee, fees.sweepTip);
  }

  function addRow(address _token, IOxidePortal _portal, FactoryFees[] calldata _factories) external onlyOwner {
    _addRow(_token, _portal, _factories);
  }

  function addFactories(address _token, FactoryFees[] calldata _factories) external onlyOwner {
    require(address($rows[_token].portal) != address(0), Errors.ForwardingTable__TokenNotListed(_token));
    _writeFees(_token, _factories);
    emit FactoriesAdded(_token, _factories);
  }

  function setBeneficiary(address _beneficiary) external onlyOwner {
    _setBeneficiary(_beneficiary);
  }

  function _addRow(address _token, IOxidePortal _portal, FactoryFees[] memory _factories) private {
    require(address($rows[_token].portal) == address(0), Errors.ForwardingTable__TokenAlreadyListed(_token));
    _checkPortal(_token, _portal);
    $rows[_token].portal = _portal;
    _writeFees(_token, _factories);
    emit RowAdded(_token, address(_portal), _factories);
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

  function _writeFees(address _token, FactoryFees[] memory _factories) private {
    require(_factories.length > 0, Errors.ForwardingTable__NoFactories());
    mapping(address sipaFactory => Fees fees) storage fees = $rows[_token].fees;
    for (uint256 i = 0; i < _factories.length; i++) {
      FactoryFees memory entry = _factories[i];
      require(entry.sipaFactory != address(0), Errors.ForwardingTable__ZeroFactory());
      require(
        fees[entry.sipaFactory].sweepTip == 0, Errors.ForwardingTable__FactoryAlreadyListed(_token, entry.sipaFactory)
      );
      require(entry.sweepTip > 0, Errors.ForwardingTable__ZeroSweepTip());
      fees[entry.sipaFactory] = Fees({beneficiaryFee: entry.beneficiaryFee, sweepTip: entry.sweepTip});
    }
  }

  function _setBeneficiary(address _beneficiary) private {
    require(_beneficiary != address(0), Errors.ForwardingTable__ZeroBeneficiary());
    emit BeneficiaryUpdated($beneficiary, _beneficiary);
    $beneficiary = _beneficiary;
  }
}
