// Tables built from the files the app itself uses, so an address or a status here cannot differ from the app's.
import { readFileSync } from 'node:fs';
import { AUTOMATION_DEPLOYMENTS } from '../../lib/automation/deployments';
import { DEPLOYMENTS, type BagContract } from '../../lib/config/deployments';
import { TEST_STOCKS } from '../../lib/config/test-tokens';
import { YIELD_VAULTS } from '../../lib/config/yield-vaults';
import { FEATURES, LANDING_NETWORKS, STATE_LABEL } from '../../lib/landing/feature-status';

const stellar = JSON.parse(readFileSync(new URL('../../stellar/app/public/deployment.json', import.meta.url), 'utf8'));

const EXPLORER = {
  robinhood: 'https://explorer.testnet.chain.robinhood.com/address/',
  base: 'https://sepolia.basescan.org/address/',
  arbitrum: 'https://sepolia.arbiscan.io/address/',
} as const;
type Chain = keyof typeof EXPLORER;
const CHAINS = Object.keys(EXPLORER) as Chain[];
const NAME: Record<Chain, string> = { robinhood: 'Robinhood Chain Testnet', base: 'Base Sepolia', arbitrum: 'Arbitrum Sepolia' };

const CONTRACTS: Record<BagContract, [string, string]> = {
  factory: ['BagFactory', 'Creates a basket, signed by its creator'],
  strategyRegistry: ['StrategyRegistry', 'Records the fingerprint of every basket version'],
  strategyCompositions: ['StrategyCompositions', 'Records the assets and weights of a version'],
  composer: ['BagComposer', 'Runs all swaps of a trade as one transaction'],
  steps: ['BagSteps', 'Runs swaps, baskets and deposits one after another'],
  redeemSettlement: ['RedeemSettlement', 'Sells a basket and pays the creator’s share'],
  creatorRewardsVault: ['CreatorRewardsVault', 'Pays recorded creator rewards'],
  arrival: ['BagArrival', 'Buys a basket with money from another network'],
  courier: ['BagCourier', 'Sends ETH over LayerZero'],
  landing: ['BagLanding', 'Receives a Circle payment and buys the basket at once'],
};

const row = (...cells: string[]) => `| ${cells.join(' | ')} |`;
const table = (head: string[], rows: string[][]) => [row(...head), row(...head.map(() => '---')), ...rows.map((r) => row(...r))].join('\n');
const link = (url: string, address: string) => `[\`${address}\`](${url}${address})`;
const soroban = (address: string) => link('https://stellar.expert/explorer/testnet/contract/', address);

function evmContracts(chain: Chain): string {
  const own = (Object.keys(CONTRACTS) as BagContract[]).flatMap((id) => {
    const address = DEPLOYMENTS[chain][id];
    return address ? [[`**${CONTRACTS[id][0]}**<br>${CONTRACTS[id][1]}`, link(EXPLORER[chain], address)]] : [];
  });
  const auto = AUTOMATION_DEPLOYMENTS[chain];
  own.push(['**BagDcaExecutor**<br>Automatic buying', link(EXPLORER[chain], auto.DCA.address)]);
  own.push(['**BagRebalanceExecutor**<br>Automatic rebalancing', link(EXPLORER[chain], auto.REBALANCE.address)]);
  for (const v of YIELD_VAULTS.filter((y) => y.chain === chain)) own.push([`**${v.name}**<br>Pays test interest, lends nothing`, link(EXPLORER[chain], v.address)]);
  return table(['Contract', 'Address'], own);
}

const TABLES: Record<string, () => string> = {
  contracts: () => CHAINS.map((c) => `## ${NAME[c]}\n\n${evmContracts(c)}`).join('\n\n'),
  'stellar-contracts': () =>
    table(['Contract', 'Address'], [
      ['**Registry**<br>Publishes baskets and turns a purchase into swaps', soroban(stellar.registry)],
      ['**Composer**<br>Runs up to 8 swaps in one transaction', soroban(stellar.composer)],
      ['**Strategy**<br>Octopus: one payment over baskets and lending', soroban(stellar.strategies.address)],
      ['**Autopilot**<br>Automatic buying and rebalancing', soroban(stellar.autopilot.address)],
      ['**Arrival**<br>Buys a basket with money from another network', soroban(stellar.arrival)],
      [`**${stellar.venue.name} router**<br>Not BAG’s: the exchange that is used`, soroban(stellar.venue.address)],
      ...stellar.strategies.pools.map((p: { name: string; address: string }) => [`**${p.name} pool**<br>Not BAG’s: the lending pool that is used`, soroban(p.address)]),
    ]),
  'test-tokens': () =>
    table(['Token', 'Network', 'Address'], [
      ...TEST_STOCKS.map((t) => [`**${t.symbol}** ${t.name}`, NAME[t.chain], link(EXPLORER[t.chain], t.address)]),
      ...stellar.tokens.map((t: { symbol: string; name: string; address: string }) => [`**${t.symbol}** ${t.name}`, 'Stellar Testnet', soroban(t.address)]),
    ]),
  'feature-status': () =>
    table(['Feature', ...LANDING_NETWORKS.map((n) => n.name)], FEATURES.map((f) => [f.name, ...LANDING_NETWORKS.map((n) => STATE_LABEL[f.states[n.id]])])),
  'feature-notes': () => FEATURES.flatMap((f) => (f.note ? [`- **${f.name}.** ${f.note}`] : [])).join('\n'),
};

/** Replaces every `<!-- table: name -->` line. An unknown name stops the build. */
export function expandTables(source: string): string {
  return source.replace(/^<!-- table: ([\w-]+) -->$/gm, (_, name: string) => {
    if (!TABLES[name]) throw new Error(`Unknown table "${name}"`);
    return TABLES[name]();
  });
}
