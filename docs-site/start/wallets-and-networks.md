---
description: The four test networks, the wallets that work and where test money comes from.
---
# Wallets and networks

| Network | Chain id | Fees are paid in | Baskets are paid in |
|---|---|---|---|
| Robinhood Chain Testnet | 46630 | test ETH | ETH, USDG |
| Base Sepolia | 84532 | test ETH | ETH, USDC |
| Arbitrum Sepolia | 421614 | test ETH | ETH, USDC |
| Stellar Testnet | none | test XLM | tUSD, BAG's test dollar |

## Wallets

- **Robinhood Chain, Base and Arbitrum:** a browser wallet. MetaMask works best, because it can combine approvals and the trade into one confirmation. WalletConnect is also supported.
- **Stellar:** Varial, formerly Freighter, set to Testnet.
- **Contract wallets** on the EVM networks can sign in once they are deployed. If the address has code on several of BAG's networks, the wallet has to accept the signature on each of them (ERC-1271). This was tried with test contracts, not yet with a real contract wallet.
- The two kinds of wallet are connected separately. You can use both at once, for example to pay on Base for a basket on Stellar.

::: info
The transactions behind these docs were signed by scripted test wallets. The full app has not yet been tried end to end with a real wallet extension. If something looks wrong in yours, [tell us](https://github.com/Foxecution/BagProtocolv2/issues).
:::

## What you sign

| Request | What it is | Costs a fee |
|---|---|---|
| Sign in | A message that proves the address is yours | No |
| Approve | Lets one contract take an exact amount of one token | Yes |
| Trade | The transaction itself | Yes |
| Automatic plan | The limits a plan can never go past | The approval does |

A wallet that can batch asks once for the approval and the trade. Paying with ETH needs no approval.

## Test money

- **USDC** on Base and Arbitrum: [Circle's faucet](https://faucet.circle.com).
- **tUSD** on Stellar: the button on the basket page.
- **Test stocks** (tAAPL, tNVDA, tTSLA) are bought in the app. BAG created them and they are worth nothing.

Addresses are on [Contract addresses](/infrastructure/contracts).
