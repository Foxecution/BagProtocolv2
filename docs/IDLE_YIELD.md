# Yield on idle money (optional)

Money that waits for its next recurring buy can sit in a lending vault and earn interest until it
is used. It relies on an outside protocol (Morpho), so it is off by default and nothing else in
BAG depends on it.

Status: local tests pass, and so does the fork test against both real vaults (below). Not audited,
not deployed on any network, no real funds used.

## How it works

1. The user deposits USDC/USDG straight into an ERC-4626 vault. The vault shares are in the
   user's own wallet. No BAG contract is involved.
2. To fund recurring buys from the vault, the user signs a `YieldAuthorization` and approves the
   vault shares to `BagYieldTopUp`.
3. When a DCA run is due and the wallet is short, the keeper's optional `beforeRun` hook calls
   `BagYieldTopUp.topUp`. It withdraws exactly the missing amount, to the owner's wallet.
4. The DCA executor pulls the money from the wallet as always. It knows nothing about yield.

If the vault cannot pay, the top-up reverts and that run is missed like any underfunded run. It is
not made up later.

## What each party can do

| Party | Can | Cannot |
| --- | --- | --- |
| Keeper | Move the owner's money from the vault to the owner's wallet early, within the signed limits. That costs the owner interest. | Send it anywhere else, exceed the signed totals or dates, or sell shares below the signed price floor |
| `BagYieldTopUp` | One call: `vault.withdraw(missing, owner, owner)` | Hold tokens or shares, take a fee, be paused, upgraded or administered |
| The vault and its curator | Lose money through bad loans, or run short of free money for a while | Be controlled or repaired by BAG |

Signed limits: vault, token, keeper, highest wallet balance after a top-up (one run), lifetime
total (the plan's budget), lowest share price (1% below the price at signing), start, end.
Revoke with `revoke`, with a signed `revokeBySig`, or by setting the share allowance to zero.

The share price floor stops only automatic withdrawals. The owner can always withdraw directly.

## Vaults

`lib/config/yield-vaults.ts`. Figures are from the linked pages, read on 2026-12-29 (the Robinhood
fee and the Base rate may be older), and change daily.

| Chain | Vault | Size | Free to withdraw | Rate | Lent against |
| --- | --- | --- | --- | --- | --- |
| Base | [Steakhouse Prime USDC](https://app.morpho.org/base/vault/0xbeef0e0834849aCC03f0089F01f4F1Eeb06873C9/steakhouse-prime-usdc) | $308M | $110M | 4.4% (7-day) | cbBTC, cbETH, WETH, wstETH |
| Robinhood Chain | [Steakhouse USDG](https://app.morpho.org/robinhood-chain/vault/0xBeEff033F34C046626B8D0A041844C5d1A5409dd/steakhouse-usdg) | [$630M](https://aspern.org/vault/robinhood-steakhouse-usdg-beeff0) | $57M | 3.7% | mostly USDe (60%) and syrupUSDG (23%) |

The Robinhood vault is the riskier of the two: its collateral is other yield-bearing dollars, and
only about 9% could be withdrawn at once. The interface says so next to the deposit button. Web
searches turned up no Aave market on Robinhood Chain; Aave on Base would also work through its
ERC-4626 wrapper.

Morpho V2 vaults return 0 from `maxWithdraw` and `maxRedeem` by design. Do not use them.

### Fork run, 2026-12-29

On local copies of both chains, against the real vault contracts: deposit 1,000, wait 7 days, top up
100 through `BagYieldTopUp`, withdraw the rest.

| Chain | 1,000 became | Top-up gas used |
| --- | --- | --- |
| Base | 1,000.874 USDC | 398,445 |
| Robinhood Chain | 1,000.712 USDG | 519,307 |

At the gas prices read that day (0.006 and 0.02 gwei) and ETH at an assumed $3,000, one top-up costs
about $0.01 on Base (plus Base's small L1 data fee, not measured) and $0.03 on Robinhood Chain. The
keeper's operator pays it.

## Is it worth it?

`estimateIdleYield` compares interest with gas and says yes only above twice the cost. Example:
$100 a week for 12 weeks at 4% earns about $5 in total. At $5 a week it earns about $0.25.

## Running it

- Vault panel on the Portfolio page: `NEXT_PUBLIC_IDLE_YIELD=true`.
- Funding automatic purchases: also set `YIELD_TOP_UP_ADDRESS_<CHAIN>`, `YIELD_TOP_UP_CODE_HASH_<CHAIN>`,
  `YIELD_CALLER_ADDRESS` and `YIELD_CALLER_PRIVATE_KEY`, on top of the automation settings. An active buying
  plan then shows "Fund purchases from the vault". The scheduled pass (`/api/cron/run-automation`) does the
  top-up just before a due purchase. The signed limits are in the automation database, schema `idle_yield`.
- `YIELD_CALLER_ADDRESS` is a gas-only account. It must not be the automation keeper, whose nonces are
  allocated in the keeper's database. BAG pays its gas.
- "Stop using the vault" makes BAG forget the signed limits. The share approval stays until the owner
  revokes it; it only allows withdrawals to the owner's own wallet.
- On a local fork, `scripts/dca-keeper-worker.ts` does the same with `DCA_YIELD_TOP_UP`,
  `DCA_YIELD_PRIVATE_KEY` and `add-yield <file.json>`.

## Checks

```
npx hardhat test contracts/test/BagYieldTopUp.test.ts contracts/test/BagYieldDca.test.ts
TEST_DATABASE_URL=… npx vitest run --config vitest.integration.config.ts lib/yield   # the app's scheduled pass
npx tsx scripts/check-yield-vaults.ts                      # vault list against the chains, read-only
BASE_FORK_RPC_URL=… ROBINHOOD_MAINNET_RPC_URL=… npx hardhat test contracts/test/fork/IdleYieldVaults.fork.test.ts
```

Behind an HTTPS proxy, set `NODE_USE_ENV_PROXY=1` for the second one. Run the last two before turning the panel on or changing the list.

## Test networks

`contracts/testnet/TestnetYieldVault.sol` stands in for a lending vault: it lends nothing, pays out test
money added with `fund`, and cannot be deployed on a main network. This deploys it with `BagYieldTopUp`:

```
npx hardhat compile
npx tsx scripts/deploy-yield-testnet.ts base-sepolia <test USDC> --deploy --fund 5 30
```

## Removing it

Delete `contracts/yield`, `contracts/testnet/TestnetYieldVault.sol`, `scripts/deploy-yield-testnet.ts`, `contracts/mocks/YieldVaultMock.sol`, `lib/yield`, `components/yield`,
`lib/config/yield-vaults.ts`, their tests and `scripts/check-yield-vaults.ts`; then the
`IdleYieldPanel` line in the Portfolio page, the `PlanYield` line in `components/bags/AutomationPanel.tsx`,
the `automation/[planId]/yield` route, `beforeRun` in `app/api/cron/run-automation/route.ts`, the `yield` lines in
`scripts/dca-keeper-worker.ts` and `baseFork` in `hardhat.config.ts`. The portfolio overview also reads the vault
list (`lib/server/portfolio/yield-source.ts`). Users' money is unaffected: they withdraw at the vault.
