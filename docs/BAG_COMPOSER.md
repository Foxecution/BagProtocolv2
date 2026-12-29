# BAG's own composer and route search

Status: implemented and tested, including on local copies of both live chains. **Not deployed, not audited, no real
transaction sent.** Until a chain's
address is configured, that chain uses LI.FI Composer exactly as before.

## What it does

On Robinhood Chain (46630) and Base (84532) it replaces the four things LI.FI Composer did: buy a basket, sell one,
rebalance one, and sell through `RedeemSettlement`. Each is one transaction, from the user's wallet and back to it.

| Part | Where |
|---|---|
| Contract the user calls | `contracts/composer/BagComposer.sol` |
| Pool access (Uniswap v3, v4, Aerodrome Slipstream) | `contracts/composer/BagSwapVenues.sol` |
| Live quotes: sent with `eth_call`, deployed nowhere | `contracts/composer/BagComposerQuoter.sol`, `lib/bag-composer/quoter.ts` |
| Route search and order splitting | `lib/bag-composer/router.ts` |
| Building the four transactions | `lib/bag-composer/compose.ts` |
| Chains, venues, the switch | `lib/bag-composer/config.ts` |

**Routes.** Every pool of the pair and every route through WETH and/or the stablecoin is quoted at the real size.
An order is split over up to three routes that share no pool (in 20% steps) when that pays at least 0.05% more.

**Fees.** BAG's composer takes none. LI.FI's took 0.25% of each sold token
(`LIFI_COMPOSER_FEE_SETTLEMENT_FEASIBILITY.md` §7.1). Pool fees and gas remain.

**Price impact.** The route is quoted back the other way; the loss there and back gives the one-way cost. The worst
single swap decides. Above 5% the buyer must accept it. BAG's own prices, when available, can only make this stricter.
Exception: a Bag sale without a performance fee is allowed up to the highest impact a user can
accept (15%, `MAX_ACCEPTABLE_PRICE_IMPACT_BPS`), because this engine has no per-asset fallback; the expected and minimum amounts are shown before signing.

## Safety properties

- No owner, no upgrade, no fee, no pause, and no call to an address or calldata of the caller's choosing.
- Tokens are only pulled from `msg.sender` and only paid to `msg.sender` (or to the settlement contract it names).
- Every leg has a minimum output above zero, measured as a balance increase; one miss reverts everything.
- Pool callbacks are accepted only from a pool of a fixed factory, or from the v4 PoolManager.
- Approvals are exact. A partial fill reverts.

The caller picks the pool. The contract does not vouch for it: anyone can open a pool, and a v4 hop can name a hook,
whose code then runs. The app's search uses hookless pools only (`ALLOWED_V4_HOOKS` is empty). A contract that lets
someone else choose the route must check the hops itself.

## Known limits

- Same chain only. Moving value between chains needs a bridge, which is always somebody else's system.
- Pools with a hook are not used. Hookless pools with a non-standard v4 fee must be listed in
  `data/bag-composer-pools.json`; `scripts/discover-bag-pools.ts` finds and adds them. A new token needs a run of it.
- Thin tokens stay thin. On 2026-12-29 CRM, AMKR, GLW and AMAT on Robinhood Chain had no route under the 5% limit even
  for 25 USDG, and CRWD only for small amounts. LI.FI was not compared: it could not be reached from the test machine.
- Legs of one basket that use the same pool are quoted independently. If together they move it beyond the 1% slippage
  minimum, the transaction reverts and nothing is spent.
- There is no fallback on a chain that uses it: a Bag holding a token without a route cannot be bought.
- It can still be sold. A token nobody buys now (no pool, a loss above 15%, or above 5% when a performance fee is
  owed) is left out of the sale, named to the owner before signing, and stays in the wallet and in the position.

## What still depends on others

Trading: the chain itself, an RPC node (replaceable, or your own) and the DEX pools.
On a chain that uses this engine, LI.FI is also out of these:

- Transaction status: read from the receipt.
- Crypto prices: the 30-minute average of the deepest Uniswap v3 dollar pool, which must hold at least 100,000 dollars
  and agree with the current price within 3% (`onchain-twap-provider.ts`). ETH qualifies on both chains, cbBTC on Base.
  A token without such a pool is still priced by LI.FI, and has no price when LI.FI is down.
- Token data: read from the chain when LI.FI does not answer; only the logo is lost.

Still external: the asset import (run by hand), Robinhood's stock price API, Supabase and hosting, and everything on
Ethereum and Arbitrum.

## Measured on 2026-12-29

| | Robinhood Chain | Base |
|---|---|---|
| Deployment (estimate) | 3.71M gas, about 0.000076 ETH | 3.78M gas, about 0.000023 ETH + L1 data fee |
| Buy two tokens and sell them again, about 157 dollars (on a local copy) | 0.10% lost | 0.03% lost |

Cost of a 25 USDG buy on Robinhood Chain: SPY, TSLA, AAPL, NVDA and SGOV 0.05–0.06%.

## Trying it on a test network

`npx tsx scripts/testnet-composer.ts <robinhood-testnet|base-sepolia|arbitrum-sepolia>` deploys BagComposer and three
worthless test stocks with small Uniswap v3 pools, then buys, rebalances and sells a basket through the app's own
engine. Without `--live` it does so on a local copy and sends nothing; with it, on the test network, from a wallet
that only ever holds test ETH (`BAG_TESTNET_PRIVATE_KEY`). It refuses any other chain id. It uses about 25M gas and
about 0.0105 test ETH, nearly all of it pool liquidity that is not returned. All three passed on local copies on
2026-12-29. Venues: `lib/bag-composer/testnets.ts`; Uniswap publishes no addresses for the Robinhood Chain testnet, so
those were found on chain.

## Switching on

1. `npx hardhat compile`
2. `npx tsx scripts/deploy-bag-composer.ts robinhood --quote <token> 100`: checks every venue on chain, quotes, and
   prints the deployment cost. Sends nothing.
3. `npx tsx scripts/check-composer-coverage.ts robinhood <file>` for the tokens your Bags hold.
   `scripts/testnet-composer.ts` buys, rebalances and sells on a local copy of a test network, or with `--live` on the network itself.
4. Run the deploy script again with `--deploy` and the two variables named at its top. It verifies the result against this build.
5. Set `BAG_COMPOSER_ADDRESS_ROBINHOOD_TESTNET` and try one small purchase and sale before real use.
6. The same for `base`.

To go back, empty the variable and redeploy the app. Transactions already prepared stay valid for at most 30 minutes.

## Tests

`npx hardhat test contracts/test/BagComposer.test.ts` runs the engine and the contract against Uniswap's published v3
and v4 bytecode. `npx vitest run lib/bag-composer` covers the search, the builders and the switch. After changing the
quoter contract, run `npx tsx scripts/build-composer-quoter-bytecode.ts`; a test fails if the two differ.
