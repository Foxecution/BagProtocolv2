import type { SupabaseClient } from '@supabase/supabase-js';
import { erc20Abi, getAddress, isAddress, type Hex } from 'viem';
import { z } from 'zod';
import type { PurchaseIntent, PurchaseIntentFallback, PurchaseIntentStepRecord } from '@/types/purchase-intent';
import { MAX_ACCEPTABLE_PRICE_IMPACT_BPS } from '@/types/purchase-intent';
import type { RedeemIntent } from '@/types/redeem-intent';
import type { SessionPayload } from '@/lib/auth/session';
import { liFiExecutionAdapter } from '@/lib/blockchain/lifi-execution-adapter';
import { getChainPublicClient } from '@/lib/blockchain/rpc/clients';
import { BAG_CHAINS, isBagChain, type BagChain } from '@/lib/config/chains';
import { rawToDecimalString } from '@/lib/domain/basket-protocol/deposit/unroutable';
import { computeB0Fee } from '@/lib/domain/basket-protocol/redeem/performance-fee-b0';
import { getAssetsByIdentities, listAssets } from '@/lib/server/asset-repo';
import { getBagById, getCurrentBagVersion } from '@/lib/server/bag-repo';
import { redemptionPaysFee } from '@/lib/server/fee-redemption-lock';
import { feeRedemptionPath } from '@/lib/server/fee-redemption-path';
import { nativePaymentAssetFor, paymentAssetsFor } from '@/lib/server/payment-assets';
import { createPurchaseIntentForUser, prepareBagPurchaseContext, prepareExecution } from '@/lib/server/purchase-execution';
import { cancelOpenRedeemIntent, createRedeemIntentForUser, prepareRedeemExecution } from '@/lib/server/redeem-execution';
import { attestSettlement, quoteSettlement } from '@/lib/server/redeem-settlement-attestation';
import { effectiveFeeBps, loadBasket, payTokensFor } from './baskets';
import { address, amountRaw } from './fields';
import { purchaseError, redeemError, settlementError } from './refusals';
import { ApiError, type ApiApproval, type ApiBuy, type ApiQuote, type ApiSell, type ApiToken, type ApiTransaction } from './types';

// -----------------------------------------------------------------------------
// Quote, buy and sell for the partner API. A buy or a sale is the app's own
// purchase or redeem intent, opened for the signed-in wallet: allocation, asset
// rules, routing, fee settlement and accounting are the app's code, so an API
// trade is recorded like any other. Nothing is signed for the user or sent.
// -----------------------------------------------------------------------------

const version = z.number().int().min(1);
export const quoteBody = z.object({ payToken: address, amountRaw, version: version.optional() }).strict();
export const buyBody = z.object({ payToken: address, amountRaw, version, acceptedPriceImpactBps: z.number().int().min(0).max(MAX_ACCEPTABLE_PRICE_IMPACT_BPS).optional() }).strict();
export const sellBody = z.object({ receiveToken: address, fractionBps: z.number().int().min(1).max(10000) }).strict();

const ZERO = BigInt(0);
const sum = (values: string[]) => values.reduce((total, v) => total + BigInt(v), ZERO);
const sameAddress = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();

function pickToken(chain: BagChain, wanted: string): ApiToken {
  const token = payTokensFor(chain).find((t) => sameAddress(t.address, wanted));
  if (!token) throw new ApiError('UNSUPPORTED_TOKEN', 'This token is not accepted for this basket.', { accepted: payTokensFor(chain).map((t) => t.address) });
  return token;
}

/** The registry id the app's own purchase and sale take instead of an address. */
async function assetIdOf(admin: SupabaseClient, chain: BagChain, token: ApiToken): Promise<string> {
  const asset = token.native ? nativePaymentAssetFor(chain) : paymentAssetsFor(await listAssets(admin, { chain, status: 'VERIFIED' }), chain)[0];
  if (!asset) throw new ApiError('TEMPORARILY_UNAVAILABLE', `${token.symbol} is not available right now.`);
  return asset.id;
}

function assertVersion(wanted: number | undefined, now: number): void {
  if (wanted !== undefined && wanted !== now) {
    throw new ApiError('VERSION_CHANGED', 'The creator changed this basket. Load it again and show the user what it holds now.', { currentVersion: now });
  }
}

function adjustmentOf(fallback: PurchaseIntentFallback | null | undefined) {
  return fallback ? { rule: fallback.policy, unavailable: fallback.assets.map((a) => ({ address: a.address, symbol: a.symbol })) } : null;
}

const NOTHING_TO_BUY = () => new ApiError('NOTHING_TO_TRADE', 'This payment buys nothing: the basket holds only the token you pay with.');
const NO_ROUTE = () => new ApiError('NO_ROUTE', 'No single transaction can make this trade right now. Try another amount or try again later.');

