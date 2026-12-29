// SPDX-License-Identifier: MIT
pragma solidity 0.8.24;

import {IERC20} from '@openzeppelin/contracts/token/ERC20/IERC20.sol';
import {SafeERC20} from '@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol';
import {ReentrancyGuard} from '@openzeppelin/contracts/utils/ReentrancyGuard.sol';
import {IDcaSwapAdapter} from './IDcaSwapAdapter.sol';

/// @dev BagComposer's `swap` (contracts/composer/BagComposer.sol), ABI only.
interface IBagComposerSwap {
    struct Hop {
        uint8 venue;
        bool nativeEth;
        address tokenOut;
        uint24 fee;
        int24 tickSpacing;
        address hooks;
    }

    struct Leg {
        address tokenIn;
        uint256 amountIn;
        address tokenOut;
        uint256 minOut;
        Hop[] hops;
    }

    function swap(Leg[] calldata legs, uint256 deadline) external payable returns (uint256[] memory amountsOut);
}

/// @title BagComposerDcaAdapter
/// @notice Buys one DCA leg through BAG's own composer: best route over several pools, split or multi-hop.
///
/// BagComposer lets its caller pick any pool of its fixed factories, any v4 hook and any token in between. Here the
/// caller's caller is a keeper, so this adapter narrows that: no v4 hooks (no foreign code runs in a swap), and a
/// route may only pass through the tokens fixed at deployment (WETH, the stablecoin). A keeper can still choose a
/// bad pool; the executor's minimums (the owner's ceiling and price feed) are what bound that.
/// No owner, no admin, no upgrade, no arbitrary call. NOT AUDITED.
contract BagComposerDcaAdapter is IDcaSwapAdapter, ReentrancyGuard {
    using SafeERC20 for IERC20;

    /// @notice A share of the leg and the pools it goes through. `routeData` = abi.encode(Part[]).
    struct Part {
        uint256 amountIn;
        IBagComposerSwap.Hop[] hops;
    }

    uint256 public constant MAX_PARTS = 4;
    uint256 public constant MAX_HOPS = 3;

    /// @notice The composer: the only contract this adapter approves or calls to swap.
    address public immutable override swapRouter;
    /// @notice Tokens a route may pass through.
    mapping(address token => bool) public isIntermediate;

    error ZeroAddress();
    error InvalidSwap(uint256 code);
    error HookNotAllowed(address hooks);
    error IntermediateNotAllowed(address token);
    error InputTransferMismatch(uint256 received, uint256 expected);
    error InputNotFullySpent(uint256 left);
    error OutputMismatch(uint256 measured, uint256 reported);
    error OutputBelowMinimum(uint256 measured, uint256 minimum);

    constructor(address composer_, address[] memory intermediates) {
        if (composer_ == address(0)) revert ZeroAddress();
        swapRouter = composer_;
        for (uint256 i = 0; i < intermediates.length; i++) {
            if (intermediates[i] == address(0)) revert ZeroAddress();
            isIntermediate[intermediates[i]] = true;
        }
    }

    /// @notice See IDcaSwapAdapter. Codes of InvalidSwap: 1 amount, 2 minimum, 3 recipient, 4 tokens,
    /// 5 number of parts, 6 number of hops, 7 last hop is not `tokenOut`, 8 parts do not sum to `amountIn`.
    function swapExactIn(
        address tokenIn,
        address tokenOut,
        uint256 amountIn,
        uint256 minOut,
        address recipient,
        bytes calldata routeData
    ) external override nonReentrant returns (uint256 measuredOut) {
        if (amountIn == 0) revert InvalidSwap(1);
        if (minOut == 0) revert InvalidSwap(2);
        if (recipient == address(0) || recipient == address(this) || recipient == swapRouter) revert InvalidSwap(3);
        if (tokenIn == tokenOut || tokenIn == address(0) || tokenOut == address(0)) revert InvalidSwap(4);
        IBagComposerSwap.Leg[] memory legs = _legs(tokenIn, tokenOut, amountIn, routeData);

        uint256 received = _swap(tokenIn, tokenOut, amountIn, legs);
        if (received < minOut) revert OutputBelowMinimum(received, minOut);

        uint256 before = IERC20(tokenOut).balanceOf(recipient);
        IERC20(tokenOut).safeTransfer(recipient, received);
        measuredOut = IERC20(tokenOut).balanceOf(recipient) - before;
        if (measuredOut != received) revert OutputMismatch(measuredOut, received);
    }

    /// @dev Pulls the input, runs the composer, and returns what arrived HERE. Tokens somebody else sent to this
    /// contract are never used: both balances are compared with what they were before.
    function _swap(address tokenIn, address tokenOut, uint256 amountIn, IBagComposerSwap.Leg[] memory legs) private returns (uint256) {
        IERC20 input = IERC20(tokenIn);
        uint256 inBefore = input.balanceOf(address(this));
        uint256 outBefore = IERC20(tokenOut).balanceOf(address(this));
        input.safeTransferFrom(msg.sender, address(this), amountIn);
        uint256 pulled = input.balanceOf(address(this)) - inBefore;
        if (pulled != amountIn) revert InputTransferMismatch(pulled, amountIn);

        input.forceApprove(swapRouter, amountIn);
        IBagComposerSwap(swapRouter).swap(legs, block.timestamp);
        input.forceApprove(swapRouter, 0);

        uint256 inAfter = input.balanceOf(address(this));
        if (inAfter != inBefore) revert InputNotFullySpent(inAfter > inBefore ? inAfter - inBefore : 0);
        return IERC20(tokenOut).balanceOf(address(this)) - outBefore;
    }

    /// @dev The composer refuses a zero minimum per part, so each asks for 1; the total is checked against `minOut`.
    function _legs(address tokenIn, address tokenOut, uint256 amountIn, bytes calldata routeData) private view returns (IBagComposerSwap.Leg[] memory legs) {
        Part[] memory parts = abi.decode(routeData, (Part[]));
        if (parts.length == 0 || parts.length > MAX_PARTS) revert InvalidSwap(5);
        legs = new IBagComposerSwap.Leg[](parts.length);
        uint256 sum;
        for (uint256 i = 0; i < parts.length; i++) {
            _checkHops(tokenIn, tokenOut, parts[i].hops);
            sum += parts[i].amountIn;
            legs[i] = IBagComposerSwap.Leg(tokenIn, parts[i].amountIn, tokenOut, 1, parts[i].hops);
        }
        if (sum != amountIn) revert InvalidSwap(8);
    }

    function _checkHops(address tokenIn, address tokenOut, IBagComposerSwap.Hop[] memory hops) private view {
        uint256 n = hops.length;
        if (n == 0 || n > MAX_HOPS) revert InvalidSwap(6);
        for (uint256 i = 0; i < n; i++) {
            if (hops[i].hooks != address(0)) revert HookNotAllowed(hops[i].hooks);
            address out = hops[i].tokenOut;
            if (i == n - 1) {
                if (out != tokenOut) revert InvalidSwap(7);
            } else if (!isIntermediate[out] || out == tokenIn || out == tokenOut) {
                revert IntermediateNotAllowed(out);
            }
        }
    }
}
