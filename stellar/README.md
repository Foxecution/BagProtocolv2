# BAG on Stellar

Buy a basket of assets in one Stellar transaction, from your own wallet.

A **bag** is a named set of assets with target weights, for example 40% tAAPL,
40% tNVDA, 20% tGOLD. Anyone can publish one, and anyone can buy it with a single
signature. Either every swap succeeds at its minimum or nothing happens, and the
assets go straight to the buyer's wallet.

A **strategy** goes one step further. One signature splits a payment over several
places at once, such as two bags and lending in Blend, and one signature brings any
part of it back. The app shows what it is worth and the profit or loss.

**Who it is for:** people who want a portfolio instead of single tokens, and
wallets or apps that want to offer that through an SDK. Tokenized stocks are the
intended use once they are available on Stellar.

Addresses and transaction hashes are in `DEPLOYMENT.md`, written by the deploy
script.

## How it works

```
buy_bag (Registry)      splits the payment by the bag's weights
  └─ compose (Composer) runs each swap, checks the wallet's balance after each
       └─ swap (venue)  Soroswap's router; other DEXs need a small adapter
            └─ transfer one per swap, from the buyer, for that exact amount
```

| Part | What it does |
| --- | --- |
| `contracts/registry` | Publishes immutable bags and turns a purchase into legs |
| `contracts/composer` | BAG Composer: runs up to 8 swaps atomically and holds no funds |
| `contracts/strategy` | Splits one payment over bags and lending, and brings it back |
| `contracts/autopilot` | Buys and rebalances a bag automatically, within limits signed once |
| `contracts/arrival` | Buys a bag with money that arrives from another chain |
| `contracts/quantum-account` | Testnet trial: an account with a post-quantum key. Not for real money |
| `packages/sdk` | Route search, quotes, price-impact limit, authorization guard, execution |
| `app` | Web app for the Varial wallet (formerly Freighter) |
| `contracts/demo-token`, `contracts/demo-amm`, `contracts/demo-oracle` | Testnet and test helpers only |

## How to run

Needs Node 22+. Run everything from this `stellar/` folder.

```
cd stellar
npm ci
npm run dev
```

The app reads `app/public/deployment.json`. No environment variables are needed.
In the app: connect Varial on Testnet and pick a strategy, which is paid in test XLM.
To buy a single bag instead, press **Get 1,000 tUSD** and pick one.
The account needs some test XLM for fees either way.

### Tests

```
stellar contract build   # first: the arrival tests deploy compiled code
cargo test     # contracts, including Soroswap's and Blend's real compiled contracts
npm test       # SDK
```

### Deploy your own

