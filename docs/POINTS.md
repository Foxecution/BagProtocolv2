# BAG Points

A usage score. **No monetary value, not exchangeable, no promise of a token or reward**: keep it that way in every text
that mentions points. Off by default; `BAG_POINTS_ENABLED=true` turns on `GET /api/points` and the profile card.

| Source | Points |
|---|---|
| Holding | 1 per 1 USD of cost basis held through BAG for one day |
| Creator earnings | 100 per 1 USD of performance fee or fork royalty that reached your wallet, at most what that investor's holding earned in that Bag |

Computed on request from the accounting ledger and verified on-chain settlements (`lib/domain/points/points.ts`,
`lib/server/points.ts`). Nothing is stored, so no migration, no balance to credit twice, and a rule change applies to the
whole history.

## Why these rules

- **Volume earns nothing.** Buying and selling in a loop earns what holding the same money earns, and costs fees.
- **Several wallets earn nothing extra.** Holding points are linear in money and time, with no per-wallet bonus.
- **Money that left stops earning.** Assets sit in the user's wallet, so they can be sold elsewhere. Wallet
  reconciliation books that as `EXTERNAL_OUTFLOW`, which removes the basis.
- **Self-dealing is bounded, not detected.** A creator can trade their own Bag from a second wallet and receive the fee
  back. The cap limits this to doubling the points of money they really hold there. Sales by the creator's own account
  earn nothing.

The older `user_points` / box tables and functions came from paper trading. They are unused and this does not read them.

Known limit: a position is replayed once per ledger event, so cost grows with the square of its event count. Fine for
hundreds of events; make the replay incremental before turning points on for heavy automated traders.
