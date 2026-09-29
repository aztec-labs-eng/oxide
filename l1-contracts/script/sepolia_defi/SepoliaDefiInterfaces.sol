// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

interface IDai {
  function mint(address _usr, uint256 _wad) external;
}

interface ITetherToken {
  function issue(uint256 _amount) external;
}

interface IFiatTokenProxy {
  function changeAdmin(address _newAdmin) external;
}

interface IFiatTokenV2_2 {
  function initialize(
    string calldata _tokenName,
    string calldata _tokenSymbol,
    string calldata _tokenCurrency,
    uint8 _tokenDecimals,
    address _newMasterMinter,
    address _newPauser,
    address _newBlacklister,
    address _newOwner
  ) external;
  function initializeV2(string calldata _newName) external;
  function initializeV2_1(address _lostAndFound) external;
  function initializeV2_2(address[] calldata _accountsToBlacklist, string calldata _newSymbol) external;
  function configureMinter(address _minter, uint256 _minterAllowedAmount) external returns (bool);
  function mint(address _to, uint256 _amount) external returns (bool);
}

interface ICurveToken {
  function set_minter(address _minter) external;
}

interface ICurveStableSwap3Pool {
  function add_liquidity(uint256[3] calldata _amounts, uint256 _minMintAmount) external;
}

interface IWETH9 {
  function deposit() external payable;
}

interface IUniswapV3Pool {
  function slot0()
    external
    view
    returns (
      uint160 sqrtPriceX96,
      int24 tick,
      uint16 observationIndex,
      uint16 observationCardinality,
      uint16 observationCardinalityNext,
      uint8 feeProtocol,
      bool unlocked
    );
  function liquidity() external view returns (uint128);
  function token0() external view returns (address);
  function token1() external view returns (address);
  function fee() external view returns (uint24);
  function tickSpacing() external view returns (int24);
}

interface INonfungiblePositionManager {
  struct MintParams {
    address token0;
    address token1;
    uint24 fee;
    int24 tickLower;
    int24 tickUpper;
    uint256 amount0Desired;
    uint256 amount1Desired;
    uint256 amount0Min;
    uint256 amount1Min;
    address recipient;
    uint256 deadline;
  }

  struct DecreaseLiquidityParams {
    uint256 tokenId;
    uint128 liquidity;
    uint256 amount0Min;
    uint256 amount1Min;
    uint256 deadline;
  }

  struct CollectParams {
    uint256 tokenId;
    address recipient;
    uint128 amount0Max;
    uint128 amount1Max;
  }

  function createAndInitializePoolIfNecessary(address _token0, address _token1, uint24 _fee, uint160 _sqrtPriceX96)
    external
    payable
    returns (address pool);
  function mint(MintParams calldata _params)
    external
    payable
    returns (uint256 tokenId, uint128 liquidity, uint256 amount0, uint256 amount1);
  function decreaseLiquidity(DecreaseLiquidityParams calldata _params)
    external
    payable
    returns (uint256 amount0, uint256 amount1);
  function collect(CollectParams calldata _params) external payable returns (uint256 amount0, uint256 amount1);
  function positions(uint256 _tokenId)
    external
    view
    returns (
      uint96 nonce,
      address operator,
      address token0,
      address token1,
      uint24 fee,
      int24 tickLower,
      int24 tickUpper,
      uint128 liquidity,
      uint256 feeGrowthInside0LastX128,
      uint256 feeGrowthInside1LastX128,
      uint128 tokensOwed0,
      uint128 tokensOwed1
    );
  function balanceOf(address _owner) external view returns (uint256);
  function tokenOfOwnerByIndex(address _owner, uint256 _index) external view returns (uint256);
}

interface ISwapRouter02 {
  struct ExactInputSingleParams {
    address tokenIn;
    address tokenOut;
    uint24 fee;
    address recipient;
    uint256 amountIn;
    uint256 amountOutMinimum;
    uint160 sqrtPriceLimitX96;
  }

  function exactInputSingle(ExactInputSingleParams calldata _params) external payable returns (uint256 amountOut);
}

interface IPermit2Approve {
  function approve(address _token, address _spender, uint160 _amount, uint48 _expiration) external;
}

interface IV4PositionManager {
  function modifyLiquidities(bytes calldata _unlockData, uint256 _deadline) external payable;
}
