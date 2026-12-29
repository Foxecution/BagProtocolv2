# BAG on Stellar

Buy a basket of assets in one Stellar transaction, from your own wallet.

A **bag** is a named set of assets with target weights, for example 40% tAAPL,
40% tNVDA, 20% tGOLD. Anyone can publish one, and anyone can buy it with a single
signature. Either every swap succeeds at its minimum or nothing happens, and the
assets go straight to the buyer's wallet.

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
| `contracts/arrival` | Buys a bag with money that arrives from another chain |
| `contracts/quantum-account` | Testnet trial: an account with a post-quantum key. Not for real money |
| `packages/sdk` | Route search, quotes, price-impact limit, authorization guard, execution |
| `app` | Web app for the Varial wallet (formerly Freighter) |
| `contracts/demo-token`, `contracts/demo-amm` | Testnet and test helpers only |

## How to run

Needs Node 22+. Run everything from this `stellar/` folder.

```
cd stellar
npm ci
npm run dev
```

The app reads `app/public/deployment.json`. No environment variables are needed.
In the app: connect Varial on Testnet, press **Get 1,000 tUSD**, pick a bag, buy.
The account needs some test XLM for fees.

### Tests

```
stellar contract build   # first: the arrival tests deploy compiled code
cargo test     # contracts, including a purchase through Soroswap's real compiled contracts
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
**Settings > Pages > Source** to *GitHub Actions* and run the **Publish Stellar app** workflow.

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
- `scripts/cross-chain.mjs` runs the whole path from Base Sepolia. Its Stellar half has been
  run with Circle's test USDC; the CCTP transfer from Base has not been tried yet.
- `quoteBag` prices each asset on its own. If several of them go through one shallow pool, the
  purchase can miss a minimum. It then fails without moving money.
- The app does not offer this yet.

A separate trial, `npm run quantum:testnet`, creates an account with an ML-DSA-65 key and buys a bag with it from the
existing deployment. Last run: `docs/quantum-trial.json`. The fee payer still signs with Ed25519.
`app/quantum.html` is the same app with a wallet of that kind built into the page, for testnet only.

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
| [LI.FI, July 2024, about $11.6M](https://li.fi/knowledge-hub/incident-report-16th-july) and [Socket, January 2024, about $3.3M](https://www.certik.com/blog/socket-tech-incident-analysis) | User-supplied calldata executed by a contract that held unlimited token approvals | No approvals exist. The composer can call only one fixed swap function |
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
- Bag weights are fixed at purchase and do not rebalance.

## What is real and what is not

- The test tokens have no value, and their pool prices are made up.
- The deploy script uses Soroswap's testnet router. If that is unavailable it
  deploys `demo-amm`, and `DEPLOYMENT.md` says which one was used.
- **Not built yet:** a sell screen and `sell_bag`, rebalancing, creator fees,
  mainnet, other chains. The composer can already run sell swaps, but the app
  does not offer it.

## Earlier work

The rest of this repository is BAG Protocol's earlier EVM app, which uses LI.FI
Composer. The idea and the logo come from there. The Stellar version is only this
`stellar/` folder; it shares no code with the EVM app and was written for Stellar in
December 2026. Soroswap's compiled contracts in
`contracts/registry/tests/soroswap` are theirs (Apache-2.0) and used only in tests.

## License

MIT
