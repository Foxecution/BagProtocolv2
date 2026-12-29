# BAG partner API v1

Lets another wallet or app offer BAG baskets to its own users: list baskets, show a quote, get the transaction the
user signs, and have the trade recorded in BAG. Base path: `/api/v1`. Machine-readable description:
`GET /api/v1/openapi.json` (OpenAPI 3.1).

**BAG never holds keys or funds here.** It returns an unsigned transaction. The user's own wallet signs and sends it,
and the bought assets arrive in that wallet.

Status: implemented. A buy and a sale of a basket with a performance fee run end to end in the tests on a real
database, with the chain and the routing provider replaced by doubles. No live trade has been made through it yet.
It is off until `BAG_PARTNER_API_ENABLED=true` is set.

## Calls

| Call | What it does |
|---|---|
| `GET /baskets?chain=&limit=&cursor=` | Public baskets, newest first. `limit` is 1 to 50, default 20. |
| `GET /baskets/:id` | One basket: assets, weights, version, accepted pay tokens. |
| `POST /baskets/:id/quote` | Estimate for display. Needs no wallet address. |
| `POST /auth/request`, `POST /auth/token` | Sign a wallet in. |
| `POST /baskets/:id/buy` | Unsigned purchase. Needs a signed-in wallet. |
| `POST /baskets/:id/sell` | Unsigned sale of part or all of what the wallet holds of the basket. Needs a signed-in wallet. |
| `POST /orders/:id` | Report the transaction the wallet sent. |
| `GET /orders/:id` | Where the order stands, checked on chain. |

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

const request = await api.requestSignIn(account);                              // once, lasts 24 hours
const session = await api.signIn(request, /* personal_sign of request.message by the user's wallet */);

const buy = await api.buy(basket, { session, payToken, amountRaw: 50_000_000n });

