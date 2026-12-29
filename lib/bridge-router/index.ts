import { encodeFunctionData, erc20Abi, isAddress, zeroAddress, type Hex } from 'viem';
import { StrKey } from '@stellar/stellar-sdk';
import { BAG_COMPOSER_ABI } from '../bag-composer/abi';
import { findRoutes } from '../bag-composer/router';
import { across } from './carriers/across';
import { cctp, cctpDelivered } from './carriers/cctp';
import { layerzero } from './carriers/layerzero';
import { evm, isEvm, nameOf, type EvmId } from './networks';
import { BridgeRouterError, type Asset, type Call, type Carrier, type Leg, type NetworkId, type QuoteRequest, type QuoteResult, type RouteOption, type TransferRef, type TransferStatus } from './types';

export * from './types';
export { nameOf } from './networks';

// Finds the best way to move money between BAG's networks. Every bridge is asked directly, the swap and the network
// fees around it are worked out, and the ways are sorted by what is left at the end. docs/BRIDGE_ROUTER.md.

/** Test networks only. Documented there: bridges that would only work on main networks. */
export const CARRIERS: readonly Carrier[] = [cctp, cctpDelivered, across, layerzero];
export const NETWORKS: readonly NetworkId[] = ['base', 'arbitrum', 'robinhood', 'stellar'];
/** A route that loses this much is not offered unless asked for. */
export const MAX_COST_BPS = 1_000;
const WARN_COST_BPS = 200;
const SWAP_SLIPPAGE_BPS = 100;

const ZERO = BigInt(0);
const BPS = BigInt(10_000);
// Measured on the test networks, rounded up.
const GAS = { approve: 60_000, swap: 250_000, send: 450_000, claim: 250_000, basket: 900_000 };

const minus = (x: bigint, bps: number) => (x * (BPS - BigInt(bps))) / BPS;
/** Stellar's USDC has one decimal more than the others. */
const unit = (network: NetworkId, asset: Asset, raw: bigint) => (network === 'stellar' && asset === 'stable' ? raw / BigInt(10) : raw);

/** One bridge crossing with its costs, before it is weighed against others. */
interface Crossing {
  leg: Leg;
  received: bigint;
  minimum: bigint;
  gasWei: bigint;
  /** Share lost in the swap, the bridge and network fees. */
  lost: number;
  warnings: string[];
}

export interface RouterDeps {
  carriers: readonly Carrier[];
  /** Amount out of a swap on one network, and what it loses. Null when no pool can take it. */
  swap(network: EvmId, from: Asset, amount: bigint): Promise<{ out: bigint; costBps: number; calls(minOut: bigint): Call[] } | null>;
  gasPrice(network: EvmId): Promise<bigint>;
}

const DEPS: RouterDeps = { carriers: CARRIERS, swap: swapOn, gasPrice: (network) => evm(network).client.getGasPrice() };

async function swapOn(network: EvmId, from: Asset, amount: bigint) {
  const { search, stable, weth, composer } = evm(network);
  const [tokenIn, tokenOut] = from === 'eth' ? [weth, stable] : [stable, weth];
  const [plan] = await findRoutes(search, [{ tokenIn, tokenOut, amountIn: amount }]);
  if (!plan) return null;
  const calls = (minOut: bigint): Call[] => {
    const leg = { tokenIn: from === 'eth' ? zeroAddress : stable, amountIn: amount, tokenOut: from === 'eth' ? stable : zeroAddress, minOut, hops: plan.parts[0].hops };
    const deadline = BigInt(Math.floor(Date.now() / 1000) + 1_800);
    const swap: Call = { kind: 'evm', network, label: from === 'eth' ? 'Swap ETH for the stablecoin' : 'Swap the stablecoin for ETH', to: composer, data: encodeFunctionData({ abi: BAG_COMPOSER_ABI, functionName: 'swap', args: [[leg], deadline] }), value: from === 'eth' ? `${amount}` : '0' };
    if (from === 'eth') return [swap];
    return [{ kind: 'evm', network, label: 'Approve the stablecoin', to: stable, data: encodeFunctionData({ abi: erc20Abi, functionName: 'approve', args: [composer, amount] }), value: '0' }, swap];
  };
  return { out: plan.amountOut, costBps: plan.costBps, calls };
}

const reasonOf = (error: unknown): string => {
  if (error instanceof BridgeRouterError || (error as Error)?.name === 'BridgeError') return (error as Error).message;
  console.error('[bridge-router]', error);
  return 'It could not be asked just now.';
};

/** What gas costs in `asset`, priced where `network` trades. */
async function gasIn(deps: RouterDeps, asset: Asset, wei: bigint, network: EvmId): Promise<bigint> {
  if (asset === 'eth' || wei === ZERO) return wei;
  return (await deps.swap(network, 'eth', wei))?.out ?? ZERO;
}

