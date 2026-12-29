---
description: The parts BAG runs itself, the parts that belong to others, and how a purchase flows.
---
# Architecture

BAG has three parts of its own: contracts on each network, a web app, and a bot for automatic plans. None of them keeps users' money.

## A purchase, step by step

```flow
Browser | You enter an amount
Server or browser | Reads the pools, finds the routes and prepares an unsigned transaction
Your wallet | Shows it, and you sign
BagComposer, or Composer on Stellar | Runs every swap and checks each minimum
Pools | Uniswap on the EVM networks, Soroswap on Stellar
Your wallet | Receives the assets
Server | Reads the finished transaction and updates your position
```

The server never signs for a user. If it disappeared, the assets would still be in your wallet.

## What belongs to whom

| Part | Whose |
|---|---|
| Finding routes and running many swaps as one | BAG |
| Baskets, copies, creator fees | BAG |
| Automatic buying and rebalancing | BAG |
| Trading pools | Uniswap, Soroswap |
| Moving money between networks | Circle, Across, LayerZero |
| Lending | Aave, Blend |
| Test prices for the test stocks | BAG, read from the pools themselves |
| Database, scheduled jobs and hosting | Supabase and the site's host |

If one of the outside parts stops, the feature that needs it stops too. The assets in your wallet are not affected.

## Where data lives

- **On the network:** assets, baskets and their fingerprints, lending positions, creator fees, and plans on Stellar.
- **In BAG's database:** names and descriptions, positions with what you paid, and signed plans on the EVM networks.
- **In your browser only:** transfers on their way, chains of steps, and Octopus positions on the EVM networks and across networks.

## The code

| Folder | Holds |
|---|---|
| `contracts/` | Solidity contracts |
| `stellar/` | Soroban contracts, the Stellar SDK and app |
| `lib/bag-composer/` | Route search on the EVM networks |
| `lib/bridge-router/` | Bridge comparison |
| `lib/automation/` | The bot |
| `packages/bag-sdk/` | The SDK |

[Open the repository](https://github.com/Foxecution/BagProtocolv2)
