// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

import {IRollup} from "@aztec/core/interfaces/IRollup.sol";
import {IInbox} from "@aztec/core/interfaces/messagebridge/IInbox.sol";
import {DataStructures} from "@aztec/core/libraries/DataStructures.sol";
import {Hash} from "@aztec/core/libraries/crypto/Hash.sol";
import {IRegistry} from "@aztec/governance/interfaces/IRegistry.sol";
import {OxideConstants} from "@generated/OxideConstants.gen.sol";
import {INamePortal} from "./interfaces/INamePortal.sol";
import {INameRegistry} from "./interfaces/INameRegistry.sol";
import {Errors} from "@periphery/Errors.sol";

/// @title NamePortal
/// @notice Tells the L2 which name a user owns on L1, by sending an Aztec inbox message reporting the name the
///         `NameRegistry` holds for them. Anyone may send it, for anyone.
contract NamePortal is INamePortal {
  /// @notice A name was reported to the L2. `key` and `index` locate the message in the rollup's inbox.
  event NameNotified(
    address indexed user,
    bytes32 indexed nameHash,
    bytes32 indexed l2Recipient,
    uint256 rollupVersion,
    bytes32 key,
    uint256 index
  );

  INameRegistry public immutable NAME_REGISTRY;
  IRegistry public immutable AZTEC_REGISTRY;

  /// @param nameRegistry Registry the reported name is read from.
  /// @param aztecRegistry Aztec registry the rollup (and so its inbox) is looked up in.
  constructor(INameRegistry nameRegistry, IRegistry aztecRegistry) {
    require(address(nameRegistry) != address(0), Errors.NamePortal__ZeroNameRegistry());
    require(address(aztecRegistry) != address(0), Errors.NamePortal__ZeroAztecRegistry());
    NAME_REGISTRY = nameRegistry;
    AZTEC_REGISTRY = aztecRegistry;
  }

  /// @notice Sends `l2Recipient` a message saying that `user` owns the name recorded for them.
  /// @dev Permissionless and repeatable; reverts if `user` holds no name. The message content is
  ///      `name_ownership_verified(address,bytes32)` over `(user, nameHash)`, sent under the constant portal secret
  ///      hash so any L2 party can consume it.
  /// @param user L1 address whose name is reported.
  /// @param l2Recipient L2 contract the message is addressed to.
  /// @param rollupVersion Version of the rollup whose inbox carries the message.
  /// @return key Key of the message in the inbox.
  /// @return index Leaf index of the message in the inbox tree.
  function notify(address user, bytes32 l2Recipient, uint256 rollupVersion)
    external
    override
    returns (bytes32 key, uint256 index)
  {
    require(l2Recipient != bytes32(0), Errors.NamePortal__ZeroRecipient());
    bytes32 nameHash = NAME_REGISTRY.nameOf(user);
    require(nameHash != bytes32(0), Errors.NamePortal__NameNotFound(user));

    IInbox inbox = IRollup(address(AZTEC_REGISTRY.getRollup(rollupVersion))).getInbox();
    bytes32 contentHash =
      Hash.sha256ToField(abi.encodeWithSignature("name_ownership_verified(address,bytes32)", user, nameHash));
    (key, index) = inbox.sendL2Message(
      DataStructures.L2Actor({actor: l2Recipient, version: rollupVersion}),
      contentHash,
      OxideConstants.PORTAL_CONSTANT_SECRET_HASH
    );

    emit NameNotified(user, nameHash, l2Recipient, rollupVersion, key, index);
  }
}
