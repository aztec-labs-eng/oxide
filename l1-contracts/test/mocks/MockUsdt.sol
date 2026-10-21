// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

contract MockUsdt {
  mapping(address owner => uint256 amount) public balanceOf;
  mapping(address owner => mapping(address spender => uint256 amount)) public allowance;

  function mint(address _to, uint256 _amount) external {
    balanceOf[_to] += _amount;
  }

  function approve(address _spender, uint256 _amount) external {
    require(_amount == 0 || allowance[msg.sender][_spender] == 0, "MockUsdt: approve from a non-zero allowance");
    allowance[msg.sender][_spender] = _amount;
  }

  function transfer(address _to, uint256 _amount) external {
    _move(msg.sender, _to, _amount);
  }

  function transferFrom(address _from, address _to, uint256 _amount) external {
    require(allowance[_from][msg.sender] >= _amount, "MockUsdt: allowance too low");
    allowance[_from][msg.sender] -= _amount;
    _move(_from, _to, _amount);
  }

  function _move(address _from, address _to, uint256 _amount) private {
    require(balanceOf[_from] >= _amount, "MockUsdt: balance too low");
    balanceOf[_from] -= _amount;
    balanceOf[_to] += _amount;
  }
}
