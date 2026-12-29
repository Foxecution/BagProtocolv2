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
was not filled before its deadline, nor returned in the hours after,
so that way is off (`FILLED` in `carriers/across.ts`).

## Every direction, with real test money (2026-12-29)

The share is what the bridge itself takes. Gas and swaps come on top and weigh more the smaller the amount.

| From | To | USDC | ETH |
|---|---|---|---|
| Base | Arbitrum | Circle, [0.013%](https://sepolia.basescan.org/tx/0x3b99eebf5850cee210b866c7174a5d121629650265f28d9d2dc4f152d5ce3bf7) | LayerZero, [27%](https://sepolia.basescan.org/tx/0x672f82f9ac7e93462ce43d2774122ecb4cb9b43788eb7f9ab78976338ad4b38b), or sold and sent as USDC |
| Base | Stellar | Circle, [0.013%](https://sepolia.basescan.org/tx/0x96f03c4956ca0409df78a13d7b272f26c88dfc055f9a61cd9e4522ecadc38696) | [sold](https://sepolia.basescan.org/tx/0x95e3f80c7fc2fdacfa6eaebd73cfbe0238fefb529c441ad11cc731b74aa23c88) and [sent as USDC](https://sepolia.basescan.org/tx/0xe9343ead85d3150665e5dc16d1e01c1fa676a21ba17127ea72cfa699a3242d61) |
| Base | Robinhood | as from Arbitrum: sold, arrives as ETH, not tried by itself | LayerZero, [27%](https://sepolia.basescan.org/tx/0xcfda5dcb3ee97282b07bbcd264e6c176843226a532ac7b56807e62daab3b1a61) |
| Arbitrum | Base | Circle, [0.013%](https://sepolia.arbiscan.io/tx/0x36c2ddf6daa89cd1173d44b1ef03d64eca4f46fe717e69bf7e2c6b6242ff784f) | Across, [0.3%](https://sepolia.arbiscan.io/tx/0xb60437c7bbb5d7533c890b1778de20d02a9e1e8ecd5c8ac0f5fca1fe00225cd4), 3 seconds |
| Arbitrum | Stellar | Circle, [0.013%](https://sepolia.arbiscan.io/tx/0xbdda65a789772fd848777d2fe12611e6e1bf9909adcf44e8762dbfb540d1be99) | as from Base, not tried by itself |
| Arbitrum | Robinhood | LayerZero, [sold, arrives as ETH](https://sepolia.arbiscan.io/tx/0x952b0d2819a40b2fe12581aa8e9c17dd2669da0e9c13b4a4b0d466fbed423332), over 27% | LayerZero, [27%](https://sepolia.arbiscan.io/tx/0xad5782362f1cc5bc4cd78ef8544e9197febb0f846714c3c28743598121019e28) |
| Robinhood | Base | no USDC there; USDG would be sold for ETH, not tried | LayerZero, [27%](https://explorer.testnet.chain.robinhood.com/tx/0x6dcc78d67e62cff5a2e056108f7a90d7617a48d9e8da5253b52b626c23ebcf05) |
| Robinhood | Arbitrum | the same | LayerZero, [27%](https://explorer.testnet.chain.robinhood.com/tx/0xf3bd5739b1b715f6dcebef67b4abcad938a6f10d82857b49e2dc48f800d11deb) |
| Robinhood | Stellar | the same | [to Base](https://explorer.testnet.chain.robinhood.com/tx/0x463d80121ae589b4ab5cc43e1dc13966474f827f0c3016c72eb01225c4a5036b), then [to Stellar as USDC](https://sepolia.basescan.org/tx/0xe9343ead85d3150665e5dc16d1e01c1fa676a21ba17127ea72cfa699a3242d61), about 30% |
| Stellar | Base | Circle, [free](https://stellar.expert/explorer/testnet/tx/af24d98f70caa654774d1c4094238ab0ace4b32c25fca7e41db0091f3690a42c) | no ETH on Stellar |
| Stellar | Arbitrum | Circle, [free](https://stellar.expert/explorer/testnet/tx/41a77bd9e641d8972e00305e7eb4d13cb8325318c06abe9d79715a1a3d0eb7b3) | no ETH on Stellar |
| Stellar | Robinhood | [to Base](https://stellar.expert/explorer/testnet/tx/ff34b86b55061c004c5e1450e4170f126d58f9777936c2843ad087a36c93fa25), then [on as ETH](https://sepolia.basescan.org/tx/0x02016c4e1e36e4136b4d6405da84e190011840f986db8626d362bbf349b333df), over 30% | no ETH on Stellar |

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
