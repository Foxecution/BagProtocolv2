# Proof: performance fee and fork royalty, paid and withdrawn

## Testnet rehearsal (Base Sepolia)

`npx tsx scripts/verify-creator-earnings-testnet.ts` runs the fee, fork royalty, loss, loss-carry, vault credit and
withdrawal flows with a throwaway token, plus the calls that must be refused. By default it **simulates** them on the live
testnet state (`eth_simulateV1`) and sends nothing; `--broadcast` sends them and needs a throwaway key with a little Base
Sepolia ETH. A swap and the network's own stablecoin are not part of it.

**Broadcast on 2026-12-29: VERDICT PASS**, every balance as expected. The refused calls were checked with `eth_call`.

| Flow | Transaction |
|---|---|
| 5 gain, 20% fee: 1 to the creator | [`0x3bc2…e571`](https://sepolia.basescan.org/tx/0x3bc2f3e39f8a6fcf5f6ab2c3b6224b46245095d0a4fb10795b39de4c633de571) |
| Fork sale: 0.2 of the fee to the root creator | [`0xfe6b…29d6`](https://sepolia.basescan.org/tx/0xfe6bb700b8b2a5765a4d9840edef38f37448bca7bf4e408fb5a5aea6fbda29d6) |
| Loss: no fee | [`0xe3bb…f3f2`](https://sepolia.basescan.org/tx/0xe3bb2fa2543b781ba5218b99b3379c91aeb81db8a880d526f5ac14607e82f3f2) |
| Gain after a carried loss: fee on the rest only | [`0x6ec0…ffd2`](https://sepolia.basescan.org/tx/0x6ec04e67c550799c64f09f6443df587a7d8c3448e116b27e284256aaf633ffd2) |
| Vault credit | [`0xef68…2120`](https://sepolia.basescan.org/tx/0xef68aa636d040d5bcb8fecfa78c6e87121b5a234b31fb1a96dc485f346812120) |
| Creator withdraws | [`0x2a50…b6fd`](https://sepolia.basescan.org/tx/0x2a50699622e9b341ee0f95d5f8d313cb8e0aefcbb93e2f5c0082af199023b6fd) |

Rehearsal contracts, not for the app: RedeemSettlement `0x2af5bEadfc6956f5fF26E82aa7fC48F18f4Bd422`, CreatorRewardsVault
`0xA7bEa649D3c31266De4149a2c9E5e41c570c0a25`, test token `0xDc5C1b93558CB72F190a78a62d41227a4F621d05`.

## How the money moves (from the contracts)

- **Performance fee**: in the sale transaction itself. `RedeemSettlement.settleFlat` computes the fee
  on realized gain above the investor's basis (high-water mark, loss carry), transfers it in USDG
  **directly to the creator's wallet**, the rest to the investor, and emits `Settled`. No vault in
  between.
- **Fork royalty, on-chain (RedeemSettlement v2)**: 20% of a fork's performance fee goes to
  the root creator in the sale transaction (`RoyaltyPaid`). `docs/FORK_ROYALTY_ONCHAIN.md`.
- **Fork royalty, legacy** (1.5% of a deposit into a fork, no longer accrued by new purchases): after the purchase, the
  `settle-creator-rewards` scheduled job calls `CreatorRewardsVault.settleReward` from the settler
  wallet. The vault **pulls the USDG from the settler wallet** and emits `Credited`. The creator then
  withdraws from the profile page (`withdrawAll`), which emits `Withdrawn`.
