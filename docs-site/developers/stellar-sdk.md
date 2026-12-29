---
description: Quote and buy baskets, open strategies and run plans on Stellar.
---
# Stellar SDK

`@bagprotocol/stellar` finds routes, quotes baskets and builds the transactions on Stellar Testnet. It is not on npm yet. Use it from [`stellar/packages/sdk`](https://github.com/Foxecution/BagProtocolv2/tree/main/stellar/packages/sdk).

## Buy a basket

```ts
import { BagClient, parseUnits } from '@bagprotocol/stellar';

const bag = new BagClient({ rpcUrl, registry, composer, venues: [soroswapRouter], hubs: [usd] });

const quote = await bag.quoteBag(0, usd, parseUnits('100'), { slippageBps: 50 });
const { hash } = await bag.buyBag(quote, signer);
```

- `signer` is an address and a `signTransaction` function, so any wallet works.
- The addresses are on [Contract addresses](/infrastructure/contracts#stellar-testnet), and in [`deployment.json`](https://github.com/Foxecution/BagProtocolv2/blob/main/stellar/app/public/deployment.json).
- One Stellar signature covers a whole tree of calls. Before the wallet opens, the SDK reads that tree and refuses anything but one transfer per swap, of the quoted token and amount.

## Open a strategy

```ts
const strategies = new StrategyClient(bag, strategyContract);

await strategies.open(await strategies.quoteOpen(2, parseUnits('100')), signer);
const { value, profit } = await strategies.position(signer.address, 2);
await strategies.close(await strategies.quoteClose(signer.address, 2), signer);
```

## Buy automatically

```ts
const autopilot = new AutopilotClient(bag, deployment.autopilot.address);

const terms = await autopilot.prepareDca({
  bagId: 0,
  tokenIn: usd,
  amount: parseUnits('50'),
  runs: 12,
  period: 7 * 86_400,
  keeper: deployment.autopilot.keeper,
  dropBps: 0, // 500 waits until the basket is 5% cheaper than today
});
const { value: id } = await autopilot.createDca(terms, signer);
```

`cancel(id)` stops a plan and takes the rest of the allowance back.

## Contracts and tests

The contracts are written in Rust for Soroban. Their source, tests and deploy script are in [`stellar/`](https://github.com/Foxecution/BagProtocolv2/tree/main/stellar).
