/**
 * Which tokens BAG's own composer can buy on a chain right now, and at what cost. Read-only; docs/BAG_COMPOSER.md.
 *
 *   npx tsx scripts/check-composer-coverage.ts <robinhood|base> <file with one token address per line> [amount ...]
 *
 * Amounts are in the chain's stablecoin (default 25 and 1000). Addresses that are not tokens there are left out.
 */
import './load-env';
import { readFileSync } from 'node:fs';
import { createPublicClient, erc20Abi, formatUnits, getAddress, http, isAddress, parseUnits, type PublicClient } from 'viem';
import { routeSearch } from '../lib/bag-composer/compose';
import { COMPOSER_VENUES, isOwnComposerChain } from '../lib/bag-composer/config';
import { findRoutes } from '../lib/bag-composer/router';
import { scriptRpcUrl } from './rpc-url';

async function main() {
  const [chain = '', file, ...amounts] = process.argv.slice(2);
  if (!isOwnComposerChain(chain) || !file) throw new Error('usage: check-composer-coverage.ts <robinhood|base> <file> [amount ...]');
  const { stable } = COMPOSER_VENUES[chain];
  const pub = createPublicClient({ transport: http(scriptRpcUrl(chain), { batch: { batchSize: 40 }, timeout: 20_000 }) }) as PublicClient;
  const read = (address: `0x${string}`, functionName: 'symbol' | 'decimals') => pub.readContract({ address, abi: erc20Abi, functionName }).catch(() => null);

  const listed = [...new Set(readFileSync(file, 'utf8').split(/\s+/).filter((a) => isAddress(a, { strict: false })).map((a) => getAddress(a)))].filter((a) => a !== stable);
  const tokens = (await Promise.all(listed.map(async (address) => ({ address, symbol: await read(address, 'symbol'), decimals: await read(address, 'decimals') })))).filter((t) => t.symbol && t.decimals !== null);
  const stableDecimals = Number(await read(stable, 'decimals'));
  const search = { ...routeSearch(chain, pub), independent: true };

  for (const amount of amounts.length > 0 ? amounts : ['25', '1000']) {
    const started = Date.now();
    const plans = await findRoutes(search, tokens.map((t) => ({ tokenIn: stable, tokenOut: t.address, amountIn: parseUnits(amount, stableDecimals) })));
    console.log(`\n${amount} of the stablecoin, ${plans.filter(Boolean).length}/${tokens.length} tokens have a route (${Date.now() - started} ms)`);
    tokens.forEach((t, i) => {
      const p = plans[i];
      const via = p?.parts.map((x) => x.hops.map((h) => `${search.venues.factories[h.venue]?.name ?? 'uniswap-v4'}:${h.fee || h.tickSpacing}`).join(' > ')).join(' + ');
      console.log(`  ${String(t.symbol).padEnd(10)} ${p ? `cost ${(p.costBps / 100).toFixed(2)}%  price ${(Number(amount) / Number(formatUnits(p.amountOut, Number(t.decimals)))).toFixed(4)}  ${via}` : 'NO ROUTE'}`);
    });
  }
}

main().catch((e) => {
  console.error((e as Error).message.split('\n')[0]);
  process.exit(2);
});
