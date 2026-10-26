// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

import {Ownable} from "@oz/access/Ownable.sol";
import {ERC20} from "@oz/token/ERC20/ERC20.sol";
import {IERC20} from "@oz/token/ERC20/IERC20.sol";
import {ERC4626} from "@oz/token/ERC20/extensions/ERC4626.sol";
import {SafeERC20} from "@oz/token/ERC20/utils/SafeERC20.sol";

contract AiCallAToken is ERC20 {
  uint256 internal constant RAY = 1e27;

  AiCallAavePool public immutable POOL;
  address public immutable UNDERLYING_ASSET_ADDRESS;

  error AiCallAToken__OnlyPool();

  constructor(AiCallAavePool _pool, address _underlying, string memory _name, string memory _symbol)
    ERC20(_name, _symbol)
  {
    POOL = _pool;
    UNDERLYING_ASSET_ADDRESS = _underlying;
  }

  function mint(address _onBehalfOf, uint256 _amount, uint256 _index) external {
    require(msg.sender == address(POOL), AiCallAToken__OnlyPool());
    _mint(_onBehalfOf, _amount * RAY / _index);
  }

  function scaledBalanceOf(address _user) external view returns (uint256) {
    return super.balanceOf(_user);
  }

  function balanceOf(address _user) public view override returns (uint256) {
    return super.balanceOf(_user) * POOL.getReserveNormalizedIncome(UNDERLYING_ASSET_ADDRESS) / RAY;
  }

  function totalSupply() public view override returns (uint256) {
    return super.totalSupply() * POOL.getReserveNormalizedIncome(UNDERLYING_ASSET_ADDRESS) / RAY;
  }

  function transfer(address _to, uint256 _amount) public override returns (bool) {
    _transfer(msg.sender, _to, _amount * RAY / POOL.getReserveNormalizedIncome(UNDERLYING_ASSET_ADDRESS));
    return true;
  }

  function transferUnderlying(address _to, uint256 _amount) external {
    require(msg.sender == address(POOL), AiCallAToken__OnlyPool());
    SafeERC20.safeTransfer(IERC20(UNDERLYING_ASSET_ADDRESS), _to, _amount);
  }
}

contract AiCallAavePool is Ownable {
  using SafeERC20 for IERC20;

  uint256 internal constant RAY = 1e27;
  uint256 internal constant YEAR = 365 days;

  IERC20 public immutable ASSET;
  AiCallAToken public immutable A_TOKEN;
  uint256 public liquidityRateRay;
  uint256 internal indexAtUpdate = RAY;
  uint256 internal lastUpdate;

  event Supply(
    address indexed reserve, address user, address indexed onBehalfOf, uint256 amount, uint16 indexed referralCode
  );

  error AiCallAavePool__UnknownReserve(address asset);
  error AiCallAavePool__InvalidAmount();

  constructor(IERC20 _asset, uint256 _liquidityRateRay, string memory _aTokenName, string memory _aTokenSymbol)
    Ownable(msg.sender)
  {
    ASSET = _asset;
    A_TOKEN = new AiCallAToken(this, address(_asset), _aTokenName, _aTokenSymbol);
    liquidityRateRay = _liquidityRateRay;
    lastUpdate = block.timestamp;
  }

  function setLiquidityRate(uint256 _liquidityRateRay) external onlyOwner {
    indexAtUpdate = _index();
    lastUpdate = block.timestamp;
    liquidityRateRay = _liquidityRateRay;
  }

  function supply(address _asset, uint256 _amount, address _onBehalfOf, uint16 _referralCode) external {
    require(_asset == address(ASSET), AiCallAavePool__UnknownReserve(_asset));
    require(_amount > 0, AiCallAavePool__InvalidAmount());
    ASSET.safeTransferFrom(msg.sender, address(A_TOKEN), _amount);
    A_TOKEN.mint(_onBehalfOf, _amount, _index());
    emit Supply(_asset, msg.sender, _onBehalfOf, _amount, _referralCode);
  }

  function getReserveNormalizedIncome(address _asset) external view returns (uint256) {
    require(_asset == address(ASSET), AiCallAavePool__UnknownReserve(_asset));
    return _index();
  }

  function _index() internal view returns (uint256) {
    return indexAtUpdate + indexAtUpdate * liquidityRateRay / RAY * (block.timestamp - lastUpdate) / YEAR;
  }
}

