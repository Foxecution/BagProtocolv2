import type { SupabaseClient } from '@supabase/supabase-js';
import { erc20Abi, getAddress, isAddress, zeroAddress, type Hex } from 'viem';
import { z } from 'zod';
import { PURCHASE_INTENT_TTL_MS, MAX_ACCEPTABLE_PRICE_IMPACT_BPS } from '@/types/purchase-intent';
import { getChainPublicClient } from '@/lib/blockchain/rpc/clients';
import { BAG_CHAINS, type BagChain } from '@/lib/config/chains';
import { rawToDecimalString } from '@/lib/domain/basket-protocol/deposit/unroutable';
import { listAssets } from '@/lib/server/asset-repo';
import { getBagVersions } from '@/lib/server/bag-repo';
import { nativePaymentAssetFor, paymentAssetsFor } from '@/lib/server/payment-assets';
import { bagSlippageBps, prepareBagPurchaseContext, type PreparedBagPurchaseContext, type PurchaseExecutionError } from '@/lib/server/purchase-execution';
import { MAX_SWEEP_TOKENS } from '@/lib/server/wallet-holdings';
import { effectiveFeeBps, loadBasket, payTokensFor } from './baskets';
import { buildBuy, buildSell, estimateBuy, type EngineTransaction } from './engine';
import { ApiError, type ApiBuy, type ApiQuote, type ApiSell, type ApiToken, type ApiTransaction } from './types';

// -----------------------------------------------------------------------------
// Quote, buy and sell for the partner API. The allocation, asset checks and
// rules are the app's own purchase preparation (purchase-execution.ts); nothing
// is written, signed or sent, and no key or session of a user is involved.
// -----------------------------------------------------------------------------

const address = z.string().refine((v) => isAddress(v, { strict: false }), 'must be a 0x address');
const account = address.refine((v) => v.toLowerCase() !== zeroAddress, 'must be a wallet address').transform((v) => getAddress(v.toLowerCase()));
const amountRaw = z.string().regex(/^[1-9]\d{0,59}$/, 'must be a positive integer string in the smallest unit');
const acceptedPriceImpactBps = z.number().int().min(0).max(MAX_ACCEPTABLE_PRICE_IMPACT_BPS).optional();
const version = z.number().int().min(1);

export const quoteBody = z.object({ payToken: address, amountRaw, version: version.optional() }).strict();
export const buyBody = z.object({ account, payToken: address, amountRaw, version, acceptedPriceImpactBps }).strict();
export const sellBody = z
  .object({ account, receiveToken: address, tokens: z.array(z.object({ address, amountRaw }).strict()).min(1).max(MAX_SWEEP_TOKENS), acceptedPriceImpactBps })
  .strict();

function pickToken(chain: BagChain, wanted: string): ApiToken {
  const token = payTokensFor(chain).find((t) => t.address.toLowerCase() === wanted.toLowerCase());
  if (!token) throw new ApiError('UNSUPPORTED_TOKEN', 'This token is not accepted for this basket.', { accepted: payTokensFor(chain).map((t) => t.address) });
  return token;
}

/** The app's typed refusals, in the API's words. */
export function purchaseError(error: PurchaseExecutionError): ApiError {
  switch (error.kind) {
    case 'BAG_NOT_FOUND':
      return new ApiError('NOT_FOUND', 'Basket not found.');
    case 'BAG_NOT_LIVE':
    case 'NO_PUBLISHED_RECIPE':
      return new ApiError('BASKET_UNAVAILABLE', 'This basket cannot be bought right now.');
    case 'REGISTRY_INVALID':
      return new ApiError('BASKET_UNAVAILABLE', 'An asset of this basket is not available for trading right now.', { reasons: error.details });
    case 'UNKNOWN_INPUT_ASSET':
      return new ApiError('UNSUPPORTED_TOKEN', 'This token is not accepted for this basket.');
    case 'PREVIEW_ERROR':
      return new ApiError('AMOUNT_NOT_ACCEPTED', error.message);
    case 'ASSETS_UNROUTABLE':
      return new ApiError('NO_ROUTE', `There is no route right now for: ${error.symbols.join(', ')}.`, { symbols: error.symbols });
    default:
      return new ApiError('TEMPORARILY_UNAVAILABLE', 'This basket cannot be traded right now. Try again shortly.');
  }
}

