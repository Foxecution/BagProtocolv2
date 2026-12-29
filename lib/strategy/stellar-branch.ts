import { Address, xdr } from '@stellar/stellar-sdk';
import { BagError, type Signer } from '@bagprotocol/stellar';
import { STELLAR_NATIVE } from '@/lib/config/stellar';
import { bagClient, strategyClient } from '@/lib/stellar/client';
import { CHAINS } from '@/packages/stellar-bridge/src/index';

// The Stellar side of a strategy that spans networks. Loads the Stellar SDK: import it on demand only.

const USDC = CHAINS.testnet.stellar.usdc;
const XLM = STELLAR_NATIVE.address;
const TOTAL_BPS = 10_000;

/** Signs and sends one contract call that a bridge prepared. The wallet is asked for nothing beyond that call itself. */
export async function sendOperation(operationXdr: string, signer: Signer): Promise<string> {
  const { body } = xdr.Operation.fromXDR(operationXdr, 'base64');
  const host = body.type === 'invokeHostFunction' ? body.invokeHostFunctionOp.hostFunction : null;
  if (host?.type !== 'hostFunctionTypeInvokeContract') throw new BagError('UNSAFE_AUTHORIZATION', 'Refusing to sign: this is not a contract call.');
  const contract = Address.fromScAddress(host.invokeContract.contractAddress).toString();
  const method = host.invokeContract.functionName.toString();
  const { hash } = await bagClient.invoke(signer, contract, method, [...host.invokeContract.args], (roots) => {
    for (const root of roots) {
      const call = root.args as { source?: string; function?: string };
      if (roots.length !== 1 || root.invocations.length !== 0 || call.source !== contract || call.function !== method) {
        throw new BagError('UNSAFE_AUTHORIZATION', `Refusing to sign: ${method} asks for more than it needs.`);
      }
    }
  });
  return hash;
}

/** A swap that would lose more than the user agreed to. */
export class StellarSwapCostError extends Error {
  constructor(public readonly costBps: number) {
    super(`Swapping this on Stellar would now lose about ${(costBps / 100).toFixed(1)}% of it, because the test pools are small.`);
  }
}

const ANY = { slippageBps: 200, maxPriceImpactBps: TOTAL_BPS };

/** Between USDC and XLM, through whichever pools pay best. */
export async function swapOnStellar(to: 'xlm' | 'stable', amount: bigint, maxCostBps: number, signer: Signer): Promise<{ hash: string; received: bigint }> {
  const [tokenIn, tokenOut] = to === 'xlm' ? [USDC, XLM] : [XLM, USDC];
  const leg = await bagClient.quoteSwap({ tokenIn, tokenOut, amountIn: amount }, ANY);
  if (leg.priceImpactBps > maxCostBps) throw new StellarSwapCostError(leg.priceImpactBps);
  const { hash, value } = await bagClient.compose([leg], signer);
  return { hash, received: value[0] };
}

/** What swapping USDC for XLM loses, for the preview. Null when no pool takes it. */
export const swapCost = (usdc: bigint): Promise<number | null> => bagClient.quoteSwap({ tokenIn: USDC, tokenOut: XLM, amountIn: usdc }, ANY).then((l) => l.priceImpactBps, () => null);

/** What this wallet holds in a strategy, one number per arm: the first asset of a bag, or the lending shares. */
async function held(strategyId: number, user: string): Promise<bigint[] | null> {
  const args = [new Address(user).toScVal(), xdr.ScVal.scvU32(strategyId)];
  const raw = await bagClient.read<{ holdings: bigint[][] } | null | undefined>(strategyClient.address, 'position', ...args);
  return raw ? raw.holdings.map((h) => h[0] ?? 0n) : null;
}

/** A strategy has one position per wallet, however often it was opened, so this returns what this opening added to it. */
export async function openOnStellar(strategyId: number, amount: bigint, maxCostBps: number, signer: Signer): Promise<{ hash: string; units: bigint[] }> {
  const { hash, value } = await strategyClient.open(await strategyClient.quoteOpen(strategyId, amount, { maxPriceImpactBps: maxCostBps }), signer);
  return { hash, units: value.map((arm) => arm[0] ?? 0n) };
}

/** `units` of each arm as a share of what is there now, which other openings and withdrawals may have changed. */
export function sharesOf(units: readonly bigint[], now: readonly bigint[]): number[] {
  return now.map((n, i) => (n <= 0n ? 0 : units[i] >= n ? TOTAL_BPS : Number((units[i] * BigInt(TOTAL_BPS) + n / 2n) / n)));
}

/** Null when that part of the position is already gone. */
export async function closeOnStellar(strategyId: number, units: readonly bigint[] | null, signer: Signer): Promise<{ hash: string; received: bigint } | null> {
  const now = await held(strategyId, signer.address);
  const shares = now ? sharesOf(units ?? now, now) : [];
  if (shares.every((s) => s === 0)) return null;
  const { hash, value } = await strategyClient.close(await strategyClient.quoteClose(signer.address, strategyId, shares), signer);
  return { hash, received: value };
}

export async function strategiesOnStellar(): Promise<{ id: string; name: string }[]> {
  const count = await strategyClient.count();
  const found = await Promise.all(Array.from({ length: Math.min(count, 8) }, (_, i) => strategyClient.get(i)));
  return found.map((s) => ({ id: String(s.id), name: s.name }));
}