contract AiCallComet is Ownable {
  using SafeERC20 for IERC20;

  uint256 internal constant BASE_INDEX_SCALE = 1e15;
  uint256 internal constant YEAR = 365 days;

  string public constant name = "Compound DAI";
  string public constant symbol = "cDAIv3";
  uint8 public constant decimals = 18;

  address public immutable baseToken;
  uint256 public supplyRateBps;
  uint256 internal indexAtUpdate = BASE_INDEX_SCALE;
  uint256 internal lastUpdate;
  uint256 internal totalPrincipal;
  mapping(address account => uint256 principal) internal principals;

  event Supply(address indexed from, address indexed dst, uint256 amount);
  event Transfer(address indexed from, address indexed to, uint256 amount);

  error AiCallComet__NotBaseToken(address asset);

  constructor(address _baseToken, uint256 _supplyRateBps) Ownable(msg.sender) {
    baseToken = _baseToken;
    supplyRateBps = _supplyRateBps;
    lastUpdate = block.timestamp;
  }

  function setSupplyRate(uint256 _supplyRateBps) external onlyOwner {
    indexAtUpdate = baseSupplyIndex();
    lastUpdate = block.timestamp;
    supplyRateBps = _supplyRateBps;
  }

  function supplyTo(address _dst, address _asset, uint256 _amount) external {
    require(_asset == baseToken, AiCallComet__NotBaseToken(_asset));
    IERC20(baseToken).safeTransferFrom(msg.sender, address(this), _amount);
    uint256 principal = _amount * BASE_INDEX_SCALE / baseSupplyIndex();
    principals[_dst] += principal;
    totalPrincipal += principal;
    emit Supply(msg.sender, _dst, _amount);
    emit Transfer(address(0), _dst, _amount);
  }

  function balanceOf(address _account) external view returns (uint256) {
    return principals[_account] * baseSupplyIndex() / BASE_INDEX_SCALE;
  }

  function totalSupply() external view returns (uint256) {
    return totalPrincipal * baseSupplyIndex() / BASE_INDEX_SCALE;
  }

  function baseSupplyIndex() public view returns (uint256) {
    return indexAtUpdate + indexAtUpdate * supplyRateBps * (block.timestamp - lastUpdate) / 10_000 / YEAR;
  }
}

contract AiCallCurveStablePool is ERC20 {
  using SafeERC20 for IERC20;

  uint256 internal constant FEE_DENOMINATOR = 1e10;

  uint256 public constant fee = 4_000_000;
  IERC20 internal immutable COIN0;
  IERC20 internal immutable COIN1;

  event TokenExchange(
    address indexed buyer, int128 sold_id, uint256 tokens_sold, int128 bought_id, uint256 tokens_bought
  );
  event AddLiquidity(address indexed provider, uint256[] token_amounts, uint256 token_supply);

  error AiCallCurveStablePool__BadIndex();
  error AiCallCurveStablePool__Slippage(uint256 out, uint256 min);
  error AiCallCurveStablePool__BadAmounts();

  constructor(IERC20 _coin0, IERC20 _coin1, string memory _name, string memory _symbol) ERC20(_name, _symbol) {
    COIN0 = _coin0;
    COIN1 = _coin1;
  }

  function coins(uint256 _i) public view returns (address) {
    require(_i < 2, AiCallCurveStablePool__BadIndex());
    return _i == 0 ? address(COIN0) : address(COIN1);
  }

  function balances(uint256 _i) public view returns (uint256) {
    return IERC20(coins(_i)).balanceOf(address(this));
  }

  function get_dy(int128 _i, int128 _j, uint256 _dx) public view returns (uint256) {
    require((_i == 0 && _j == 1) || (_i == 1 && _j == 0), AiCallCurveStablePool__BadIndex());
    return _dx - _dx * fee / FEE_DENOMINATOR;
  }

  function exchange(int128 _i, int128 _j, uint256 _dx, uint256 _minDy, address _receiver)
    external
    returns (uint256 dy)
  {
    dy = get_dy(_i, _j, _dx);
    require(dy >= _minDy, AiCallCurveStablePool__Slippage(dy, _minDy));
    IERC20(coins(uint128(_i))).safeTransferFrom(msg.sender, address(this), _dx);
    IERC20(coins(uint128(_j))).safeTransfer(_receiver, dy);
    emit TokenExchange(msg.sender, _i, _dx, _j, dy);
  }

  function add_liquidity(uint256[] calldata _amounts, uint256 _minMintAmount, address _receiver)
    external
    returns (uint256 minted)
  {
    require(_amounts.length == 2 && _amounts[0] + _amounts[1] > 0, AiCallCurveStablePool__BadAmounts());
    uint256 before = balances(0) + balances(1);
    for (uint256 i = 0; i < 2; i++) {
      if (_amounts[i] > 0) {
        IERC20(coins(i)).safeTransferFrom(msg.sender, address(this), _amounts[i]);
      }
    }
    uint256 added = _amounts[0] + _amounts[1];
    minted = totalSupply() == 0 ? added : totalSupply() * added / before;
    if (_amounts[0] == 0 || _amounts[1] == 0) {
      minted -= minted * fee / 2 / FEE_DENOMINATOR;
    }
    require(minted >= _minMintAmount, AiCallCurveStablePool__Slippage(minted, _minMintAmount));
    _mint(_receiver, minted);
    emit AddLiquidity(msg.sender, _amounts, totalSupply());
  }
}

