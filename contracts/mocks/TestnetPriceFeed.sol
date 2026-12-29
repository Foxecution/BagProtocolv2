// SPDX-License-Identifier: MIT
pragma solidity 0.8.24;

/// @title TestnetPriceFeed
/// @notice TEST NETWORKS ONLY. A token/USD price its deployer types in, in the shape of a Chainlink feed, for test
/// networks where Chainlink serves no such feed. It always answers as fresh, so it must never guard real money:
/// scripts/deploy-automation.ts refuses main networks.
contract TestnetPriceFeed {
    uint8 public constant decimals = 8;
    address public immutable owner;
    int256 public answer;

    error NotOwner();

    constructor(int256 answer_) {
        owner = msg.sender;
        answer = answer_;
    }

    function set(int256 answer_) external {
        if (msg.sender != owner) revert NotOwner();
        answer = answer_;
    }

    function latestRoundData() external view returns (uint80, int256, uint256, uint256, uint80) {
        return (1, answer, block.timestamp, block.timestamp, 1);
    }
}
