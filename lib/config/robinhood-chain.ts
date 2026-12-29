// -----------------------------------------------------------------------------
// Robinhood Chain TESTNET (46630): the only Robinhood network BAG uses.
//
// Chain id, RPC and explorer: docs.robinhood.com/chain/connecting. WETH and
// Permit2: docs.robinhood.com/chain/protocol-contracts. Robinhood and Uniswap
// publish no list of the test USDG or of Uniswap's contracts there; those were
// found on chain on 2026-12-29 (the v3 factory is the one behind the busiest
// WETH/USDG pool), so read them as "works today", not as an official list.
// -----------------------------------------------------------------------------

import { deployedAddress } from './deployments';

export const ROBINHOOD_CHAIN_ID = 46630;

/** The public, documented Robinhood Chain RPC. */
export const ROBINHOOD_PUBLIC_RPC_URL = 'https://rpc.testnet.chain.robinhood.com';
/**
 * The RPC every server-side Robinhood read uses (deploy/version verification,
 * TWAP pricing, quoter, router/vault clients): `ROBINHOOD_TESTNET_RPC_URL` (the name
 * .env.example and lib/blockchain/rpc/endpoints.ts use), or the legacy
 * `RPC_URL_ROBINHOOD_TESTNET`, when set; otherwise the public one. Server-only env var —
 * in a client bundle it is undefined, so the browser falls back to the public RPC.
 */
export const ROBINHOOD_TESTNET_RPC_URL =
  process.env.ROBINHOOD_TESTNET_RPC_URL || process.env.RPC_URL_ROBINHOOD_TESTNET || ROBINHOOD_PUBLIC_RPC_URL;
export const ROBINHOOD_EXPLORER_URL = 'https://explorer.testnet.chain.robinhood.com';

export const ROBINHOOD_NATIVE_CURRENCY = {
  symbol: 'ETH',
  decimals: 18,
} as const;

/**
 * The single settlement/reward token for the entire protocol. A test
 * "USDG" on the Robinhood Chain testnet, worth nothing.
 * Decimals: 6 (third-party-confirmed; NOT the 18 decimals other Paxos
 * tokens like USDP/PAXG use — do not assume decimals from the issuer
 * family, always check the specific token).
 */
export const ROBINHOOD_REWARD_TOKEN = {
  address: '0x7E955252E15c84f5768B83c41a71F9eba181802F',
  symbol: 'USDG',
  decimals: 6,
  name: 'Global Dollar',
} as const;

export const ROBINHOOD_WETH_ADDRESS = '0x7943e237c7F95DA44E0301572D358911207852Fa';

/** Canonical Permit2 — same address on every chain that has it deployed, confirmed present on Robinhood Chain by Robinhood's own protocol-contracts page. */
export const PERMIT2_ADDRESS = '0x000000000022D473030F116dDEE9F6B43aC78BA3';

/**
 * Uniswap v3 SwapRouter02. Null: it was not found on the Robinhood Chain testnet, so the older paths that call it
 * directly (RedeemFeeRouter, BagExecutionRouter) stay off. BagComposer talks to the pools itself and needs no router.
 */
export const UNISWAP_ROUTER_ADDRESS: `0x${string}` | null = null as `0x${string}` | null;

/** Uniswap v3 factory found on chain (see the file header). */
export const UNISWAP_V3_FACTORY_ADDRESS: `0x${string}` = '0xE8C912D1EAd9B8F47bB3a145e85bd2E570Cc37D5';

/** Uniswap v3 QuoterV2. Null: not found on the testnet (see UNISWAP_ROUTER_ADDRESS). */
export const UNISWAP_QUOTER_V2_ADDRESS: `0x${string}` | null = null as `0x${string}` | null;

/**
 * Deployed protocol contract addresses, read from env at call time (never
 * cached at module-load time — Next.js can load this module before env
 * vars are injected in some deployment setups, and re-reading is free).
 * `null` until `CREATOR_REWARDS_VAULT_ADDRESS_TESTNET`/`REDEEM_FEE_ROUTER_ADDRESS_TESTNET`
 * are set post-deployment (see scripts/deploy-creator-rewards.ts) — every
 * call site that needs one of these MUST handle `null` by failing closed,
 * never by falling back to a guessed/placeholder address.
 */
