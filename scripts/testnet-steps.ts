/**
 * Puts BagSteps on a test network and runs chains of steps through it with the app's own planner. docs/STEPS.md.
 *
 *   npx hardhat compile
 *   npx tsx scripts/testnet-steps.ts try <robinhood|base|arbitrum>       # one-network chain on a local copy; sends nothing
 *   npx tsx scripts/testnet-steps.ts deploy <robinhood|base|arbitrum>    # deploys on the test network itself
 *   npx tsx scripts/testnet-steps.ts run <robinhood|base|arbitrum>       # the same chain on the test network itself
 *   npx tsx scripts/testnet-steps.ts cross <from> <to>                   # a chain over two test networks
 *
 * The last three read BAG_TESTNET_PRIVATE_KEY: a wallet that only ever holds test ETH.
 * BAG_STEPS_ETH sets the ETH a chain starts with (default 0.0003). Test networks only: any other chain id is refused.
 */
import './load-env';
import assert from 'node:assert/strict';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { network } from 'hardhat';
import { createWalletClient, erc20Abi, formatEther, getAddress, http, parseEther, zeroAddress, type Abi, type Hex, type PublicClient, type WalletClient } from 'viem';
import { nonceManager, privateKeyToAccount } from 'viem/accounts';
import { ownComposerAddress } from '../lib/bag-composer/config';
import { createRouteQuoter } from '../lib/bag-composer/quoter';
import { COMPOSER_TESTNETS } from '../lib/bag-composer/testnets';
import { BAG_CHAINS, type BagChain } from '../lib/config/chains';
import { TEST_STOCKS } from '../lib/config/test-tokens';
import { YIELD_VAULTS } from '../lib/config/yield-vaults';
import { aaveMarket } from '../lib/lending/aave-markets';
import { follow, loadFlow, nextAction, planSteps, prepareNext, quoteFlow, recordRun, recordSent, saveFlow, startFlow, stepsDeps, type LocalStep, type Step, type StepCall } from '../lib/steps';

const TESTNET: Record<BagChain, keyof typeof COMPOSER_TESTNETS> = { robinhood: 'robinhood-testnet', base: 'base-sepolia', arbitrum: 'arbitrum-sepolia' };
const ETH = parseEther(process.env.BAG_STEPS_ETH || '0.0003');
const RECORD = '/tmp/bag-steps-flow.json';
const artifact = JSON.parse(readFileSync('artifacts/contracts/steps/BagSteps.sol/BagSteps.json', 'utf8')) as { abi: Abi; bytecode: Hex };
const isChain = (x: string | undefined): x is BagChain => x === 'robinhood' || x === 'base' || x === 'arbitrum';
const show = (v: unknown) => JSON.stringify(v, (_, x) => (typeof x === 'bigint' ? x.toString() : x));

const constructorArgs = (chain: BagChain) => [ownComposerAddress(chain)!, aaveMarket(chain)?.pool ?? zeroAddress, YIELD_VAULTS.filter((v) => v.chain === chain).map((v) => v.address)];

/** ETH to the stablecoin, a part lent where Aave takes it, half of the rest in the vault, a basket with what is left. */
function chainOn(chain: BagChain, swapFirst: boolean): LocalStep[] {
  const { stable } = COMPOSER_TESTNETS[TESTNET[chain]].venues;
  const stocks = TEST_STOCKS.filter((t) => t.chain === chain);
  const lends = aaveMarket(chain)?.reserves.some((r) => r.asset.toLowerCase() === stable.toLowerCase());
  return [
    ...(swapFirst ? [{ kind: 'SWAP', token: stable, symbol: 'stablecoin' } as const] : []),
    ...(lends ? [{ kind: 'LEND', shareBps: 3000 } as const] : []),
    { kind: 'VAULT', vault: YIELD_VAULTS.find((v) => v.chain === chain)!.address, shareBps: 5000 },
    { kind: 'BUY', tokens: stocks.map((t, i) => ({ address: t.address, symbol: t.symbol, weightBps: i === 0 ? 10_000 - 3333 * (stocks.length - 1) : 3333 })) },
  ];
}