for (const a of buy.approvals) { /* approve(a.spender, a.amountRaw) on a.token, wait for it */ }
const txHash = /* send buy.transaction from the user's wallet */;
await api.reportTransaction(session, buy.orderId, txHash);
```

1. Send `approvals` first, in order. An allowance that is already large enough needs no new approval.
2. Send `transaction` exactly as given, before `expiresAt`. Estimate gas in the wallet.
3. **Report the hash as soon as the wallet returns it.** Without it BAG does not record the trade. If the user speeds
   the transaction up, report the new hash too.
4. Poll `GET /orders/:id` until the status is no longer `CONFIRMING`. `COMPLETED` means verified on chain and booked.

`version` is required for a purchase. If the creator changed the basket after the user saw it, the answer is
`VERSION_CHANGED` and nothing can be signed.

Use `/quote` to refresh a price. `/buy` and `/sell` open an order, and a new one closes the wallet's earlier unsigned
order for the same basket. Do not call them again while the user is signing.

## Sign-in

A trade is recorded under a wallet, so the wallet proves itself once:

1. `POST /auth/request` with `{ "account" }` answers a `message` and a `nonce`.
2. The wallet signs `message` with `personal_sign`. It costs no gas.
3. `POST /auth/token` with `{ "account", "nonce", "signature" }` answers a `token`, valid for 24 hours.
4. Send it as `Authorization: Bearer <token>` on `/buy`, `/sell` and `/orders`.

The token opens and reads this wallet's orders in this API. It cannot move funds and is not a session on the BAG site.
Keep it private. The signed text names BAG's domain, so a wallet that compares it with the page asking for the
signature may show a warning. Wallets that sign with a contract (ERC-1271) are not supported, as on the BAG site.

## Sell

```ts
const sell = await api.sell(basket, { session, receiveToken: basket.payTokens[0].address, fractionBps: 10000 }); // all of it
```

- BAG sells what it recorded for this wallet and basket, limited to what the wallet still holds. `legs` lists the
  amounts: show them before the user signs.
- `expectedOutRaw` and `minOutRaw` are what the user ends up with, after the performance fee.
- A basket with a performance fee pays its creator inside the same transaction, from the profit only.
  `performanceFee` shows the expected amount. Such a sale pays out in the stablecoin only.
- Its transaction is valid for about 2 minutes. If the user declines, sign the same transaction again, or wait:
  a different sale is refused with `ORDER_IN_PROGRESS` until it lapses (`details.retryAfterSeconds`).
- A basket that is no longer listed can still be sold.

## What is checked

The server refuses to return a transaction when:
- it targets another chain;
- it carries more of the chain's coin than the payment (a sale carries none);
- it asks for an approval above the payment or the amount sold, or for another token;
- any asset has no on-chain minimum output.

The SDK client repeats these checks on the user's side, so a tampered answer is refused as well. Neither decodes the
calldata: simulate the transaction in the wallet before asking for a signature.

A reported hash proves nothing by itself. BAG reads the chain and books a trade only when it is exactly the transaction
of that order, sent by that wallet, and succeeded. One transaction can be booked once.

## Refusals

Every refusal is `{ "error": { "code", "message", "details"? } }`. Branch on `code`, not on `message`.

| Code | HTTP | Meaning |
|---|---|---|
| `INVALID_REQUEST` | 400 | Wrong body or query. `details.issues` names the fields. |
| `INVALID_API_KEY` | 401 | The key sent is unknown. |
| `SIGN_IN_REQUIRED` | 401 | No valid token. Sign the wallet in. |
| `SIGN_IN_FAILED` | 401 | The signature is wrong, or the sign-in request expired. |
| `NOT_FOUND` | 404 | No such basket or order, or the API is off. |
| `VERSION_CHANGED` | 409 | Load the basket again and show it. |
| `BASKET_UNAVAILABLE` | 409 | One of its assets cannot be traded now. |
| `NO_POSITION` | 409 | BAG has no recorded holding of this basket for the wallet. |
| `ORDER_IN_PROGRESS` | 409 | Another trade of this basket by the wallet is still open. |
| `ORDER_CLOSED` | 409 | The order takes no transaction any more. Ask for a new one. |
| `BODY_TOO_LARGE` | 413 | The body is over 16 KB. |
| `UNSUPPORTED_TOKEN` | 422 | Not a pay token, or not a payout token for this sale. |
| `AMOUNT_NOT_ACCEPTED` | 422 | For example below the basket's minimum. |
| `INSUFFICIENT_BALANCE` | 422 | The wallet does not hold the payment. |
| `PRICE_IMPACT_TOO_HIGH` | 422 | Show `details.priceImpactBps`. If the user accepts, send it back as `acceptedPriceImpactBps` (at most 1500). A sale takes no such field: sell less or wait. |
| `NOTHING_TO_TRADE` | 422 | The basket or the position holds only the pay token. |
| `NO_ROUTE` | 422 | No route for this trade now. |
| `TRANSACTION_MISMATCH` | 422 | The reported hash is not this order's transaction. The order stays open. |
| `RATE_LIMITED` | 429 | Wait `Retry-After` seconds. |
| `INTERNAL` | 500 | Our fault. |
| `TEMPORARILY_UNAVAILABLE` | 503 | Try again shortly. |

## Limits

Per minute:

| | Without a key (per IP) | With a partner key |
|---|---|---|
| Lists, basket details and orders | 60 | 600 |
| Quotes, buys and sells | 10 | 60 |
| Sign-in calls | 20 | 120 |

All quotes, buys and sells together: 120 per minute, so partners cannot use up the routing quota the BAG app needs.

A key goes in `X-API-Key`. It only raises limits: it gives no access to anyone's funds or data. Keep it on a server,
because anything shipped to a browser is public. BAG stores only its hash (`BAG_PARTNER_API_KEYS` in `.env.example`).

## Known limits of v1

- Only trades reported to `/orders/:id` are in BAG's records. An unreported purchase is in the user's wallet, but it
  does not show in BAG, does not count for the creator, and cannot be sold here.
- Only holdings recorded in BAG can be sold here, whether bought in the BAG app or through this API.
- Payment and payout are the chain's stablecoin or ETH.
- One chain per basket. No cross-chain purchase.

## For BAG developers

- Routes: `app/api/v1/`. Logic: `lib/partner-api/`. SDK client: `packages/bag-sdk/src/adapters/api.ts`.
- A buy or a sale is the app's own purchase or redeem intent (`createPurchaseIntentForUser`,
  `createRedeemIntentForUser`, `quoteSettlement` + `attestSettlement`), opened for the signed-in wallet. Allocation,
  asset rules, routing, fee settlement, verification and accounting are the app's code, so a chain that moves to another
  engine moves here too.
- Only trades that are one transaction are handed out. When the app would fall back to one swap per asset, the API
  answers `NO_ROUTE`.
- End-to-end test on a real database: `lib/partner-api/__tests__/partner-api.integration.test.ts`.
- A change that removes or renames a field needs `/api/v2`. Adding a field does not.

## Hosting cost

No new service, database table or subscription: it runs inside the existing app. It uses Netlify credits
([rates](https://docs.netlify.com/manage/billing/billing-for-credit-based-plans/how-credits-work/), read 2026-12-29:
2 credits per 10,000 requests, 10 per GB-hour of compute, 20 per GB of traffic).

Estimate, not a measurement (1 GB of memory, 20 KB per answer; 0.5 s per list, 3 s per quote, 6 s per buy or sell,
1 s per order check):

| 10,000 calls | Credits |
|---|---|
| Lists and basket details | about 20 |
| Quotes | about 90 |
| Buys and sells | about 175 |
| Order checks (expect several per trade) | about 35 |

When a Netlify account runs out of credits, all its sites pause. Heavy use of this API could therefore take the BAG
site down on a plan without auto recharge. Check the plan and its credit balance before enabling the API.
Refused calls (429) still count as requests.
