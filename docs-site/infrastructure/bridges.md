---
description: The bridges BAG compares, whom each relies on and what they cost on the test networks.
---
# Bridges

BAG asks each bridge itself, with no routing service in between, and puts the cheapest way first.

| Bridge | You rely on | Moves | Between |
|---|---|---|---|
| Circle CCTP | Circle | USDC | Base, Arbitrum, Stellar |
| Circle CCTP with delivery, for baskets | Circle, which also sends the last transaction | USDC | Base, Arbitrum |
| Across | Across's relayers and its oracle | USDC, ETH | Arbitrum to Base |
| LayerZero | LayerZero's verifiers and delivery service | ETH | Base, Arbitrum, Robinhood Chain |

## What counts as cost

The bridge's own fee, a swap beforehand if the bridge moves another asset, and the network fees on both sides. A route that loses 10% or more is left out unless you ask for it. From 2% on it carries a warning.

## Every direction

Tried with real test money on 2026-12-29. The share is what the bridge takes.

| From | To | USDC | ETH |
|---|---|---|---|
| Base | Arbitrum | Circle, 0.013% | LayerZero, 27%, or sold and sent as USDC |
| Base | Stellar | Circle, 0.013% | Sold and sent as USDC |
| Base | Robinhood Chain | Sold, arrives as ETH. Not tried by itself | LayerZero, 27% |
| Arbitrum | Base | Circle, 0.013% | Across, 0.3%, in 3 seconds |
| Arbitrum | Stellar | Circle, 0.013% | Sold and sent as USDC. Not tried by itself |
| Arbitrum | Robinhood Chain | Sold, arrives as ETH, over 27% | LayerZero, 27% |
| Robinhood Chain | Base, Arbitrum | No USDC there | LayerZero, 27% |
| Robinhood Chain | Stellar | No USDC there | Over Base, about 30% |
| Stellar | Base, Arbitrum | Circle, free | No ETH there |
| Stellar | Robinhood Chain | Over Base, over 30% | No ETH there |

The transactions are in the [repository](https://github.com/Foxecution/BagProtocolv2/blob/main/docs/BRIDGE_ROUTER.md#every-direction-with-real-test-money-2026-12-29).

## Known problems

- **LayerZero is very expensive here,** because its delivery service charges about a fifth for paying out ETH. BAG uses it only because nothing else brings money to Robinhood Chain's test network.
- **Across from Base to Arbitrum is off.** A real test deposit was not delivered in time, and had not been returned hours later.
- These figures say nothing about main networks.

## Buying with money that arrives

Every order has its own address, worked out from its contents: owner, routes, minimums and deadline. The bridge sends the money there.

```flow
Order | Its contents decide its address, so a changed order has another address
Payment | The bridge delivers to that address
Execute | Anyone may trigger the purchase. The basket goes to the owner
Refund | If it cannot be bought, the owner can take the money back at any time, and anyone can send it back to the owner after the deadline
```
