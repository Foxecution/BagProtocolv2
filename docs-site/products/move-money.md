---
description: Send money between networks over the cheapest bridge, or buy a basket on another network.
---
# Move money

**Swap, Move money** sends USDC or ETH from one network to another. BAG asks each bridge directly, adds up everything it costs and puts the cheapest way first.

```flow
Type an amount | BAG compares the bridges and shows the full cost and the number of confirmations
Send | You sign on the network you pay from
Wait | From a few seconds to several minutes, depending on the bridge
Receive | Some routes need one more confirmation on the other network
```

The money only goes to your own address. If you close the page on the way, come back to the same browser and continue.

## What it costs

| Bridge | Moves | Between | The bridge takes |
|---|---|---|---|
| Circle | USDC | Base, Arbitrum, Stellar | 0.013%, nothing from Stellar |
| Across | USDC, ETH | Arbitrum to Base | about 0.1% to 0.3% |
| LayerZero | ETH | Base, Arbitrum, Robinhood Chain | 27% or more |

Network fees come on top. These are test network figures from 2026-12-29.

A route that loses 10% or more is hidden until you ask for it. That is why Robinhood Chain is normally left out: only LayerZero reaches its test network, and it is that expensive there.

## Buy a basket from another network

You do not have to move the money first. When you buy a basket and your money is elsewhere, the purchase window offers this:

- **Between Base and Arbitrum:** you pay on one network and the basket is bought on the other when the money lands. You sign only where you pay.
- **For a basket on Stellar:** pay with USDC or ETH on Base or Arbitrum. It takes two confirmations for USDC and three for ETH, all on the network you pay from.

The basket goes to the owner named in the order. Whoever delivers the payment cannot change the owner, the route or the minimum.

### If the basket cannot be bought

Prices may move while the money is on its way. Then nothing is bought at a bad price. The money waits at the address of your order, and you choose:

- **Try again**, or
- **Take the money back** to your own address.

Both were tried with real test money, and the refunds were paid in full.
