// SPDX-License-Identifier: MIT
pragma solidity 0.8.24;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";

interface IWrappedNative is IERC20 {
    function deposit() external payable;
    function withdraw(uint256 amount) external;
}

interface IFeeKeyedFactory {
    function getPool(address tokenA, address tokenB, uint24 fee) external view returns (address);
}

interface ITickSpacingKeyedFactory {
    function getPool(address tokenA, address tokenB, int24 tickSpacing) external view returns (address);
}

interface IConcentratedPool {
    function swap(address recipient, bool zeroForOne, int256 amountSpecified, uint160 sqrtPriceLimitX96, bytes calldata data)
        external
        returns (int256 amount0, int256 amount1);
}

struct PoolKey {
    address currency0;
    address currency1;
    uint24 fee;
    int24 tickSpacing;
    address hooks;
}

struct SwapParams {
    bool zeroForOne;
    int256 amountSpecified;
    uint160 sqrtPriceLimitX96;
}

interface IPoolManager {
    function unlock(bytes calldata data) external returns (bytes memory);
    function swap(PoolKey memory key, SwapParams memory params, bytes calldata hookData) external returns (int256 delta);
    function sync(address currency) external;
    function settle() external payable returns (uint256);
    function take(address currency, address to, uint256 amount) external;
}

/// @notice One pool a route goes through.
struct Hop {
    /// Index into the fixed list of pool factories, or V4_VENUE.
    uint8 venue;
    /// v4 only: the WETH side of this pool is native ETH.
    bool nativeEth;
    address tokenOut;
    /// Factories keyed by fee, and v4.
    uint24 fee;
    /// Factories keyed by tick spacing, and v4.
    int24 tickSpacing;
    /// v4 only; zero for a pool without hooks.
    address hooks;
}

/// @notice A concentrated-liquidity factory whose pools use the Uniswap v3 swap callback.
struct Factory {
    address factory;
    /// getPool(tokenA, tokenB, tickSpacing) (Slipstream) instead of getPool(tokenA, tokenB, fee) (Uniswap v3).
    bool byTickSpacing;
}

