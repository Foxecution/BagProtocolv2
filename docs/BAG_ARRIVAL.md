# Buying a basket with money from another network

`contracts/arrival/BagArrival.sol` buys a basket with money that arrives from another network. Its Stellar twin is
`stellar/contracts/arrival`. Test networks only, not audited.

1. `planShares` (`lib/bag-arrival/order.ts`) finds the routes and minimums with BAG's own route engine.
2. The order gets its own address from `BagArrival.addressOf`. The payer sends the money there over a route from
   `docs/BRIDGE_ROUTER.md`, with the encoded order as `payload`.
3. Once it is there, anyone calls `execute`. The basket goes to the order's owner. The payment's hash is all they need:
   the order is read back from it.
4. If the purchase cannot happen, the owner can call `refund` at any time, and anyone can after the deadline.

A changed order has a different address, so whoever executes it cannot change the owner, routes or minimums.

Circle does not serve Robinhood Chain. `contracts/arrival/BagCourier.sol` has LayerZero deliver ETH there instead, for
which it is paid in ETH or in a token it sells through `BagComposer`. An order for ETH names WETH as its token.

## Signing on one network only

Between Base and Arbitrum the payer can leave the last steps to Circle. `contracts/arrival/BagLanding.sol` receives the
payment and buys the basket in one transaction, which Circle's delivery service sends and the payer pays for in USDC
with the payment itself. Set `basket: true` in the quote; the route is called `cctp-delivered`.

- The fee follows the gas on the other side. On test networks it was 0.1 USDC towards Base and 0.35 to 0.4 USDC
  towards Arbitrum, whatever the amount. The router counts it, so for small baskets signing twice is often cheaper.
- Circle's price holds for two minutes. Quote again after the approval, and stop if it rose.
- If the basket cannot be bought, the USDC still arrives at the order's address: call `execute` again or take a refund.
- If Circle gives up on the delivery, `status` returns the transaction for anyone to send.
- Circle stops pricing at about 3 million gas, which is roughly seven swaps. Larger baskets need the ordinary route.

## On test networks (2026-12-29)

| Network | BagArrival | BagCourier | BagLanding |
|---|---|---|---|
| Base Sepolia | `0x8f1ddec24737c6c2597def05974e8bc1331f60d0` | `0x70441461a3bc68f4c9dfb6b499a0f8aee4bbba5e` | `0x8e12ca92f39dbab25bc0f13aecc61c08f6cad0ef` |
| Arbitrum Sepolia | `0x0d058d7f386cca5ae2300f25946b95631d44a7c7` | `0x0ddbb51876aad8f489ddeeaf59784689e075f732` | `0xf9360f3be34dc60d338bcec1b35314cdd54a9e52` |
| Robinhood Chain testnet | `0xfd65f9151b4e556988b52599de0b15c798ce7b1a` | `0x1f2be002dc5fb00d9e8a0efac7f75e3ce920a3fd` | |

`scripts/testnet-arrival.ts` deploys them and repeats everything below.

## Tried with real test money