contract AiCallSavingsDai is ERC4626 {
  event Referral(uint16 indexed referral, address indexed owner, uint256 assets, uint256 shares);

  constructor(IERC20 _dai) ERC20("Savings Dai", "sDAI") ERC4626(_dai) {}

  function deposit(uint256 _assets, address _receiver, uint16 _referral) external returns (uint256 shares) {
    shares = deposit(_assets, _receiver);
    emit Referral(_referral, _receiver, _assets, shares);
  }
}

contract AiCallLitePsm is Ownable {
  using SafeERC20 for IERC20;

  uint256 internal constant WAD = 1e18;

  IERC20 public immutable dai;
  IERC20 public immutable gem;
  uint256 public immutable to18ConversionFactor;
  uint256 public tin;
  uint256 public tout;

  event BuyGem(address indexed owner, uint256 value, uint256 fee);
  event SellGem(address indexed owner, uint256 value, uint256 fee);

  error AiCallLitePsm__FileUnrecognizedParam(bytes32 what);

  constructor(IERC20 _dai, IERC20 _gem, uint8 _gemDecimals) Ownable(msg.sender) {
    dai = _dai;
    gem = _gem;
    to18ConversionFactor = 10 ** (18 - _gemDecimals);
  }

  function file(bytes32 _what, uint256 _data) external onlyOwner {
    if (_what == "tin") {
      tin = _data;
    } else if (_what == "tout") {
      tout = _data;
    } else {
      revert AiCallLitePsm__FileUnrecognizedParam(_what);
    }
  }

  function buyGem(address _usr, uint256 _gemAmt) external returns (uint256 daiInWad) {
    uint256 daiAmt = _gemAmt * to18ConversionFactor;
    uint256 feeAmt = daiAmt * tout / WAD;
    daiInWad = daiAmt + feeAmt;
    dai.safeTransferFrom(msg.sender, address(this), daiInWad);
    gem.safeTransfer(_usr, _gemAmt);
    emit BuyGem(_usr, _gemAmt, feeAmt);
  }

  function sellGem(address _usr, uint256 _gemAmt) external returns (uint256 daiOutWad) {
    uint256 daiAmt = _gemAmt * to18ConversionFactor;
    uint256 feeAmt = daiAmt * tin / WAD;
    daiOutWad = daiAmt - feeAmt;
    gem.safeTransferFrom(msg.sender, address(this), _gemAmt);
    dai.safeTransfer(_usr, daiOutWad);
    emit SellGem(_usr, _gemAmt, feeAmt);
  }
}