async function prepare(admin: SupabaseClient, basketId: string, body: { payToken: string; amountRaw: string; version?: number }) {
  const { bag, version: current, chain } = await loadBasket(admin, basketId);
  const assertVersion = (now: number) => {
    if (body.version !== undefined && body.version !== now) {
      throw new ApiError('VERSION_CHANGED', 'The creator changed this basket. Load it again and show the user what it holds now.', { currentVersion: now });
    }
  };
  assertVersion(current.version);
  const payToken = pickToken(chain, body.payToken);
  const inputAsset = payToken.native ? nativePaymentAssetFor(chain) : paymentAssetsFor(await listAssets(admin, { chain, status: 'VERIFIED' }), chain)[0];
  if (!inputAsset) throw new ApiError('TEMPORARILY_UNAVAILABLE', `${payToken.symbol} payments are not available right now.`);

  const prepared = await prepareBagPurchaseContext(admin, bag.id, inputAsset.id, rawToDecimalString(body.amountRaw, payToken.decimals));
  if (!prepared.ok) throw purchaseError(prepared.error);
  // Read again by the preparation: the version it used is the one that counts.
  assertVersion(prepared.value.version.version);
  const swaps = prepared.value.outcome.executionPlan.steps.filter((s) => s.action === 'SWAP');
  if (swaps.length === 0) throw new ApiError('NOTHING_TO_TRADE', 'This payment buys nothing: the basket holds only the token you pay with.');
  return { chain, payToken, prepared: prepared.value, swaps };
}

function base(basketId: string, amount: string, p: { chain: BagChain; payToken: ApiToken; prepared: PreparedBagPurchaseContext; swaps: { route: { inputAmountRaw: string } }[] }) {
  return {
    basketId,
    version: p.prepared.version.version,
    chain: p.chain,
    chainId: BAG_CHAINS[p.chain].chainId,
    payToken: p.payToken,
    amountRaw: amount,
    spendRaw: p.swaps.reduce((sum, s) => sum + BigInt(s.route.inputAmountRaw), BigInt(0)).toString(),
    adjustment: p.prepared.fallback
      ? { rule: p.prepared.fallback.policy, unavailable: p.prepared.fallback.assets.map((a) => ({ address: a.address, symbol: a.symbol })) }
      : null,
  };
}

function legOf(prepared: PreparedBagPurchaseContext, step: { targetSymbol: string; route: { inputAmountRaw: string; outputAsset: { address: string } } }) {
  const out = step.route.outputAsset.address;
  const asset = prepared.version.recipe.assets.find((a) => a.address.toLowerCase() === out.toLowerCase());
  if (!asset) throw new Error(`Execution plan targets ${out}, which is not in the recipe.`);
  return { address: asset.address, symbol: step.targetSymbol, decimals: asset.decimals, spendRaw: step.route.inputAmountRaw };
}

/** Last check before a transaction leaves the server: right chain, and it can only spend what was asked. */
function checkedTransaction(tx: EngineTransaction, chain: BagChain, from: string, valueRaw: string, approvals: { token: string; amountRaw: string }[], budget: Map<string, bigint>): ApiTransaction {
  const chainId = BAG_CHAINS[chain].chainId;
  const problems = [
    tx.chainId !== undefined && tx.chainId !== chainId && 'chain',
    (!isAddress(tx.to, { strict: false }) || !/^0x([0-9a-fA-F]{2}){4,}$/.test(tx.data)) && 'shape',
    BigInt(tx.value) !== BigInt(valueRaw) && 'value',
    approvals.some((a) => BigInt(a.amountRaw) > (budget.get(a.token.toLowerCase()) ?? BigInt(-1))) && 'approval',
  ].filter(Boolean);
  if (problems.length > 0) throw new Error(`Refused a built transaction on ${chain}: wrong ${problems.join(', ')}.`);
  return { chainId, from, to: tx.to, data: tx.data, value: BigInt(tx.value).toString() };
}

const expiry = () => new Date(Date.now() + PURCHASE_INTENT_TTL_MS).toISOString();

export async function quoteBasket(admin: SupabaseClient, basketId: string, body: z.output<typeof quoteBody>): Promise<ApiQuote> {
  const p = await prepare(admin, basketId, body);
  const estimated = await estimateBuy(p.prepared.outcome.executionPlan);
  const legs = estimated
    .filter(({ step }) => step.action === 'SWAP')
    .map(({ step, expectedOutRaw, minOutRaw }) => ({ ...legOf(p.prepared, step), expectedOutRaw, minOutRaw }));
  return { ...base(basketId, body.amountRaw, p), legs, complete: legs.every((l) => l.expectedOutRaw !== null), quotedAt: new Date().toISOString() };
}

