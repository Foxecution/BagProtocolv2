# Buying a basket with USDC from another chain

`contracts/arrival/BagArrival.sol` buys a basket with money that arrives over Circle's CCTP. Its Stellar twin is
`stellar/contracts/arrival`. Test networks only, not audited, and the main app has no screen for it yet.

1. `planShares` (`lib/bag-arrival/order.ts`) finds the routes and minimums with BAG's own route engine.
2. The order gets its own address from `BagArrival.addressOf`. The payer burns USDC on the source chain with that
   address as the recipient and the encoded order as hook data (`packages/stellar-bridge`).
3. Once Circle has signed, anyone delivers the USDC and calls `execute`. The basket goes to the order's owner.
   The burn's hash is all they need: the order is read back from the signed message.
4. If the purchase cannot happen, the owner can call `refund` at any time, and anyone can after the deadline.

A changed order has a different address, so whoever executes it cannot change the owner, routes or minimums.

## On test networks (2026-12-29)

| Network | BagArrival |
|---|---|
| Base Sepolia | `0xc0ea5386ae0dc0a8314170eb22677e4d913bde06` |
| Arbitrum Sepolia | `0x9b94aaca69813d7b9700bb59a86d5c611004cab8` |

Real transfers of 0.1 test USDC each. Circle's fee was 0.013%. The basket was half WETH, half USDC:

- Arbitrum to Base: [payment](https://sepolia.arbiscan.io/tx/0x0d71aea741a8611d49dd7d962b5828c256cdc799db92c556a211c0f8c215e1a3), [purchase](https://sepolia.basescan.org/tx/0x50591df4d4f73485f66860ddd1c6cd7ac01dcf5f5a02d90d903003257859e992)
- Base to Arbitrum: [payment](https://sepolia.basescan.org/tx/0xc5a886ecf80c80902fe9fa1a8fa9cb03a35e63aa6ce00f8e53d1fffa73e4006e), [purchase](https://sepolia.arbiscan.io/tx/0x562604232eb99bcd0ff2331dade0dc69728b02a99e5f0ba6c5a0143900da9275)

In both, one wallet paid, delivered and executed. That a stranger can do the last two steps, and refunds, are covered
by the contract tests (`contracts/test/BagArrival.test.ts`), not by these runs.

`scripts/testnet-arrival.ts` deploys the contract and repeats the purchase. Robinhood Chain has no CCTP, so it cannot be
a source or a destination this way.