contract AiCallBalancerVault is Ownable {
  using SafeERC20 for IERC20;

  enum SwapKind {
    GIVEN_IN,
    GIVEN_OUT
  }

  struct SingleSwap {
    bytes32 poolId;
    SwapKind kind;
    address assetIn;
    address assetOut;
    uint256 amount;
    bytes userData;
  }

  struct FundManagement {
    address sender;
    bool fromInternalBalance;
    address payable recipient;
    bool toInternalBalance;
  }

  struct Pool {
    address tokenA;
    address tokenB;
    uint256 rateAToBWad;
  }

  uint256 internal constant WAD = 1e18;
  uint256 public constant SWAP_FEE_BPS = 5;

  mapping(bytes32 poolId => Pool pool) public pools;
  uint80 internal poolCount;

  event PoolRegistered(bytes32 indexed poolId, address tokenA, address tokenB, uint256 rateAToBWad);
  event Swap(
    bytes32 indexed poolId, address indexed tokenIn, address indexed tokenOut, uint256 amountIn, uint256 amountOut
  );

  error AiCallBalancerVault__SwapDeadline();
  error AiCallBalancerVault__SenderNotCaller();
  error AiCallBalancerVault__InternalBalanceUnsupported();
  error AiCallBalancerVault__ValueNotSupported();
  error AiCallBalancerVault__UnknownPair();
  error AiCallBalancerVault__SwapLimit(uint256 amount, uint256 limit);

  constructor() Ownable(msg.sender) {}

  function registerPool(address _tokenA, address _tokenB, uint256 _rateAToBWad)
    external
    onlyOwner
    returns (bytes32 poolId)
  {
    poolId = bytes32(abi.encodePacked(address(this), uint16(2), ++poolCount));
    pools[poolId] = Pool({tokenA: _tokenA, tokenB: _tokenB, rateAToBWad: _rateAToBWad});
    emit PoolRegistered(poolId, _tokenA, _tokenB, _rateAToBWad);
  }

  function swap(SingleSwap memory _singleSwap, FundManagement memory _funds, uint256 _limit, uint256 _deadline)
    external
    payable
    returns (uint256 amountCalculated)
  {
    require(block.timestamp <= _deadline, AiCallBalancerVault__SwapDeadline());
    require(_funds.sender == msg.sender, AiCallBalancerVault__SenderNotCaller());
    require(!_funds.fromInternalBalance && !_funds.toInternalBalance, AiCallBalancerVault__InternalBalanceUnsupported());
    require(msg.value == 0, AiCallBalancerVault__ValueNotSupported());
    Pool memory pool = pools[_singleSwap.poolId];
    bool aToB = _singleSwap.assetIn == pool.tokenA && _singleSwap.assetOut == pool.tokenB;
    bool bToA = _singleSwap.assetIn == pool.tokenB && _singleSwap.assetOut == pool.tokenA;
    require(pool.tokenA != address(0) && (aToB || bToA), AiCallBalancerVault__UnknownPair());

    uint256 amountIn;
    uint256 amountOut;
    if (_singleSwap.kind == SwapKind.GIVEN_IN) {
      amountIn = _singleSwap.amount;
      amountOut = _quote(pool, aToB, amountIn);
      amountCalculated = amountOut;
      require(amountOut >= _limit, AiCallBalancerVault__SwapLimit(amountOut, _limit));
    } else {
      amountOut = _singleSwap.amount;
      amountIn = _quoteIn(pool, aToB, amountOut);
      amountCalculated = amountIn;
      require(amountIn <= _limit, AiCallBalancerVault__SwapLimit(amountIn, _limit));
    }
    IERC20(_singleSwap.assetIn).safeTransferFrom(_funds.sender, address(this), amountIn);
    IERC20(_singleSwap.assetOut).safeTransfer(_funds.recipient, amountOut);
    emit Swap(_singleSwap.poolId, _singleSwap.assetIn, _singleSwap.assetOut, amountIn, amountOut);
  }

  function _quote(Pool memory _pool, bool _aToB, uint256 _amountIn) internal pure returns (uint256) {
    uint256 net = _amountIn - _amountIn * SWAP_FEE_BPS / 10_000;
    return _aToB ? net * _pool.rateAToBWad / WAD : net * WAD / _pool.rateAToBWad;
  }

  function _quoteIn(Pool memory _pool, bool _aToB, uint256 _amountOut) internal pure returns (uint256) {
    uint256 net = _aToB ? _amountOut * WAD / _pool.rateAToBWad : _amountOut * _pool.rateAToBWad / WAD;
    return net * 10_000 / (10_000 - SWAP_FEE_BPS) + 1;
  }
}