/** Last check before a transaction leaves the server: right chain, and it can only spend what was asked. */
function checkedTransaction(tx: { to: string; data: string; value: string; chainId: number }, chain: BagChain, from: string, value: bigint, approvals: ApiApproval[], budget: Map<string, bigint>): ApiTransaction {
  const problems = [
    tx.chainId !== BAG_CHAINS[chain].chainId && 'chain',
    (!isAddress(tx.to, { strict: false }) || !/^0x([0-9a-fA-F]{2}){4,}$/.test(tx.data)) && 'shape',
    BigInt(tx.value || '0') !== value && 'value',
    approvals.some((a) => BigInt(a.amountRaw) > (budget.get(a.token.toLowerCase()) ?? BigInt(-1))) && 'approval',
  ].filter(Boolean);
  if (problems.length > 0) throw new Error(`Refused a built transaction on ${chain}: wrong ${problems.join(', ')}.`);
  return { chainId: tx.chainId, from, to: tx.to, data: tx.data, value: value.toString() };
}

export async function quoteBasket(admin: SupabaseClient, basketId: string, body: z.output<typeof quoteBody>): Promise<ApiQuote> {
  const { bag, version: current, chain } = await loadBasket(admin, basketId);
  assertVersion(body.version, current.version);
  const payToken = pickToken(chain, body.payToken);
  const prepared = await prepareBagPurchaseContext(admin, bag.id, await assetIdOf(admin, chain, payToken), rawToDecimalString(body.amountRaw, payToken.decimals));
  if (!prepared.ok) throw purchaseError(prepared.error);
  const { version: used, outcome, fallback } = prepared.value;
  // Read again by the preparation: the version it used is the one that counts.
  assertVersion(body.version, used.version);
  if (!outcome.executionPlan.steps.some((s) => s.action === 'SWAP')) throw NOTHING_TO_BUY();

  const decimals = new Map(used.recipe.assets.map((a) => [a.address.toLowerCase(), a.decimals]));
  const quoted = (await liFiExecutionAdapter.quoteExecutionPlan(outcome.executionPlan)).steps.filter(({ step }) => step.action === 'SWAP');
  const legs = quoted.map(({ step, quote }) => ({
    address: getAddress(step.route.outputAsset.address),
    symbol: step.targetSymbol,
    decimals: decimals.get(step.route.outputAsset.address.toLowerCase())!,
    spendRaw: step.route.inputAmountRaw,
    expectedOutRaw: quote?.outputAmountRaw ?? null,
    minOutRaw: quote?.minOutputRaw ?? null,
  }));
  return {
    basketId: bag.id,
    version: used.version,
    chain,
    chainId: BAG_CHAINS[chain].chainId,
    payToken,
    amountRaw: body.amountRaw,
    spendRaw: sum(legs.map((l) => l.spendRaw)).toString(),
    legs,
    adjustment: adjustmentOf(fallback),
    complete: legs.every((l) => l.expectedOutRaw !== null),
    quotedAt: new Date().toISOString(),
  };
}

const swapsOf = (intent: { steps: PurchaseIntentStepRecord[] }) => intent.steps.filter((s) => s.action === 'SWAP');

/** The minimum the chain enforces for a step. A trade whose worst case is unknown is never handed out. */
function enforcedMinimum(step: PurchaseIntentStepRecord): string {
  const min = step.providerEnforcedMinOutputRaw ?? step.minOutputRaw;
  if (!min || BigInt(min) <= ZERO) {
    console.error(`[partner-api] a built trade came back without a minimum for ${step.targetSymbol}; refused.`);
    throw NO_ROUTE();
  }
  return min;
}

/** The one transaction of a purchase and the allowances it needs; null when it was built as several. */
function purchaseTransaction(intent: PurchaseIntent) {
  if (intent.bagRouterTransaction) {
    const { inputToken, inputAmountRaw, ...tx } = intent.bagRouterTransaction;
    return { tx, approvals: [{ token: inputToken, spender: tx.to, amountRaw: inputAmountRaw }] };
  }
  return intent.composerTransaction ? { tx: intent.composerTransaction, approvals: intent.composerTransaction.approvals ?? [] } : null;
}

