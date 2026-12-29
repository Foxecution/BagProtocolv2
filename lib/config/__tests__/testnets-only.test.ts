import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { BAG_CHAINS } from '../chains';

/** Chain ids, RPC hosts and token addresses that exist only on a main network. */
const MAINNET = [
  /(?<![\w.])(8453|42161|4663)(?![\w.])/,
  /rpc\.mainnet\.chain\.robinhood|mainnet\.base\.org|arb1\.arbitrum\.io|iris-api\.circle\.com|Public Global Stellar Network/,
  /(eth|arb|base|robinhood)-mainnet/,
  /0x833589fcd6edb6e08f4c7c32d4f71b54bda02913|0xaf88d065e77c8cc2239327c5edb3a432268e5831|0x5fc5360d0400a0fd4f2af552add042d716f1d168|0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48/i,
];

describe('BAG runs on test networks only', () => {
  it('every configured chain is a test network', () => {
    expect(Object.fromEntries(Object.entries(BAG_CHAINS).map(([k, c]) => [k, c.chainId]))).toEqual({ robinhood: 46630, base: 84532, arbitrum: 421614 });
  });

  it('no source file names a main network', () => {
    const files = execFileSync('git', ['ls-files', 'app', 'components', 'hooks', 'lib', 'types', 'packages', 'scripts', 'stellar/app', 'stellar/packages', 'stellar/scripts'], { encoding: 'utf8' })
      .split('\n')
      .filter((f) => /\.(ts|tsx|mjs|js)$/.test(f) && !f.endsWith('testnets-only.test.ts'));
    const hits = files.flatMap((file) => {
      let text: string;
      try {
        text = readFileSync(file, 'utf8');
      } catch {
        return []; // deleted, not yet committed
      }
      return text.split('\n').flatMap((line, i) => (MAINNET.some((re) => re.test(line)) ? [`${file}:${i + 1}`] : []));
    });
    expect(hits).toEqual([]);
  });
});