contract AiCallPendleRouter is Ownable {
  using SafeERC20 for IERC20;

  enum SwapType {
    NONE,
    KYBERSWAP,
    ODOS,
    ETH_WETH,
    OKX,
    ONE_INCH,
    RESERVE_1,
    RESERVE_2,
    RESERVE_3,
    RESERVE_4,
    RESERVE_5
  }

  enum OrderType {
    SY_FOR_PT,
    PT_FOR_SY,
    SY_FOR_YT,
    YT_FOR_SY
  }

  struct ApproxParams {
    uint256 guessMin;
    uint256 guessMax;
    uint256 guessOffchain;
    uint256 maxIteration;
    uint256 eps;
  }

  struct SwapData {
    SwapType swapType;
    address extRouter;
    bytes extCalldata;
    bool needScale;
  }

  struct TokenInput {
    address tokenIn;
    uint256 netTokenIn;
    address tokenMintSy;
    address pendleSwap;
    SwapData swapData;
  }

  struct Order {
    uint256 salt;
    uint256 expiry;
    uint256 nonce;
    OrderType orderType;
    address token;
    address YT;
    address maker;
    address receiver;
    uint256 makingAmount;
    uint256 lnImpliedRate;
    uint256 failSafeRate;
    bytes permit;
  }

  struct FillOrderParams {
    Order order;
    bytes signature;
    uint256 makingAmount;
  }

  struct LimitOrderData {
    address limitRouter;
    uint256 epsSkipMarket;
    FillOrderParams[] normalFills;
    FillOrderParams[] flashFills;
    bytes optData;
  }

  struct Market {
    IERC20 underlying;
    IERC20 pt;
    uint256 ptPriceWad;
  }

  uint256 internal constant WAD = 1e18;

  mapping(address market => Market data) public markets;

  event SwapPtAndToken(
    address indexed caller,
    address indexed market,
    address indexed token,
    address receiver,
    int256 netPtToAccount,
    int256 netTokenToAccount,
    uint256 netSyInterm
  );

  error AiCallPendleRouter__UnknownMarket(address market);
  error AiCallPendleRouter__UnsupportedInput();
  error AiCallPendleRouter__UnsupportedLimitOrders();
  error AiCallPendleRouter__BadApprox();
  error AiCallPendleRouter__InsufficientPtOut(uint256 actual, uint256 required);

  constructor() Ownable(msg.sender) {}

  function setMarket(address _market, IERC20 _underlying, IERC20 _pt, uint256 _ptPriceWad) external onlyOwner {
    markets[_market] = Market({underlying: _underlying, pt: _pt, ptPriceWad: _ptPriceWad});
  }

  function swapExactTokenForPt(
    address _receiver,
    address _market,
    uint256 _minPtOut,
    ApproxParams calldata _guessPtOut,
    TokenInput calldata _input,
    LimitOrderData calldata _limit
  ) external payable returns (uint256 netPtOut, uint256 netSyFee, uint256 netSyInterm) {
    Market memory market = markets[_market];
    require(address(market.pt) != address(0), AiCallPendleRouter__UnknownMarket(_market));
    require(
      msg.value == 0 && _input.tokenIn == address(market.underlying) && _input.tokenMintSy == _input.tokenIn
        && _input.pendleSwap == address(0) && _input.swapData.swapType == SwapType.NONE,
      AiCallPendleRouter__UnsupportedInput()
    );
    require(
      _limit.limitRouter == address(0) && _limit.normalFills.length == 0 && _limit.flashFills.length == 0,
      AiCallPendleRouter__UnsupportedLimitOrders()
    );
    require(_guessPtOut.guessMin <= _guessPtOut.guessMax && _guessPtOut.eps <= WAD, AiCallPendleRouter__BadApprox());

    market.underlying.safeTransferFrom(msg.sender, address(this), _input.netTokenIn);
    netSyInterm = _input.netTokenIn;
    netPtOut = _input.netTokenIn * WAD / market.ptPriceWad;
    require(netPtOut >= _minPtOut, AiCallPendleRouter__InsufficientPtOut(netPtOut, _minPtOut));
    market.pt.safeTransfer(_receiver, netPtOut);
    emit SwapPtAndToken(
      msg.sender, _market, _input.tokenIn, _receiver, int256(netPtOut), -int256(_input.netTokenIn), netSyInterm
    );
  }
}

interface IAiCallV2Router {
  function swapExactTokensForTokens(
    uint256 _amountIn,
    uint256 _amountOutMin,
    address[] calldata _path,
    address _to,
    uint256 _deadline
  ) external returns (uint256[] memory amounts);

  function addLiquidity(
    address _tokenA,
    address _tokenB,
    uint256 _amountADesired,
    uint256 _amountBDesired,
    uint256 _amountAMin,
    uint256 _amountBMin,
    address _to,
    uint256 _deadline
  ) external returns (uint256 amountA, uint256 amountB, uint256 liquidity);
}

interface IAiCallV2Pair {
  function token0() external view returns (address);
  function token1() external view returns (address);
}