export async function buyBasket(admin: SupabaseClient, session: SessionPayload, basketId: string, body: z.output<typeof buyBody>): Promise<ApiBuy> {
  const { bag, version: current, chain } = await loadBasket(admin, basketId);
  assertVersion(body.version, current.version);
  const payToken = pickToken(chain, body.payToken);
  const account = getAddress(session.walletAddress);

  const client = getChainPublicClient(chain);
  let held: bigint;
  try {
    held = payToken.native
      ? await client.getBalance({ address: account })
      : await client.readContract({ address: payToken.address as Hex, abi: erc20Abi, functionName: 'balanceOf', args: [account] });
  } catch {
    throw new ApiError('TEMPORARILY_UNAVAILABLE', 'The network could not be read. Try again shortly.');
  }
  // The whole payment: a part that needs no swap stays in the wallet but counts as the basket's.
  if (held < BigInt(body.amountRaw)) throw new ApiError('INSUFFICIENT_BALANCE', `The wallet does not hold enough ${payToken.symbol}.`, { balanceRaw: held.toString() });

  const inputAssetId = await assetIdOf(admin, chain, payToken);
  const create = () =>
    createPurchaseIntentForUser({
      admin,
      session,
      bagId: bag.id,
      inputAssetId,
      amount: rawToDecimalString(body.amountRaw, payToken.decimals),
      ...(body.acceptedPriceImpactBps !== undefined ? { acceptedPriceImpactBps: body.acceptedPriceImpactBps } : {}),
    });
  let created = await create();
  // A sale the user left unsigned must not block a purchase.
  if (!created.ok && created.error.kind === 'REDEEM_IN_PROGRESS' && (await closeSale(admin, session, created.error.intentId))) created = await create();
  if (!created.ok) throw purchaseError(created.error);
  assertVersion(body.version, created.value.recipeVersion);
  if (swapsOf(created.value).length === 0) throw NOTHING_TO_BUY();
  // An unsigned purchase left behind by a refusal is closed by the next one.
  if (!purchaseTransaction(created.value)) throw NO_ROUTE();

  const prepared = await prepareExecution(admin, session, created.value.id);
  if (!prepared.ok) throw purchaseError(prepared.error);
  const intent = prepared.value;
  const built = purchaseTransaction(intent);
  if (!built || intent.status !== 'AWAITING_SIGNATURE') throw NO_ROUTE();

  const legs = swapsOf(intent).map((s) => ({
    address: getAddress(s.outputAsset.address),
    symbol: s.targetSymbol,
    decimals: s.outputDecimals!,
    spendRaw: s.inputAmountRaw,
    expectedOutRaw: s.outputAmountRaw,
    minOutRaw: enforcedMinimum(s),
  }));
  const spend = sum(legs.map((l) => l.spendRaw));
  if (spend > BigInt(body.amountRaw)) throw new Error('A built purchase spends more than was asked.');
  const approvals = built.approvals.map(({ token, spender, amountRaw: a }) => ({ token: getAddress(token), spender: getAddress(spender), amountRaw: a }));
  return {
    basketId: bag.id,
    version: intent.recipeVersion,
    chain,
    chainId: BAG_CHAINS[chain].chainId,
    payToken,
    amountRaw: body.amountRaw,
    spendRaw: spend.toString(),
    legs,
    adjustment: adjustmentOf(intent.fallback),
    account,
    approvals,
    transaction: checkedTransaction(built.tx, chain, account, payToken.native ? spend : ZERO, approvals, payToken.native ? new Map() : new Map([[payToken.address.toLowerCase(), spend]])),
    orderId: intent.id,
    expiresAt: intent.expiresAt,
  };
}

/** Closes a sale the user left unsigned. False when it cannot be closed yet (the chain is asked first). */
async function closeSale(admin: SupabaseClient, session: SessionPayload, intentId: string): Promise<boolean> {
  const closed = await cancelOpenRedeemIntent(admin, session, intentId);
  return closed.ok && closed.value.result !== 'REFUSED';
}

