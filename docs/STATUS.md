# Status

What is deployed, what was tried, and what each document is. Last updated 2026-12-29. When a document and this page
disagree, this page and the code win.

**BAG runs on test networks only.** The former main-network deployment, its addresses and its records were removed on
2026-12-29; they remain in git history (last commit before the change: `5050f72`). **No contract in this repository has
had an independent audit.**

## Networks

| Network | Name in code and database | Chain id |
|---|---|---|
| Robinhood Chain testnet | `robinhood` | 46630 |
| Base Sepolia | `base` | 84532 |
| Arbitrum Sepolia | `arbitrum` | 421614 |
| Stellar testnet | (separate app, `stellar/`) | |

The names are the ones `bag.json` and the database always used; only what they point at changed. Rows written before
2026-12-29 describe the main networks, so a testnet site needs a database of its own.
`lib/config/__tests__/testnets-only.test.ts` fails if a main network comes back.

## Deployed contracts

EVM addresses are in `lib/config/deployments.ts`, Stellar ones in `stellar/DEPLOYMENT.md`. A contract without an address
there is not deployed, and the feature that needs it stays off. `BagArrival` addresses are in `docs/BAG_ARRIVAL.md`.

## Creator fee

Paid by `RedeemSettlement` when a holder sells at a profit, on Robinhood Chain, Base and Arbitrum, in that chain's
stablecoin. Stellar has no creator fee. Version 3 of the contract, with a new `BagComposer`, was deployed and tried through
the app on 2026-12-29 with a 10% fee, a creator wallet and a second wallet as the holder:

| Network | Profit | Fee paid to the creator | Transaction |
|---|---|---|---|
| Robinhood Chain Testnet | 0.081101 USDG | 0.008110 | `0x3b93fe6a82273fd944070094ccb4297485d223b991711f516298418bef23f8fd` |
| Base Sepolia | 0.306150 USDC | 0.030615 | `0x453a9c9c929405ca2e3f2680f6a102fbb84a3e18f38043f89a16d736022efc69` |
| Arbitrum Sepolia | 4.459269 USDC | 0.445926 | `0xd86f12dc13a6c0ace98b18e7ed69bdef082d262dcd4bd5cca408c12cb19b3050` |

Version 3 settles only what the composer measured for that sale. Before the Base sale 0.1 USDC was sent to the contract on
purpose (`0x0901515da9b81f32df7245403950311fdcefb411e5ac93b3adbb5290eb369972`): the sale did not count it, and it is still
there. Automatic buying, combined steps and arrivals from another network keep the composer they were deployed with; they
pay no creator fee.

One signing key (`REDEEM_SETTLEMENT_ATTESTOR_PRIVATE_KEY`) serves all three; the signature names the chain.

## Decisions in force

- **Non-custodial ("A model").** Assets stay in the user's wallet; BAG never
  signs a user transaction, a deployment or a registry entry.
- **BAG Router stays disabled** (no `BAG_EXECUTION_ROUTER_ADDRESS_TESTNET`, no
  `BAG_ROUTER_PLAN_SIGNER_KEY`) until its plan-signer trust model is resolved.
  Its `planSigner` is a backend key that chooses each leg's calldata *and*
  the minimum outputs: a stolen signer could get a user to submit a plan that
  sends output elsewhere (`contracts/BagExecutionRouter.sol` NatSpec). BAG's own
  composer is the execution path.
- **No upgradeable or proxy registry.** `StrategyRegistry` has no owner, admin,
  fee or upgrade.
- **No alternative registration path** for forks made before migration 0052;
  their parent version is never inferred.
- **No unlimited approvals** until the spender is proven on-chain to be the
  user's own, immutable proxy.

## Documents

- **CURRENT**: describes the code on `main` as it is.
- **NOT IMPLEMENTED**: a design or decision; no code.

