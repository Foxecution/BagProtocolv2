import { assetDecimals } from './assets';
import { quote as askRouter } from './index';
import { BridgeRouterError, type Asset, type NetworkId, type QuoteRequest, type QuoteResult, type RouteOption } from './types';

// Someone wants to pay on one network and has the money on another: which network should it come from?

export interface Source {
  network: NetworkId;
  asset: Asset;
  address: string;
  usable: bigint;
}
export interface Plan {
  request: QuoteRequest;
  route: RouteOption;
}

const ZERO = BigInt(0);
const BPS = BigInt(10_000);
const convert = (raw: bigint, from: number, to: number) => (to >= from ? raw * BigInt(10) ** BigInt(to - from) : raw / BigInt(10) ** BigInt(from - to));

/**
 * The cheapest way to get at least `missing` of `asset` onto `network`, or null when no other network has enough.
 * Asks for a little more than is missing, so that it still covers the amount after the bridge's fee.
 */
export async function planBring(to: { network: NetworkId; asset: Asset; missing: bigint; recipient: string }, sources: readonly Source[], quote: (r: QuoteRequest) => Promise<QuoteResult> = askRouter): Promise<Plan | null> {
  const plans = await Promise.all(
    sources
      .filter((s) => s.network !== to.network && s.asset === to.asset)
      .map(async (s): Promise<Plan | null> => {
        const need = convert(to.missing, assetDecimals(to.network, to.asset), assetDecimals(s.network, s.asset));
        const ask = async (amount: bigint): Promise<Plan | null> => {
          if (amount <= ZERO || amount > s.usable) return null;
          const request: QuoteRequest = { from: { network: s.network, asset: s.asset, amountRaw: `${amount}` }, to: { network: to.network, asset: to.asset }, sender: s.address, recipient: to.recipient };
          const { options } = await quote(request);
          const route = options.find((o) => o.received.asset === to.asset && o.legs.length === 1);
          return route ? { request, route } : null;
        };
        const first = await ask(need);
        if (!first) return null;
        const arrives = BigInt(first.route.received.minimumRaw);
        if (arrives >= to.missing) return first;
        if (arrives === ZERO) return null;
        // What was lost, and half a percent on top for a price that moves.
        const second = await ask((need * to.missing * (BPS + BigInt(50))) / (arrives * BPS) + BigInt(1));
        return second && BigInt(second.route.received.minimumRaw) >= to.missing ? second : null;
      })
      .map((p) => p.catch((error: unknown) => (error instanceof BridgeRouterError ? null : Promise.reject(error))))
  );
  return plans.reduce<Plan | null>((best, p) => (p && (!best || p.route.costBps < best.route.costBps) ? p : best), null);
}
