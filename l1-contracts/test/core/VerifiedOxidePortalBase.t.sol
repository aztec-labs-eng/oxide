// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;
import {VerifiedOxidePortal} from "@core/VerifiedOxidePortal.sol";
import {IVerifiedOxidePortal} from "@core/interfaces/IVerifiedOxidePortal.sol";
import {AuthorizationLib} from "@core/lib/AuthorizationLib.sol";
import {MessageRootLib} from "@core/lib/MessageRootLib.sol";
import {IVerifier} from "@aztec/core/interfaces/IVerifier.sol";
import {IRegistry} from "@aztec/governance/interfaces/IRegistry.sol";
import {IERC20} from "@oz/token/ERC20/IERC20.sol";
import {OutTree} from "@test/helpers/OutTree.sol";
import {IPortalUnderTest, PortalHarness} from "@test/core/OxidePortalBase.t.sol";

abstract contract VerifiedOxidePortalBase is PortalHarness {
  bytes32 internal constant DEPOSIT_AUTH = bytes32(uint256(0xDA));

  uint256 internal authorizationEpoch = 1 << 64;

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

  function _verifiedPortal() internal view returns (IVerifiedOxidePortal) {
    return IVerifiedOxidePortal(address(portal));
  }

  function _recordDeposit(bytes32 _messageHash, uint256 _messageLeafIndex) internal override {
    inbox.primeNext(_messageHash, _messageLeafIndex);
    _presentAuthorization(USER, bytes32(uint256(0xD3905)), 10 ether);
    vm.prank(USER);
    portal.deposit(bytes32(uint256(0xD3905)), 10 ether);
  }

  function _allowDeposit(address _depositor, bytes32 _recipientCommitment, uint256 _amount) internal override {
    _presentAuthorization(_depositor, _recipientCommitment, _amount);
  }

  function _presentAuthorization(address _depositor, bytes32 _recipientCommitment, uint256 _maxAmount) internal {
    uint256 deadline = vm.getBlockTimestamp();
    MessageRootLib.Witness memory witness = _authorize(_depositor, _recipientCommitment, _maxAmount, deadline);
    vm.prank(_depositor);
    _verifiedPortal().presentAuthorization(_recipientCommitment, _maxAmount, deadline, witness);
  }

  function _authorize(address _depositor, bytes32 _recipientCommitment, uint256 _maxAmount, uint256 _deadline)
    internal
    returns (MessageRootLib.Witness memory witness)
  {
    bytes32[] memory leaves = new bytes32[](1);
    leaves[0] = AuthorizationLib.leaf(
      DEPOSIT_AUTH, ROLLUP_VERSION, address(portal), _depositor, _recipientCommitment, _maxAmount, _deadline
    );
    witness.fromOutbox = true;
    witness.epoch = ++authorizationEpoch;
    witness.numCheckpointsInEpoch = 1;
    witness.path = OutTree.epochPath(leaves, 0);
    _insertOutboxRoot(witness.epoch, OutTree.epochRoot(leaves));
  }

  function _insertOutboxRoot(uint256 _epoch, bytes32 _root) internal virtual {
    outbox.setRoot(_epoch, 1, _root);
  }
}
