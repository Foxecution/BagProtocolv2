# Bridge router

`lib/bridge-router` finds the best way to move money between BAG's four networks: Base Sepolia, Arbitrum Sepolia,
Robinhood Chain testnet and Stellar testnet. It asks each bridge itself, with no routing service in between, and needs
no server: everything it reads can be read from a browser. Test networks only, not audited.

The app uses it in two places: Swap, Move money (`components/swap/MoveMoney.tsx`), and the purchase window, which brings
missing money over from another network (`components/app/BringMoney.tsx`). `transfer.ts` carries a chosen route out and
saves it in the browser until it has arrived.

```ts
const { options, unavailable } = await quote({
  from: { network: 'arbitrum', asset: 'stable', amountRaw: '100000000' },
  to: { network: 'stellar', asset: 'stable' },
  sender, recipient, middle, // middle: the user's own 0x address, allows routes with a stop in between
});
// sign options[0].legs[0].calls in order, then follow the payment by its hash
await status({ carrier: 'cctp', from: 'arbitrum', to: 'stellar', sourceTxHash });
```

- For each bridge it counts the bridge's fee, a swap beforehand if the bridge moves the other asset, and the gas on
  both sides. `costBps` is everything lost; options are sorted by what is left in the asset that was asked for.
- A route that loses 10% or more is left out with the reason, unless `allowExpensive` is set. From 2% on it has a warning.
- `unavailable` says why the other bridges are not offered. A bridge that does not answer never blocks the others.
- A route has at most one stop. The money rests at the user's own address there, never at one of BAG's, and the second
  step has to be quoted again and signed there.
- `payload` travels with the payment, so an order for `BagArrival` can be found again from the payment's hash alone.
- `basket: true` says that `payload` is such an order, and adds the route that buys it on arrival (`buysBasket`).
- A leg with `expiresAt` has to be quoted again if that has passed, and before its last call.
- `amountRaw` counts USDC with 7 decimals on Stellar and 6 elsewhere.
- Costs are in token amounts. Pool prices on test networks differ widely between networks, so what an asset is "worth"
  there says nothing about main networks.

To add a bridge, implement `Carrier` (`types.ts`) and list it in `CARRIERS` (`index.ts`).

## Bridges in use

| Bridge | Relies on | Moves | Between | Lost |
|---|---|---|---|---|
| Circle CCTP | Circle | USDC | Base, Arbitrum, Stellar | 0.013%, nothing from Stellar |
| Circle CCTP with delivery, for baskets | Circle, which also sends the last transaction | USDC | Base, Arbitrum | 0.013% and a delivery fee, see `docs/BAG_ARRIVAL.md` |
| Across | Across's relayers and its oracle | USDC, ETH | Arbitrum to Base | about 0.1 to 0.3%, up to about 8 USDC |
| LayerZero, through `BagCourier` | LayerZero's verifiers and delivery service | ETH | Base, Arbitrum, Robinhood Chain | 27% and more |

Gas comes on top. LayerZero is that expensive because its delivery service pays out ETH, which it charges about a fifth
for. It is here only because nothing else brings money to Robinhood Chain's test network. In one test it paid out twice
([first](https://explorer.testnet.chain.robinhood.com/tx/0x12e04df79d1e42e8d2a17b800ed1795be96a8b06a29286474d0f4d5017ac29d6),
[second](https://explorer.testnet.chain.robinhood.com/tx/0x5596bf06fd2d6ad5ae5ea057f98ba7f63d55fa2f2e1e8efbc49135535c73326d)); don't count on it.

Across quotes Base to Arbitrum too, but [a real deposit](https://sepolia.basescan.org/tx/0x4735399feb8c0d0240d0effd4f3fee789a93b9481b30b8093973dd621e8d20cd)
was not filled there, so that way is off (`FILLED` in `carriers/across.ts`).

## Looked at and left out (2026-12-29)

| Bridge | Why |
|---|---|
| Relay | Its test service knows Base Sepolia, but not our other networks |
| Chainlink CCIP | Reaches Robinhood Chain's test network, but offers no token worth anything there |
| Paxos USDG over LayerZero | Links Robinhood Chain only to Ethereum, which BAG does not use |
| Robinhood Chain's own bridge | Goes through Ethereum |
| NEAR Intents, Squid, Mayan, deBridge | No route between our test networks found |

On main networks these would be the first to look at again, NEAR Intents above all, since it reaches Stellar. BAG has no
main network code.
