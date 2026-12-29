---
description: Buy several tokens with one payment, or sell several for one.
---
# Swap

The **Swap** page trades tokens on one network. You can buy several tokens with one payment, or sell several at once.

1. Choose the network.
2. Choose to buy or sell, and pick the tokens.
3. Give each token its share.
4. Check the result and confirm.

All swaps happen in one transaction. If one of them would give less than its minimum, none of them happens.

## What you pay

- **Pool fees and price impact.** These are already inside the amount you see.
- **The network fee**, in ETH or XLM.
- BAG takes no fee on swaps.

## How the route is chosen

BAG asks every pool of the pair, and every way through ETH or the stablecoin, at your exact amount. On the EVM networks it can split one trade over up to three routes when that earns more than the extra network fee. [More about routing](/infrastructure/routing)

The same page has two more tabs: [Move money](/products/move-money) between networks and [Combine steps](/products/combine-steps).