With Rust 1.84+, the `wasm32v1-none` target and [stellar-cli](https://developers.stellar.org/docs/tools/cli) 30:

```
stellar contract build
npm run deploy:testnet
```

The script creates a testnet account, deploys everything, publishes two bags and
buys one through the SDK as an end-to-end check. To publish the app on GitHub Pages, set
**Settings > Pages > Source** to *GitHub Actions* and run the **Publish GitHub Pages** workflow with `stellar_ref` set to the branch or commit to publish.

## Strategies

```
open (Strategy)                one payment, split by the strategy's shares
  ├─ buy_bag (Registry)        one per bag, exactly as above
  └─ submit (Blend pool)       lends in the user's own name
       └─ transfer             from the user to the pool, for that exact amount
close (Strategy)
  ├─ compose (Composer)        sells the bag's assets
  └─ submit (Blend pool)       withdraws to the user's wallet
```

- **No custody.** Assets sit in the user's wallet and the lending position belongs to the
  user in Blend. Both can be managed without BAG. The contract stores only the record:
  money in, money out and what each arm acquired.
- **Not collateral.** The lent money is plain supply, so it cannot be liquidated.
- **No admin.** The allowed lending pools are fixed when the contract is deployed.
- **Any part, any time.** `close` takes a share per arm. If one arm cannot pay out, for
  example because the pool is fully lent, the others can still be closed.
- **Profit or loss** is money taken out, plus what selling now would give, minus money put in.
  If a price is missing it says unknown.
- Blend is an outside protocol with its own risks, including not being able to withdraw
  while everything is lent out. BLND rewards are not claimed here.
- An interest rate moves every ledger while a signature covers an exact amount, so closing an
  arm fully can leave a few seconds of interest in the pool.
- `npm run strategy:testnet` deploys the contract next to an existing deployment, then opens
  and closes a strategy as an end-to-end check.

```ts
const strategies = new StrategyClient(bag, strategyContract);
await strategies.open(await strategies.quoteOpen(2, parseUnits("100")), signer);
const { value, profit } = await strategies.position(signer.address, 2);
await strategies.close(await strategies.quoteClose(signer.address, 2), signer);
```

## Automatic buying and rebalancing

`contracts/autopilot` runs a plan its owner signs once. The money stays in the owner's wallet between runs.

```
buy (Autopilot)              checks the plan, takes one portion from the owner's allowance
  ├─ compose (Composer)      swaps it into the bag's assets
  └─ transfer                sends every asset to the owner, in the same transaction
```

- **Buying by time**: an amount, how often (at least an hour apart), how many times, until when. Missed periods are not made up.
- **Buying by price**: the same, but only while the whole bag is at least the signed percentage cheaper than on the day of
  signing. The contract judges by what was received, fees included.
- **Rebalancing**: sells what is above its weight and buys what is below. It needs a drift, and it reverts when the value
  lost to fees and price impact exceeds the signed share of the value it put back in place. That compares a cost with a
  correction; it does not predict a profit.

Signing a plan sets a SEP-41 allowance for its whole budget and no more, with an end date; plans that spend the same
token share one allowance. The SDK refuses to sign if the call asks for anything else. Cancelling takes the rest back. The allowance's
end is an argument the owner signs (`allowance_end` suggests it), so a wallet may take its time.

Only the bot named in the plan (the keeper) or the owner can start a run. The keeper picks the route and the moment. It
cannot change the amount, the pace, the limits or the receiver, so a stolen keeper key can at worst cost what the signed
price limit or cost limit allows per run. If the keeper stops, nothing is bought and nothing moves. The contract has no
admin, no fee and no upgrade. A plan lasts at most 170 days, because Stellar does not keep an allowance longer than that.

Rebalancing needs prices from a SEP-40 oracle. No oracle knows the test stocks, so testnet uses `contracts/demo-oracle`,
which reads the pools themselves. A pool's price can be moved within one transaction, so this must not guard real money,
and the contract refuses the public network.

```ts
const autopilot = new AutopilotClient(bag, deployment.autopilot.address);
const terms = await autopilot.prepareDca({
  bagId: 0, tokenIn: usd, amount: parseUnits("50"), runs: 12, period: 7 * 86_400, keeper: deployment.autopilot.keeper,
  dropBps: 0, // 500 waits until the bag is 5% cheaper than today
});
const { value: id } = await autopilot.createDca(terms, signer);
```

`plansOf(owner)`, `waitingFor(plan, time)` and `nextRunAt(plan)` are for screens, `defaultRebalanceTerms` and
`createRebalance` for rebalancing, `cancel(id)` stops a plan, and `runDue(signer)` is one pass of the bot. It reads every
plan in turn, which is fine for a testnet and would need an index with thousands of plans.
`npm run autopilot:testnet` deploys only this part and tries it with real transactions.

## Paying from another chain

Every order has its own Stellar address, computed from its contents: owner, bag,
routes, minimum amounts and deadline. A payer on Base or Arbitrum names that address as
the recipient of a USDC transfer over Circle's CCTP (see `packages/stellar-bridge` in this
repository). Nothing has to exist at the address beforehand.

When the money is there, anyone can call `execute`. It buys the bag and delivers it to the
owner, who signs nothing on Stellar. The caller cannot change the owner or the minimums,
because a changed order has a different address. After the deadline anyone can call `refund`,
which sends the money to the owner; the owner can do that at any time.

- **Keep the order.** The money can only be reached by presenting it. `orderToBytes` lets the
  order travel inside the CCTP burn, so the burn's hash is enough to find it again.
- The owner's account must exist and hold trustlines for the assets that need them.
- `npm run arrival:testnet` deploys the contract next to an existing deployment and tests a
  purchase and a refund with a plain Stellar payment.