type Ask = Pick<QuoteRequest, 'sender' | 'recipient'> & { from: NetworkId; to: NetworkId; asset: Asset; amount: bigint; payload: Hex; basket: boolean };
type Unavailable = QuoteResult['unavailable'];

async function crossings(deps: RouterDeps, ask: Ask, unavailable: Unavailable): Promise<Crossing[]> {
  const { from, to, asset, amount } = ask;
  const swapped = isEvm(from) ? await deps.swap(from, asset, amount).catch(() => null) : null;
  const ways = deps.carriers.filter((c) => ask.basket || c.id !== 'cctp-delivered').flatMap((carrier) => (['stable', 'eth'] as const).map((carried) => ({ carrier, carried })));
  const found = await Promise.all(ways.map(async ({ carrier, carried }): Promise<Crossing | null> => {
    const refuse = (reason: string) => { unavailable.push({ bridge: carrier.bridge, from, to, reason }); return null; };
    const refusal = carrier.refuses(from, to, carried, ask.basket);
    if (refusal) {
      // A bridge that moves only the other asset is not worth a line of its own.
      return carrier.refuses(from, to, carried === 'eth' ? 'stable' : 'eth', ask.basket) && carried === asset ? refuse(refusal) : null;
    }
    const needsSwap = carried !== asset;
    if (needsSwap && !swapped) return refuse('There is no good swap for it on the paying network.');
    const sent = needsSwap ? minus(swapped!.out, SWAP_SLIPPAGE_BPS) : amount;
    try {
      const q = await carrier.quote({ from, to, asset: carried, amount: sent, sender: ask.sender, recipient: ask.recipient, payload: ask.payload, basket: ask.basket });
      const calls = [...(needsSwap ? swapped!.calls(sent) : []), ...q.calls];
      const evmCalls = calls.filter((c) => c.kind === 'evm');
      const gasUnits = evmCalls.reduce((sum, c) => sum + (c.label.startsWith('Approve') ? GAS.approve : c.label.startsWith('Swap') ? GAS.swap : GAS.send), 0);
      const [here, there] = await Promise.all([
        isEvm(from) ? deps.gasPrice(from).then((p) => p * BigInt(gasUnits)) : ZERO,
        isEvm(to) ? deps.gasPrice(to).then((p) => p * BigInt((q.needsClaim ? GAS.claim : 0) + (ask.basket && !q.buysBasket ? GAS.basket : 0))) : ZERO,
      ]);
      const gasWei = here + there;
      const priced = isEvm(from) ? from : (to as EvmId);
      const [inUnits, outUnits, gasUnitsIn] = [unit(from, carried, sent), unit(to, carried, q.received), await gasIn(deps, carried, gasWei, priced)];
      const crossing = Math.max(0, Number(inUnits - outUnits + gasUnitsIn) / Number(inUnits));
      const lost = 1 - (1 - Math.min(1, crossing)) * (1 - (needsSwap ? swapped!.costBps / 10_000 : 0));
      return {
        received: q.received, minimum: q.minimum, gasWei, lost, warnings: q.warnings,
        leg: {
          carrier: carrier.id, bridge: carrier.bridge, party: carrier.party, from, to, seconds: q.seconds, needsClaim: q.needsClaim, buysBasket: q.buysBasket ?? false, expiresAt: q.expiresAt, calls,
          sent: { asset, amountRaw: `${amount}` }, received: { asset: carried, amountRaw: `${q.received}`, minimumRaw: `${q.minimum}` },
        },
      };
    } catch (error) {
      return refuse(reasonOf(error));
    }
  }));
  return found.filter((c) => c !== null);
}

const best = (list: Crossing[]) => list.reduce<Crossing | null>((a, b) => (!a || b.lost < a.lost ? b : a), null);

function check(r: QuoteRequest): bigint {
  const amount = /^\d+$/.test(r.from.amountRaw) ? BigInt(r.from.amountRaw) : ZERO;
  if (amount === ZERO) throw new BridgeRouterError('Enter an amount.');
  if (r.from.network === r.to.network) throw new BridgeRouterError('Both networks are the same.');
  if (r.from.network === 'stellar' && r.from.asset === 'eth') throw new BridgeRouterError('There is no ETH on Stellar.');
  if (r.to.network === 'stellar' && r.to.asset === 'eth') throw new BridgeRouterError('There is no ETH on Stellar.');
  const valid = (network: NetworkId, a: string) => (isEvm(network) ? isAddress(a) && a !== zeroAddress : StrKey.isValidEd25519PublicKey(a) || StrKey.isValidContract(a));
  if (!valid(r.from.network, r.sender)) throw new BridgeRouterError(`The sender is not an address on ${nameOf(r.from.network)}.`);
  if (!valid(r.to.network, r.recipient)) throw new BridgeRouterError(`The recipient is not an address on ${nameOf(r.to.network)}.`);
  if (r.basket && (!r.payload || !isEvm(r.to.network))) throw new BridgeRouterError('A basket needs its order, and a network with BagArrival.');
  if (r.middle && !valid('base', r.middle)) throw new BridgeRouterError('The address for the middle network is not valid.');
  return amount;
}

