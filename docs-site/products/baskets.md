---
description: Buy a whole basket in one transaction, and sell all or part of it.
---
# Baskets

A Bag is a set of assets with target weights. You buy all of it with one payment, and the assets go to your own wallet.

## Buy

1. Open **Invest** and pick a basket. The page shows what is inside, the creator's fee and the rules.
2. Enter an amount in ETH or the network's stablecoin. On Stellar you pay in tUSD.
3. Check the purchase window. It shows the least you will get, the slippage limit and the price impact, each on its own line. A number that is not known is called unknown, never shown as zero.
4. Confirm in your wallet.

```flow
Quote | BAG searches the pools at your exact amount
Your signature | One transaction for every asset. A token payment also needs an approval of the exact amount
All or nothing | If one swap misses its minimum, the whole purchase is undone
In your wallet | BAG records the purchase from the finished transaction, not from the quote
```

**Not enough money on that network?** The purchase window offers to bring it over, or to buy with money from the other network in one go. See [Move money](/products/move-money).

## Price impact

Your own trade moves the price, most of all in a small pool. BAG looks at the worst single swap:

| Impact | What happens |
|---|---|
| Up to 5% | The purchase goes ahead |
| 5% to 15% | You have to accept it first |
| Above 15% | Refused. Try a smaller amount |

## What a return means

The return on a basket's page is the price change of what the basket holds, from recorded prices. The page says up to which date. Trading costs and fees are not included. If there are no recorded prices, the page says so. For your own result, see your [portfolio](/products/portfolio).

## When an asset cannot be bought

Sometimes nobody trades one of the assets. The creator chooses what happens then:

- **Pause buying:** nobody can buy the basket until every asset can be bought. This is the default.
- **Hold as stablecoin:** that share stays in your position as the payment token.
- **Refund that share:** you pay only for the rest.

The last two work for at most 30% of a basket.

## Sell

Open the basket and choose **Sell**, then the part you want to sell. BAG swaps those assets back into the stablecoin, in one transaction where possible.

- If the basket has a creator fee and you sell at a profit, the fee is paid in the same transaction. [How the fee works](/products/create#what-you-earn)
- If one asset has no buyer, it is left out of the sale. You are told which one before you sign, and it stays in your wallet.
- You can always sell the assets elsewhere. They are ordinary tokens in your wallet.

## Versions

A creator can publish a new version with other weights. Your assets do not change by themselves. You can rebalance to the new weights, or do nothing. Baskets on Stellar cannot be changed once published.
