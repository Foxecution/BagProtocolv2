---
description: One payment over several baskets and lending at once, and back the same way.
---
# Octopus

Octopus spreads one payment over several places at once, such as two baskets and lending. Each place is an **arm**. You can take back everything, or only one arm.

Open **Invest** and choose the Octopus tab. Pick a ready-made mix or set your own shares.

## On one network

| Arm | Robinhood Chain | Base | Arbitrum | Stellar |
|---|---|---|---|---|
| Baskets | yes | yes | yes | yes |
| Lending | no Aave market there | Aave, when it has room | Aave | Blend |
| BAG's test vault | yes | yes | yes | no |

- **Opening** is one confirmation when you pay with ETH or XLM. A stablecoin also needs an approval.
- **Taking it back** is one signature on Stellar. On the other networks it is one confirmation in a wallet that can batch. Other wallets ask once per step.
- On Stellar a strategy has at most five arms, and its shares cannot be changed later.

## Across networks

Switch to **Across networks** to pay on one network and invest on up to four. The money can come back to the network you choose.

```flow
Pay once | For example 0.001 ETH on Base
Branches | One branch for each network. You see its cost, time and number of confirmations first
Each branch finishes by itself | BAG saves every step, so a branch can be continued or turned around
Take everything back | To the network you choose
```

A branch that would lose 10% or more on the way is left out unless you include it. If a cost turns out higher than you agreed to, the branch stops before you sign anything.

## Who holds the money

You do. Basket assets are in your wallet, and lending positions are in your own name at Aave or Blend. You can manage both without BAG.

## Good to know

- On the EVM networks and across networks, the list of positions is kept in your browser. In another browser the money is still yours, but BAG no longer knows what you paid.
- "Worth now" is what you would get by selling at once, so swap fees show as a small loss at first.
- If you moved some of the tokens away, the profit is shown as unknown, not as a loss.
