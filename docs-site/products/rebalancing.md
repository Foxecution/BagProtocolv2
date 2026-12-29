---
description: Bring a basket back to its weights, by hand or automatically, only when it is worth the cost.
---
# Rebalancing

Prices move, so a basket drifts away from its weights. Rebalancing sells a little of what has grown and buys what has shrunk.

**Example.** Your basket is half A and half B. A doubles, so it is now 67% of your money. Rebalancing sells some A for B until both are half again.

## By hand

Open the basket and choose to rebalance. You see the trades and their cost, and sign them. If the plan would lose more than 2% of what it moves, BAG shows the cost in dollars and asks you to accept it first.

On Stellar, sign a plan first. You can then start each run yourself.

## Automatically

You sign the limits once:

| Limit | What it means |
|---|---|
| Drift | How far off target before anything happens |
| Cost | The most it may lose, compared with the value it puts back in place |
| Size | The most it may move each time and in total |
| Wait | The shortest time between two runs |
| End | When the permission ends |

The contract measures the result. If a run lost more than you allowed, the whole run is undone. On the EVM networks the bot also counts the network fee and waits when the total is too high.

::: tip
This compares a cost with a correction. It does not predict that rebalancing will earn you money.
:::

As with [automatic buying](/products/automatic-buying), this needs a site with the bot switched on, and you can [stop at any time](/products/automatic-buying#stop).

## When a plan pauses

- **You hold more of the tokens than the position.** The plan stops so it never sells tokens that are not part of it. Set it up again to include them. This applies to the EVM networks.
- **Part of the position is elsewhere**, for example lent on Aave.
- **The basket has a new version.** Sign a new plan for it.
