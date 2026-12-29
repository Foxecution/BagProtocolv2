---
description: How BAG searches pools, splits a trade and protects the result.
---
# Swap routing

BAG finds its own routes. It asks no outside trading service.

## On Robinhood Chain, Base and Arbitrum

```flow
Collect | Every known pool of the pair, and every route through WETH or the stablecoin
Quote | Each route at your exact amount, read from the network
Split | Up to three routes that share no pool, when that earns more than the extra network fee
Check | The whole basket again in order, as one transaction
Sign | Every swap has a minimum. One miss undoes everything
```

- **Pools:** Uniswap v3 and v4. Pools with a hook, which can run code of their own, are not used.
- **Splitting** goes in steps of 20%.
- **Assets that share a pool.** A later swap finds the pool as the earlier one left it. BAG calculates them together, so the minimum you sign is the real one.
- **Price impact** is measured by quoting the route back the other way. The worst single swap decides.

## On Stellar

The SDK quotes swaps through Soroswap in the order they will run. One transaction holds up to 8 swaps. New exchanges can only be added to the contract's list after a public wait of 24 hours, and removed at once.

## The contract

`BagComposer` runs the swaps. It has no owner, no fee, no pause and no upgrade.

- It takes tokens only from the wallet that calls it, and pays only that wallet. For a sale with a creator fee it pays the settlement contract that the wallet named.
- It cannot be told to call an arbitrary address.
- It measures what arrived by the change in balance, not by what the pool says.

## Limits

- One network at a time. Between networks a [bridge](/infrastructure/bridges) is needed.
- Tokens with little trading stay expensive to trade. A trade above the impact limit is refused.
- The purchases of an automatic plan are quoted one asset at a time, without the shared calculation.

Full notes: [BAG_COMPOSER.md](https://github.com/Foxecution/BagProtocolv2/blob/main/docs/BAG_COMPOSER.md)
