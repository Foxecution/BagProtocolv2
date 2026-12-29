---
description: What BAG does, how it differs from a fund, and what it is not.
---
# What is BAG

BAG is one app for putting onchain money to work. You can swap tokens, buy a whole basket of assets in one transaction, pay for it from another network, buy automatically, lend what is waiting, and see all of it on one screen.

::: warning Test networks only
BAG runs on Robinhood Chain Testnet, Base Sepolia, Arbitrum Sepolia and Stellar Testnet. The tokens there are worth nothing. No contract has had an independent audit.
:::

## The basket

A basket, called a **Bag**, is a list of assets with target weights, such as 40% tAAPL, 40% tNVDA and 20% tTSLA. Anyone can publish one, and anyone can buy it.

```flow
You pay once | In ETH or the network's stablecoin
BAG splits the payment | By the basket's weights, over the best routes it finds
All swaps run together | One transaction: every swap succeeds at its minimum, or nothing happens
The assets arrive in your wallet | BAG does not keep them for you
```

## What makes it different

- **You hold the assets.** A fund gives you a share of a pool. BAG puts the assets themselves in your own wallet, so you can move or sell them without BAG.
- **BAG's own engine.** Finding the route and running the swaps is done by BAG's own contracts and code. The trading pools, bridges and lending markets belong to others, and [they are named](/infrastructure/architecture).
- **Creators are paid from profit.** Whoever publishes a basket can set a share of the profit. No profit, no fee.
- **Limits you sign.** Automatic plans cannot go past the amounts, dates and prices you signed. BAG's own bot cannot either.

## What BAG is not

- It is not a fund, a bank or an adviser. Nobody at BAG picks assets for you.
- It has no token, and nothing on the test networks can be exchanged for money.
- It does not promise a return. Prices on test pools are made up, so profits there mean nothing.

Next: [try it](/start/quick-start).