function sender(wallet: WalletClient, pub: PublicClient, explorer: string | null) {
  return async (label: string, sent: Promise<Hex>) => {
    const hash = await sent;
    const receipt = await pub.waitForTransactionReceipt({ hash, timeout: 180_000 });
    if (receipt.status !== 'success') throw new Error(`${label} failed: ${hash}`);
    console.log(`OK   ${label}: ${receipt.gasUsed} gas${explorer ? ` ${explorer}/tx/${hash}` : ''}`);
    if (explorer) await new Promise((r) => setTimeout(r, 3_000)); // the other nodes behind the balancer
    return receipt;
  };
}

function live(chain: BagChain) {
  const key = process.env.BAG_TESTNET_PRIVATE_KEY as Hex | undefined;
  if (!key) throw new Error('BAG_TESTNET_PRIVATE_KEY is missing.');
  const { viemChain, publicRpcUrls } = BAG_CHAINS[chain];
  return createWalletClient({ account: privateKeyToAccount(key, { nonceManager }), chain: viemChain, transport: http(publicRpcUrls[0], { retryCount: 4 }) });
}

const sendAll = async (wallet: WalletClient, mined: ReturnType<typeof sender>, calls: StepCall[]) => {
  let receipt;
  for (const c of calls) receipt = await mined(c.label, wallet.sendTransaction({ to: c.to, data: c.data, value: c.value } as never));
  return receipt!;
};

async function tryLocal(chain: BagChain) {
  const { rpcUrl, venues } = COMPOSER_TESTNETS[TESTNET[chain]];
  const { viem } = await network.create({ network: 'testnetFork', override: { forking: { url: rpcUrl } } } as never);
  const pub = (await viem.getPublicClient()) as unknown as PublicClient;
  const wallet = (await viem.getWalletClients())[0] as unknown as WalletClient;
  const mined = sender(wallet, pub, null);
  const me = wallet.account!.address;
  const steps = getAddress((await mined('deploy BagSteps', wallet.deployContract({ ...artifact, args: constructorArgs(chain) } as never))).contractAddress!);
  const deps = { client: pub, composer: ownComposerAddress(chain)!, steps, search: { chain, venues, quote: createRouteQuoter(pub, venues), gasPrice: () => pub.getGasPrice() }, now: () => Date.now() + 3_600_000, referenceImpactBps: async () => null };
  const balance = (token: Hex, who = me) => pub.readContract({ address: token, abi: erc20Abi, functionName: 'balanceOf', args: [who] });
  const plan = await planSteps(deps, { owner: me, money: { network: chain, token: zeroAddress, amount: ETH }, steps: chainOn(chain, true), maxImpactBps: 5000 });
  const tokens = plan.gains.map((g) => (g.place && g.place !== 'AAVE' ? g.place : g.place ? aaveMarket(chain)!.reserves.find((r) => r.asset.toLowerCase() === g.token.toLowerCase())!.aToken : (g.token as Hex)));
  const before = await Promise.all(tokens.map((t) => balance(t)));
  await sendAll(wallet, mined, plan.calls);
  for (const [i, g] of plan.gains.entries()) {
    const got = (await balance(tokens[i])) - before[i];
    assert.ok(got > BigInt(0), `${g.symbol ?? g.place} did not arrive`);
    console.log(`     ${g.symbol ?? (g.place === 'AAVE' ? 'Aave' : 'vault')}: ${got}, quoted ${g.expected}`);
    assert.equal(await balance(g.token as Hex, steps), BigInt(0));
  }
  assert.equal(await balance(venues.stable, steps), BigInt(0));
  console.log('OK   nothing was left in the contract');
}

