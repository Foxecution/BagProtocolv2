---
description: Publish a basket, let others copy it, and earn a share of the profit.
---
# Create and earn

Anyone can publish a basket. You sign it with your own wallet, and BAG cannot publish or change it for you.

## Publish a basket

Open **Create**. It takes four short steps, and nothing is published before the last one.

1. **Network and assets.** Choose where the basket lives and what goes in.
2. **Name and weights.** The weights have to add up to 100%.
3. **Rules and fees.** Set your share of the profit, from 0% to 30%, and what happens when an asset cannot be bought.
4. **Review and deploy.** See everything once more, with the creation fee. Your wallet confirms the creation, then the entry in the public registry. You can also be the first buyer. This is optional.

Your basket so far stays next to the steps, and you can go back at any time before you deploy. If something is missing, the button tells you what.

On Stellar there are three steps, because baskets there have no creator fee, and one signature publishes the basket.

| Rule | Robinhood Chain, Base, Arbitrum | Stellar |
|---|---|---|
| Weight of one asset | 1% to 70% | adds up to 100% |
| Number of assets | 2 or more | 2 to 8 |
| Creator's share of the profit | 0% to 30% | not available |
| New versions | yes | no, fixed once published |

## What you earn

Your fee is a share of a holder's **profit**, taken when they sell.

- No profit, no fee. Earlier losses in the basket are counted first.
- The fee is locked once other people have invested, so you cannot raise it on them.
- It is paid in the network's stablecoin, straight to your wallet, in the same transaction as the sale.

**Example.** Your basket has a 10% fee. Someone buys for 100 USDC and later sells for 130 USDC. The profit is 30, so you receive 3 USDC and they receive 127.

This was tried with real test money on Robinhood Chain, Base and Arbitrum. The transactions are in the [status page](https://github.com/Foxecution/BagProtocolv2/blob/main/docs/STATUS.md#creator-fee).

## Copies

Anyone can copy a basket, change it and publish their own version. The copy always points back to the original, and the original creator earns from it:

```flow
Someone sells a copy at a profit | The copy's creator set a 10% fee, and the profit is 100 USDC
The fee is 10 USDC | The seller pays exactly this, copy or not
8 USDC to the copy's creator | 80% of the fee
2 USDC to the original creator | 20% of the fee, also when it is a copy of a copy
```

## Proof that it is yours

Each version of a basket has a fingerprint, made from its assets, weights and rules. The registry on the network stores it under your address, and it cannot be edited or deleted. Anyone can check a basket against it without trusting BAG. See [bag.json format](/developers/bag-json).