export async function buyBasket(admin: SupabaseClient, basketId: string, body: z.output<typeof buyBody>): Promise<ApiBuy> {
  const p = await prepare(admin, basketId, body);
  const common = base(basketId, body.amountRaw, p);

  const client = getChainPublicClient(p.chain);
  let held: bigint;
  try {
    held = p.payToken.native
      ? await client.getBalance({ address: body.account })
      : await client.readContract({ address: p.payToken.address as Hex, abi: erc20Abi, functionName: 'balanceOf', args: [body.account] });
  } catch {
    throw new ApiError('TEMPORARILY_UNAVAILABLE', 'The network could not be read. Try again shortly.');
  }
  if (held < BigInt(common.spendRaw)) throw new ApiError('INSUFFICIENT_BALANCE', `The wallet does not hold enough ${p.payToken.symbol}.`, { balanceRaw: held.toString() });

  const built = await buildBuy({
    chain: p.chain,
    payTokenAddress: p.payToken.address,
    steps: p.swaps,
    account: body.account,
    slippageBps: bagSlippageBps(p.prepared.version),
    ...(body.acceptedPriceImpactBps !== undefined ? { acceptedPriceImpactBps: body.acceptedPriceImpactBps } : {}),
  });
  const budget = p.payToken.native ? new Map<string, bigint>() : new Map([[p.payToken.address.toLowerCase(), BigInt(common.spendRaw)]]);
  return {
    ...common,
    account: body.account,
    legs: p.swaps.map((s, i) => ({ ...legOf(p.prepared, s), ...built.amounts[i] })),
    approvals: built.approvals,
    transaction: checkedTransaction(built.transaction, p.chain, body.account, p.payToken.native ? common.spendRaw : '0', built.approvals, budget),
    priceImpactBps: built.priceImpactBps,
    expiresAt: expiry(),
  };
}

export async function sellBasket(admin: SupabaseClient, basketId: string, body: z.output<typeof sellBody>): Promise<ApiSell> {
  const { bag, version: current, chain } = await loadBasket(admin, basketId);
  // A fee is settled from BAG's own record of what the holder paid, which a sale built here does not have.
  // Selling without it would silently skip the creator's (and a fork parent's) share.
  const feeBps = effectiveFeeBps(bag, current);
  if (feeBps > 0) {
    throw new ApiError('FEE_BEARING_SALE', 'This basket pays its creator a share of the profit, so it is sold in the BAG app.', { performanceFeeBps: feeBps, sellUrl: `/dashboard/bag/${bag.id}` });
  }
  const receiveToken = pickToken(chain, body.receiveToken);

  // Holders of an earlier version may still own assets the current one dropped.
  const known = new Set((await getBagVersions(admin, bag.id)).flatMap((v) => v.recipe.assets.map((a) => a.address.toLowerCase())));
  const foreign = body.tokens.filter((t) => !known.has(t.address.toLowerCase())).map((t) => t.address);
  if (foreign.length > 0) throw new ApiError('UNSUPPORTED_TOKEN', 'Only assets of this basket can be sold here.', { tokens: foreign });

  const sold = await buildSell({
    admin,
    client: getChainPublicClient(chain),
    chain,
    account: body.account,
    tokens: body.tokens,
    receive: receiveToken.native ? 'NATIVE' : 'STABLE',
    ...(body.acceptedPriceImpactBps !== undefined ? { acceptedPriceImpactBps: body.acceptedPriceImpactBps } : {}),
  });
  const budget = new Map(body.tokens.map((t) => [t.address.toLowerCase(), BigInt(t.amountRaw)]));
  return {
    basketId,
    chain,
    chainId: BAG_CHAINS[chain].chainId,
    account: body.account,
    receiveToken,
    legs: sold.legs.map(({ address: a, symbol, decimals, amountRaw: amount, expectedOutRaw, minOutRaw }) => ({ address: a, symbol, decimals, amountRaw: amount, expectedOutRaw, minOutRaw })),
    skipped: sold.skipped.map((s) => ({ address: s.address, symbol: s.symbol })),
    expectedOutRaw: sold.expectedOutRaw,
    minOutRaw: sold.minOutRaw,
    approvals: sold.approvals,
    transaction: checkedTransaction(sold.transaction, chain, body.account, '0', sold.approvals, budget),
    priceImpactBps: sold.priceImpactBps,
    expiresAt: expiry(),
  };
}
