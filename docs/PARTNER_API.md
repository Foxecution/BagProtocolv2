# BAG partner API v1

Lets another wallet or app offer BAG baskets to its own users: list baskets, show a quote, and get the transaction
the user signs. Base path: `/api/v1`. Machine-readable description: `GET /api/v1/openapi.json` (OpenAPI 3.1).

**BAG never holds keys or funds here.** It returns an unsigned transaction. The user's own wallet signs and sends it,
and the bought assets arrive in that wallet.

Status: implemented and tested with a mocked engine. No live purchase has been made through it yet. It is off until
`BAG_PARTNER_API_ENABLED=true` is set.

## Calls

| Call | What it does |
|---|---|
| `GET /baskets?chain=&limit=&cursor=` | Public baskets, newest first. `limit` is 1 to 50, default 20. |
| `GET /baskets/:id` | One basket: assets, weights, version, accepted pay tokens. |
| `POST /baskets/:id/quote` | Estimate for display. Needs no wallet address. |
| `POST /baskets/:id/buy` | Unsigned purchase. |
| `POST /baskets/:id/sell` | Unsigned sale of the basket's assets. |

Amounts are integer strings in the token's smallest unit. The zero address means the chain's own coin (ETH).

## Buy, step by step

With the SDK client (0.4.0 candidate, not on npm yet):

```ts
import { createBagApi } from '@bagprotocol/sdk/api';

const api = createBagApi({ baseUrl: 'https://<bag-host>' });
const { baskets } = await api.listBaskets({ chain: 'base' });
const basket = baskets[0];
const payToken = basket.payTokens[0].address;

const quote = await api.quote(basket, { payToken, amountRaw: 50_000_000n });   // show this
const buy = await api.buy(basket, { account, payToken, amountRaw: 50_000_000n });

for (const a of buy.approvals) { /* approve(a.spender, a.amountRaw) on a.token, wait for it */ }
/* send buy.transaction from the user's wallet */
```

Without the SDK:

```bash
curl -X POST https://<bag-host>/api/v1/baskets/<id>/buy -H 'content-type: application/json' \
  -d '{"account":"0x…","payToken":"0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913","amountRaw":"50000000","version":3}'
```

1. Send `approvals` first, in order. Allowances that already exist are left out.
2. Send `transaction` exactly as given. Estimate gas in the wallet.
3. Ask for a new transaction after `expiresAt` (3 minutes).

`version` is required for a purchase. If the creator changed the basket after the user saw it, the answer is
`VERSION_CHANGED` and nothing is built.

## What is checked

The server refuses to return a transaction when:
- it targets another chain;
- it carries more of the chain's coin than the payment;
- it asks for an approval above the payment, or for another token;
- any asset has no on-chain minimum output.

The SDK client repeats these checks on the user's side, so a tampered answer is refused as well. Neither decodes the
calldata: simulate the transaction in the wallet before asking for a signature.

## Refusals

Every refusal is `{ "error": { "code", "message", "details"? } }`. Branch on `code`, not on `message`.

| Code | HTTP | Meaning |
|---|---|---|
| `INVALID_REQUEST` | 400 | Wrong body or query. `details.issues` names the fields. |
| `INVALID_API_KEY` | 401 | The key sent is unknown. |
| `NOT_FOUND` | 404 | No public basket with this id, or the API is off. |
| `VERSION_CHANGED` | 409 | Load the basket again and show it. |
| `BASKET_UNAVAILABLE` | 409 | One of its assets cannot be traded now. |
| `FEE_BEARING_SALE` | 409 | Sell it in the BAG app (`details.sellUrl`). |
| `BODY_TOO_LARGE` | 413 | The body is over 16 KB. |
| `UNSUPPORTED_TOKEN` | 422 | Not a pay token, or not an asset of this basket. |
| `AMOUNT_NOT_ACCEPTED` | 422 | For example below the basket's minimum. |
| `INSUFFICIENT_BALANCE` | 422 | The wallet does not hold the payment. |
| `PRICE_IMPACT_TOO_HIGH` | 422 | Show `details.priceImpactBps`. If the user accepts, send it back as `acceptedPriceImpactBps` (at most 1500). |
| `NOTHING_TO_TRADE` | 422 | The basket holds only the pay token. |
| `NO_ROUTE` | 422 | No route for this trade now. |
| `RATE_LIMITED` | 429 | Wait `Retry-After` seconds. |
| `INTERNAL` | 500 | Our fault. |
| `TEMPORARILY_UNAVAILABLE` | 503 | Try again shortly. |

## Limits

Per minute:

| | Without a key (per IP) | With a partner key |
|---|---|---|
| Lists and basket details | 60 | 600 |
| Quotes, buys and sells | 10 | 60 |

All quotes, buys and sells together: 120 per minute, so partners cannot use up the routing quota the BAG app needs.

A key goes in `X-API-Key`. It only raises limits: it gives no access to anyone's funds or data. Keep it on a server,
because anything shipped to a browser is public. BAG stores only its hash (`BAG_PARTNER_API_KEYS` in `.env.example`).

## Known limits of v1

- **Purchases made here are not in BAG's records.** They do not appear in the buyer's BAG portfolio or profit
  figures, and they do not count toward the creator's earnings.
- **A basket with a performance fee can be bought here but not sold here.** The fee is computed from BAG's record of
  what the holder paid. The API does not have it, and selling without the fee would skip the creator's share.
- Payment and payout are the chain's stablecoin or ETH.
- One chain per basket. No cross-chain purchase.

## For BAG developers

- Routes: `app/api/v1/`. Logic: `lib/partner-api/`. SDK client: `packages/bag-sdk/src/adapters/api.ts`.
- `lib/partner-api/engine.ts` is the only file that knows how trades are routed. It calls the app's own functions
  (`buildComposerPurchase`, `quoteWalletSweep`, `quoteExecutionPlan`), so a chain that moves to BAG's own composer moves
  here too. When that composer is merged, `engineKey` must use its `composerApiKey(chain)`; otherwise a deployment
  without `LIFI_API_KEY` answers `TEMPORARILY_UNAVAILABLE`.
- Purchase preparation is the app's (`prepareBagPurchaseContext`), so asset checks and basket rules cannot drift.
- A change that removes or renames a field needs `/api/v2`. Adding a field does not.

## Hosting cost

No new service, database table or subscription: it runs inside the existing app. It uses Netlify credits
([rates](https://docs.netlify.com/manage/billing/billing-for-credit-based-plans/how-credits-work/), read 2026-12-29:
2 credits per 10,000 requests, 10 per GB-hour of compute, 20 per GB of traffic).

Estimate, not a measurement (1 GB of memory, 0.5 s per list, 3 s per quote or purchase, 20 KB per answer):

| 10,000 calls | Credits |
|---|---|
| Lists and basket details | about 20 |
| Quotes, buys and sells | about 90 |

When a Netlify account runs out of credits, all its sites pause. Heavy use of this API could therefore take the BAG
site down on a plan without auto recharge. Check the plan and its credit balance before enabling the API.
Refused calls (429) still count as requests.
