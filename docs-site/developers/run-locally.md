---
description: Run the full app on your computer with free services.
---
# Run it yourself

You need Node.js 24 or newer and a free [Supabase](https://supabase.com) project for the database.

## The full app

```bash
git clone https://github.com/Foxecution/BagProtocolv2.git
cd BagProtocolv2
npm install
cp .env.example .env.local
```

1. **Create a new Supabase project.** In its SQL editor, run `supabase/schema.sql`.
2. **Fill in `.env.local`:**

   | Name | Value |
   |---|---|
   | `SUPABASE_URL_TESTNET` | From the project's API settings |
   | `SUPABASE_SERVICE_ROLE_KEY_TESTNET` | From the same page. Keep it secret |
   | `SESSION_SECRET` | A long random text: `openssl rand -base64 48` |

3. **Add the test assets and start:**

   ```bash
   npx tsx scripts/seed-input-assets.ts
   npm run dev
   ```

4. Open `http://localhost:3000`.

The contract addresses are already in the code. Your database starts empty, so publish a first basket under **Create**. Baskets on Stellar are read from the network and appear right away.

::: warning
Never put a private key that holds real money in this project.
:::

### Switched off until you set them up

| Feature | Needs |
|---|---|
| Selling a basket that has a creator fee | The signing key that the settlement contract accepts |
| Automatic plans | A bot key, a database address and a scheduled job. [Details](https://github.com/Foxecution/BagProtocolv2/blob/main/docs/AUTOMATION.md#settings) |
| Vault for waiting money | `NEXT_PUBLIC_IDLE_YIELD=true` |
| Partner API | `BAG_PARTNER_API_ENABLED=true` |

To put it online on free plans, see [Hosting](https://github.com/Foxecution/BagProtocolv2/blob/main/docs/HOSTING.md).

## Only the Stellar app

It needs no database and no settings.

```bash
cd stellar
npm ci
npm run dev
```

## Tests

```bash
npm test                  # unit tests
npm run test:contracts    # EVM contracts
cd stellar && stellar contract build && cargo test    # Stellar contracts
```
