# Buying a basket with money from another network

`contracts/arrival/BagArrival.sol` buys a basket with money that arrives from another network. Its Stellar twin is
`stellar/contracts/arrival`. Test networks only, not audited, and the main app has no screen for it yet.

1. `planShares` (`lib/bag-arrival/order.ts`) finds the routes and minimums with BAG's own route engine.
2. The order gets its own address from `BagArrival.addressOf`. The payer sends the money there over a route from
   `docs/BRIDGE_ROUTER.md`, with the encoded order as `payload`.
3. Once it is there, anyone calls `execute`. The basket goes to the order's owner. The payment's hash is all they need:
   the order is read back from it.
4. If the purchase cannot happen, the owner can call `refund` at any time, and anyone can after the deadline.

A changed order has a different address, so whoever executes it cannot change the owner, routes or minimums.

Circle does not serve Robinhood Chain. `contracts/arrival/BagCourier.sol` has LayerZero deliver ETH there instead, for
which it is paid in ETH or in a token it sells through `BagComposer`. An order for ETH names WETH as its token.

## On test networks (2026-12-29)

| Network | BagArrival | BagCourier |
|---|---|---|
| Base Sepolia | `0x8f1ddec24737c6c2597def05974e8bc1331f60d0` | `0x70441461a3bc68f4c9dfb6b499a0f8aee4bbba5e` |
| Arbitrum Sepolia | `0x0d058d7f386cca5ae2300f25946b95631d44a7c7` | `0x0ddbb51876aad8f489ddeeaf59784689e075f732` |
| Robinhood Chain testnet | `0xfd65f9151b4e556988b52599de0b15c798ce7b1a` | `0x1f2be002dc5fb00d9e8a0efac7f75e3ce920a3fd` |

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

For baskets on Stellar see `stellar/README.md`. Two purchases that could not happen, both refunded in full to the owner:

- Minimums set too high on purpose, Base to Arbitrum: [payment](https://sepolia.basescan.org/tx/0x94be637aeb67ae12fc37ca9bfd314630bbe6a88dbbd784e6510457723749c65d), [refund](https://sepolia.arbiscan.io/tx/0xe988aff125663c98f7e4fcfc8c6a37736c29877a2fca8919a07c3a5546fc235c)
- A price that really fell by more than the allowed 3% before the money arrived, Robinhood to Arbitrum:
  [payment](https://explorer.testnet.chain.robinhood.com/tx/0x07f32e50ce8294d59a3c908f3e7e4f4a06f484fe08d9998a4fd1301674da5e94), [refund](https://sepolia.arbiscan.io/tx/0x0647f245cd94444711d23d825d94b53790cd095836738fe5e0e21b048daee1ae)

One wallet paid, delivered and executed each time. That a stranger can do the last two steps is covered by the contract
tests (`contracts/test/BagArrival.test.ts`), not by these runs.
