/**
 * Prints the on-chain price of tokens as BAG's own engine reads it (onchain-twap-provider.ts). Read-only.
 *   npx tsx scripts/verify-onchain-prices.ts <robinhood|base> <token> [<token> ...]     (0x0…0 is ETH)
 */
import './load-env';
import { createPublicClient, http, type PublicClient } from 'viem';
import { COMPOSER_VENUES, isOwnComposerChain } from '../lib/bag-composer/config';
import { BAG_CHAINS } from '../lib/config/chains';
import { OnchainTwapPriceProvider } from '../lib/domain/basket-protocol/pricing/onchain-twap-provider';
import { scriptRpcUrl } from './rpc-url';

async function main() {
  const [chain = '', ...tokens] = process.argv.slice(2);
  if (!isOwnComposerChain(chain) || tokens.length === 0) throw new Error('usage: verify-onchain-prices.ts <robinhood|base> <token> [...]');
  const { weth, stable, factories } = COMPOSER_VENUES[chain];
  const client = createPublicClient({ transport: http(scriptRpcUrl(chain)) }) as PublicClient;
  const provider = new OnchainTwapPriceProvider({ chain, client, factory: factories[0].factory, weth, stable: { ...BAG_CHAINS[chain].sweepOutputToken, address: stable } });
  for (const address of tokens) {
    const line = await provider.getPrice({ chain, address }).then((p) => `${p.price} USD  ${p.source}`, (e: Error) => e.message);
    console.log(`${address}  ${line}`);
  }
}

main().catch((e) => {
  console.error((e as Error).message.split('\n')[0]);
  process.exit(2);
});
