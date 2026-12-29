/**
 * Opens and closes an Octopus position on a test network with the app's own planner and ledger: ETH into every arm,
 * half of it back, one arm back, then the rest. docs/OCTOPUS.md. Test networks only (lib/config/chains.ts has no other).
 *
 *   npx tsx scripts/testnet-octopus.ts <robinhood|base|arbitrum>          # on a local copy; sends nothing
 *   npx tsx scripts/testnet-octopus.ts <...> --live                       # on the test network itself
 *
 * --live reads BAG_TESTNET_PRIVATE_KEY (.env.local, never committed): a wallet that only ever holds test ETH.
 */
import './load-env';
import assert from 'node:assert/strict';
import { network } from 'hardhat';
import { createPublicClient, createWalletClient, formatEther, formatUnits, http, parseEther, type Hex, type PublicClient, type WalletClient } from 'viem';
import { nonceManager, privateKeyToAccount } from 'viem/accounts';
import { routeSearch, type ComposeDeps } from '../lib/bag-composer/compose';
import { ownComposerAddress } from '../lib/bag-composer/config';
import { BAG_CHAINS, isBagChain } from '../lib/config/chains';
import { AAVE_ARM, builtInArms, presetsFor } from '../lib/strategy/catalog';
import { applyKept, applyReceipt, dropEmptied, isEmpty, payToken, type PayWith, type Position } from '../lib/strategy/ledger';
import { planClose, planOpen, type StrategyCall } from '../lib/strategy/plan';
import { aaveStatus, readHoldings } from '../lib/strategy/reads';

const ZERO = BigInt(0);
const ANY_IMPACT = 10_000;