export const DEPLOYED_CONTRACTS = {
  get creatorRewardsVault(): `0x${string}` | null {
    return deployedAddress('creatorRewardsVault', 'robinhood', process.env.CREATOR_REWARDS_VAULT_ADDRESS_TESTNET);
  },
  get redeemFeeRouter(): `0x${string}` | null {
    return (process.env.REDEEM_FEE_ROUTER_ADDRESS_TESTNET as `0x${string}` | undefined) || null;
  },
  /** contracts/RedeemSettlement.sol — the settlement end of a fee-paying Composer redemption. Null until deployed. */
  get redeemSettlement(): `0x${string}` | null {
    return deployedAddress('redeemSettlement', 'robinhood', process.env.REDEEM_SETTLEMENT_ADDRESS_TESTNET);
  },
  /**
   * Phase 19.X-1/2 — `contracts/BagExecutionRouter.sol`'s deployed address.
   * `null` (never a guessed/placeholder address) until
   * `BAG_EXECUTION_ROUTER_ADDRESS_TESTNET` is set post-deployment. See
   * `lib/server/purchase-execution.ts`'s "no key, never attempted" rule:
   * `null` here means `BagRouterProvider` is simply never registered, the
   * same as an unset `LIFI_API_KEY` means Composer is never registered.
   */
  get bagExecutionRouter(): `0x${string}` | null {
    return (process.env.BAG_EXECUTION_ROUTER_ADDRESS_TESTNET as `0x${string}` | undefined) || null;
  },
} as const;

/**
 * The `BagExecutionRouter.planSigner` private key. Read at call time only
 * (same convention as every other env getter in this file) and NEVER
 * cached/exported as a top-level constant, so it never ends up captured in
 * a client bundle by accident. `null` (never a fallback/dev key) when
 * unset — see `lib/blockchain/bag-execution-router-signer.ts`'s
 * `MissingPlanSignerKeyError`.
 */
export function getBagRouterPlanSignerKey(): `0x${string}` | null {
  return (process.env.BAG_ROUTER_PLAN_SIGNER_KEY as `0x${string}` | undefined) || null;
}

/**
 * Converts a decimal quote-currency string (e.g. what
 * lib/server/creator-rewards-repo.ts already parses out of `activities.action`,
 * or what apply_redeem_execution()/apply_purchase_execution() compute as
 * v_fee_amount / v_royalty_amount) into raw USDG base units, as a bigint.
 *
 * Never do this with `Number(...)` — see the module doc in
 * lib/domain/basket-protocol/pricing/price-precision.ts for why float
 * arithmetic is banned for money in this codebase; this is the same rule
 * applied at the reward-settlement boundary.
 */
export function quoteDecimalToRewardTokenRaw(quoteAmount: string): bigint {
  const trimmed = quoteAmount.trim();
  const negative = trimmed.startsWith('-');
  const unsigned = negative ? trimmed.slice(1) : trimmed;
  const parts = unsigned.split('.');
  if (parts.length > 2) {
    throw new Error(`quoteDecimalToRewardTokenRaw: not a valid decimal amount: ${JSON.stringify(quoteAmount)}`);
  }
  const [wholePart, fracPartRaw = ''] = parts;
  if (!/^\d+$/.test(wholePart) || (fracPartRaw !== '' && !/^\d+$/.test(fracPartRaw))) {
    throw new Error(`quoteDecimalToRewardTokenRaw: not a valid decimal amount: ${JSON.stringify(quoteAmount)}`);
  }
  const decimals = ROBINHOOD_REWARD_TOKEN.decimals;
  // Truncate (never round up) any fractional precision beyond the token's
  // decimals — rounding policy explicitly required by the spec (section 14):
  // floor, so the vault is never asked to pay out more raw units than the
  // quote amount actually justifies.
  const fracPart = fracPartRaw.slice(0, decimals).padEnd(decimals, '0');
  const raw = BigInt(wholePart + fracPart || '0');
  return negative ? -raw : raw;
}

/**
 * Fails closed if the connected chain is not the Robinhood Chain testnet.
 * Call this immediately before any production settlement transaction
 * (settlement worker, deploy scripts) — section 49's "production guards":
 * never send a real settlement/deployment transaction to the wrong chain.
 */
export function assertRobinhoodChainTestnet(chainId: number): void {
  if (chainId !== ROBINHOOD_CHAIN_ID) {
    throw new Error(
      `Refusing to proceed: expected Robinhood Chain Testnet (chainId ${ROBINHOOD_CHAIN_ID}), got ${chainId}.`
    );
  }
}

/** Inverse of quoteDecimalToRewardTokenRaw, for display only — never for further arithmetic. */
export function rewardTokenRawToQuoteDecimal(raw: bigint): string {
  const decimals = ROBINHOOD_REWARD_TOKEN.decimals;
  const negative = raw < BigInt(0);
  const abs = negative ? -raw : raw;
  const s = abs.toString().padStart(decimals + 1, '0');
  const whole = s.slice(0, s.length - decimals);
  const frac = s.slice(s.length - decimals);
  const trimmedFrac = frac.replace(/0+$/, '');
  const result = trimmedFrac ? `${whole}.${trimmedFrac}` : whole;
  return negative ? `-${result}` : result;
}