| Document | Label | Note |
|---|---|---|
| `README.md` | CURRENT | Entry point |
| `docs/STATUS.md` | CURRENT | This page |
| `docs/AUTOMATION.md` | CURRENT | Automatic buying and rebalancing: settings, limits, costs. Not audited |
| `docs/BAG_COMPOSER.md` | CURRENT | Own composer: route search, limits, addresses |
| `docs/BAG_ARRIVAL.md` | CURRENT | Buying a basket with money from another network. Offered in the purchase window. Test networks only |
| `docs/BRIDGE_ROUTER.md` | CURRENT | Comparing bridges and picking the cheapest way between the four test networks. Used by the Swap page and purchases |
| `docs/STEPS.md` | CURRENT | Chained steps: swap, basket, lending, vault and bridge, each using what the one before produced. Used by the Swap page and purchases |
| `docs/ACCOUNTING_V2_DESIGN.md` | CURRENT | A1–A4 implemented (0048–0051) |
| `docs/BAG_JSON_V1_DESIGN.md` | CURRENT | bag.json v1, `definitionHash` |
| `packages/bag-sdk/README.md` | CURRENT | Standalone `@bagprotocol/sdk`. npm has 0.3.0, which still knows the former main-network deployments; the version here does not and is not published |
| `docs/STRATEGY_API_SEMANTICS.md` | CURRENT | Strategy API, passport, execution receipts |
| `docs/STRATEGY_REGISTRY_DESIGN.md` | CURRENT | Contract + verifier + registration flow |
| `docs/MCP.md` | CURRENT | Read-only MCP server |
| `docs/PARTNER_API.md` | CURRENT | Partner API v1 for other wallets: buys and sells recorded in BAG, off by default, no live trade through it yet |
| `docs/USER_SIGNED_DEPLOYMENT.md` | CURRENT | How a Bag is deployed |
| `docs/PRICE_AND_DATA_LAYER.md` | CURRENT | Chains, RPC, assets, prices |
| `docs/ROBINHOOD_PRICE_AUTHORITY.md` | CURRENT | Live verification still open |
| `docs/PROTOCOL_ECONOMICS.md` | CURRENT | Invariants; see its A4 notes |
| `docs/FEE_ECONOMICS_DESIGN.md` | CURRENT | Performance fee design, F1–F7 locked; B0 merged |
| `docs/EXECUTION_CANDIDATE_DESIGN.md` | CURRENT | Candidate ranking (compiler path) |
| `lib/execution/README.md` | CURRENT | Provider compiler; disabled live (§1, §3) |
| `docs/CREATOR_REWARDS_SETTLEMENT.md` | CURRENT | Rewards ledger → `CreatorRewardsVault` |
| `docs/SECURITY_HARDENING_DEPLOY.md` | CURRENT | Operator steps for the hardening changes |
| `docs/VSCODE_LOCAL_SETUP.md` | CURRENT | Local setup (Turkish) |
| `docs/BAGVAULT_DESIGN.md` | NOT IMPLEMENTED | Design only; no `BagVault.sol` |
| `docs/BAG_SETTLER_DESIGN.md` | NOT IMPLEMENTED | Earlier proposal; its leg model is superseded by `BAG_SETTLEMENT_ARCHITECTURE.md` |
| `docs/BAG_SETTLEMENT_ARCHITECTURE.md` | G1 IN CODE, router NOT IMPLEMENTED | Message types, hashing, target split, adapter interface and `BasketSettled` schema in `contracts/settlement/` + `lib/domain/settlement/`, shared vectors tested in Solidity and TypeScript; no router or adapter, nothing deployed |
| `docs/ADAPTER_INTERFACE.md` | NOT IMPLEMENTED | Adapter contract and invariants; no contract |
| `docs/STRATEGY_COMPOSITIONS_DESIGN.md` | CURRENT | Contract + registration step merged (#74); needs migration 0060 |
| `docs/DECISIONS_PRODUCTION_BACKLOG.md` | NOT IMPLEMENTED | Decided, not built (ADR-1..3) |
