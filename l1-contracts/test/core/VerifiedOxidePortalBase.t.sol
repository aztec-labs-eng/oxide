// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;
import {StdStorage, stdStorage} from "forge-std/Test.sol";
import {VerifiedOxidePortal} from "@core/VerifiedOxidePortal.sol";
import {IVerifier} from "@aztec/core/interfaces/IVerifier.sol";
import {IRegistry} from "@aztec/governance/interfaces/IRegistry.sol";
import {IERC20} from "@oz/token/ERC20/IERC20.sol";
import {IPortalUnderTest, PortalHarness} from "@test/core/OxidePortalBase.t.sol";

abstract contract VerifiedOxidePortalBase is PortalHarness {
  using stdStorage for StdStorage;

  bytes32 internal constant DEPOSIT_AUTH = bytes32(uint256(0xDA));

  function _buildPortal(address _underlying) internal override returns (IPortalUnderTest) {
    return _buildPortal(_underlying, DEPOSIT_AUTH);
  }

  function _buildPortal(address _underlying, bytes32 _depositAuth) internal returns (IPortalUnderTest) {
    return IPortalUnderTest(
      address(
        new VerifiedOxidePortal(
          teeRegistry,
          IERC20(_underlying),
          IRegistry(address(registry)),
          ROLLUP_VERSION,
          VerifiedOxidePortal.RefundVerifiers({
            frozenNotes: IVerifier(address(frozenNotesRefundVerifier)),
            frozenDeposits: IVerifier(address(frozenDepositsRefundVerifier)),
            unprocessedDeposit: IVerifier(address(unprocessedDepositRefundVerifier))
          }),
          TX_AMOUNT_CAP,
          _depositAuth
        )
      )
    );
  }

  function _recordDeposit(bytes32 _messageHash, uint256 _messageLeafIndex) internal override {
    stdstore.target(address(portal))
      .sig(portal.$depositMessageIndex.selector)
      .with_key(_messageHash)
      .checked_write(_messageLeafIndex + 1);
  }
}