contract AiCallV2Zap {
  using SafeERC20 for IERC20;

  IAiCallV2Router public immutable ROUTER;

  event ZappedIn(address indexed to, address indexed pair, address tokenIn, uint256 amountIn, uint256 liquidity);

  error AiCallV2Zap__TokenNotInPair(address token);
  error AiCallV2Zap__InsufficientLiquidity(uint256 liquidity, uint256 minLiquidity);

  constructor(IAiCallV2Router _router) {
    ROUTER = _router;
  }

  function zapIn(address _tokenIn, uint256 _amountIn, address _pair, uint256 _minLiquidity, address _to)
    external
    returns (uint256 liquidity)
  {
    address token0 = IAiCallV2Pair(_pair).token0();
    address token1 = IAiCallV2Pair(_pair).token1();
    require(_tokenIn == token0 || _tokenIn == token1, AiCallV2Zap__TokenNotInPair(_tokenIn));
    address other = _tokenIn == token0 ? token1 : token0;

    IERC20(_tokenIn).safeTransferFrom(msg.sender, address(this), _amountIn);
    IERC20(_tokenIn).forceApprove(address(ROUTER), _amountIn);
    uint256 half = _amountIn / 2;
    address[] memory path = new address[](2);
    path[0] = _tokenIn;
    path[1] = other;
    uint256 bought = ROUTER.swapExactTokensForTokens(half, 0, path, address(this), block.timestamp)[1];
    IERC20(other).forceApprove(address(ROUTER), bought);
    (,, liquidity) = ROUTER.addLiquidity(_tokenIn, other, _amountIn - half, bought, 0, 0, _to, block.timestamp);
    require(liquidity >= _minLiquidity, AiCallV2Zap__InsufficientLiquidity(liquidity, _minLiquidity));

    IERC20(_tokenIn).forceApprove(address(ROUTER), 0);
    IERC20(other).forceApprove(address(ROUTER), 0);
    _refund(_tokenIn, _to);
    _refund(other, _to);
    emit ZappedIn(_to, _pair, _tokenIn, _amountIn, liquidity);
  }

  function _refund(address _token, address _to) internal {
    uint256 held = IERC20(_token).balanceOf(address(this));
    if (held > 0) {
      IERC20(_token).safeTransfer(_to, held);
    }
  }
}

contract AiCallPermit2 {
  struct Allowance {
    uint160 amount;
    uint48 expiration;
    uint48 nonce;
  }

  mapping(address owner => mapping(address token => mapping(address spender => Allowance allowance))) public allowance;

  event Approval(
    address indexed owner, address indexed token, address indexed spender, uint160 amount, uint48 expiration
  );

  error AllowanceExpired(uint256 deadline);
  error InsufficientAllowance(uint256 amount);

  function approve(address _token, address _spender, uint160 _amount, uint48 _expiration) external {
    Allowance storage allowed = allowance[msg.sender][_token][_spender];
    allowed.amount = _amount;
    allowed.expiration = _expiration == 0 ? uint48(block.timestamp) : _expiration;
    emit Approval(msg.sender, _token, _spender, _amount, _expiration);
  }

  function transferFrom(address _from, address _to, uint160 _amount, address _token) external {
    Allowance storage allowed = allowance[_from][_token][msg.sender];
    require(block.timestamp <= allowed.expiration, AllowanceExpired(allowed.expiration));
    if (allowed.amount != type(uint160).max) {
      require(allowed.amount >= _amount, InsufficientAllowance(allowed.amount));
      allowed.amount -= _amount;
    }
    SafeERC20.safeTransferFrom(IERC20(_token), _from, _to, _amount);
  }
}

contract AiCallPermit2Puller {
  AiCallPermit2 public immutable PERMIT2;

  constructor(AiCallPermit2 _permit2) {
    PERMIT2 = _permit2;
  }

  function pull(address _token, uint160 _amount, address _receiver) external {
    PERMIT2.transferFrom(msg.sender, _receiver, _amount, _token);
  }
}

contract AiCallPositionBook {
  mapping(bytes32 id => mapping(address user => uint256 shares)) internal positions;

  function supply(bytes32 _id, IERC20 _asset, uint256 _assets, address _onBehalf) external {
    SafeERC20.safeTransferFrom(_asset, msg.sender, address(this), _assets);
    positions[_id][_onBehalf] += _assets * 1e6;
  }

  function position(bytes32 _id, address _user)
    external
    view
    returns (uint256 supplyShares, uint128 borrowShares, uint128 collateral)
  {
    return (positions[_id][_user], 0, 0);
  }
}