| From | To | Paid with | Payment | Basket |
|---|---|---|---|---|
| Base | Arbitrum | USDC over Circle | [payment](https://sepolia.basescan.org/tx/0xc5a886ecf80c80902fe9fa1a8fa9cb03a35e63aa6ce00f8e53d1fffa73e4006e) | [purchase](https://sepolia.arbiscan.io/tx/0x562604232eb99bcd0ff2331dade0dc69728b02a99e5f0ba6c5a0143900da9275) |
| Base | Robinhood | ETH over LayerZero | [payment](https://sepolia.basescan.org/tx/0xcfda5dcb3ee97282b07bbcd264e6c176843226a532ac7b56807e62daab3b1a61) | [purchase](https://explorer.testnet.chain.robinhood.com/tx/0x0ce87f3030a2f533d38c5e636dc0f9c090069a393a9b521f7e4a9e97f6bec337) |
| Arbitrum | Base | USDC over Circle | [payment](https://sepolia.arbiscan.io/tx/0x36c2ddf6daa89cd1173d44b1ef03d64eca4f46fe717e69bf7e2c6b6242ff784f) | [purchase](https://sepolia.basescan.org/tx/0x8ef100704a94267125b458ae4762175c2c14a3ec98bfcbef9442671e1b8501b5) |
| Arbitrum | Robinhood | ETH over LayerZero | [payment](https://sepolia.arbiscan.io/tx/0xad5782362f1cc5bc4cd78ef8544e9197febb0f846714c3c28743598121019e28) | [purchase](https://explorer.testnet.chain.robinhood.com/tx/0x60a278cb80b476382e09d07dd99c00738cc6365ec86a5122b704ed213bb419ba) |
| Robinhood | Base | ETH over LayerZero | [payment](https://explorer.testnet.chain.robinhood.com/tx/0x6dcc78d67e62cff5a2e056108f7a90d7617a48d9e8da5253b52b626c23ebcf05) | [purchase](https://sepolia.basescan.org/tx/0xfa69737999236a500247a49f803fc49d6df221778f5cc2653b8198838488a8fe) |
| Robinhood | Arbitrum | ETH over LayerZero | [payment](https://explorer.testnet.chain.robinhood.com/tx/0xf3bd5739b1b715f6dcebef67b4abcad938a6f10d82857b49e2dc48f800d11deb) | [purchase](https://sepolia.arbiscan.io/tx/0x19aab7da630343a78815c1789a2f4a4461c149a8de29d7377d8bcb43fbd1328e) |
| Stellar | Base | USDC over Circle | [payment](https://stellar.expert/explorer/testnet/tx/af24d98f70caa654774d1c4094238ab0ace4b32c25fca7e41db0091f3690a42c) | [purchase](https://sepolia.basescan.org/tx/0xc829d9d2422e599968eba9a024ed93ab6a5eb66b02b434bf5f90509233668b63) |
| Stellar | Arbitrum | USDC over Circle | [payment](https://stellar.expert/explorer/testnet/tx/41a77bd9e641d8972e00305e7eb4d13cb8325318c06abe9d79715a1a3d0eb7b3) | [purchase](https://sepolia.arbiscan.io/tx/0x238260fe51d9c55a4595bbcea876efb60436f4ec316b44df32faa6015e9b3dc9) |

With `BagLanding`, nothing signed on the second network:

- Base to Arbitrum: [payment](https://sepolia.basescan.org/tx/0x96c797a31aa2e9d297f0baca0c6ebd2839241c28e7c2c150065be5e9afd82be2)
- Arbitrum to Base: [payment](https://sepolia.arbiscan.io/tx/0xde625f7c933f7a20dfc4f3531d0d1c6420dc4c6ac570be164533dcf6b45f9e70)
- Base to Arbitrum with too little gas for the purchase: [payment](https://sepolia.basescan.org/tx/0x8d617f5ccf411eaa62d5a436ec98b1c05f404e3adb943e38f621bed967d1dd9b),
  [money delivered](https://sepolia.arbiscan.io/tx/0x7328a126572e88763d5dff8ffc3dfb91590fc9d96b93d2923a8e4dcb8acff6e5), [bought at the second try](https://sepolia.arbiscan.io/tx/0xaf3cecf78f25a58446c08cc1ee7425bf137c48599d5c41a11afb461a70065f47)

For baskets on Stellar see below and `stellar/README.md`. Two purchases that could not happen, both refunded in full to the owner:

- Minimums set too high on purpose, Base to Arbitrum: [payment](https://sepolia.basescan.org/tx/0x94be637aeb67ae12fc37ca9bfd314630bbe6a88dbbd784e6510457723749c65d), [refund](https://sepolia.arbiscan.io/tx/0xe988aff125663c98f7e4fcfc8c6a37736c29877a2fca8919a07c3a5546fc235c)
- A price that really fell by more than the allowed 3% before the money arrived, Robinhood to Arbitrum:
  [payment](https://explorer.testnet.chain.robinhood.com/tx/0x07f32e50ce8294d59a3c908f3e7e4f4a06f484fe08d9998a4fd1301674da5e94), [refund](https://sepolia.arbiscan.io/tx/0x0647f245cd94444711d23d825d94b53790cd095836738fe5e0e21b048daee1ae)

Without `BagLanding`, one wallet paid, delivered and executed each time. That a stranger can do the last two steps is covered by the contract
tests (`contracts/test/BagArrival.test.ts`), not by these runs.

## In the app

When the Bag's network has too little USDC and the other of Base and Arbitrum has enough, the purchase window offers
to buy from there in one go, next to bringing the missing part over first (`components/app/BringMoney.tsx`). It shows
the one-go purchase first unless it costs over 1% of the purchase more, or there is no ETH on the Bag's network.

- `POST /api/bags/:id/arrival/plan` runs the checks of a normal purchase and returns the order. Nothing is stored. The
  order's nonce holds the Bag's version and a keyed hash over the rest, so BAG recognises its own orders later.
- The price is read again before the first signature and again before the payment. If it rose by more than 0.5% of the
  amount, nothing is sent.
- `POST /api/bags/:id/arrival/book` reads the finished transaction from the chain and adds it to the buyer's position,
  through the same accounting as any purchase. Only orders BAG planned for that Bag and version count, once each.
- The payment is remembered in the browser. If the page is closed, it continues under Swap, Move money. From another
  browser the assets are still in the wallet, but the purchase is not added to the portfolio.
- If the basket was not bought, the window offers to try again or to take the money back. Both are signed on the Bag's
  network.

Tried through the window with test money on 2026-12-29, by a scripted wallet rather than a wallet extension:
- [Base to Arbitrum](https://sepolia.arbiscan.io/tx/0x9a22adbdfd531bcf54cb1779dc87c43c39ffbfd764f25f6ae46fef90bc60070f), and
  [again](https://sepolia.arbiscan.io/tx/0xd0432eb727ba66a608db248d3c8e6e4b77ef85992c46d79a507bd6da52baa60b) with the page left midway.
- [Arbitrum to Base](https://sepolia.basescan.org/tx/0x0a60128556131244f07b53d149a6817047116c96a8ef1f483d13d11c86a316d3).
- Arbitrum to Base with too little gas for the purchase, then [Try again](https://sepolia.basescan.org/tx/0x8e336dcdf5f017014bf972409d621ce67ad85618f494a39dc7616cedeb232277). The gas was raised after this.
- A purchase made to fail, then [Take the money back](https://sepolia.arbiscan.io/tx/0x25d7addf68de916e61f0474e6df56272f2748099627e5c85215b5d6ec0b47b5f).

## Baskets on Stellar

The buy panel of a Stellar Bag (`components/stellar/BuyPanel.tsx`) takes USDC or ETH on Base and Arbitrum. Two
confirmations for USDC, three for ETH, all on the paying network, and none on Stellar. The browser plans the order
(`lib/bridge-router/stellar-basket.ts`) and needs only the buyer's Stellar address.

- `POST /api/stellar/deliver` takes the payment's hash, brings the USDC in and buys the basket. Anyone may do both: the
  order names its owner and its minimums. The server's account can only lose network fees, and the SDK refuses to sign a
  call that asks for that account's permission. Asking again for a finished payment sends nothing and returns how it ended.
- That account is made from `STELLAR_DELIVERY_SECRET`, or from `SESSION_SECRET` when that is not set, and opened by the
  test network's faucet, so there is nothing to set up.
- Limits: 20 requests a minute per caller, 16 per payment, and 200 transactions an hour for everybody together. All of
  them refuse when the counter cannot be read. Past them the buyer's own Stellar wallet is asked instead.
- When BAG cannot do it, the buyer's own Stellar wallet is asked, for two confirmations.
- Less than the order's minimum by the time it runs: the money waits at the order's address. Try again, or take it back,
  which needs the buyer's signature and USDC added to their Stellar wallet. After two hours only the way back is left.
- Baskets on Stellar are priced in BAG's test dollar. The test pool between it and USDC is far from one to one, and the
  panel says how far before anything is signed.
- Robinhood Chain is not offered: LayerZero loses over a quarter of the money there.

Tried through the panel with test money on 2026-12-29, by scripted wallets rather than wallet extensions:
- USDC on Base: [payment](https://sepolia.basescan.org/tx/0x22e140cd61309966859dbf8d5be5483629695463cfd42a295f6e4924a03c28d7), [purchase](https://stellar.expert/explorer/testnet/tx/f346ffc3d91424dea8014d841314569146e9e1d6570b20a7dd9a97894c0d4214).
- ETH on Arbitrum, with the page reloaded midway: [payment](https://sepolia.arbiscan.io/tx/0x41a79bfce75a725c6cf314ebf7210a2c62bfb3d88e63af6798073e99ad77a554), [purchase](https://stellar.expert/explorer/testnet/tx/d68c9a7abe8c61dc7995ff554854d9a91c0597cc220276184bf866b01e1ac718).
- USDC on Arbitrum with BAG's delivery switched off, finished by the buyer: [payment](https://sepolia.arbiscan.io/tx/0x19bbba27b67ba2337a37eade0c9746b712be87ae279c3c7d4d6748a5a57ca93a).
- Take the money back: [payment](https://sepolia.arbiscan.io/tx/0x5da05069f39d40f6b5ba603b2131e2eb6d1c9cad7f312c139b9096ae925bb13a), [refund](https://stellar.expert/explorer/testnet/tx/e86f58684c3903d42c4844c5876df792c3d526e46f19aba70b789b7c2c92bc6d).
