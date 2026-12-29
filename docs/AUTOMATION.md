# Automatic buying (DCA) and rebalancing

Status: **on test networks only, not audited, off by default.** The contracts are on Base Sepolia, Arbitrum Sepolia and
Robinhood Chain Testnet (`lib/automation/deployments.ts`), and as one Soroban contract on Stellar testnet
(see [Stellar](#stellar)). Without a bot address and a database (below) the app shows
nothing and the scheduled job returns at once.

## What the investor gets

On a Bag's page (`components/bags/AutomationPanel.tsx`):

- **Automatic buying by time**: an amount, how often, how many times, and how much dearer than today an asset may get
  before a purchase is skipped.
- **Automatic buying by price**: an amount, how many times, how much cheaper than today the Bag must be, for how many
  days to wait for that, and at most one purchase per day, week, two weeks or 30 days.
- **Automatic rebalancing**: at most this much each time and in total, until when, from which drift, at most this cost,
  and how long to wait in between.

They sign one EIP-712 message with those limits and approve a bounded amount. **The money and the tokens stay in their
wallet**; no contract holds a balance between runs. They can stop at any time: BAG's bot stops at once, and a `revoke`
transaction ends the permission on chain, which BAG cannot undo.

Ending a plan and its token approvals are two things on chain. The panel shows them as two lines, each read from the
chain: the permission that was signed, and what the contract may still take. Stopping asks for both. An approval that
other running purchase plans share is lowered to what they still need; a token another rebalancing plan uses is left as
it is. On Stellar one transaction does both.

## What the contracts enforce

Nobody can go past these, BAG and its bot included. None of the contracts has an owner, an admin or an upgrade.

| | `contracts/dca/BagDcaExecutor.sol` | `contracts/rebalance/BagRebalanceExecutor.sol` |
|---|---|---|
| Amount | exactly the signed amount per run, never more than the signed budget | at most the signed USD per run and in total |
| Time | one run per period, inside the signed dates; a missed run is not made up | inside the signed dates, with the signed wait in between |
| Price | every asset at or under its signed ceiling, and within 3% of its Chainlink feed where it has one; for a plan by price, the Bag as a whole as cheap as signed | judged on the result at Chainlink prices; no feed, no run |
| What | the exact registered composition; a new Bag version stops the plan | the same, and only trades that bring an asset closer to its target |
| Who | the signed bot address, or the owner | the same |
| Where to | the owner's own wallet | the owner's own wallet |

**How does a plan by price decide?** The owner signs `minValueBps`: what a run delivers, counted at the signed ceilings,
must be worth at least that share of what it spent. The app computes it from the quotes at signing, so it reads "what 50
USDC bought then must cost 45 USDC or less". It looks at the Bag as a whole: one asset may have become dearer if the
others make up for it, but no asset is bought more than 20% above its price at signing. The contract checks what was
really delivered, pool fees included, so neither the bot nor the owner can buy above the target. The bot looks at the
price once per scheduled pass, so a shorter dip can be missed. The target is relative to the price on the day of signing
and does not move with the market.

**Which way does a rebalance trade?** Through the stablecoin or wrapped ETH, whichever loses less for this Bag's assets
when it is signed; it is part of the signed terms.

**When is a rebalance worth it?** The contract compares the value a run lost (pool fees and price impact) with the value
it put back in place, and reverts the whole run when the loss is above the signed share (`maxCostBps`). The bot adds the
network fee to the loss before it sends, and waits when the total is too high (`NOT_WORTH_IT`). This compares a cost
with a correction. It does not predict profit, and the app says so.

The manual rebalance has the same idea (`rebalanceCost` in `lib/server/rebalance-quote.ts`): a plan that loses more than
2% of what it moves is refused with its cost in dollars, and runs only if the investor accepts that cost.

## What starts a run, and what it costs

Supabase's scheduler (`supabase/cron.sql`) calls `/api/cron/run-automation` every 15 minutes. One pass (`runAutomationPass`
in `lib/automation/runner.ts`) sends the due purchases, books finished runs into the investor's position once they are
64 blocks deep, and sends the rebalances that are worth it.

- **Network fees** of each run are paid by BAG's bot wallet, not the investor. A two-asset purchase used 540,000 to
  610,000 gas on a Robinhood Chain fork through Uniswap v3 (2026-11). `AUTOMATION_MAX_RUN_COST_WEI` caps what one run may
  cost; above it the run waits (`GAS_TOO_EXPENSIVE`). On Base the small L1 data fee is not part of that estimate.
- **Hosting**: 2,880 scheduled calls of the route in 30 days,
  and a small PostgreSQL database.
- BAG takes no fee. The investor pays pool fees inside the price, and the network fee for approving and stopping.

**If the bot or the schedule stops, nothing is bought and nothing moves.** The money stays in the owners' wallets.
Skipped purchases are shown with the reason. The owner can send the due run from their own wallet ("Run it myself now"),
and `execute` can be called without BAG's website.

## What it depends on

- the network itself, and an RPC that answers `eth_getLogs` over 10,000 blocks;
- pools: BAG's own composer (`docs/BAG_COMPOSER.md`) or a Uniswap v3 router;
- Price feeds: required for rebalancing, an extra check for buying. For BAG's test stocks and WETH, rebalancing uses
  `contracts/testnet/TestnetPoolPriceFeed.sol` (addresses in `lib/automation/deployments.ts`);
- the scheduler, and a PostgreSQL database.

LI.FI is not involved.

## Settings

| Name | Meaning |
|---|---|
| `AUTOMATION_KEEPER_ADDRESS` | the bot's address, which investors sign for. Changing it ends every running plan for the bot |
| `AUTOMATION_DATABASE_URL` | PostgreSQL for the signed plans and the bot's records. Schemas are created on first use |
| `DCA_EXECUTOR_ADDRESS_<CHAIN>`, `DCA_EXECUTOR_CODE_HASH_<CHAIN>` | replaces the deployed executor of `lib/automation/deployments.ts`: address and keccak256 of its runtime code; another build is refused |
| `REBALANCE_EXECUTOR_ADDRESS_<CHAIN>`, `REBALANCE_EXECUTOR_CODE_HASH_<CHAIN>` | the same for rebalancing |
| `ROBINHOOD_CHAINLINK_FEEDS`, `CHAINLINK_FEEDS_<CHAIN>` | JSON, token address to feed address |
| `AUTOMATION_SEND` | `true` lets the bot send. Otherwise it only looks and simulates |
| `AUTOMATION_KEEPER_PRIVATE_KEY` | the bot's key. It needs a little ETH for gas and must hold nothing else |
| `AUTOMATION_STELLAR_KEEPER_SECRET` | the bot's key on Stellar. It needs a little XLM for fees and must hold nothing else |
| `AUTOMATION_MAX_RUN_COST_WEI` | optional cap on the network fee of one run |

The bot's key cannot take funds: the contracts send only to the owner, inside the signed limits. Someone who steals it
could choose the worst moment and route those limits allow, and spend the bot's gas.

## Stellar

`stellar/contracts/autopilot` does both jobs natively on Soroban, with the same promises: the money stays in the wallet,
the limits are signed once, only the bot or the owner starts a run, and everything bought goes back to the owner in the
same transaction. Contract rules, addresses and real transactions: `stellar/README.md` and `stellar/DEPLOYMENT.md`.

What differs from the EVM networks:

- The plan is stored on chain, not in BAG's database. The signature that creates it also sets the allowance.
- The same scheduled job runs it (`lib/stellar/autopilot.ts`), with `AUTOMATION_STELLAR_KEEPER_SECRET` as the bot's key.
  It must belong to `autopilot.keeper` in `stellar/app/public/deployment.json`, which plans name when they are signed.
- The bot's network fee is not weighed against a rebalance: on testnet it is paid in test XLM.
- Screens: the Stellar bag page starts, runs and stops plans (`components/stellar/AutopilotPanel.tsx`), and the portfolio lists them.

## Deploying to a test network

`scripts/deploy-automation.ts` deploys the adapter and both executors, checks them and prints the settings. It refuses
main networks. Without `--deploy` it only prints the gas; the two executors and the adapter used about 9.5 million gas
on a local node.

```bash
npx hardhat compile
npx tsx scripts/deploy-automation.ts --chain <name in the app> --rpc <url> --factory 0x… --composer 0x… \
  --registry 0x… --via 0xWETH,0xUSDC --deploy
```

Chainlink does not know the test stocks. `scripts/deploy-testnet-price-feeds.ts <chain> --deploy` deploys a
`TestnetPoolPriceFeed` for each: the token's live price in its own Uniswap v3 pools, in the shape of a Chainlink feed. Its
constructor refuses main networks, because anyone can move a small pool's price inside one transaction.

## Trying it on a test network

`scripts/verify-automation-testnet.ts` creates a Bag on the live BagFactory and runs one plan by time and one by price
through the app's service and scheduled pass, with real transactions and a scratch PostgreSQL. It moves the price of the
test tokens' own small pools to show a plan by price wait and then buy.

Base Sepolia, 2026-12-29, all checks passed:

| | Transaction |
|---|---|
| Bag created | [0x8c81…cf9a](https://sepolia.basescan.org/tx/0x8c816093085533646c414779ec06bb7b977685ed30e477d884b2c1a06e28cf9a) |
| By time: bought at once, nothing more that day | [0x2b95…9885](https://sepolia.basescan.org/tx/0x2b95eacd03f8800640fc810e807b849e9cc7d7f947813d81a9ed594c933c9885) |
| By time: revoked | [0x54e8…8ba7](https://sepolia.basescan.org/tx/0x54e839d0199335f76c64a403a822b46ef9b478157ed5870cb4febac1140f8ba7) |
| By price (5% cheaper): bought after waiting at 5.3% above the target | [0x0b27…8664](https://sepolia.basescan.org/tx/0x0b270c4a6457110aba1578d02d20e433e9bfca021aee2eaad92e1d6ef3528664) |
| By price: revoked | [0xa79a…a294](https://sepolia.basescan.org/tx/0xa79afe9666ed13e4059a9fc0156a3e10ac6f59d5aff9af9605ca66c67cd0a294) |

The same run passed on the other two networks:

| | Arbitrum Sepolia | Robinhood Chain testnet |
|---|---|---|
| By time | [0x48f5…0485](https://sepolia.arbiscan.io/tx/0x48f54e5077783575a0d9cff2eb86e65fb3402d7f8622929c1465304c593e0485) | [0x55a4…d841](https://explorer.testnet.chain.robinhood.com/tx/0x55a48e0f4b7c3c7eb3f783b9368049b57a6ba4e30bf92580ec6a13941694d841) |
| By price | [0x06de…9a72](https://sepolia.arbiscan.io/tx/0x06de4f9dd63c3f25a945abb2e8d15a9fdf0d8f2a84b7c8e8e706900a233d9a72) | [0x3f6b…41e3](https://explorer.testnet.chain.robinhood.com/tx/0x3f6b414288fcacc8212a32c7e72d2c8dc91815b2f6dc66eae3841ba8361641e3) |

`--rebalance` tries rebalancing instead: buy the Bag, sign, check that nothing happens on target, move the test pools'
prices, let the bot rebalance once, check the wait, revoke. The bot's one transaction on each network:

| | Transaction |
|---|---|
| Base Sepolia | [0xd641…aeb4](https://sepolia.basescan.org/tx/0xd6412b5d4b3e0bd02e82c1c4b299f280d9d1f1c05f0cc19975b341a628aebeb4) |
| Arbitrum Sepolia | [0xf91c…6660](https://sepolia.arbiscan.io/tx/0xf91c7f5a7b281a0d56722dca125ac5f708413b8233c2fb8ac27d2448b3076660) |
| Robinhood Chain testnet | [0x70ce…8da4](https://explorer.testnet.chain.robinhood.com/tx/0x70ce8710e542d6faed8c4e0e30c7038aa8aca5bd440f7cbca8169f23cee08da4) |

With a smaller position the bot refused on Base Sepolia, as it should: correcting $1.55 would have cost $0.16, above the
signed 10%.

Not tried on a real network: the second purchase of a plan a period later (tested on a local chain only), the hosted
schedule, and a browser wallet.

## Known limits

- Bags whose assets are all on one network, whose current version is on chain, created by the BagFactory the executor
  was built with.
- Buying refuses Bags with a performance fee.
- A fee-on-transfer or rebasing token makes a run revert.
- Rebalancing leaves alone what the wallet held outside the position on the day of signing. When more of those tokens
  arrive, the plan pauses (`EXTRA_TOKENS`) until it is set up again, so it never sells what is not part of the position.
- It also pauses while part of the position is not in the wallet (`MISSING_TOKENS`), for example deposited in Aave.
- The ceiling is the investor's own limit, not a fair price. Between the quote and the ceiling the bot is trusted to
  route well; the feed check narrows that.
- Contract wallets can sign, and sign in to BAG, if they support ERC-1271 and are deployed. An address with code on
  several of BAG's networks has to accept the sign-in on each of them. Not tried with a real contract wallet.

## Before real money

An outside audit of `contracts/dca` and `contracts/rebalance`, a run on test networks, a funded bot key kept in a secret
store, someone who sees the alerts, and the project owner's explicit decision.

## Tests

- Contracts and bots on a local chain: `contracts/test/BagDca*.test.ts`, `BagRebalance*.test.ts`, and
  `BagComposerDcaAdapter.test.ts` (purchases through the real BagComposer and real Uniswap v3 and v4 code).
- End to end with PostgreSQL: `lib/automation/__tests__/automation-local-evm.integration.test.ts` (sign, buy, book, stop,
  rebalance).
- The older evidence for the purchase executor, including its fork runs, is in `docs/dca/DCA_V1_TYPED_ADAPTER.md`. It
  predates the price feed check, the composer adapter and the owner's right to execute.
