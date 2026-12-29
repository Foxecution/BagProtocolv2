---
description: Every error code of the partner API, and how many calls you can make.
---
# API errors and limits

Every refusal has the same shape. Branch on `code`, not on `message`.

```json
{ "error": { "code": "VERSION_CHANGED", "message": "…", "details": {} } }
```

| Code | HTTP | Meaning |
|---|---|---|
| `INVALID_REQUEST` | 400 | Wrong body or query. `details.issues` names the fields |
| `INVALID_API_KEY` | 401 | The key is unknown |
| `SIGN_IN_REQUIRED` | 401 | No valid token. Sign the wallet in |
| `SIGN_IN_FAILED` | 401 | Wrong signature, or the request expired |
| `NOT_FOUND` | 404 | No such basket or order, or the API is off |
| `VERSION_CHANGED` | 409 | Load the basket again and show it |
| `BASKET_UNAVAILABLE` | 409 | One of its assets cannot be traded now |
| `NO_POSITION` | 409 | BAG has no recorded holding for this wallet |
| `ORDER_IN_PROGRESS` | 409 | Another trade of this basket is still open |
| `ORDER_CLOSED` | 409 | Ask for a new order |
| `BODY_TOO_LARGE` | 413 | The body is over 16 KB |
| `UNSUPPORTED_TOKEN` | 422 | Not a payment token, or not a payout token for this sale |
| `AMOUNT_NOT_ACCEPTED` | 422 | For example below the basket's minimum |
| `INSUFFICIENT_BALANCE` | 422 | The wallet does not hold the payment |
| `PRICE_IMPACT_TOO_HIGH` | 422 | Show `details.priceImpactBps`. For a purchase, send it back as `acceptedPriceImpactBps` if the user accepts, at most 1500 |
| `NOTHING_TO_TRADE` | 422 | The basket holds only the payment token |
| `NO_ROUTE` | 422 | No route for this trade now |
| `TRANSACTION_MISMATCH` | 422 | The hash is not this order's transaction. The order stays open |
| `RATE_LIMITED` | 429 | Wait `Retry-After` seconds |
| `INTERNAL` | 500 | BAG's fault |
| `TEMPORARILY_UNAVAILABLE` | 503 | Try again shortly |

## Calls per minute

| | Without a key, per IP | With a partner key |
|---|---|---|
| Lists, basket details and orders | 60 | 600 |
| Quotes, buys and sells | 10 | 60 |
| Sign-in | 20 | 120 |

All quotes, buys and sells together are limited to 120 per minute.

A key goes in the `X-API-Key` header. It only raises the limits and gives no access to anyone's funds or data. Keep it on a server, because anything in a browser is public.

## Known limits

- Only trades reported to `/orders/:id` are in BAG's records.
- Only holdings recorded in BAG can be sold here.
- Payment and payout are the stablecoin or ETH. A basket with a creator fee pays out in the stablecoin only.
- No purchase from another network.
