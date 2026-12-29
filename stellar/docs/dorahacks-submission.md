# BAG on Stellar

**Tagline:** Buy a whole basket of assets in one Stellar transaction, from your own wallet.

**Problem**
Building a portfolio on-chain means one swap per asset, each with its own signature and its own chance to fail halfway. Aggregators that bundle swaps on other chains usually need token approvals, and those approvals are how LI.FI, Socket and SwapNet users lost funds.

**What we built**
- **BAG Registry:** anyone can publish a basket with target weights, and anyone can buy it.
- **BAG Composer:** our own Soroban contract that runs up to 8 swaps atomically. It holds no funds and needs no approvals. It checks the buyer's balance after every swap.
- **SDK:** finds the best route, limits price impact, and reads the full authorization tree before the wallet opens. If anything beyond the quoted transfers is requested, it refuses to sign.
- **Web app** for the Varial wallet (formerly Freighter).

**Why Stellar**
Soroban's authorization tree lets one signature cover every transfer exactly, so an atomic basket needs no standing approvals.

**Tested**
14 contract tests, including an 8-asset purchase through Soroswap's real compiled contracts, and 8 SDK tests. On testnet, the deploy script published two bags and bought one through the SDK, on Soroswap's testnet router.

**Not done yet**
Not audited, testnet only. Selling, rebalancing, creator fees and mainnet are next. Test tokens have no value and pool prices are made up.

**Earlier work**
The idea and logo come from BAG Protocol, our earlier EVM app that uses LI.FI Composer and lives in the same repository. The hackathon entry is the `stellar/` folder: it shares no code with the EVM app and was written for Stellar during the hackathon.

**Links**
- Repository: https://github.com/Foxecution/BagProtocolv2/tree/main/stellar
- Live app: https://foxecution.github.io/BagProtocolv2/
- Registry contract (testnet): `CA7GANC46P7YACWXKVK32JHUYR6V4HQ6Y2MDMLE7V6YOBAXG6F5P47M6`
- Composer contract (testnet): `CAMLJDJF3TQD6UPRDROREFWSX3CQVXHVC5PTPVHOZUMJEUSWMUJVRYWK`
- One transaction buying three assets through Soroswap: https://stellar.expert/explorer/testnet/tx/fcc1216496fa6638aea127f6f7036c7ac261fe437ecf85f114ceb0f846ce1528
- All addresses and transactions: https://github.com/Foxecution/BagProtocolv2/blob/main/stellar/DEPLOYMENT.md