async function runFlow(first: BagChain, steps: Step[], resume: boolean) {
  const me = live(first).account.address;
  const owners = { evm: me };
  const limits = { maxImpactBps: 5000 };
  let f = resume ? loadFlow(readFileSync(RECORD, 'utf8')) : startFlow(`${Date.now()}`, Date.now(), { network: first, token: zeroAddress, amount: ETH }, steps);
  if (!resume) {
    const q = await quoteFlow(f.from, steps, owners, limits);
    for (const s of q.stages) console.log(s.kind === 'RUN' ? `plan RUN on ${s.network}: ${show(s.plan.gains)} left ${show(s.plan.left)}; simulated ${show(s.simulated)}` : `plan SEND with ${s.route.legs[0].bridge}, arrives ${s.route.received.amountRaw}, costs ${s.route.costBps} bps`);
    console.log(`plan ${q.signatures} signatures, about ${q.seconds} s on the way`);
  }
  for (;;) {
    writeFileSync(RECORD, saveFlow(f)); // what the app keeps in the browser; every turn reads it back
    f = loadFlow(readFileSync(RECORD, 'utf8'));
    const action = nextAction(f);
    if (action.kind === 'DONE') break;
    if (action.kind === 'WAIT') {
      const chain = action.transfer.to as BagChain;
      const { flow, status } = await follow(f);
      f = flow;
      if (status?.state === 'needsClaim' && status.claim.kind === 'evm') {
        const wallet = live(chain);
        const { to, data, value } = status.claim;
        await sender(wallet, stepsDeps(chain).client, BAG_CHAINS[chain].viemChain.blockExplorers!.default.url)(status.claim.label, wallet.sendTransaction({ to, data, value: BigInt(value) } as never));
      } else if (f.transfer) await new Promise((r) => setTimeout(r, 10_000));
      continue;
    }
    const chain = action.money.network as BagChain;
    const wallet = live(chain);
    const mined = sender(wallet, stepsDeps(chain).client, BAG_CHAINS[chain].viemChain.blockExplorers!.default.url);
    const stage = await prepareNext(f, owners, limits);
    if (stage?.kind === 'RUN') {
      console.log(`     simulated on ${chain}: ${show(stage.simulated)}`);
      f = recordRun(f, stage, stepsDeps(chain).steps, me, await sendAll(wallet, mined, stage.plan.calls));
    } else if (stage) {
      const calls = stage.route.legs[0].calls.map((c) => { if (c.kind !== 'evm') throw new Error('Stellar needs another wallet.'); return { to: c.to, data: c.data, value: BigInt(c.value), label: c.label }; });
      f = recordSent(f, stage, (await sendAll(wallet, mined, calls)).transactionHash);
    }
  }
  console.log(`OK   done; left over: ${show(f.money)}`);
}

async function main() {
  const [mode, a, b] = process.argv.slice(2);
  if (!isChain(a) || !['try', 'deploy', 'run', 'cross', 'resume'].includes(mode)) throw new Error('usage: testnet-steps.ts <try|deploy|run> <network>, cross <from> <to>, or resume <first network>');
  if (mode === 'try') return tryLocal(a);
  const wallet = live(a);
  const pub = (await import('../lib/bridge-router/networks')).evm(a).client;
  assert.equal(await pub.getChainId(), COMPOSER_TESTNETS[TESTNET[a]].chainId, 'the node is on another chain');
  console.log(`${a}, LIVE, wallet ${wallet.account.address}, ${formatEther(await pub.getBalance({ address: wallet.account.address }))} test ETH`);
  if (mode === 'deploy') {
    const receipt = await sender(wallet, pub, BAG_CHAINS[a].viemChain.blockExplorers!.default.url)('deploy BagSteps', wallet.deployContract({ ...artifact, args: constructorArgs(a) } as never));
    return console.log(`     BagSteps ${receipt.contractAddress}`);
  }
  if (mode === 'resume' && !existsSync(RECORD)) throw new Error('Nothing to resume.');
  if (mode === 'cross') {
    if (!isChain(b)) throw new Error('Name the second network.');
    const { stable } = COMPOSER_TESTNETS[TESTNET[a]].venues;
    // Keep a part on the first network, send the rest over, and carry on there.
    const vault = YIELD_VAULTS.find((v) => v.chain === a)!.address;
    return runFlow(a, [{ kind: 'SWAP', token: stable, symbol: 'stablecoin' }, { kind: 'VAULT', vault, shareBps: 2000 }, { kind: 'BRIDGE', to: b, asset: 'stable' }, ...chainOn(b, false)], false);
  }
  return runFlow(a, chainOn(a, true), mode === 'resume');
}

main().then(() => process.exit(0), (e) => {
  console.error((e as Error).message.split('\n').slice(0, 8).map((l) => l.slice(0, 300)).join('\n'));
  process.exit(1);
});
