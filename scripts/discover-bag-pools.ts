/**
 * Finds the pools between a list of tokens and WETH/ETH/the stablecoin, from the chain's own pool-creation events, and
 * prints the ones the composer would not try by itself. Read-only on chain. docs/BAG_COMPOSER.md.
 *
 *   npx tsx scripts/discover-bag-pools.ts <robinhood|base> <file with one token address per line> [--write]
 *
 * --write adds the hookless ones that take a small trade for a fee of at most 10% to data/bag-composer-pools.json. Pools with a hook are only
 * reported: a hook's code runs during the swap, so it needs a review and an entry in ALLOWED_V4_HOOKS first.
 */
import './load-env';
import { readFileSync, writeFileSync } from 'node:fs';
import { createPublicClient, erc20Abi, getAddress, http, isAddress, parseAbiItem, zeroAddress, type Hex, type PublicClient } from 'viem';
import { routeSearch } from '../lib/bag-composer/compose';
import { COMPOSER_VENUES, V4_VENUE, isOwnComposerChain } from '../lib/bag-composer/config';
import { poolKey, poolsBetween, type ExtraPool } from '../lib/bag-composer/router';
import { scriptRpcUrl } from './rpc-url';

const FILE = 'data/bag-composer-pools.json';
/** Pools charging more than 10% are junk: each would only cost every quote time. */
const MAX_FEE = 100_000;
const BLOCKS_PER_QUERY = BigInt(9_900_000);
const INITIALIZE = parseAbiItem('event Initialize(bytes32 indexed id, address indexed currency0, address indexed currency1, uint24 fee, int24 tickSpacing, address hooks, uint160 sqrtPriceX96, int24 tick)');

async function main() {
  const [chain = '', file] = process.argv.slice(2);
  if (!isOwnComposerChain(chain) || !file) throw new Error('usage: discover-bag-pools.ts <robinhood|base> <file> [--write]');
  const venues = COMPOSER_VENUES[chain];
  const pub = createPublicClient({ transport: http(scriptRpcUrl(chain), { timeout: 30_000, retryCount: 6, retryDelay: 500 }) }) as PublicClient;
  const hubs = [zeroAddress, venues.weth, venues.stable] as Hex[];
  const listed = [...new Set(readFileSync(file, 'utf8').split(/\s+/).filter((a) => isAddress(a, { strict: false })).map((a) => getAddress(a)))].filter((a) => !hubs.includes(a));
  const symbols = new Map(await Promise.all(listed.map(async (a) => [a, await pub.readContract({ address: a, abi: erc20Abi, functionName: 'symbol' }).catch(() => null)] as const)));
  const tokens = listed.filter((a) => symbols.get(a));

  const head = await pub.getBlockNumber();
  const windows: { fromBlock: bigint; toBlock: bigint }[] = [];
  for (let from = BigInt(0); from <= head; from += BLOCKS_PER_QUERY + BigInt(1)) windows.push({ fromBlock: from, toBlock: from + BLOCKS_PER_QUERY < head ? from + BLOCKS_PER_QUERY : head });
  // One token per query: public nodes allow a wide block range only then.
  const sides = tokens.flatMap((t) => [{ currency0: t }, { currency1: t }]);
  const queries = sides.flatMap((args) => windows.map((w) => () => pub.getLogs({ address: venues.poolManager, event: INITIALIZE, args, ...w })));
  const logs: Awaited<ReturnType<(typeof queries)[number]>> = [];
  await Promise.all(Array.from({ length: 3 }, async () => {
    for (let next = queries.shift(); next; next = queries.shift()) logs.push(...(await next()));
  }));

  const quote = routeSearch(chain, pub).quote;
  const withHub = logs.filter(({ args }) => hubs.includes(getAddress(args.currency0!)) || hubs.includes(getAddress(args.currency1!)));
  const found = withHub.map(({ args }) => {
    const [c0, c1] = [getAddress(args.currency0!), getAddress(args.currency1!)];
    const hub = hubs.includes(c0) ? c0 : c1;
    const token = hub === c0 ? c1 : c0;
    const nativeEth = hub === zeroAddress;
    const tokenIn = nativeEth ? venues.weth : hub;
    return { token, hub, tokenIn, hop: { venue: V4_VENUE, nativeEth, tokenOut: token, fee: args.fee!, tickSpacing: args.tickSpacing!, hooks: args.hooks! } };
  });
  // About 25 dollars' worth either way; ETH is taken at an arbitrary 0.01.
  const amountIn = (hub: Hex) => (hub === venues.stable ? BigInt(25_000_000) : BigInt('10000000000000000'));
  // Hooks run foreign code, which can waste a whole call's gas: those are not quoted here, only reported.
  const plain = found.filter((f) => f.hop.hooks === zeroAddress);
  const quoted = await quote(plain.map((f) => ({ tokenIn: f.tokenIn, amountIn: amountIn(f.hub), hops: [f.hop] })));
  const outs = found.map((f) => quoted[plain.indexOf(f)] ?? BigInt(0));
  const known = (f: (typeof found)[number]) => poolsBetween({ chain, venues }, f.tokenIn, f.token).some((h) => poolKey(f.tokenIn, h) === poolKey(f.tokenIn, f.hop));

  console.log(`${found.length} v4 pools for ${tokens.length} tokens`);
  const adds: ExtraPool[] = [];
  found.forEach((f, i) => {
    if (known(f)) return;
    const hooked = f.hop.hooks !== zeroAddress;
    if (!hooked && (outs[i] === BigInt(0) || f.hop.fee > MAX_FEE)) return;
    const hubName = f.hub === venues.stable ? 'stable' : f.hop.nativeEth ? 'ETH' : 'WETH';
    console.log(`  ${symbols.get(f.token)}/${hubName} fee ${f.hop.fee} spacing ${f.hop.tickSpacing} ${hooked ? `HOOK ${f.hop.hooks}` : 'no hook'} ${hooked ? 'not quoted' : `out ${outs[i]}`}`);
    if (!hooked) adds.push({ tokenA: f.tokenIn, tokenB: f.token, venue: V4_VENUE, fee: f.hop.fee, tickSpacing: f.hop.tickSpacing, hooks: zeroAddress });
  });
  if (!process.argv.includes('--write')) return;
  const data = JSON.parse(readFileSync(FILE, 'utf8')) as Record<string, ExtraPool[]>;
  const key = (p: ExtraPool) => [p.tokenA, p.tokenB, p.venue, p.fee, p.tickSpacing, p.hooks].join('|').toLowerCase();
  data[chain] = [...new Map([...data[chain], ...adds].map((p) => [key(p), p])).values()].sort((a, b) => key(a).localeCompare(key(b)));
  writeFileSync(FILE, `${JSON.stringify(data, null, 2)}\n`);
  console.log(`${data[chain].length} pools listed in ${FILE}`);
}

main().catch((e) => {
  console.error((e as { details?: string }).details ?? (e as Error).message.split('\n')[0]);
  process.exit(2);
});