async function main() {
  const [chain = ''] = process.argv.slice(2);
  if (!isBagChain(chain)) throw new Error('usage: testnet-octopus.ts <robinhood|base|arbitrum> [--live]');
  const live = process.argv.includes('--live');
  const { viemChain, publicRpcUrls, explorerUrl } = BAG_CHAINS[chain];
  const url = process.env.BAG_TESTNET_RPC_URL || publicRpcUrls[0];
  let client: PublicClient;
  let wallet: WalletClient;
  if (live) {
    const secret = process.env.BAG_TESTNET_PRIVATE_KEY as Hex | undefined;
    if (!secret) throw new Error('--live needs BAG_TESTNET_PRIVATE_KEY.');
    client = createPublicClient({ chain: viemChain, transport: http(url, { retryCount: 6 }) }) as PublicClient;
    wallet = createWalletClient({ account: privateKeyToAccount(secret, { nonceManager }), chain: viemChain, transport: http(url, { retryCount: 6 }) });
  } else {
    const { viem } = await network.create({ network: 'testnetFork', override: { forking: { url } } } as never);
    client = (await viem.getPublicClient()) as unknown as PublicClient;
    // Hardhat cannot run calls on the forked block itself, only on the ones after it.
    await (await viem.getTestClient()).mine({ blocks: 1 });
    wallet = (await viem.getWalletClients())[0] as unknown as WalletClient;
  }
  const owner = wallet.account!.address;
  const composer = ownComposerAddress(chain)!;
  const deps: ComposeDeps = { client, composer, search: routeSearch(chain, client), now: () => Date.now() + (live ? 0 : 3_600_000), referenceImpactBps: async () => null };
  const started = await client.getBalance({ address: owner });
  console.log(`${chain}, ${live ? 'LIVE' : 'local copy'}, wallet ${owner}, ${formatEther(started)} test ETH`);

  const send = async (p: Position, flow: Parameters<typeof applyReceipt>[2], calls: StrategyCall[]): Promise<Position> => {
    for (const c of calls) {
      const hash = await wallet.sendTransaction({ to: c.to, data: c.data, value: c.value } as never);
      const receipt = await client.waitForTransactionReceipt({ hash, timeout: 180_000 });
      if (receipt.status !== 'success') throw new Error(`${c.label} failed: ${hash}`);
      console.log(`OK   ${c.label}: ${receipt.gasUsed} gas${live ? ` ${explorerUrl}/tx/${hash}` : ''}`);
      p = applyReceipt(p, composer, flow, receipt);
      if (live) await new Promise((done) => setTimeout(done, 2_500));
    }
    return p;
  };

  const lending = builtInArms(chain).find((a) => a.kind === 'AAVE');
  const aave = lending?.kind === 'AAVE' ? await aaveStatus(client, chain, lending.asset) : null;
  const full = aave && (!aave.open || aave.room === ZERO) ? [AAVE_ARM] : [];
  if (full.length > 0) console.log('     Aave takes no deposits right now: its share goes to the vault');
  const arms = builtInArms(chain).filter((a) => !full.includes(a.id));
  const mix = presetsFor(chain, full).find((s) => s.id === 'octopus')!.mix;

  const trial = async (pay: PayWith, amount: bigint) => {
    const money = payToken(chain, pay);
    const show = (n: bigint) => `${formatUnits(n, money.decimals)} ${money.symbol}`;
    const weighted = arms.map((arm) => ({ arm, weightBps: mix[arm.id] * 100 }));
    const open = await planOpen(deps, { chain, owner, pay, amount, arms: weighted, maxImpactBps: ANY_IMPACT });
    let p: Position = { id: '1', chain, name: 'trial', pay, createdAt: 0, putIn: ZERO, takenOut: ZERO, txs: [], arms: arms.map((arm) => ({ arm, units: ZERO, tokens: {} })) };
    p = applyKept(await send(p, open.flow, open.calls), open.flow, 'OPEN');
    assert.equal(p.putIn, amount, 'what went in must be exactly what was paid');
    const close = async (armIds: string[], shareBps: number) => {
      const holdings = await readHoldings(client, owner, p, [p]);
      assert(holdings.complete, 'the wallet holds less than the record says');
      const plan = await planClose(deps, { position: p, owner, holdings, armIds, shareBps, maxImpactBps: ANY_IMPACT });
      const before = p.takenOut;
      p = dropEmptied(applyKept(await send(p, plan.flow, plan.calls), plan.flow, 'CLOSE'), plan.emptied);
      assert(p.takenOut - before >= plan.minimum, 'less came back than the guaranteed minimum');
      console.log(`     back ${show(p.takenOut - before)}, expected ${show(plan.expected)}`);
    };
    const all = arms.map((a) => a.id);
    await close(all, 5_000);
    await close([all[all.length - 1]], 10_000);
    await close(all, 10_000);
    assert(isEmpty(p));
    console.log(`OK   ${pay}: put in ${show(p.putIn!)}, took out ${show(p.takenOut)}`);
    return p.takenOut;
  };

  await trial('NATIVE', parseEther(process.env.BAG_TESTNET_AMOUNT || '0.0001'));
  if (!live) {
    // The stablecoin for the second trial comes from a swap of its own.
    const stable = payToken(chain, 'STABLE');
    const { composePurchase } = await import('../lib/bag-composer/compose');
    const buy = await composePurchase({ chain, signerAddress: owner, slippageBps: 100, maxPriceImpactBps: ANY_IMPACT, inputTokenAddress: payToken(chain, 'NATIVE').address, inputAmountRaw: parseEther('0.0005').toString(), legs: [{ ...stable, weightBps: 10_000 }] }, deps);
    const tx = buy.transactionRequest;
    await client.waitForTransactionReceipt({ hash: await wallet.sendTransaction({ to: tx.to, data: tx.data, value: BigInt(tx.value) } as never) });
    await trial('STABLE', BigInt(400_000));
  }
  console.log(`spent ${formatEther(started - (await client.getBalance({ address: owner })))} test ETH in all, fees included`);
}

main().then(() => process.exit(0), (e) => {
  const { shortMessage, details, message } = e as { shortMessage?: string; details?: string; message: string };
  console.error([shortMessage ?? message, details].filter(Boolean).join('\n').slice(0, 1200));
  process.exit(1);
});
