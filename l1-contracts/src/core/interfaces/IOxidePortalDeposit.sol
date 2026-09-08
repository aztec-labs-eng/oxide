// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

/**
 * @title IOxidePortalDeposit
 * @notice The portal's deposit entrypoint, on its own so callers that only deposit need nothing else.
 * @dev `IOxidePortal` extends this. Periphery contracts import it to call into the core portal, which keeps the
 *      dependency pointing periphery -> core.
 */
interface IOxidePortalDeposit {
  /// @notice Escrow tokens on L1 and send the matching L1->L2 message crediting them on Aztec.
  /// @dev The caller must have approved the portal for `amount` of the underlying token.
  /// @param recipientCommitment Secret hash the L2 recipient redeems the message under. Hides who is being credited.
  /// @param amount Amount of underlying pulled from the caller, before the FPC funding cut.
  /// @return key Inbox message key.
  /// @return index Leaf index of the message in the inbox tree.
  /// @return creditedAmount Amount credited on L2, i.e. `amount` less the FPC funding cut.
  function deposit(bytes32 recipientCommitment, uint256 amount)
    external
    returns (bytes32 key, uint256 index, uint256 creditedAmount);
}