/// @title BagSwapVenues
/// @notice Exact-input swaps straight against the pools, shared by BagComposer and its quoter: no router, no
/// aggregator, no approval to anyone. Pools are only ever resolved from factories fixed at construction (or the
/// v4 PoolManager), and a callback is only accepted from the pool so resolved: the forged-pool callback class
/// (SushiSwap RouteProcessor2, 2023) has no way in.
abstract contract BagSwapVenues {
    using SafeERC20 for IERC20;

    uint8 public constant V4_VENUE = 255;
    uint160 internal constant MIN_SQRT_PRICE_LIMIT = 4295128740;
    uint160 internal constant MAX_SQRT_PRICE_LIMIT = 1461446703485210103287273052203988822378723970341;

    IWrappedNative public immutable weth;
    IPoolManager public immutable poolManager;
    /// @dev Written only by the constructor.
    Factory[] internal _factories;

    error ZeroAddress();
    error UnknownVenue(uint8 venue);
    error PoolNotFound(address tokenIn, address tokenOut);
    error NotPool(address caller);
    error NotPoolManager(address caller);
    error SameToken(address token);
    error NativeSideMissing();
    error AmountTooLarge();
    /// @notice The pool ran out of liquidity before taking the whole input.
    error PartialFill(uint256 amountIn, uint256 consumed);

    constructor(IWrappedNative _weth, IPoolManager _poolManager, Factory[] memory factories_) {
        if (address(_weth) == address(0)) revert ZeroAddress();
        weth = _weth;
        poolManager = _poolManager;
        for (uint256 i = 0; i < factories_.length; i++) {
            if (factories_[i].factory == address(0)) revert ZeroAddress();
            _factories.push(factories_[i]);
        }
    }

    function factories() external view returns (Factory[] memory) {
        return _factories;
    }

    function _poolFor(address tokenA, address tokenB, Hop memory hop) internal view returns (address pool) {
        if (hop.venue >= _factories.length) revert UnknownVenue(hop.venue);
        Factory memory f = _factories[hop.venue];
        pool = f.byTickSpacing
            ? ITickSpacingKeyedFactory(f.factory).getPool(tokenA, tokenB, hop.tickSpacing)
            : IFeeKeyedFactory(f.factory).getPool(tokenA, tokenB, hop.fee);
        if (pool == address(0)) revert PoolNotFound(tokenA, tokenB);
    }

    /// @dev Swaps exactly `amountIn` of `tokenIn` held by this contract through one pool, output to `to`.
    function _swapHop(address tokenIn, uint256 amountIn, Hop memory hop, address to) internal returns (uint256 amountOut) {
        if (hop.tokenOut == tokenIn) revert SameToken(tokenIn);
        if (amountIn > uint256(uint128(type(int128).max))) revert AmountTooLarge();
        if (hop.venue == V4_VENUE) {
            if (address(poolManager) == address(0)) revert UnknownVenue(hop.venue);
            return abi.decode(poolManager.unlock(abi.encode(tokenIn, amountIn, hop, to)), (uint256));
        }
        address pool = _poolFor(tokenIn, hop.tokenOut, hop);
        bool zeroForOne = tokenIn < hop.tokenOut;
        (int256 amount0, int256 amount1) = IConcentratedPool(pool).swap(
            to,
            zeroForOne,
            int256(amountIn),
            zeroForOne ? MIN_SQRT_PRICE_LIMIT : MAX_SQRT_PRICE_LIMIT,
            abi.encode(tokenIn, hop)
        );
        uint256 consumed = uint256(zeroForOne ? amount0 : amount1);
        if (consumed != amountIn) revert PartialFill(amountIn, consumed);
        amountOut = uint256(-(zeroForOne ? amount1 : amount0));
    }

    /// @notice Pays a pool for the swap this contract just asked it for.
    function uniswapV3SwapCallback(int256 amount0Delta, int256 amount1Delta, bytes calldata data) external {
        (address tokenIn, Hop memory hop) = abi.decode(data, (address, Hop));
        if (msg.sender != _poolFor(tokenIn, hop.tokenOut, hop)) revert NotPool(msg.sender);
        bool zeroForOne = tokenIn < hop.tokenOut;
        _onPoolCallback(
            tokenIn,
            uint256(zeroForOne ? amount0Delta : amount1Delta),
            uint256(-(zeroForOne ? amount1Delta : amount0Delta))
        );
    }

    function unlockCallback(bytes calldata data) external returns (bytes memory) {
        if (msg.sender != address(poolManager)) revert NotPoolManager(msg.sender);
        (address tokenIn, uint256 amountIn, Hop memory hop, address to) = abi.decode(data, (address, uint256, Hop, address));
        bool nativeIn = hop.nativeEth && tokenIn == address(weth);
        bool nativeOut = hop.nativeEth && hop.tokenOut == address(weth);
        if (hop.nativeEth && !nativeIn && !nativeOut) revert NativeSideMissing();
        address currencyIn = nativeIn ? address(0) : tokenIn;
        address currencyOut = nativeOut ? address(0) : hop.tokenOut;
        uint256 amountOut = _swapV4(currencyIn, currencyOut, amountIn, hop);
        _settleV4(currencyIn, currencyOut, amountIn, amountOut, to);
        return abi.encode(amountOut);
    }

    function _swapV4(address currencyIn, address currencyOut, uint256 amountIn, Hop memory hop) private returns (uint256) {
        bool zeroForOne = currencyIn < currencyOut;
        PoolKey memory key = PoolKey({
            currency0: zeroForOne ? currencyIn : currencyOut,
            currency1: zeroForOne ? currencyOut : currencyIn,
            fee: hop.fee,
            tickSpacing: hop.tickSpacing,
            hooks: hop.hooks
        });
        SwapParams memory params = SwapParams({
            zeroForOne: zeroForOne,
            amountSpecified: -int256(amountIn),
            sqrtPriceLimitX96: zeroForOne ? MIN_SQRT_PRICE_LIMIT : MAX_SQRT_PRICE_LIMIT
        });
        int256 delta = poolManager.swap(key, params, "");
        // BalanceDelta: amount0 in the upper 128 bits, amount1 in the lower; negative is owed to the pool.
        int128 amount0 = int128(delta >> 128);
        int128 amount1 = int128(delta);
        int128 owed = zeroForOne ? amount0 : amount1;
        int128 due = zeroForOne ? amount1 : amount0;
        uint256 consumed = owed < 0 ? uint256(-int256(owed)) : 0;
        if (consumed != amountIn) revert PartialFill(amountIn, consumed);
        return due > 0 ? uint256(int256(due)) : 0;
    }

    /// @dev BagComposer pays and collects; the quoter reverts with the amount instead.
    function _settleV4(address currencyIn, address currencyOut, uint256 amountIn, uint256 amountOut, address to) internal virtual;

    /// @dev Called with the pool already authenticated.
    function _onPoolCallback(address tokenIn, uint256 owed, uint256 amountOut) internal virtual;
}
