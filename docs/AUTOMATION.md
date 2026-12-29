# Automatic buying (DCA) and rebalancing

Status: **on test networks only, not audited, off by default.** The contracts are on Base Sepolia, Arbitrum Sepolia and
Robinhood Chain Testnet (`lib/automation/deployments.ts`). Without a bot address and a database (below) the app shows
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

**When is a rebalance worth it?** The contract compares the value a run lost (pool fees and price impact) with the value
it put back in place, and reverts the whole run when the loss is above the signed share (`maxCostBps`). The bot adds the
network fee to the loss before it sends, and waits when the total is too high (`NOT_WORTH_IT`). This compares a cost
with a correction. It does not predict profit, and the app says so.

The manual rebalance has the same idea (`rebalanceCost` in `lib/server/rebalance-quote.ts`): a plan that loses more than
2% of what it moves is refused with its cost in dollars, and runs only if the investor accepts that cost.

## What starts a run, and what it costs

`netlify/functions/run-automation.mts` calls `/api/cron/run-automation` every 15 minutes. One pass (`runAutomationPass`
in `lib/automation/runner.ts`) sends the due purchases, books finished runs into the investor's position once they are
64 blocks deep, and sends the rebalances that are worth it.

- **Network fees** of each run are paid by BAG's bot wallet, not the investor. A two-asset purchase used 540,000 to
  610,000 gas on a Robinhood Chain fork through Uniswap v3 (2026-11). `AUTOMATION_MAX_RUN_COST_WEI` caps what one run may
  cost; above it the run waits (`GAS_TOO_EXPENSIVE`). On Base the small L1 data fee is not part of that estimate.
- **Hosting**: 2,880 scheduled calls in 30 days, each followed by one call of the route once automation is configured,
  and a small PostgreSQL database.
- BAG takes no fee. The investor pays pool fees inside the price, and the network fee for approving and stopping.

**If the bot or the schedule stops, nothing is bought and nothing moves.** The money stays in the owners' wallets.
Skipped purchases are shown with the reason. The owner can send the due run from their own wallet ("Run it myself now"),
and `execute` can be called without BAG's website.

## What it depends on

- the network itself, and an RPC that answers `eth_getLogs` over 10,000 blocks;
- pools: BAG's own composer (`docs/BAG_COMPOSER.md`) or a Uniswap v3 router;
- Chainlink feeds: required for rebalancing (without them the app does not offer it), an extra check for buying;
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
| `AUTOMATION_MAX_RUN_COST_WEI` | optional cap on the network fee of one run |

The bot's key cannot take funds: the contracts send only to the owner, inside the signed limits. Someone who steals it
could choose the worst moment and route those limits allow, and spend the bot's gas.

## Deploying to a test network

`scripts/deploy-automation.ts` deploys the adapter and both executors, checks them and prints the settings. It refuses
main networks. Without `--deploy` it only prints the gas; the two executors, the adapter and one feed used 9.9 million gas
on a local node.

```bash
npx hardhat compile
npx tsx scripts/deploy-automation.ts --chain <name in the app> --rpc <url> --factory 0x… --composer 0x… \
  --registry 0x… --via 0xWETH,0xUSDC --test-feed 0xToken=123.45 --deploy
```

`--test-feed` deploys `contracts/mocks/TestnetPriceFeed.sol`, a price typed in by hand, for tokens without a Chainlink
feed on that network. It always answers as fresh and must never be used with real money.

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

Not tried on a real network: the second purchase of a plan a period later (tested on a local chain only), purchases on
the other two networks, rebalancing, the hosted schedule, and a browser wallet.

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
- Contract wallets can sign if they support ERC-1271.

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
