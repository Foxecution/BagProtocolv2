---
description: What changed in BAG, newest first.
---
# Changelog

Only the larger changes. Every change is in the [pull requests](https://github.com/Foxecution/BagProtocolv2/pulls?q=is%3Apr+is%3Amerged).

## 2026-12-29

**From baskets to one app on four test networks**

- **BAG's own engine** finds the route and runs a whole basket as one transaction. It replaces the outside service used before.
- **Stellar** baskets sit next to the others in the same app.
- **Octopus** spreads one payment over baskets and lending, also across networks.
- **Pay from another network.** BAG compares Circle, Across and LayerZero and picks the cheapest way.
- **Automatic buying and rebalancing** inside limits the owner signs.
- **Lending** on Aave and Blend, and a test vault for waiting money.
- **Combine steps:** swap, basket, lending and transfer as one chain.
- **One portfolio screen** for every network.
- **Partner API** for other wallets, built and switched off.
- **Quantum wallet trial** on Stellar and Base.
- **Creator fees, version 3.** A sale now counts only what it brought in itself. Selling uses a new `BagComposer` and a new `RedeemSettlement`.
- **All automatic plans in Portfolio.** After you stop a plan, the app also shows the approvals that are left.
- **Create in steps,** and clearer costs in the purchase window.
- **Sign-in for contract wallets.**
- **Test networks only.** Every main-network address was removed from the app.

## 2026-10-30

- SDK 0.3.0 on npm.

## 2026-10-20

- SDK 0.2.0 on npm, under the MIT license.