/** Every usable way, best first. Sends nothing. */
export async function quote(request: QuoteRequest, deps: RouterDeps = DEPS): Promise<QuoteResult> {
  const amount = check(request);
  const { from, to, sender, recipient, middle } = request;
  const unavailable: Unavailable = [];
  const ask: Ask = { from: from.network, to: to.network, asset: from.asset, amount, sender, recipient, payload: request.payload ?? '0x', basket: request.basket ?? false };

  const direct = crossings(deps, ask, unavailable).then((list) => list.map((c) => [c]));
  // Through a middle network the money rests at the user's own address, never at one of BAG's.
  const around = !middle ? [] : NETWORKS.filter((n) => isEvm(n) && n !== from.network && n !== to.network).map(async (via): Promise<Crossing[][]> => {
    const first = best(await crossings(deps, { ...ask, to: via, recipient: middle, payload: '0x', basket: false }, []));
    if (!first) return [];
    const second = best(await crossings(deps, { ...ask, from: via, asset: first.leg.received.asset, amount: first.minimum, sender: middle }, []));
    return second ? [[first, second]] : [];
  });

  const options = await Promise.all((await Promise.all([direct, ...around])).flat().map((legs) => weigh(deps, legs, to, ask.basket)));
  const usable = options.filter((o) => {
    if (o.costBps < MAX_COST_BPS || request.allowExpensive) return true;
    unavailable.push({ bridge: o.legs.map((l) => l.bridge).join(' + '), from: from.network, to: to.network, reason: `It would lose about ${Math.round(o.costBps / 100)}% of the money.` });
    return false;
  });
  // Expensive ones last. Then what arrives as asked, since the other asset needs one more swap. Then by value.
  const rank = (o: RouteOption) => (o.costBps >= MAX_COST_BPS ? 2 : 0) + (o.received.asset === to.asset ? 0 : 1);
  usable.sort((a, b) => {
    if (rank(a) !== rank(b)) return rank(a) - rank(b);
    const difference = BigInt(b.valueRaw) - BigInt(a.valueRaw);
    return difference === ZERO ? a.costBps - b.costBps : difference > ZERO ? 1 : -1;
  });
  return { options: usable, unavailable };
}

async function weigh(deps: RouterDeps, crossed: Crossing[], to: QuoteRequest['to'], basket: boolean): Promise<RouteOption> {
  const last = crossed[crossed.length - 1];
  const arrives = last.leg.received.asset;
  const gasWei = crossed.reduce((sum, c) => sum + c.gasWei, ZERO);
  const priced = isEvm(to.network) ? to.network : (last.leg.from as EvmId);
  // Arriving in the other asset, it is worth what the destination's own pools pay for it.
  const worth = arrives === to.asset ? last.received : isEvm(to.network) ? ((await deps.swap(to.network, arrives, last.received))?.out ?? ZERO) : ZERO;
  const gas = (await gasIn(deps, to.asset, gasWei, priced)) * (to.network === 'stellar' ? BigInt(10) : BigInt(1));
  const costBps = Math.round((1 - crossed.reduce((kept, c) => kept * (1 - c.lost), 1)) * 10_000);
  const warnings = [...new Set(crossed.flatMap((c) => c.warnings))];
  if (arrives !== to.asset) warnings.unshift(arrives === 'eth' ? 'The money arrives as ETH.' : 'The money arrives as the stablecoin.');
  if (costBps >= WARN_COST_BPS) warnings.unshift(`This route loses about ${(costBps / 100).toFixed(1)}% of the money.`);
  if (crossed.length > 1) warnings.push(`The money stops at your own address on ${nameOf(last.leg.from)}. The second step is priced again there.`);
  return {
    id: crossed.map((c) => `${c.leg.carrier}:${c.leg.from}>${c.leg.to}:${c.leg.received.asset}`).join('+'),
    legs: crossed.map((c) => c.leg),
    received: last.leg.received,
    valueRaw: `${worth > gas ? worth - gas : ZERO}`,
    costBps,
    gasWei: `${gasWei}`,
    seconds: crossed.reduce((sum, c) => sum + c.leg.seconds, 0),
    signatures: crossed.reduce((sum, c) => sum + c.leg.calls.length + (c.leg.needsClaim ? 1 : 0), 0) + (basket && !last.leg.buysBasket ? 1 : 0),
    warnings,
  };
}

/** Where a transfer is. The paying transaction's hash is all it needs, so it works after a reload. */
export function status(ref: TransferRef, carriers: readonly Carrier[] = CARRIERS): Promise<TransferStatus> {
  const carrier = carriers.find((c) => c.id === ref.carrier);
  if (!carrier) throw new BridgeRouterError('Unknown bridge.');
  return carrier.status(ref);
}
