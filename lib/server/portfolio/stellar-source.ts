import { Account, Address, BASE_FEE, Contract, Networks, StrKey, TransactionBuilder, nativeToScVal, rpc, scValToNative, xdr } from '@stellar/stellar-sdk';
import { STELLAR_TESTNET, stellarBagId, type StellarDeployment } from '@/lib/config/stellar';
import { formatDec, mulDiv, parseDec, rawToDecimalString } from '@/lib/domain/basket-protocol/accounting/decimal';
import { effectiveQuantityRaw, valuePosition } from '@/lib/domain/basket-protocol/accounting/position-value';
import type { PortfolioNetwork, PortfolioPart, PortfolioPosition } from '@/lib/portfolio/types';

// -----------------------------------------------------------------------------
// Baskets bought on Stellar testnet, read from public chain data for a G…
// address. Stellar has no ledger in BAG's database, so a position is built from
// the registry's BagBought events (what was paid, what was received) and valued
// with the same holdings-based rules as the EVM chains (accounting/
// position-value.ts).
//
// A sale goes through the composer, whose events do not say which basket the
// tokens came from. So a basket counts only what of its tokens is still in the
// wallet (its pro-rata share, like everywhere in BAG), with the same share of
// its cost, and what was made on the part that is gone is unknown, never zero.
//
// Stellar RPC servers keep events for about seven days. Older purchases cannot
// be read back, and the network's note says so.
// -----------------------------------------------------------------------------

const NETWORK_ID = 'stellar-testnet';
// Read-only calls are only simulated, so this account does not need to exist.
const READER = 'GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF';
/** One getEvents call scans a bounded number of ledgers; this many cover the whole retention window. */
const MAX_EVENT_PAGES = 40;
const ZERO = BigInt(0);
const TOTAL_BPS = BigInt(10_000);

type Server = Pick<rpc.Server, 'getEvents' | 'getHealth' | 'simulateTransaction'>;

interface Purchase {
  bagId: number;
  tokenIn: string;
  amountIn: bigint;
  received: bigint[];
}

interface StellarBag {
  name: string;
  assets: { token: string; weight_bps: number }[];
}

export const isStellarAddress = (v: string) => StrKey.isValidEd25519PublicKey(v);

async function read<T>(server: Server, contract: string, method: string, ...args: xdr.ScVal[]): Promise<T> {
  const tx = new TransactionBuilder(new Account(READER, '0'), { fee: BASE_FEE, networkPassphrase: Networks.TESTNET })
    .addOperation(new Contract(contract).call(method, ...args))
    .setTimeout(300)
    .build();
  const sim = await server.simulateTransaction(tx);
  if (rpc.Api.isSimulationError(sim)) throw new Error(sim.error);
  if (!sim.result) throw new Error(`${method}: the network returned no result`);
  return scValToNative(sim.result.retval) as T;
}

async function listPurchases(server: Server, d: StellarDeployment, owner: string): Promise<{ purchases: Purchase[]; truncated: boolean }> {
  const { oldestLedger, latestLedger } = await server.getHealth();
  // The oldest ledger can expire between the two calls, so start slightly after it.
  const oldest = oldestLedger + 20;
  const filters: rpc.Api.EventFilter[] = [
    { type: 'contract', contractIds: [d.registry], topics: [[xdr.ScVal.scvSymbol('bag_bought').toXDR('base64'), new Address(owner).toScVal().toXDR('base64'), '*']] },
  ];
  const purchases: Purchase[] = [];
  let page = await server.getEvents({ startLedger: Math.min(Math.max(d.sinceLedger, oldest), latestLedger), filters, limit: 100 });
  for (let i = 0; ; i++) {
    for (const e of page.events) {
      const data = scValToNative(e.value) as { token_in: string; amount_in: bigint; received: bigint[] };
      purchases.push({ bagId: Number(scValToNative(e.topic[2])), tokenIn: data.token_in, amountIn: data.amount_in, received: data.received });
    }
    // A cursor is an event id: the ledger it points at is its first 32 bits.
    const reached = Number(BigInt(page.cursor.split('-')[0]) >> BigInt(32));
    if (reached >= latestLedger) break;
    if (i >= MAX_EVENT_PAGES) throw new Error('too many event pages');
    page = await server.getEvents({ cursor: page.cursor, filters, limit: 100 });
  }
  return { purchases, truncated: d.sinceLedger < oldest };
}

/** How the registry divided a payment: by weight, with the rounding dust on the last asset. */
function splitPayment(amount: bigint, bag: StellarBag): bigint[] {
  let left = amount;
  return bag.assets.map((a, i) => {
    const part = i === bag.assets.length - 1 ? left : mulDiv(amount, BigInt(a.weight_bps), TOTAL_BPS);
    left -= part;
    return part;
  });
}