- `scripts/cross-chain.mjs` runs the whole path from Base Sepolia. On 2026-12-29 a real CCTP transfer
  bought a bag: [burn on Base](https://sepolia.basescan.org/tx/0xf527722c0c28120ad9fbe9fcb1bb19412f3a42187569c7f0dc7678e35b87af02),
  [purchase on Stellar](https://stellar.expert/explorer/testnet/tx/a2b52bbd280ee05bafd7aea08c9c4902c8e40e5bb22faf88d961709b08c69b11). Circle's fee was 0.013%.
  With `SOURCE=arbitrum` it did the same from Arbitrum Sepolia:
  [burn](https://sepolia.arbiscan.io/tx/0xe1f0ea883cdce82d03ced6c3e64332b4aea7bc67cf9e9c6fd6bf90e5167871da),
  [purchase](https://stellar.expert/explorer/testnet/tx/3b3229f27402d374ca8a0ff2755bc9dc55ce58cf1af415deb34b8d2998fba3c5).
- `quoteBag`, `quoteSwaps` and the strategy quotes price swaps in the order they run, so assets that share a
  shallow pool get the price the earlier ones leave behind. [This purchase](https://stellar.expert/explorer/testnet/tx/3b708e61c68d22edb6074749704282b309627ef9d858c46f1d1b8334b9ba7913) would have missed two minimums before.
  The price impact of very small purchases (under 0.1 of a token with 7 decimals) is still reported as zero.
- The app offers **USDC on Base Sepolia and Arbitrum Sepolia** under *Pay with*. It needs no server: after the burn, the
  user's own Stellar wallet delivers the USDC and executes the order. Payments that are not
  collected yet are listed in the app, kept in the browser, and can be refunded. Tested in a
  browser with real transfers from Base Sepolia, signed by test keys instead of wallet extensions.
  From the screen, Arbitrum Sepolia has only been tried with a stand-in for the transfer.

A separate trial, `npm run quantum:testnet`, creates an account with an ML-DSA-65 key and buys a bag with it from the
existing deployment. Last run: `docs/quantum-trial.json`. The fee payer still signs with Ed25519.
`app/quantum.html` is the same app with a wallet of that kind built into the page, for testnet only.
It also opens an account on Base Sepolia from the same recovery code (`../contracts/quantum`), which needs test ETH.

## SDK

```ts
import { BagClient, parseUnits } from "@bagprotocol/stellar";

const bag = new BagClient({ rpcUrl, registry, composer, venues: [soroswapRouter], hubs: [usd] });

const quote = await bag.quoteBag(0, usd, parseUnits("100"), { slippageBps: 50 });
const { hash, value } = await bag.buyBag(quote, signer);
```

`signer` is an address and a `signTransaction` function, so any wallet works.
`quoteSwap` and `compose` run any set of swaps without a bag. The route search
(`ChainQuoter`) does not depend on Stellar, so other chains can be added.
This package is not on npm yet. The EVM project publishes `@bagprotocol/sdk`;
its `bag.json` v1 format has a closed list of EVM chains, so Stellar bags are
not `bag.json` files today.

## Security

Aggregators keep failing in the same few ways. What we took from each:

| Incident | Cause | Here |
| --- | --- | --- |
| [LI.FI, July 2024, about $11.6M](https://li.fi/knowledge-hub/incident-report-16th-july) and [Socket, January 2024, about $3.3M](https://www.certik.com/blog/socket-tech-incident-analysis) | User-supplied calldata executed by a contract that held unlimited token approvals | The composer has no approvals and can call only one fixed swap function. Automatic plans use allowances with an amount and an end date, to a contract whose rules are fixed |
| [SwapNet, January 2026](https://www.cryptopolitan.com/arbitrary-call-blamed-swapnet-aperture-hack/) | The same, in a third-party router | Same as above, plus a venue allowlist |
| [SushiSwap, April 2023, about $3.3M](https://blocksec.com/blog/8-sushi-swap-incident-a-clumsy-rescue-attempt-leads-to-a-series-of-copycat-attacks) | The caller could name a malicious pool | Venues must be allowlisted, and output is measured from the wallet's balance, not from what the venue reports |
| LI.FI and Socket | The faulty code had been live for only days | Contracts are not upgradeable. A new venue waits 24 hours in public; removal is immediate |
| [Comet, August 2026](https://github.com/irham3/shoal) | A swap from a token to itself | No token may appear twice in a route |
| [Aquarius, December 2026](https://github.com/irham3/shoal) | A negative amount, and a transfer that silently did nothing | Amounts must be positive, and both balances are checked after every swap |

One Stellar signature covers a whole tree of calls, so the SDK reads that tree
before the wallet opens. It refuses anything other than one transfer per swap, of
the quoted token and amount.

Known limits:

- **Not audited.** Testnet only.
- The admin can propose and remove venues. It cannot move funds.
- An RPC server that lies about prices could still cause a poor quote. The
  minimum output is set from that quote.
- Bag weights are fixed at purchase. Only a rebalancing plan brings a bag back to them.

## What is real and what is not

- The test tokens have no value, and their pool prices are made up.
- The deploy script uses Soroswap's testnet router. If that is unavailable it
  deploys `demo-amm`, and `DEPLOYMENT.md` says which one was used.
- Strategies lend in Blend's own public testnet pool. Its rates are far above real ones.
- **Not built yet:** a sell screen for a bag bought on its own, screens for automatic plans (the main
  app has both), creator
  fees and mainnet. The composer can already run sell swaps, and strategies use it.

## Earlier work

The rest of this repository is BAG Protocol's earlier EVM app, which uses LI.FI
Composer. The idea and the logo come from there. The Stellar version is only this
`stellar/` folder; it shares no code with the EVM app and was written for Stellar in
December 2026. Soroswap's compiled contracts in
`contracts/registry/tests/soroswap` are theirs (Apache-2.0), and Blend's pool in
`contracts/strategy/tests/blend` is theirs (MIT). Both are used only in tests.

## License

MIT
