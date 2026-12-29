// SPDX-License-Identifier: MIT
pragma solidity 0.8.24;

/// @dev Chainlink AggregatorV3 (the two calls used).
interface IPriceFeed {
    function decimals() external view returns (uint8);

    function latestRoundData() external view returns (uint80 roundId, int256 answer, uint256 startedAt, uint256 updatedAt, uint80 answeredInRound);
}

/// @notice Reads a token/USD Chainlink feed and refuses an answer that cannot be used: not positive, from the
/// future, or older than the owner accepts. A refused feed stops a run; it is never replaced by a guess.
library PriceFeed {
    uint256 internal constant MAX_FEED_DECIMALS = 36;

    error BadPriceFeed(address feed);
    error StalePriceFeed(address feed, uint256 updatedAt);

    function read(address feed, uint256 maxAgeSeconds) internal view returns (uint256 price, uint256 feedDecimals) {
        (, int256 answer, , uint256 updatedAt, ) = IPriceFeed(feed).latestRoundData();
        feedDecimals = IPriceFeed(feed).decimals();
        if (answer <= 0 || feedDecimals > MAX_FEED_DECIMALS) revert BadPriceFeed(feed);
        if (updatedAt > block.timestamp || block.timestamp - updatedAt > maxAgeSeconds) revert StalePriceFeed(feed, updatedAt);
        price = uint256(answer);
    }
}
