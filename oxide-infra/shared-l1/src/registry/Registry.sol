// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

import {IExtendedResolver} from "./IExtendedResolver.sol";
import {IVerifier} from "@aztec/core/interfaces/IVerifier.sol";
import {SupportsInterface} from "./SupportsInterface.sol";
import {Create2} from "@oz/utils/Create2.sol";
import {StealthDeposit} from "../deposit/StealthDeposit.sol";
import {IDepositPool} from "../deposit/IDepositPool.sol";

contract Registry is IExtendedResolver, SupportsInterface {
  /// @notice EIP-3668: directs the client to the user's resolver URL, then back to `resolveWithProof`.
  error OffchainLookup(address sender, string[] urls, bytes callData, bytes4 callbackFunction, bytes extraData);
  error NotImplemented();

  struct K1Point {
    uint256 x;
    uint256 y;
  }

  struct R1Point {
    uint256 x;
    uint256 y;
  }

  struct AuthKey {
    R1Point key;
    bytes metadata;
  }

  struct User {
    bytes32 nameHash;
    bytes32 l2Address;
    uint32 rollupVersion; // updated in tandem with l2Address
    K1Point publicKey; // used for stealth address derivation
    AuthKey[] keys; // R1 keys authorized to update this entry
    address resolver;
  }

  struct Resolver {
    K1Point publicKey;
    string url;
    IDepositPool depositPool;
    address subsidyManager; // funds the tip subsidy; baked into the deposit contract and passed through to the pool
  }

  mapping(bytes32 => User) public users; // userIdentifier => User
  mapping(bytes32 => bytes32) public userIdentifiers; // nameHash => userIdentifier
  mapping(address => Resolver) public resolvers;

  IVerifier public verifier;

  constructor(IVerifier _verifier) {
    verifier = _verifier;
  }

  // ---------------------------------------------------------------------------
  // CCIP resolution (ENSIP-10 + EIP-3668)
  // ---------------------------------------------------------------------------

  /// @inheritdoc IExtendedResolver
  function resolve(bytes calldata name, bytes calldata data) external view override returns (bytes memory) {
    // TODO:
    //   bytes32 nameHash = _extractNameHash(data);
    //   Resolver storage r = resolvers[users[userIdentifiers[nameHash]].resolver];
    //   string[] memory urls = new string[](1); urls[0] = r.url;
    //   bytes memory callData = abi.encodeWithSelector(Registry.resolve.selector, name, data);
    //   revert OffchainLookup(address(this), urls, callData, this.resolveWithProof.selector, callData);
    name;
    data;
    revert NotImplemented();
  }

  /// @notice EIP-3668 callback: verify the resolver's proof and return the CREATE2 deposit address.
  function resolveWithProof(bytes calldata response, bytes calldata extraData) external view returns (bytes memory) {
    // TODO:
    //   - recover (nameHash) from extraData; load User via users[userIdentifiers[nameHash]] + Resolver.
    //   - assert resolver.depositPool.rollupVersion() == user.rollupVersion (migration guard).
    //   - decode (bytes proof, bytes32[] publicInputs) from response; require(verifier.verify(proof, publicInputs)).
    //   - read publicInputs -> (recipientHash, recoveryAddress, day, userPubKey, resolverPubKey, userL2Address).
    //   - assert day == block.timestamp / SECONDS_PER_DAY; assert keys + l2Address match the records.
    //   - return abi.encode(_deriveDepositAddress(recipientHash, recoveryAddress,
    // resolver.depositPool)).
    response;
    extraData;
    revert NotImplemented();
  }

  // ------------------------ StealthDeposit Factory ------------------------------

  /// Predicts the CREATE2 address of the StealthDeposit for a given deposit, without deploying it.
  function predictDepositAddress(
    bytes32 recipientHash,
    address recoveryAddress,
    uint32 rollupVersion,
    address depositPool,
    address subsidyManager
  ) external view returns (address) {
    return _deriveDepositAddress(recipientHash, recoveryAddress, rollupVersion, depositPool, subsidyManager);
  }

  /// Deploys the StealthDeposit for a given deposit at its deterministic CREATE2 address.
  function deployDeposit(
    bytes32 recipientHash,
    address recoveryAddress,
    uint32 rollupVersion,
    address depositPool,
    address subsidyManager
  ) external returns (address) {
    return Create2.deploy(
      0, bytes32(0), _depositInitCode(recipientHash, recoveryAddress, rollupVersion, depositPool, subsidyManager)
    );
  }

  /// CREATE2 address with deployer = address(this) and a constant zero salt.
  function _deriveDepositAddress(
    bytes32 recipientHash,
    address recoveryAddress,
    uint32 rollupVersion,
    address depositPool,
    address subsidyManager
  ) internal view returns (address) {
    return Create2.computeAddress(
      bytes32(0),
      keccak256(_depositInitCode(recipientHash, recoveryAddress, rollupVersion, depositPool, subsidyManager))
    );
  }

  function _depositInitCode(
    bytes32 recipientHash,
    address recoveryAddress,
    uint32 rollupVersion,
    address depositPool,
    address subsidyManager
  ) internal view returns (bytes memory) {
    return abi.encodePacked(
      type(StealthDeposit).creationCode,
      abi.encode(recipientHash, recoveryAddress, rollupVersion, depositPool, subsidyManager)
    );
  }

  // ---------------------------------------------------------------------------
  // Entry management (open: anyone may register; updates gated by an R1 signature
  // from any of the entry's authorized keys)
  // ---------------------------------------------------------------------------

  function setUser(
    bytes32 userIdentifier,
    User calldata user /*, r1 signature */
  )
    external
  {
    //   - On update, require an R1 signature from one of users[userIdentifier].keys.
    //   - Maintain userIdentifiers[user.nameHash] = userIdentifier; a userIdentifier never repeats.
    userIdentifier;
    user;
    revert NotImplemented();
  }

  function setResolver(
    Resolver calldata resolver /*, k1 signature */
  )
    external
  {
    // TODO: Decide on update mechanism
    resolver;
    revert NotImplemented();
  }
}