export async function loadStellarPortfolio(
  owner: string,
  d: StellarDeployment | null = STELLAR_TESTNET,
  server: Server | null = d && new rpc.Server(d.rpcUrl)
): Promise<PortfolioPart> {
  if (!d || !server) return { networks: [], positions: [], yields: [] };
  const network: PortfolioNetwork = { id: NETWORK_ID, name: 'Stellar testnet', testnet: true, status: 'OK' };
  try {
    const { purchases, truncated } = await listPurchases(server, d, owner);
    const info = new Map(d.tokens.map((t) => [t.address, t]));
    const bagIds = [...new Set(purchases.map((p) => p.bagId))];
    const bags = new Map(await Promise.all(bagIds.map(async (id) => [id, await read<StellarBag>(server, d.registry, 'get_bag', nativeToScVal(id, { type: 'u32' }))] as const)));

    const trackedAll = new Map<string, bigint>();
    for (const p of purchases) {
      bags.get(p.bagId)!.assets.forEach((a, i) => trackedAll.set(a.token, (trackedAll.get(a.token) ?? ZERO) + p.received[i]));
    }
    const tokens = [...trackedAll.keys()];
    const decimalsOf = new Map(
      await Promise.all(tokens.map(async (t) => [t, info.get(t)?.decimals ?? (await read<number>(server, t, 'decimals'))] as const))
    );
    const observed = new Map(
      await Promise.all(tokens.map(async (t) => [t, await read<bigint>(server, t, 'balance', new Address(owner).toScVal()).catch(() => null)] as const))
    );
    const prices = new Map(await Promise.all(tokens.map(async (t) => [t, await priceOf(server, d, t, decimalsOf.get(t)!).catch(() => null)] as const)));

    const positions = bagIds.map((id): PortfolioPosition => {
      const bag = bags.get(id)!;
      const buys = purchases.filter((p) => p.bagId === id);
      const cashDecimals = info.get(d.cash)?.decimals ?? 7;
      // What each asset cost is known only for purchases paid in the cash token.
      const paid = buys.every((p) => p.tokenIn === d.cash) ? buys.map((p) => splitPayment(p.amountIn, bag)) : null;
      const bought = bag.assets.map((_, i) => buys.reduce((s, p) => s + p.received[i], ZERO));
      const kept = bag.assets.map((a, i) => {
        const inWallet = observed.get(a.token);
        return inWallet == null ? bought[i] : effectiveQuantityRaw(bought[i], trackedAll.get(a.token)!, inWallet);
      });
      const someLeft = kept.some((k, i) => k < bought[i]);
      const closed = kept.every((k) => k === ZERO);
      const costs = bag.assets.map((_, i) => {
        if (!paid) return null;
        const cost = paid.reduce((s, parts) => s + parts[i], ZERO);
        return rawToDecimalString(bought[i] === ZERO ? cost : mulDiv(cost, kept[i], bought[i]), cashDecimals);
      });
      const v = valuePosition(
        bag.assets.map((a, i) => ({
          chain: NETWORK_ID,
          address: a.token,
          decimals: decimalsOf.get(a.token)!,
          symbol: info.get(a.token)?.symbol,
          trackedRaw: kept[i].toString(),
          trackedAllStrategiesRaw: kept[i].toString(),
          observedRaw: observed.get(a.token)?.toString() ?? null,
          price: prices.get(a.token) ?? null,
        }))
      );
      const costByToken = new Map(bag.assets.map((a, i) => [a.token, costs[i]]));
      return {
        id: `${NETWORK_ID}:${id}`,
        name: bag.name,
        symbol: null,
        href: `/dashboard/bag/${stellarBagId(id)}`,
        networks: [NETWORK_ID],
        testnet: true,
        closed,
        assets: v.assets.map((a) => ({
          network: NETWORK_ID,
          address: a.address,
          symbol: a.symbol ?? null,
          quantity: rawToDecimalString(a.trackedRaw, a.decimals),
          price: a.price,
          exposure: a.exposureQuote,
          value: a.effectiveQuote,
          costBasis: costByToken.get(a.address) ?? null,
          state: a.status,
        })),
        exposure: v.strategyExposureQuote,
        value: v.effectivePositionQuote,
        costBasis: paid ? formatDec(costs.reduce((s, c) => s + parseDec(c!), ZERO)) : null,
        realizedPnl: someLeft ? null : '0',
        interest: '0',
      };
    });
    return { networks: [{ ...network, ...(truncated ? { note: 'Only purchases from the last 7 days can be read here.' } : {}) }], positions, yields: [] };
  } catch (err) {
    console.error('portfolio: Stellar source failed:', err instanceof Error ? err.message : err);
    return { networks: [{ ...network, status: 'ERROR', note: 'Your baskets here could not be loaded right now.' }], positions: [], yields: [] };
  }
}

/** Dollars per whole token: what the venue pays for a hundredth of one, so the price is not moved by the size of the holding. */
async function priceOf(server: Server, d: StellarDeployment, token: string, decimals: number): Promise<string> {
  if (token === d.cash) return '1';
  const sample = BigInt(10) ** BigInt(Math.max(decimals - 2, 0));
  const path = xdr.ScVal.scvVec([token, d.cash].map((a) => new Address(a).toScVal()));
  const out = await read<bigint>(server, d.composer, 'quote', new Address(d.venue).toScVal(), path, nativeToScVal(sample, { type: 'i128' }));
  const cashDecimals = d.tokens.find((t) => t.address === d.cash)?.decimals ?? 7;
  return formatDec((parseDec(rawToDecimalString(out, cashDecimals)) * BigInt(10) ** BigInt(decimals)) / sample);
}
