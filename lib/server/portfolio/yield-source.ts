import { erc4626Abi, numberToHex, padHex, parseAbi, parseEventLogs, toEventSelector, type PublicClient, type RpcLog } from 'viem';
import { BAG_CHAINS } from '@/lib/config/chains';
import { YIELD_VAULTS, type YieldVault } from '@/lib/config/yield-vaults';
import { getChainPublicClient } from '@/lib/blockchain/rpc/clients';
import { formatDec, parseDec, rawToDecimalString } from '@/lib/domain/basket-protocol/accounting/decimal';
import { getDisplayPriceProvider } from '@/lib/server/price-provider';
import type { PortfolioPart, PortfolioYield } from '@/lib/portfolio/types';

// -----------------------------------------------------------------------------
// Idle money earning interest: ERC-4626 vault shares in the user's own wallet
// (lib/config/yield-vaults.ts), read straight from the chain.
//
// BAG keeps no record of vault deposits, so interest earned is computed from
// the vault's own Deposit and Withdraw events:
//   earned = value now + withdrawn − deposited   (since the wallet last held none)
// That only holds if those events explain every share in the wallet. Shares
// that were transferred in or out, or a log range the RPC would not serve,
// break the check below and `earned` is null.
// -----------------------------------------------------------------------------

const EVENTS = parseAbi([
  'event Deposit(address indexed sender, address indexed owner, uint256 assets, uint256 shares)',
  'event Withdraw(address indexed sender, address indexed receiver, address indexed owner, uint256 assets, uint256 shares)',
]);
const EVENT_TOPICS = [toEventSelector(EVENTS[0]), toEventSelector(EVENTS[1])];
/** Blocks per log query: the most Robinhood Chain's own RPC allows. */
const MAX_SPAN = 10_000_000;
/** Log queries one page load may add per vault. Trades share this RPC, and a reload continues where this one stopped. */
const MAX_QUERIES = 8;
/** Blocks after which a span is final and its result can be kept. */
const FINAL_AFTER = 100_000;

interface Net {
  shares: bigint;
  assets: bigint;
}
// Finished spans never change, so a reload asks the (rate-limited) RPC only for the newest one.
const finished = new Map<string, Net>();
const MAX_CACHED = 5_000;
const spanKey = (vault: YieldVault, owner: string, from: number) => `${vault.chain}:${vault.address}:${owner}:${from}`.toLowerCase();

/**
 * Deposits minus withdrawals in one span. One query covers both events: the second indexed address is the owner of a
 * deposit and the receiver of a withdrawal. A withdrawal paid to someone else is therefore missed, which leaves shares
 * unexplained and makes the interest unknown rather than wrong.
 */
async function netInSpan(client: PublicClient, vault: YieldVault, owner: `0x${string}`, from: number, latest: number): Promise<Net> {
  const to = Math.min(from + MAX_SPAN - 1, latest);
  const key = spanKey(vault, owner, from);
  const raw = await client.request({
    method: 'eth_getLogs',
    params: [{ address: vault.address, topics: [EVENT_TOPICS, null, padHex(owner, { size: 32 })], fromBlock: numberToHex(from), toBlock: numberToHex(to) }],
  });
  const net: Net = { shares: BigInt(0), assets: BigInt(0) };
  for (const log of parseEventLogs({ abi: EVENTS, logs: raw as RpcLog[] as never, strict: true }) as { eventName: string; args: { owner: string; assets: bigint; shares: bigint } }[]) {
    if (log.args.owner.toLowerCase() !== owner.toLowerCase()) continue;
    const sign = log.eventName === 'Deposit' ? BigInt(1) : BigInt(-1);
    net.shares += sign * log.args.shares;
    net.assets += sign * log.args.assets;
  }
  if (from + MAX_SPAN - 1 < latest - FINAL_AFTER) {
    if (finished.size >= MAX_CACHED) finished.clear();
    finished.set(key, net);
  }
  return net;
}

/**
 * Net assets put in for the shares held now, or null when the events do not account for exactly those shares. Reads
 * back from the newest block and stops once every share is explained: before that point the wallet held none, so only
 * the current deposit counts. Most deposits need one or two queries, which matters on a rate-limited RPC.
 */
async function netDeposited(client: PublicClient, vault: YieldVault, owner: `0x${string}`, shares: bigint, latest: number): Promise<bigint | null> {
  const spans = Math.floor((latest - vault.fromBlock) / MAX_SPAN);
  const sum: Net = { shares: BigInt(0), assets: BigInt(0) };
  try {
    let queries = 0;
    for (let i = spans; i >= 0; i--) {
      const from = vault.fromBlock + i * MAX_SPAN;
      let n = finished.get(spanKey(vault, owner, from));
      if (!n) {
        if (++queries > MAX_QUERIES) return null;
        n = await netInSpan(client, vault, owner, from, latest);
      }
      sum.shares += n.shares;
      sum.assets += n.assets;
      if (sum.shares === shares) return sum.assets;
    }
  } catch {
    // Not served right now. Finished spans are kept, so the next try gets further.
  }
  return null;
}

async function readVault(client: PublicClient, vault: YieldVault, owner: `0x${string}`): Promise<PortfolioYield | null> {
  // Never read a same-address vault on the wrong network.
  if ((await client.getChainId()) !== BAG_CHAINS[vault.chain].chainId) throw new Error(`RPC for ${vault.chain} answers for another chain`);
  const blockNumber = await client.getBlockNumber();
  const read = { address: vault.address, abi: erc4626Abi, blockNumber } as const;
  const shares = await client.readContract({ ...read, functionName: 'balanceOf', args: [owner] });
  if (shares === BigInt(0)) return null;
  const [assets, deposited, price] = await Promise.all([
    client.readContract({ ...read, functionName: 'convertToAssets', args: [shares] }),
    netDeposited(client, vault, owner, shares, Number(blockNumber)),
    getDisplayPriceProvider()
      .getPrice({ chain: vault.chain, address: vault.asset.address })
      .then((p) => p.price)
      .catch(() => null),
  ]);
  const usd = (raw: bigint) =>
    price === null ? null : formatDec((parseDec(rawToDecimalString(raw, vault.asset.decimals)) * parseDec(price)) / BigInt(10) ** BigInt(18));
  return {
    id: `${vault.chain}:${vault.address.toLowerCase()}`,
    network: vault.chain,
    testnet: false,
    name: vault.name,
    assetSymbol: vault.asset.symbol,
    value: usd(assets),
    earned: deposited === null ? null : usd(assets - deposited),
  };
}

export async function loadYieldPortfolio(user: { walletAddress: string }, vaults: readonly YieldVault[] = YIELD_VAULTS): Promise<PortfolioPart> {
  const results = await Promise.allSettled(vaults.map((v) => readVault(getChainPublicClient(v.chain), v, user.walletAddress as `0x${string}`)));
  const part: PortfolioPart = { networks: [], positions: [], yields: [] };
  results.forEach((r, i) => {
    const { chain, name } = vaults[i];
    if (r.status === 'fulfilled' && r.value === null) return;
    const failed = r.status === 'rejected';
    part.networks.push({ id: chain, name: BAG_CHAINS[chain].name, testnet: false, status: failed ? 'ERROR' : 'OK', ...(failed ? { note: `${name} could not be read right now.` } : {}) });
    if (r.status === 'fulfilled' && r.value) part.yields.push(r.value);
  });
  return part;
}
