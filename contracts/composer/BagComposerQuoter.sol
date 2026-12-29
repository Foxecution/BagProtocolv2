// SPDX-License-Identifier: MIT
pragma solidity 0.8.24;

import {BagSwapVenues, Factory, Hop, IPoolManager, IWrappedNative} from "./BagSwapVenues.sol";

/// @title BagComposerQuoter
/// @notice What a route would pay out right now, computed by running the real swap and reverting before anything
/// settles. Never holds funds and is never part of a user's transaction. It does not have to be deployed: the app
/// sends its creation code with the `eth_call`.
contract BagComposerQuoter is BagSwapVenues {
    struct Query {
        address tokenIn;
        uint256 amountIn;
        Hop[] hops;
    }

    /// @dev Keeps one broken pool or hook from using up the whole call.
    uint256 private constant GAS_PER_QUERY = 5_000_000;

    struct Flow {
        uint256 amountIn;
        uint256 amountOut;
    }

    /// @dev What earlier queries already sent through a pool, per pool and direction. Lives only as long as the call.
    mapping(bytes32 => Flow) private _flows;

    error QuoteResult(uint256 consumed, uint256 amountOut);
    error OnlySelf();

    constructor(IWrappedNative _weth, IPoolManager _poolManager, Factory[] memory factories_)
        BagSwapVenues(_weth, _poolManager, factories_)
    {}

    /// @notice One amount per query; 0 when that route does not exist or cannot take the whole input. The first
    /// `inOrder` queries are taken one after another, as the legs of one transaction: each meets the pools as the ones
    /// before it left them. Every later query is quoted by itself on top of those.
    /// @dev A swap the other way moves a pool's price in the next one's favour; that gain is not counted.
    function quote(Query[] calldata queries, uint256 inOrder) external returns (uint256[] memory amounts) {
        amounts = new uint256[](queries.length);
        for (uint256 i = 0; i < queries.length; i++) {
            try this.quoteRoute{gas: GAS_PER_QUERY}(queries[i], i < inOrder) returns (uint256 out) {
                amounts[i] = out;
            } catch {}
        }
    }

    function quoteRoute(Query calldata q, bool keep) external returns (uint256 amount) {
        if (msg.sender != address(this)) revert OnlySelf();
        amount = q.amountIn;
        address token = q.tokenIn;
        for (uint256 i = 0; i < q.hops.length; i++) {
            amount = _quoteHop(token, amount, q.hops[i], keep);
            token = q.hops[i].tokenOut;
        }
    }

    /// @dev Swapping a then b through a pool pays the same as swapping a + b at once, so what b gets is the difference.
    function _quoteHop(address tokenIn, uint256 amountIn, Hop calldata hop, bool keep) private returns (uint256) {
        Flow storage flow = _flows[keccak256(abi.encode(tokenIn, hop))];
        uint256 earlierOut = flow.amountOut;
        uint256 totalIn = flow.amountIn + amountIn;
        uint256 totalOut = _simulate(tokenIn, totalIn, hop);
        if (keep) (flow.amountIn, flow.amountOut) = (totalIn, totalOut);
        return totalOut - earlierOut;
    }

    function _simulate(address tokenIn, uint256 amountIn, Hop calldata hop) private returns (uint256) {
        try this.simulateHop(tokenIn, amountIn, hop) {
            return 0;
        } catch (bytes memory reason) {
            if (reason.length != 68 || bytes4(reason) != QuoteResult.selector) revert PoolNotFound(tokenIn, hop.tokenOut);
            uint256 consumed;
            uint256 amountOut;
            assembly {
                consumed := mload(add(reason, 36))
                amountOut := mload(add(reason, 68))
            }
            if (consumed != amountIn) revert PartialFill(amountIn, consumed);
            return amountOut;
        }
    }

    /// @dev Always reverts: with QuoteResult, or with whatever stopped the swap.
    function simulateHop(address tokenIn, uint256 amountIn, Hop calldata hop) external {
        if (msg.sender != address(this)) revert OnlySelf();
        _swapHop(tokenIn, amountIn, hop, address(this));
    }

    function _onPoolCallback(address, uint256 owed, uint256 amountOut) internal pure override {
        revert QuoteResult(owed, amountOut);
    }

    function _settleV4(address, address, uint256 amountIn, uint256 amountOut, address) internal pure override {
        revert QuoteResult(amountIn, amountOut);
    }
}
