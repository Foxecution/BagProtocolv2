---
description: Chain a swap, a basket, lending and a transfer, each using what the one before produced.
---
# Combine steps

**Swap, Combine steps** does several things with one amount. Each step uses what the one before it produced.

**Example.** Start with ETH on Arbitrum. Swap it to USDC, put a fifth in the vault, send the rest to Base, and there put half in the vault and half in test stocks.

| Step | What it does |
|---|---|
| Swap | Turns all the money into one other token |
| Buy a basket | Buys test stocks straight into your wallet. This is not a published Bag |
| Lend on Aave | Deposits in your own name, on Base and Arbitrum |
| Earn in a vault | Deposits into the test vault |
| Send to another network | Moves the rest and carries on there |

A chain has at most 10 steps.

## On one network

All steps happen in one transaction, or none of them do. BAG tries the exact transaction on the network's own node before you sign, and shows what you would end up with.

## Across networks

A transfer between networks cannot be part of one transaction, so the chain is cut there: you sign, wait, and sign again on the next network. In between, the money is at your own address or on its way to it. You can close the page and continue later in the same browser.

You need a little ETH on the next network for its fee.

## Limits

- On Stellar a chain can only start or end.
- Taking money back out of lending is not a step. Do that under [Lending](/products/lending).
- Nothing runs by itself. Every stage needs your signature.
