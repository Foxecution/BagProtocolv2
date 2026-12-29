// SPDX-License-Identifier: MIT
pragma solidity 0.8.24;

import {IERC20Metadata} from '@openzeppelin/contracts/token/ERC20/extensions/IERC20Metadata.sol';
import {Math} from '@openzeppelin/contracts/utils/math/Math.sol';

interface IUniswapV3PoolPrice {
    function token0() external view returns (address);
    function token1() external view returns (address);
    function slot0() external view returns (uint160 sqrtPriceX96, int24, uint16, uint16, uint16, uint8, bool);
}

/// @title TestnetPoolPriceFeed
/// @notice TEST NETWORKS ONLY: the constructor reverts anywhere else. A token's price in a test stablecoin (counted as
/// 1 USD), in the shape of a Chainlink feed, read live from the Uniswap v3 pools the token trades in. Test tokens have
/// no market besides those pools, so this is what they are worth there. Anyone can move a pool's price inside one
/// transaction, so it must never guard real money.
contract TestnetPoolPriceFeed {
    uint8 public constant decimals = 8;

    address public immutable token;
    address public immutable stable;
    /// @notice The pools from the token to the stablecoin; `secondPool` is zero when the first one ends there.
    address public immutable firstPool;
    address public immutable secondPool;

    bool private immutable _firstForward;
    bool private immutable _secondForward;
    uint256 private immutable _one;
    uint256 private immutable _toAnswer;

    /// @dev Kept through both conversions, so that a 6-decimal stablecoin does not round the price.
    uint256 private constant PRECISION = 1e12;

    error TestnetOnly(uint256 chainId);
    error PoolsDoNotConnect();
    error NoPrice(address pool);

    constructor(address token_, address stable_, address firstPool_, address secondPool_) {
        uint256 id = block.chainid;
        // Hardhat, Base Sepolia, Arbitrum Sepolia, Robinhood Chain testnet
        if (id != 31337 && id != 84532 && id != 421614 && id != 46630) revert TestnetOnly(id);
        address at;
        (at, _firstForward) = _across(firstPool_, token_);
        if (secondPool_ != address(0)) (at, _secondForward) = _across(secondPool_, at);
        if (at != stable_) revert PoolsDoNotConnect();
        (token, stable, firstPool, secondPool) = (token_, stable_, firstPool_, secondPool_);
        _one = 10 ** IERC20Metadata(token_).decimals() * PRECISION;
        _toAnswer = 10 ** IERC20Metadata(stable_).decimals() * PRECISION / 10 ** decimals;
    }

    /// @notice Always answers as fresh: it is the pools' price in this very block.
    function latestRoundData() external view returns (uint80, int256, uint256, uint256, uint80) {
        uint256 amount = _convert(firstPool, _firstForward, _one);
        if (secondPool != address(0)) amount = _convert(secondPool, _secondForward, amount);
        return (1, int256(amount / _toAnswer), block.timestamp, block.timestamp, 1);
    }

    /// @return other The pool's other token. @return forward Whether `from` is its token0.
    function _across(address pool, address from) private view returns (address other, bool forward) {
        (address token0, address token1) = (IUniswapV3PoolPrice(pool).token0(), IUniswapV3PoolPrice(pool).token1());
        if (from != token0 && from != token1) revert PoolsDoNotConnect();
        return from == token0 ? (token1, true) : (token0, false);
    }

    function _convert(address pool, bool forward, uint256 amount) private view returns (uint256) {
        (uint160 sqrtPriceX96,,,,,,) = IUniswapV3PoolPrice(pool).slot0();
        if (sqrtPriceX96 == 0) revert NoPrice(pool);
        uint256 ratioX128 = Math.mulDiv(sqrtPriceX96, sqrtPriceX96, 1 << 64);
        return forward ? Math.mulDiv(ratioX128, amount, 1 << 128) : Math.mulDiv(1 << 128, amount, ratioX128);
    }
}
