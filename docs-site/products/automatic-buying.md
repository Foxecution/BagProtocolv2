---
description: Buy a basket by date or by price, inside limits you sign once.
---
# Automatic buying

BAG can buy a basket for you, on fixed dates or only when it gets cheaper. Your money stays in your wallet until each purchase.

::: warning Needs the bot
Automatic plans run only on a site whose owner has switched on BAG's bot. Without it, nothing is bought and nothing moves. You can still start a run that is due yourself.
:::

## Two kinds

- **By time:** an amount, how often and how many times. You also set how much dearer an asset may get before a purchase is skipped.
- **By price:** an amount, how many times, and how much cheaper than today the basket must be. You choose how long to wait for that price.

## How it works

```flow
You sign the limits once | Amount, number of purchases, dates and highest price. You also approve that budget and no more
The bot checks | About every 15 minutes
The contract checks again | Anything outside your limits is refused, whoever sends it
The assets arrive | In your own wallet, in the same transaction
```

## What the limits guarantee

- Never more than the amount per purchase, or the budget in total.
- Only this basket, in the version you signed for. A new version stops the plan.
- Only your own wallet can receive what is bought.
- Skipped purchases are not made up later.

A plan by price looks at the basket as a whole and counts the pool fees. One asset may have become dearer if the others make up for it. A dip between two checks can be missed.

## Stop

Press stop at any time. BAG's bot stops at once. Two things then remain on the network, and the app shows each one until it is gone:

- **The permission you signed.** Confirm in your wallet to end it. After that, nobody can use it.
- **The token approval.** On the EVM networks this is separate. Confirm once more to take it back. The app keeps only what your other running plans still need. On Stellar, ending the plan takes the approval back in the same step.

A plan that ended by itself can leave an approval behind too. It stays in your portfolio until you take it back.

## What it costs

BAG takes no fee, and its bot pays the network fee of each run. You pay the pool fees inside the price, and the network fee when you approve or stop.

## Limits

- Baskets with a creator fee cannot be bought automatically on the EVM networks.
- On Stellar, purchases are at least an hour apart and a plan lasts at most 170 days.
