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

    error QuoteResult(uint256 consumed, uint256 amountOut);
    error OnlySelf();

    constructor(IWrappedNative _weth, IPoolManager _poolManager, Factory[] memory factories_)
        BagSwapVenues(_weth, _poolManager, factories_)
    {}

    /// @notice One amount per query; 0 when that route does not exist or cannot take the whole input.
    function quote(Query[] calldata queries) external returns (uint256[] memory amounts) {
        amounts = new uint256[](queries.length);
        for (uint256 i = 0; i < queries.length; i++) {
            try this.quoteRoute{gas: GAS_PER_QUERY}(queries[i]) returns (uint256 out) {
                amounts[i] = out;
            } catch {}
        }
    }

    function quoteRoute(Query calldata q) external returns (uint256 amount) {
        amount = q.amountIn;
        address token = q.tokenIn;
        for (uint256 i = 0; i < q.hops.length; i++) {
            amount = _quoteHop(token, amount, q.hops[i]);
            token = q.hops[i].tokenOut;
        }
    }

    function _quoteHop(address tokenIn, uint256 amountIn, Hop calldata hop) private returns (uint256) {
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
