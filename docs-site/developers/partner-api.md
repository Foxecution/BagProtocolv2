---
description: Let another wallet or app offer BAG baskets to its own users.
---
# Partner API

The API lets a wallet or an app offer baskets to its own users: list them, show a quote, get the transaction to sign, and have the trade recorded in BAG.

::: warning State
Built and tested on a real database with a simulated network. No live trade has been made through it yet. It is off until the site's owner sets `BAG_PARTNER_API_ENABLED=true`.
:::

Base path: `https://<bag-host>/api/v1`. Machine-readable description: `GET /api/v1/openapi.json`.

## Calls

| Call | What it does |
|---|---|
| `GET /baskets` | Public baskets, newest first. Takes `chain`, `limit` (1 to 50) and `cursor` |
| `GET /baskets/:id` | One basket: assets, weights, version, accepted payment tokens |
| `POST /baskets/:id/quote` | An estimate to show. Needs no wallet |
| `POST /auth/request`, `POST /auth/token` | Sign a wallet in |
| `POST /baskets/:id/buy` | The unsigned purchase |
| `POST /baskets/:id/sell` | The unsigned sale of part or all of it |
| `POST /orders/:id` | Report the transaction the wallet sent |
| `GET /orders/:id` | Where the order stands |

## Buy a basket

With the client from SDK 0.4.0, which is not on npm yet:

```ts
import { createBagApi } from '@bagprotocol/sdk/api';

const api = createBagApi({ baseUrl: 'https://<bag-host>' });
const { baskets } = await api.listBaskets({ chain: 'base' });
const basket = baskets[0];
const payToken = basket.payTokens[0].address;

const quote = await api.quote(basket, { payToken, amountRaw: 50_000_000n }); // show this

const request = await api.requestSignIn(account); // once, lasts 24 hours
const session = await api.signIn(request, signature); // personal_sign of request.message

const buy = await api.buy(basket, { session, payToken, amountRaw: 50_000_000n });
// send buy.approvals in order, then buy.transaction, from the user's wallet
await api.reportTransaction(session, buy.orderId, txHash);
```

1. Send the approvals first, then the transaction exactly as given, before `expiresAt`.
2. **Report the hash as soon as the wallet returns it.** Without it BAG does not record the trade.
3. Ask `GET /orders/:id` until the status is no longer `CONFIRMING`. `COMPLETED` means it was checked on the network and recorded.

Use `/quote` to refresh a price. `/buy` and `/sell` open an order, and a new one closes the wallet's earlier unsigned order for that basket.

## Sign-in

The user signs a message with `personal_sign`, which costs nothing. The token you get back lasts 24 hours and goes in `Authorization: Bearer <token>`. It can open and read this wallet's orders. It cannot move funds. A contract wallet can sign in too, once it is deployed: on every BAG network where the address has code, the wallet itself must accept the signature (ERC-1271).

## What is checked

- The server refuses to return a transaction for another network, one that spends more than the payment, one that asks for a larger approval, or one where an asset has no minimum.
- The SDK client repeats these checks on the user's side. Neither reads the full call data, so simulate the transaction in the wallet before asking for a signature.
- A reported hash proves nothing by itself. BAG reads the network and records the trade only if it is exactly that order's transaction.

[Errors and limits](/developers/api-errors)
