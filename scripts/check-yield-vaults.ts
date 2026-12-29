/**
 * Compares every entry of lib/config/yield-vaults.ts with its chain. Read-only: no key, no
 * transaction. Exits 1 when an entry is wrong or cannot be read.
 *
 *   npx tsx scripts/check-yield-vaults.ts
 */
import { createPublicClient, erc20Abi, formatUnits, http } from 'viem';
import { BAG_CHAINS } from '../lib/config/chains';
import { YIELD_VAULTS } from '../lib/config/yield-vaults';
import { resolveRpcEndpoints } from '../lib/blockchain/rpc/endpoints';
import { ERC4626_ABI } from '../lib/yield/abi';

const results = await Promise.all(
  YIELD_VAULTS.map(async (v) => {
    const where = `${v.name} on ${BAG_CHAINS[v.chain].name}`;
    try {
      const url = resolveRpcEndpoints(v.chain)[0]?.url;
      const client = createPublicClient({ chain: BAG_CHAINS[v.chain].viemChain, transport: http(url) });
      const vault = { address: v.address, abi: ERC4626_ABI } as const;
      const [chainId, asset, shareDecimals, total, price, assetDecimals, symbol, idle] = await Promise.all([
        client.getChainId(),
        client.readContract({ ...vault, functionName: 'asset' }),
        client.readContract({ ...vault, functionName: 'decimals' }),
        client.readContract({ ...vault, functionName: 'totalAssets' }),
        client.readContract({ ...vault, functionName: 'convertToAssets', args: [10n ** BigInt(v.shareDecimals)] }),
        client.readContract({ address: v.asset.address, abi: erc20Abi, functionName: 'decimals' }),
        client.readContract({ address: v.asset.address, abi: erc20Abi, functionName: 'symbol' }),
        client.readContract({ address: v.asset.address, abi: erc20Abi, functionName: 'balanceOf', args: [v.address] }),
      ]);
      const problems = [
        chainId !== BAG_CHAINS[v.chain].chainId && `chain id ${chainId}`,
        asset.toLowerCase() !== v.asset.address.toLowerCase() && `asset is ${asset}`,
        shareDecimals !== v.shareDecimals && `share decimals are ${shareDecimals}`,
        assetDecimals !== v.asset.decimals && `asset decimals are ${assetDecimals}`,
        symbol !== v.asset.symbol && `asset symbol is ${symbol}`,
        total === 0n && 'the vault is empty',
      ].filter(Boolean);
      const f = (x: bigint) => formatUnits(x, v.asset.decimals);
      console.log(`${problems.length ? 'WRONG' : 'OK'}  ${where}: ${f(total)} ${symbol} in the vault, ${f(idle)} idle, 1 share = ${f(price)} ${symbol}${problems.length ? ` (${problems.join('; ')})` : ''}`);
      return problems.length === 0;
    } catch (e) {
      console.log(`UNREADABLE  ${where}: ${(e as { shortMessage?: string }).shortMessage?.split('\n')[0] ?? 'error'}`);
      return false;
    }
  })
);
process.exit(results.every(Boolean) ? 0 : 1);
