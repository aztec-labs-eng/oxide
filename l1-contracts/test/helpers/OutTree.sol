// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;
import {Constants} from "@aztec/core/libraries/ConstantsGen.sol";
import {Hash} from "@aztec/core/libraries/crypto/Hash.sol";

library OutTree {
  function root(bytes32[] memory _leaves) internal pure returns (bytes32) {
    bytes32[] memory level = _leaves;
    while (level.length > 1) {
      level = _parents(level);
    }
    return level[0];
  }

  function path(bytes32[] memory _leaves, uint256 _leaf)
    internal
    pure
    returns (bytes32[] memory siblings, uint256 index)
  {
    bytes32[] memory found = new bytes32[](_leaves.length);
    uint256 length;
    bytes32[] memory level = _leaves;
    uint256 position = _leaf;
    while (level.length > 1) {
      if ((position ^ 1) < level.length) {
        found[length] = level[position ^ 1];
        index |= (position & 1) << length;
        length++;
      }
      level = _parents(level);
      position >>= 1;
    }
    siblings = new bytes32[](length);
    for (uint256 i = 0; i < length; i++) {
      siblings[i] = found[i];
    }
  }

  function epochRoot(bytes32[] memory _checkpointRoots) internal pure returns (bytes32) {
    return root(_padded(_checkpointRoots));
  }

  function epochPath(bytes32[] memory _checkpointRoots, uint256 _checkpointIndex)
    internal
    pure
    returns (bytes32[] memory siblings)
  {
    (siblings,) = path(_padded(_checkpointRoots), _checkpointIndex);
  }

  function join(bytes32[] memory _lower, uint256 _lowerIndex, bytes32[] memory _upper, uint256 _upperIndex)
    internal
    pure
    returns (bytes32[] memory siblings, uint256 index)
  {
    siblings = new bytes32[](_lower.length + _upper.length);
    for (uint256 i = 0; i < _lower.length; i++) {
      siblings[i] = _lower[i];
    }
    for (uint256 i = 0; i < _upper.length; i++) {
      siblings[_lower.length + i] = _upper[i];
    }
    index = (_upperIndex << _lower.length) | _lowerIndex;
  }

  function fold(bytes32 _leaf, uint256 _index, bytes32[] memory _path) internal pure returns (bytes32 node) {
    node = _leaf;
    for (uint256 i = 0; i < _path.length; i++) {
      node = ((_index >> i) & 1) == 1 ? _hash(_path[i], node) : _hash(node, _path[i]);
    }
  }

  function _parents(bytes32[] memory _level) private pure returns (bytes32[] memory parents) {
    parents = new bytes32[]((_level.length + 1) / 2);
    for (uint256 i = 0; i + 1 < _level.length; i += 2) {
      parents[i / 2] = _hash(_level[i], _level[i + 1]);
    }
    if (_level.length % 2 == 1) {
      parents[parents.length - 1] = _level[_level.length - 1];
    }
  }

  function _padded(bytes32[] memory _checkpointRoots) private pure returns (bytes32[] memory padded) {
    padded = new bytes32[](Constants.MAX_CHECKPOINTS_PER_EPOCH);
    for (uint256 i = 0; i < _checkpointRoots.length; i++) {
      padded[i] = _checkpointRoots[i];
    }
  }

  function _hash(bytes32 _left, bytes32 _right) private pure returns (bytes32) {
    return Hash.sha256ToField(bytes.concat(_left, _right));
  }
}
