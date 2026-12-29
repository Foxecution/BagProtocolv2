---
description: What BAG, its bot, creators and contract owners can and cannot do.
---
# Who can do what

Some contracts have an owner or a special key. This page lists each of them, so you do not have to guess.

## At a glance

| Who | Can | Cannot |
|---|---|---|
| **BAG's website** | Prepare transactions, hide a basket from its lists | Sign for you, move your assets |
| **BAG's bot** | Start a plan's run when it is due | Go past your signed limits, send anything to another address |
| **A basket's creator** | Publish a new version, set a fee before others invest | Change what you hold, raise the fee on existing investors |
| **Contract owner** | See the table below | Move users' assets, edit a basket |

## Contracts without an owner

Nobody can pause, change or upgrade these: `BagComposer`, `BagSteps`, `BagArrival`, `BagCourier`, `BagLanding`, `StrategyRegistry`, `StrategyCompositions`, `BagDcaExecutor`, `BagRebalanceExecutor`, the test vaults, and on Stellar the arrival, strategy and autopilot contracts.

## Contracts with an owner

| Contract | The owner can | The owner cannot |
|---|---|---|
| `BagFactory` | Change the fee for creating a basket, up to a maximum fixed at deployment, change where it goes, and hand over ownership | Create, edit or remove a basket |
| `RedeemSettlement` | Replace the key that confirms sales, and hand over ownership, which the new owner has to accept | Change the 30% limit on fees or the 20% share of the original creator |
| Stellar `Composer` | Add an exchange after 24 hours in public, or remove one at once | Move users' funds |

Replacing the signing key takes one step, so that a stolen key can be shut out at once.

On the EVM networks the owner is one wallet of the project, not a group of signers.

## Creator fees

When you sell a basket with a creator fee, BAG's server signs what you paid for it, the fee rate and who the creator is. The contract computes the fee from that and from what this sale brought in, which `BagComposer` measures. Other money that sits in the contract is not counted.

If someone stole that key, they could sign a wrong purchase price or a wrong receiver. These limits would still hold:

- The fee is at most 30% of what the sale brought in.
- You sign a minimum for yourself. If you would get less, the sale is undone.
- Nothing happens without your own signature on the sale.

## The bot

The bot decides only **when** to run and **which route** to take. The contract refuses anything outside your signed amounts, dates and prices, and pays only your own wallet.

If the bot's key were stolen, the thief could pick the worst moment and route that your limits still allow, and use up the bot's own network fees. They could not take your funds.

If the bot stops, nothing is bought and nothing moves.

## Your own way out

- **Assets:** they are ordinary tokens in your wallet. Send or sell them anywhere.
- **Aave and Blend:** withdraw at the protocol itself.
- **Test vault:** withdraw at the vault contract.
- **Automatic plans:** end them on the network and set the token approval to zero. Either one is enough to stop a plan.
- **Money that arrived for an order:** take a refund. The order is stored in the payment itself.
