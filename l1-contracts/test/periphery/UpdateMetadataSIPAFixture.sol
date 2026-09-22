// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

import {SweepGasFixture} from "@test/periphery/SweepGasFixture.sol";
import {UpdateMetadataSIPA, METADATA_UPDATE_SWEEP_FEE} from "@periphery/UpdateMetadataSIPA.sol";
import {MetadataUpdateIntent} from "@periphery/interfaces/IAccountMetadataController.sol";
import {AccountMetadataRegistry} from "@periphery/AccountMetadataRegistry.sol";
import {INameRegistry} from "@periphery/interfaces/INameRegistry.sol";
import {IOxidePortal} from "@core/interfaces/IOxidePortal.sol";
import {MintableToken} from "@test/mocks/MintableToken.sol";
import {OxideAccount} from "@periphery/OxideAccount.sol";
import {AccountSignatures} from "@test/helpers/AccountSignatures.sol";

abstract contract UpdateMetadataSIPAFixture is SweepGasFixture {
  UpdateMetadataSIPA internal updateImplementation;
  AccountMetadataRegistry internal destination;
  OxideAccount internal account;

  function setUp() public virtual override {
    super.setUp();
    account = OxideAccount(payable(accountFactory.deploy(bootstrap)));
    destination = AccountMetadataRegistry(nameRegistry.accountMetadataRegistry());
    updateImplementation = new UpdateMetadataSIPA(
      IOxidePortal(address(portal)), INameRegistry(address(nameRegistry)), METADATA_UPDATE_SWEEP_FEE
    );
    vm.prank(OWNER);
    sipaFactory.bless(address(updateImplementation));
    vm.prank(address(registrationController));
    nameRegistry.claimName(
      NAME_HASH, defaultOwner, _domainAuth(NAME_HASH, defaultOwner, nextNonce++, block.timestamp + 1 days)
    );
  }

  function _intent() internal view returns (MetadataUpdateIntent memory) {
    return MetadataUpdateIntent({
      owner: defaultOwner,
      metadataRegistry: address(destination),
      metadata: abi.encode(
        _record(AccountMetadataRegistry.K1Point(G_X, G_Y), L2_ADDRESS, resolverOperatorAddr, ROLLUP_VERSION)
      ),
      expectedStateHash: registrationController.metadataStateHash(defaultOwner),
      rollupVersion: ROLLUP_VERSION,
      namePortal: address(namePortal),
      namePortalRecipient: NAME_PORTAL_RECIPIENT,
      recipientCommitment: RECIPIENT_COMMITMENT
    });
  }

  function _challenge(bytes memory data, address caller) internal view returns (bytes32) {
    return AccountSignatures.personalSignDigest(defaultOwner, registrationController.metadataUpdateDigest(data, caller));
  }

  function _signature(bytes memory data, address caller) internal view returns (bytes memory) {
    return AccountSignatures.k1(bootstrapKey, _challenge(data, caller));
  }

  function _installPasskey(uint256 key) internal {
    (uint256 x, uint256 y) = vm.publicKeyP256(key);
    vm.prank(address(account));
    account.addAuthKey(OxideAccount.R1Key(bytes32(x), bytes32(y)), "");
  }

  function _fund(MetadataUpdateIntent memory intent, uint256 amount)
    internal
    returns (UpdateMetadataSIPA sipa, bytes memory data, bytes memory proofs)
  {
    return _fund(intent, address(underlying), amount);
  }

  function _fund(MetadataUpdateIntent memory intent, address token, uint256 amount)
    internal
    returns (UpdateMetadataSIPA sipa, bytes memory data, bytes memory proofs)
  {
    data = abi.encode(intent);
    sipa = UpdateMetadataSIPA(
      sipaFactory.deploySIPA(address(updateImplementation), keccak256(data), regRecovery, ROLLUP_VERSION, false)
    );
    MintableToken(token).mint(address(sipa), amount);
    proofs = abi.encode(_signature(data, address(sipa)));
  }
}
