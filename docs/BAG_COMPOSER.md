# BAG's own composer and route search

Status: deployed on the three EVM test networks, where a real purchase, rebalance and sale passed on each
(2026-12-29). **Not audited, and on no main network.** It is BAG's only trading engine: a trade is one transaction or it
is refused. There is no other provider to fall back to.

## What it does

Buys a basket, sells one, rebalances one, and sells through `RedeemSettlement`. Each is one transaction, from the
user's wallet and back to it, on Robinhood Chain testnet (46630), Base Sepolia (84532) and Arbitrum Sepolia (421614).
Addresses: `lib/config/deployments.ts`.

| Part | Where |
|---|---|
| Contract the user calls | `contracts/composer/BagComposer.sol` |
| Pool access (Uniswap v3 and v4; Aerodrome Slipstream is supported but used on none of these networks) | `contracts/composer/BagSwapVenues.sol` |
| Live quotes: sent with `eth_call`, deployed nowhere | `contracts/composer/BagComposerQuoter.sol`, `lib/bag-composer/quoter.ts` |
| Route search and order splitting | `lib/bag-composer/router.ts` |
| Building the four transactions | `lib/bag-composer/compose.ts` |
| Chains and venues | `lib/bag-composer/config.ts` |

**Routes.** Every pool of the pair and every route through WETH and/or the stablecoin is quoted at the real size.

**Splitting.** An order is split over up to three routes that share no pool, in 20% steps, when the extra route earns
more than the gas it uses. The gas of a leg and of each pool was measured on Uniswap's bytecode and is priced with the
node's current gas price and the order's own value in ETH, which the search has already quoted. Between single routes gas
only decides near ties: it can outweigh at most 1% of the output. When the gas price or the ETH value is unknown, an
extra route has to earn 0.05%. The L1 data fee is not counted; on 2026-12-29 it was under 0.1% of a leg's execution
cost on these networks.

**Legs that meet in a pool.** The legs of a basket run one after another, so a later leg finds the pools as the earlier
ones left them. When two legs push the same pool the same way, the later one is searched again on top of the earlier
ones, and the whole basket is quoted once in order, as one transaction. The amounts shown and the minimums signed are
those. Baskets whose legs share no pool need no extra call. Only trades in the same direction count: one in the opposite
direction can only improve the price.

**Fees.** BAG's composer takes none. Pool fees and gas remain.

**Price impact.** The route is quoted back the other way; the loss there and back gives the one-way cost. The worst
single swap decides. Above 5% the buyer must accept it. BAG's own prices, when available, can only make this stricter.
Exception: a Bag sale without a performance fee is allowed up to the highest impact a user can
accept (15%, `MAX_ACCEPTABLE_PRICE_IMPACT_BPS`), because a sale is all or nothing; the expected and minimum amounts are shown before signing.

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
- Thin tokens stay thin: a trade above the price impact limit is refused.
- Automatic purchases (DCA, `lib/dca/composer-route.ts`) quote one asset at a time, so they do not get the joint
  calculation above.
- The joint calculation plans legs in the order given and does not try other orders.
- A Bag holding a token without a route cannot be bought.
- It can still be sold. A token nobody buys now (no pool, a loss above 15%, or above 5% when a performance fee is
  owed) is left out of the sale, named to the owner before signing, and stays in the wallet and in the position.

## What still depends on others

The chain itself, an RPC node (replaceable, or your own) and the DEX pools. Transaction status is read from the
receipt, and token data from the chain. On the test networks prices are read from the pools, whatever their size.
Outside trading: Robinhood's stock price API, Supabase and hosting.

## Trying it on a test network

`npx tsx scripts/testnet-composer.ts <robinhood-testnet|base-sepolia|arbitrum-sepolia>` deploys BagComposer and three
worthless test stocks with small Uniswap v3 pools, then buys, rebalances and sells a basket through the app's own
engine. One purchase sends every leg through the same stablecoin pool and compares what arrives with the quote. Without `--live` it does so on a local copy and sends nothing; with it, on the test network, from a wallet
that only ever holds test ETH (`BAG_TESTNET_PRIVATE_KEY`). It refuses any other chain id. It uses about 25M gas and
about 0.0105 test ETH, nearly all of it pool liquidity that is not returned. All three passed on local copies on
2026-12-29. Venues: `lib/bag-composer/testnets.ts`; Uniswap publishes no addresses for the Robinhood Chain testnet, so
those were found on chain.

## Addresses

`BAG_COMPOSER_ADDRESS_ROBINHOOD_TESTNET`, `_BASE_TESTNET` and `_ARBITRUM_TESTNET` override the address in
`lib/config/deployments.ts`. The contract cannot be changed or switched off. To replace it, deploy a new one and change
the address; transactions already prepared stay valid for at most 30 minutes.

## Tests

`npx hardhat test contracts/test/BagComposer.test.ts` runs the engine and the contract against Uniswap's published v3
and v4 bytecode. `npx vitest run lib/bag-composer` covers the search and the builders. After changing the
quoter contract, run `npx tsx scripts/build-composer-quoter-bytecode.ts`; a test fails if the two differ.
