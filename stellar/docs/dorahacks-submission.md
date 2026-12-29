# BAG on Stellar

**Tagline:** One signature puts your money to work in many places: baskets of assets and lending, all in your own name.

**Problem**
Building a portfolio on-chain means one swap per asset, each with its own signature and its own chance to fail halfway. Aggregators that bundle swaps on other chains usually need token approvals, and those approvals are how LI.FI, Socket and SwapNet users lost funds.

**What we built**
- **BAG Strategy:** one signature splits a payment over several bags and lending in Blend, and one signature brings any part back. It holds no funds and has no admin. The app shows value and profit or loss.
- **BAG Registry:** anyone can publish a basket with target weights, and anyone can buy it.
- **BAG Composer:** our own Soroban contract that runs up to 8 swaps atomically. It holds no funds and needs no approvals. It checks the buyer's balance after every swap.
- **BAG Arrival:** pay with USDC on Base or Arbitrum and receive the basket on Stellar. Every order has its own Stellar address and travels inside the transfer over Circle's CCTP, so no server or database of ours is needed. Anyone can complete an order, nobody can change it, and the owner can take a refund.
- **SDK:** finds the best route, limits price impact, and reads the full authorization tree before the wallet opens. If anything beyond the quoted transfers is requested, it refuses to sign.
- **Web app** for the Varial wallet (formerly Freighter).

**Why Stellar**
Soroban's authorization tree lets one signature cover every transfer exactly, so an atomic basket, or a basket plus a lending deposit in another protocol, needs no standing approvals.

**Tested**
Contract tests run against Soroswap's and Blend's real compiled contracts, and SDK tests cover routing and the signing guard. On testnet, the deploy script published two bags and bought one through the SDK, on Soroswap's testnet router. It also put 100 XLM into two bags and Blend's public testnet pool with one signature, took half of the loan back, then closed everything with one signature and got 99.25 XLM back. The difference is swap fees.

USDC on Base Sepolia and on Arbitrum Sepolia also bought baskets on Stellar testnet through real CCTP transfers. The buyer signed only on the paying chain, and an unrelated account completed the order. From Base, the same worked in the app's screen, where the buyer completes the order with their own Stellar account. All of these runs were signed by test keys, not by wallet extensions.

**Not done yet**
Not audited, testnet only. Rebalancing, creator fees and mainnet are next. Test tokens have no value and pool prices are made up.

**Earlier work**
The idea and logo come from BAG Protocol, our earlier EVM app that uses LI.FI Composer and lives in the same repository. The hackathon entry is the `stellar/` folder and the CCTP module it uses, `packages/stellar-bridge`. Neither shares code with the EVM app, and both were written for Stellar during the hackathon.

**Links**
- Repository: https://github.com/Foxecution/BagProtocolv2/tree/main/stellar
- Live app: https://foxecution.github.io/BagProtocolv2/
- Registry contract (testnet): `CA7GANC46P7YACWXKVK32JHUYR6V4HQ6Y2MDMLE7V6YOBAXG6F5P47M6`
- Composer contract (testnet): `CAMLJDJF3TQD6UPRDROREFWSX3CQVXHVC5PTPVHOZUMJEUSWMUJVRYWK`
- Strategy contract (testnet): `CCXNX7UW6O2O7YYHQLYCFPAUGJO4ZFKRAGBW4JN6RPU7EK6Z4UGVURIJ`
- Arrival contract (testnet): `CDTGUQVQ5D5Z5RSAWOKYBKDDFQKHVV26BFZF5DIXU37W7PDGNJNDI5QX`
- Paid on Base Sepolia: https://sepolia.basescan.org/tx/0xf527722c0c28120ad9fbe9fcb1bb19412f3a42187569c7f0dc7678e35b87af02
- Basket received on Stellar for that payment: https://stellar.expert/explorer/testnet/tx/a2b52bbd280ee05bafd7aea08c9c4902c8e40e5bb22faf88d961709b08c69b11
- Paid on Arbitrum Sepolia: https://sepolia.arbiscan.io/tx/0xe1f0ea883cdce82d03ced6c3e64332b4aea7bc67cf9e9c6fd6bf90e5167871da
- Basket received on Stellar for that payment: https://stellar.expert/explorer/testnet/tx/3b3229f27402d374ca8a0ff2755bc9dc55ce58cf1af415deb34b8d2998fba3c5
- One signature, three places: https://stellar.expert/explorer/testnet/tx/7ba928a36688c33b52f73ac4fab4c58b982c723467eb0df410edad351c5246be
- Everything back with one signature: https://stellar.expert/explorer/testnet/tx/26a0c46e06c95d7b5c23e1d26b91b2b5b8fdf67080a82520c141f0e030f5e1f1
- One transaction buying three assets through Soroswap: https://stellar.expert/explorer/testnet/tx/fcc1216496fa6638aea127f6f7036c7ac261fe437ecf85f114ceb0f846ce1528
- All addresses and transactions: https://github.com/Foxecution/BagProtocolv2/blob/main/stellar/DEPLOYMENT.md
