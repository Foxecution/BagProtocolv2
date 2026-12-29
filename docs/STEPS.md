# Chained steps

Several actions one after another, each spending what the one before produced: swap, buy a basket, lend on Aave, deposit
into a vault, and send the rest to another network and carry on there. Test networks only, not audited. Screen: Swap,
"Combine steps" (`components/swap/ComposeSteps.tsx`); `lib/steps/run.ts` carries a chain out and saves where the money is the
moment a transaction is sent.

```ts
const q = await quoteFlow(money, steps, { evm: owner });  // the whole chain, priced and tried; signs nothing
let flow = startFlow(id, Date.now(), money, steps);       // the record; keep it with saveFlow / loadFlow
const stage = await prepareNext(flow, { evm: owner });    // the next thing to sign, priced and tried again
flow = recordRun(flow, stage, stepsAddress, owner, receipt); // or recordSent(flow, stage, hash) after a bridge payment
({ flow } = await follow(flow));                          // while money is on its way
```

## What a chain can hold

| Step | Does | Where |
|---|---|---|
| `SWAP` | turns all the money into one other token | the three EVM networks |
| `BUY` | buys a basket, to the user | the three EVM networks |
| `LEND` | Aave deposit in the user's name | Aave's listed tokens (`lib/lending/aave-markets.ts`) |
| `VAULT` | deposit into a listed vault (`lib/config/yield-vaults.ts`) | the three EVM networks |
| `BRIDGE` | sends all the money to the user's own address elsewhere | the four networks, through `lib/bridge-router` |

`BUY`, `LEND` and `VAULT` take a share of the money at hand (`shareBps`); the rest goes on. A chain has at most 10 steps.
`checkFlow` names the step that cannot work before anything is quoted.

## On one network: one transaction

`contracts/steps/BagSteps.sol` runs the steps in order; all of them happen or none. Same address on the three EVM test
networks (`lib/config/deployments.ts`). ETH needs one signature, a token also an approval of the exact amount.

- It pulls money only from the caller, and pays, lends and returns only in the caller's name.
- It takes no free calldata. It calls BagComposer, one Aave pool, the vaults fixed at deployment, WETH, and the tokens
  named. A new vault needs a new deployment.
- No owner, no fee, no pause, no upgrade, and it holds nothing between transactions.
- Each trade has a minimum. A later one allows for the slippage of the ones before it.

## Across networks: stages

A bridge cannot be part of a transaction, so a chain is cut there: run, send, wait, run. In between, the money is at the
user's own address or on its way to it, and the record says which. After a reload, a refusal or days, `nextAction` picks
up from there. Dropping the rest leaves the money where it is. A refund pauses the chain, so it is not sent again by itself.

The user's wallet pays the bridge itself, so a refund goes to the user, not to a contract. Only routes with one crossing
are used. If a bridge delivers ETH where the stablecoin was asked for, or the reverse, a swap is put in front.
The next network needs a little ETH of the user's for gas.

## Tried before signing

`simulateCalls` runs the exact calls on the network's node with `eth_simulateV1`, which all three support, and returns what
the wallet would gain. It throws with a reason when a call would fail. `quoteFlow` also tries the stages whose money has
not arrived, by lending it to the simulation. `prepareNext` prices and tries each stage again when it is reached.

## Limits

- On Stellar a chain can only start or end. Stellar's strategy contract already opens bags and Blend lending with one
  signature, but from XLM. Paying elsewhere for a Stellar bag works through `docs/BAG_ARRIVAL.md`.
- Each stage needs the user's signature. Nothing runs by itself.
- Taking lending back out is not a step.
- Robinhood Chain can be reached only over LayerZero, which costs 27% and more on the test network. `quoteFlow` refuses
  routes that lose 10% or more.
- Prices on test pools make no sense, so amounts there say nothing about returns.

## Trying it

`scripts/testnet-steps.ts`: `try` runs a chain on a local copy, `run` and `cross` on the test networks. Done for real on
2026-12-29:

- Robinhood Chain: ETH to USDG, half in the vault, the rest in three test stocks, in
  [one transaction](https://explorer.testnet.chain.robinhood.com/tx/0x378bec18955ad3efbb59b45c04b8f8a7a06140a08e2241b9cf07805db2dda9ec).
- Arbitrum to Base: [ETH to USDC and a fifth in the vault](https://sepolia.arbiscan.io/tx/0x6485e26a5e2569975bb04508b96ea897f760406281bea0f740b9d14daf465104),
  [the rest over the bridge](https://sepolia.arbiscan.io/tx/0x83fb8ed0ac9c31c578d80465d0591cae005d0ec29f2387488a36f755fd5e90a2),
  [then half in Base's vault and the rest in three test stocks](https://sepolia.basescan.org/tx/0xf52f54135b3cae71eb21c86993da113438632fbbb3ba90f0a9d87db8780da830).

Signed with a script's test key, not with a wallet extension.

Tests: `npx hardhat test contracts/test/BagSteps.test.ts` and `npx vitest run lib/steps`.
