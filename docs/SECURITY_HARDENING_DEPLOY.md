# Deploying the security-hardening changes

What has to happen outside the code for the hardening changes on this branch
to take effect.

## 0. Set APP_ORIGIN

Set `APP_ORIGIN` to the site's public origin (e.g. `https://bagprotocol.xyz`)
on the web host. The wallet sign-in message names this domain; without it the
domain comes from the request.

## 1. Rotate every secret that ever left the server

Any value that was in a `.env`/`.env.local` file shared outside the team
(zip, chat, screenshot) must be treated as public and replaced — not just
removed:

| Secret | Where to rotate |
| --- | --- |
| `SUPABASE_SERVICE_ROLE_KEY_TESTNET` | Supabase → Project settings → API → roll the service role / secret key |
| `SESSION_SECRET` | New random value, **at least 32 characters** (`openssl rand -base64 48`). Rotating it signs everyone out, and gives the Stellar delivery account a new address unless `STELLAR_DELIVERY_SECRET` is set. |
| `STELLAR_DELIVERY_SECRET` (optional) | New random value. The account it makes holds only lumens for network fees; a new one is opened by itself. |
| `REDEEM_SETTLEMENT_ATTESTOR_PRIVATE_KEY` (the **active** sale-settlement attestor) | New plain EOA holding nothing. The RedeemSettlement owner calls `setAttestor(new)` on the configured contract (`REDEEM_SETTLEMENT_ADDRESS_TESTNET`), then the new key is set on the web host and the site redeployed. Until `setAttestor` lands, sales with the new key are refused on chain; with the old key still configured after it lands, likewise. |
| `DEPLOYER_PRIVATE_KEY`, `CREATOR_REWARDS_DEPLOYER_PRIVATE_KEY`, `CREATOR_REWARDS_SETTLEMENT_PRIVATE_KEY`, `BAG_ROUTER_PLAN_SIGNER_KEY`, `REDEEM_FEE_ATTESTOR_PRIVATE_KEY` (legacy `RedeemFeeRouter`, not the active sale path) | New wallets. Move any funds off the old ones, then point the contracts at the new addresses (`setPlanSigner`, `setFeeAttestor`, `setSettler`). |
| `LIFI_API_KEY`, `ALCHEMY_API_KEY`, `COINGECKO_API_KEY` | Provider dashboards |
| `CRON_SECRET` | New random value |

`scripts/check-no-secrets.sh` runs in CI and fails on any tracked `.env`
file (other than `.env.example`) or private-key literal.

## 2. Database

Run `supabase/migrations/0040_security_hardening.sql` in the Supabase SQL
editor (it is also included in `supabase/schema.sql` for fresh projects).
It adds tx-hash single-use claims, the new nonce table shape, the
settlement-batch filter, and turns RLS on for the remaining tables.

## 3. Contracts

`BagExecutionRouter` and `RedeemFeeRouter` changed on-chain behaviour
(leftover refunds, mandatory output floors, swap-calldata binding). The
fee-attestation EIP-712 domain version is now `'3'`, so the backend signer
only works with a newly deployed `RedeemFeeRouter`. Redeploy both, then
update the deployed addresses, re-run the allowlist sync
(`npm run sync:router-token-allowlist`) and register the new
`RedeemFeeRouter` as a settler on `CreatorRewardsVault`.

### RedeemSettlement v3

- **Amount.** A sale settles exactly what it brought in. `BagComposer.sellAndSettle` measures it and passes it on. Before
  v3 the contract settled its whole balance, so money sent to it beforehand counted as sale proceeds: a creator could
  inflate a sale's recorded result and get the money back in the same sale. Money sent there now stays there for good.
  It is not refused, because then one unit from a stranger would block every sale.
- **Owner.** `setOwner` only names the next owner, who has to call `acceptOwner`. `setAttestor` stays one step, so a leaked
  signing key can be replaced at once.
- **Before real money:** make a multisig the owner (`REDEEM_SETTLEMENT_OWNER_IS_CONTRACT=yes` in the deploy script). The
  script already refuses to use one address for two of deployer, owner and attestor.
- The composer and the settlement contract go together: a v3 settlement needs the composer deployed with it. DCA, steps
  and arrivals keep the composer they were built with; its swaps are the same.
- **One path.** A fee is only settled here. The older `RedeemFeeRouter` has no deployed address on any test network, and
  `lib/server/fee-redemption-path.ts` never picks it while `RedeemSettlement` is configured.

### Privileged keys

`REDEEM_SETTLEMENT_ATTESTOR_PRIVATE_KEY` signs every live sale's settlement terms: who is paid (user, creator,
root creator), the executor (BAG's own composer), the fee inputs and the user's minimum proceeds; keep it in an isolated signer, never on a wallet that holds funds, and rotate it with `setAttestor` as
above if it may have been exposed.

`BAG_ROUTER_PLAN_SIGNER_KEY` and `REDEEM_FEE_ATTESTOR_PRIVATE_KEY` are not
just "attestation" keys. The plan signer chooses every swap leg's calldata,
and an allowlisted DEX's calldata can name the swap recipient. A stolen
signer can therefore author plans that route a user's swap output elsewhere,
limited only by the router's own output checks. Treat both as hot
execution-authorization keys:

- keep them in an isolated signer or HSM, not in a shared `.env`;
- know the rotation steps (`setPlanSigner`, `setFeeAttestor`) before you
  need them;
- alert on unexpected `ExecutionCompleted` / `Redeemed` volume;
- make the contracts' `owner` a multisig.

## 4. Scheduled jobs

They run in Supabase, not on the web host: see [HOSTING.md](HOSTING.md).