export async function sellBasket(admin: SupabaseClient, session: SessionPayload, basketId: string, body: z.output<typeof sellBody>): Promise<ApiSell> {
  // Not loadBasket: a holder can sell a basket that is no longer listed.
  const bag = z.string().uuid().safeParse(basketId).success ? await getBagById(admin, basketId) : null;
  const current = bag ? await getCurrentBagVersion(admin, bag.id) : null;
  if (!bag || !current || !isBagChain(bag.chain)) throw new ApiError('NOT_FOUND', 'Basket not found.');
  const chain = bag.chain;
  const receiveToken = pickToken(chain, body.receiveToken);
  const paysFee = redemptionPaysFee(bag, current, session.userId);
  if (paysFee && receiveToken.native) {
    throw new ApiError('UNSUPPORTED_TOKEN', 'A basket with a performance fee is sold into the stablecoin.', { accepted: payTokensFor(chain).filter((t) => !t.native).map((t) => t.address) });
  }
  if (paysFee && feeRedemptionPath() !== 'SETTLEMENT') throw new ApiError('TEMPORARILY_UNAVAILABLE', 'Baskets with a performance fee cannot be sold here right now.');

  const outputAssetId = await assetIdOf(admin, chain, receiveToken);
  const create = () => createRedeemIntentForUser({ admin, session, bagId: bag.id, fractionBps: body.fractionBps, outputAssetId });
  let created = await create();
  if (!created.ok && created.error.kind === 'REDEEM_IN_PROGRESS' && created.error.retryAfterSeconds === undefined && (await closeSale(admin, session, created.error.intentId))) {
    created = await create();
  }
  if (!created.ok) throw redeemError(created.error);
  const id = created.value.id;

  try {
    if (swapsOf(created.value).length === 0) throw new ApiError('NOTHING_TO_TRADE', 'The position already is the token you want to receive.');
    const sale = paysFee ? await settledSale(admin, session, created.value) : await freeSale(admin, session, created.value);

    const traded = created.value.steps.filter((s) => BigInt(s.inputAmountRaw) > ZERO);
    const assets = await getAssetsByIdentities(admin, traded.map((s) => s.inputAsset));
    const legs = traded.map((s) => {
      const asset = assets.find((a) => a.chain === s.inputAsset.chain && sameAddress(a.address, s.inputAsset.address));
      if (!asset) throw new Error(`${s.inputAsset.address} is sold but not in the registry.`);
      const kept = s.action === 'KEEP';
      return {
        address: getAddress(asset.address),
        symbol: asset.symbol,
        decimals: asset.decimals,
        amountRaw: s.inputAmountRaw,
        expectedOutRaw: kept ? s.inputAmountRaw : s.outputAmountRaw,
        minOutRaw: kept ? s.inputAmountRaw : enforcedMinimum(s),
      };
    });
    const gross = legs.some((l) => l.expectedOutRaw === null) ? null : sum(legs.map((l) => l.expectedOutRaw!));
    const fee = sale.plan && gross !== null
      ? computeB0Fee({
          grossMinimumProceedsRaw: gross,
          consumedBasisRaw: BigInt(sale.plan.consumedBasisRaw),
          lossCarryRaw: BigInt(sale.plan.lossCarryRaw),
          rateBps: sale.plan.feeRateBps,
          creatorIsRedeemer: false,
        }).feeRaw
      : ZERO;
    const account = getAddress(session.walletAddress);
    const approvals = sale.tx.approvals.map(({ token, spender, amountRaw: a }) => ({ token: getAddress(token), spender: getAddress(spender), amountRaw: a }));
    return {
      basketId: bag.id,
      chain,
      chainId: BAG_CHAINS[chain].chainId,
      account,
      fractionBps: body.fractionBps,
      receiveToken,
      legs,
      expectedOutRaw: gross === null ? null : (gross - fee).toString(),
      minOutRaw: sale.plan ? sale.plan.minUserProceedsRaw : sum(legs.map((l) => l.minOutRaw)).toString(),
      performanceFee: paysFee ? { rateBps: effectiveFeeBps(bag, current), expectedRaw: gross === null ? null : fee.toString() } : null,
      approvals,
      transaction: checkedTransaction(sale.tx, chain, account, ZERO, approvals, new Map(legs.map((l) => [l.address.toLowerCase(), BigInt(l.amountRaw)]))),
      orderId: id,
      expiresAt: sale.expiresAt,
    };
  } catch (err) {
    // Nothing was handed out, so the sale must not block the next one.
    await closeSale(admin, session, id).catch(() => false);
    throw err;
  }
}

async function freeSale(admin: SupabaseClient, session: SessionPayload, intent: RedeemIntent) {
  if (!intent.composerTransaction) throw NO_ROUTE();
  const prepared = await prepareRedeemExecution(admin, session, intent.id);
  if (!prepared.ok) throw redeemError(prepared.error);
  if (prepared.value.status !== 'AWAITING_SIGNATURE') throw new ApiError('ORDER_CLOSED', 'This sale is no longer open. Ask for a new one.');
  return { tx: intent.composerTransaction, plan: null, expiresAt: intent.expiresAt };
}

/** A sale that owes a performance fee: the settlement contract pays the creator inside the same transaction. */
async function settledSale(admin: SupabaseClient, session: SessionPayload, intent: RedeemIntent) {
  try {
    // Two phases on purpose: the second re-reads everything and refuses if anything moved since the first.
    const { plan } = await quoteSettlement(admin, session.userId, intent.id);
    const signed = await attestSettlement(admin, session.userId, intent.id);
    return { tx: signed.composerTransaction, plan, expiresAt: new Date(signed.deadline * 1000).toISOString() };
  } catch (err) {
    throw settlementError(err);
  }
}
