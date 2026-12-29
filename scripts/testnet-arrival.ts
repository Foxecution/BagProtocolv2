/**
 * Moves test money between BAG's networks over the route the bridge router ranks first, and can buy a basket with it.
 *
 *   npx tsx scripts/testnet-arrival.ts quote <from> <to>    # compares the routes and sends nothing
 *   npx tsx scripts/testnet-arrival.ts move <from> <to>
 *   npx tsx scripts/testnet-arrival.ts buy <from> <to>      # base, arbitrum or robinhood as <to>; Stellar has stellar/scripts/cross-chain.mjs
 *   npx tsx scripts/testnet-arrival.ts swap <network>       # turns ETH into its stablecoin, or back with --asset stable
 *   npx tsx scripts/testnet-arrival.ts deploy <network>     # after npx hardhat compile; prints addresses for lib/config/deployments.ts
 *                                                         # --only BagArrival|BagCourier|BagLanding
 *
 * --asset stable|eth  what is paid (stable), --want stable|eth  what should arrive (the same), --amount 0.5
 * --via across        only this bridge, --payment <hash>  finish a transfer that was interrupted
 * --basket 0x…:6000,0x…:4000  instead of the three test stocks, --slippage 300  in 1/100 of a percent
 * --delivered  between Base and Arbitrum: Circle delivers and the basket is bought on arrival, with nothing signed there
 * --fail  a purchase that cannot succeed, then its refund
 *
 * EVM_KEY_FILE: JSON with `key`. STELLAR_KEY_FILE: JSON with `secret`, needed for Stellar; made when missing. Wallets
 * that only ever hold test money. docs/BRIDGE_ROUTER.md, docs/BAG_ARRIVAL.md.
 */
import { randomBytes } from 'node:crypto';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { Asset as StellarAsset, BASE_FEE, Keypair, Operation, TransactionBuilder, rpc, xdr } from '@stellar/stellar-sdk';
import { createWalletClient, erc20Abi, formatUnits, getAddress, http, parseUnits, toHex, zeroAddress, type Abi, type Hex } from 'viem';
import { nonceManager, privateKeyToAccount } from 'viem/accounts';
import { BAG_ARRIVAL_ABI, decodeOrder, encodeOrder, planShares, type ArrivalOrder } from '../lib/bag-arrival/order';
import { BAG_COMPOSER_ABI } from '../lib/bag-composer/abi';
import { findRoutes } from '../lib/bag-composer/router';
import { COMPOSER_TESTNETS } from '../lib/bag-composer/testnets';
import { quote, status, type Asset, type Call, type Leg, type NetworkId, type RouteOption, type TransferRef } from '../lib/bridge-router';
import { cctpChain, evm, isEvm, type EvmId } from '../lib/bridge-router/networks';
import { DEPLOYMENTS, type BagContract } from '../lib/config/deployments';
import { TEST_STOCKS } from '../lib/config/test-tokens';
import { CHAINS } from '../packages/stellar-bridge/src/index';

const ZERO = BigInt(0);
const EXPLORER = { base: 'https://sepolia.basescan.org/tx/', arbitrum: 'https://sepolia.arbiscan.io/tx/', robinhood: `${COMPOSER_TESTNETS['robinhood-testnet'].explorer}/tx/`, stellar: 'https://stellar.expert/explorer/testnet/tx/' };
const sleep = (ms: number) => new Promise((done) => setTimeout(done, ms));
const option = (flag: string) => (process.argv.includes(flag) ? process.argv[process.argv.indexOf(flag) + 1] : undefined);
const SLIPPAGE_BPS = Number(option('--slippage') ?? 300);
const has = (flag: string) => process.argv.includes(flag);
const soon = () => BigInt(Math.floor(Date.now() / 1000) + 7_200);
const log = (network: NetworkId, label: string, hash: string) => console.log(`OK   ${network}: ${label}  ${EXPLORER[network]}${hash}`);

function network(name: string): NetworkId {
  if (!Object.hasOwn(EXPLORER, name)) throw new Error(`Unknown network ${name}. Use ${Object.keys(EXPLORER).join(', ')}.`);
  return name as NetworkId;
}
const asset = (flag: string, otherwise: Asset): Asset => {
  const value = option(flag) ?? otherwise;
  if (value !== 'stable' && value !== 'eth') throw new Error(`${flag} is stable or eth.`);
  return value;
};
const decimals = (n: NetworkId, a: Asset) => (a === 'eth' ? 18 : n === 'stellar' ? 7 : 6);

// EVM wallet
const account = privateKeyToAccount((JSON.parse(readFileSync(process.env.EVM_KEY_FILE ?? '', 'utf8')) as { key: Hex }).key, { nonceManager });
const walletOn = (id: EvmId) => {
  const { client } = evm(id);
  return createWalletClient({ account, chain: client.chain!, transport: http(client.chain!.rpcUrls.default.http[0], { retryCount: 6 }) });
};
async function mined(id: EvmId, label: string, sent: Promise<Hex>) {
  const hash = await sent;
  const receipt = await evm(id).client.waitForTransactionReceipt({ hash, timeout: 180_000 });
  if (receipt.status !== 'success') throw new Error(`${label} failed: ${hash}`);
  log(id, label, hash);
  await sleep(3_000); // public nodes lag behind each other
  return receipt;
}
function contract(id: EvmId, which: BagContract): Hex {
  const address = DEPLOYMENTS[id][which];
  if (!address) throw new Error(`No ${which} on ${id} yet.`);
  return getAddress(address);
}

// Stellar wallet
const STELLAR_USDC = new StellarAsset('USDC', 'GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5');
const server = new rpc.Server('https://soroban-testnet.stellar.org');
let stellarKey: Keypair | undefined;
async function stellarWallet(): Promise<Keypair> {
  if (stellarKey) return stellarKey;
  const file = process.env.STELLAR_KEY_FILE;
  if (!file) throw new Error('Set STELLAR_KEY_FILE.');
  if (existsSync(file)) return (stellarKey = Keypair.fromSecret((JSON.parse(readFileSync(file, 'utf8')) as { secret: string }).secret));
  stellarKey = Keypair.random();
  writeFileSync(file, JSON.stringify({ secret: stellarKey.secret() }), { mode: 0o600 });
  await server.fundAddress(stellarKey.publicKey());
  await sendStellar('accept USDC', Operation.changeTrust({ asset: STELLAR_USDC }), false);
  return stellarKey;
}
async function sendStellar(label: string, op: xdr.Operation, contractCall = true): Promise<string> {
  const key = await stellarWallet();
  const draft = new TransactionBuilder(await server.getAccount(key.publicKey()), { fee: `${Number(BASE_FEE) * 100}`, networkPassphrase: CHAINS.testnet.stellar.passphrase }).addOperation(op).setTimeout(120).build();
  const tx = contractCall ? await server.prepareTransaction(draft) : draft;
  tx.sign(key);
  const sent = await server.sendTransaction(tx);
  const done = await server.pollTransaction(sent.hash, { attempts: 40 });
  if (done.status !== 'SUCCESS') throw new Error(`${label} failed: ${sent.hash}`);
  log('stellar', label, sent.hash);
  return sent.hash;
}

const holder = async (n: NetworkId) => (isEvm(n) ? account.address : (await stellarWallet()).publicKey());
const send = async (call: Call): Promise<string> =>
  call.kind === 'stellar'
    ? sendStellar(call.label, xdr.Operation.fromXDR(call.operationXdr, 'base64'))
    : (await mined(call.network as EvmId, call.label, walletOn(call.network as EvmId).sendTransaction({ to: call.to, data: call.data, value: BigInt(call.value) }))).transactionHash;

const shown = (o: RouteOption, to: NetworkId) =>
  `${o.legs.map((l) => `${l.bridge} to ${l.to}`).join(', then ')}: ${formatUnits(BigInt(o.received.amountRaw), decimals(to, o.received.asset))} ${o.received.asset}, costs ${(o.costBps / 100).toFixed(2)}%, about ${o.seconds} s, ${o.signatures} signatures`;

interface Want { from: NetworkId; to: NetworkId; pay: Asset; want: Asset; amount: bigint; recipient?: string; payload?: Hex }

async function choose({ from, to, pay, want, amount, recipient, payload }: Want, silent = false): Promise<RouteOption> {
  const { options, unavailable } = await quote({
    from: { network: from, asset: pay, amountRaw: `${amount}` }, to: { network: to, asset: want },
    sender: await holder(from), recipient: recipient ?? (await holder(to)), middle: account.address, payload, allowExpensive: true,
  });
  if (!silent) {
    options.forEach((o, i) => console.log(`${i + 1}. ${shown(o, to)}`));
    unavailable.forEach((u) => console.log(`   ${u.bridge}: ${u.reason}`));
  }
  const best = options.find((o) => !option('--via') || o.legs[0].carrier === option('--via'));
  if (!best) throw new Error('No route.');
  return best;
}

/** Waits for a transfer and claims it when it has to be claimed. Only the payment's hash is used. */
async function finish(ref: TransferRef) {
  const started = Date.now();
  for (;;) {
    const s = await status(ref);
    if (s.state === 'needsClaim') {
      await send(s.claim);
      return s;
    }
    if (s.state === 'arrived') {
      console.log(`     ${ref.carrier} delivered within ${Math.round((Date.now() - started) / 1000)} s`);
      return s;
    }
    if (s.state !== 'pending') throw new Error(`The transfer ended as ${JSON.stringify(s)}`);
    if (Date.now() - started > 240_000) throw new Error(`Not there yet. Run again with --via ${ref.carrier} --payment ${ref.sourceTxHash}`);
    await sleep(4_000);
  }
}

/** `again` quotes the leg once more, for prices that are only good for a minute or two. */
async function run(leg: Leg, again?: () => Promise<Leg>) {
  let hash = '';
  for (let i = 0; i < leg.calls.length; i++) {
    if (again && leg.expiresAt && i === leg.calls.length - 1) leg = await again();
    hash = await send(leg.calls[i]);
  }
  return finish({ carrier: leg.carrier, from: leg.from, to: leg.to, sourceTxHash: hash });
}

const wanted = (from: NetworkId, to: NetworkId): Want => {
  const pay = asset('--asset', 'stable');
  return { from, to, pay, want: asset('--want', to === 'stellar' ? 'stable' : pay), amount: parseUnits(option('--amount') ?? (pay === 'eth' ? '0.0005' : '1'), decimals(from, pay)) };
};
const interrupted = (from: NetworkId, to: NetworkId) => {
  const sourceTxHash = option('--payment');
  return sourceTxHash ? finish({ carrier: (option('--via') ?? 'cctp') as TransferRef['carrier'], from, to, sourceTxHash }) : null;
};

/** Runs a route up to its last bridge. What is left is one direct way from the network the money is on. */
async function reachLast(ask: Want): Promise<Want> {
  const route = await choose(ask);
  if (route.legs.length === 1) return ask;
  const first = await run(route.legs[0]);
  return { ...ask, from: route.legs[0].to, pay: first.asset, amount: BigInt(first.amountRaw) };
}

async function move(from: NetworkId, to: NetworkId) {
  const done = await (interrupted(from, to) ?? reachLast(wanted(from, to)).then(async (rest) => run((await choose(rest)).legs[0])));
  console.log(`DONE ${formatUnits(BigInt(done.amountRaw), decimals(to, done.asset))} ${done.asset} on ${to}`);
}

const orderAddress = (to: EvmId, order: ArrivalOrder) => evm(to).client.readContract({ address: contract(to, 'arrival'), abi: BAG_ARRIVAL_ABI, functionName: 'addressOf', args: [order] });

async function buy(from: NetworkId, to: NetworkId) {
  if (!isEvm(to)) throw new Error('For Stellar use stellar/scripts/cross-chain.mjs.');
  const { client, stable, weth, search } = evm(to);
  const balances = (tokens: readonly Hex[], owner: Hex) => Promise.all(tokens.map((address) => client.readContract({ address, abi: erc20Abi, functionName: 'balanceOf', args: [owner] })));
  const holdings = (o: ArrivalOrder) => balances(o.shares.map((s) => s.tokenOut), o.owner);
  let before: bigint[] | undefined;
  let buysBasket = false;
  let arrived = await interrupted(from, to);
  if (!arrived) {
    const rest = await reachLast(wanted(from, to));
    const plan = (await choose(rest, true)).legs[0];
    const carrier = has('--delivered') ? 'cctp-delivered' : plan.carrier;
    const tokenIn = plan.received.asset === 'eth' ? weth : stable;
    const [a, b, c] = TEST_STOCKS.filter((s) => s.chain === to);
    const basket = (option('--basket') ?? `${a.address}:4000,${b.address}:3000,${c.address}:3000`).split(',').map((part) => ({ address: getAddress(part.split(':')[0]), weightBps: Number(part.split(':')[1]) }));
    // What will surely be there decides the order. The order decides the address the money goes to.
    const planOrder = async (arriving: string): Promise<ArrivalOrder> => {
      const minAmountIn = (BigInt(arriving) * BigInt(95)) / BigInt(100);
      const shares = await planShares(search, tokenIn, minAmountIn, basket, SLIPPAGE_BPS);
      return {
        owner: account.address, tokenIn, minAmountIn, nonce: toHex(randomBytes(32)), deadline: soon(),
        shares: has('--fail') ? shares.map((s) => ({ ...s, minOut: s.minOut * BigInt(1_000) })) : shares,
      };
    };
    const price = async (order: ArrivalOrder): Promise<Leg> => {
      const { options, unavailable } = await quote({
        from: { network: rest.from, asset: rest.pay, amountRaw: `${rest.amount}` }, to: { network: to, asset: rest.want },
        sender: await holder(rest.from), recipient: await orderAddress(to, order), payload: encodeOrder(order), basket: true, allowExpensive: true,
      });
      const leg = options.map((o) => o.legs[0]).find((l) => l.carrier === carrier && l.received.asset === plan.received.asset);
      if (!leg) throw new Error(`This route is not available: ${unavailable.map((u) => `${u.bridge}: ${u.reason}`).join(' ')}`);
      return leg;
    };
    let order = await planOrder(plan.received.minimumRaw);
    let leg = await price(order);
    // Delivery is paid from the same money, so less arrives than without it.
    if (carrier !== plan.carrier) leg = await price((order = await planOrder(leg.received.minimumRaw)));
    const checked = (l: Leg) => {
      if (BigInt(l.received.minimumRaw) < order.minAmountIn) throw new Error('The price moved. Nothing was sent.');
      return l;
    };
    before = await holdings(order);
    buysBasket = leg.buysBasket;
    arrived = await run(checked(leg), () => price(order).then(checked));
  }
  const order = decodeOrder(arrived.payload);
  const vault = await orderAddress(to, order);
  console.log(`     ${formatUnits(BigInt(arrived.amountRaw), decimals(to, arrived.asset))} ${arrived.asset} is at the order's address ${vault}`);
  const execute = { address: contract(to, 'arrival'), abi: BAG_ARRIVAL_ABI, functionName: 'execute', args: [order] } as const;

  if (has('--fail')) {
    const refused = await client.simulateContract({ ...execute, account }).then(() => null, (e: Error) => e);
    if (!refused) throw new Error('This purchase was meant to fail.');
    console.log(`OK   ${to}: the purchase is refused (${refused.message.split('\n')[0]})`);
    if (buysBasket && (await balances([order.tokenIn], vault))[0] < order.minAmountIn) throw new Error('The money did not reach the address.');
    const [had] = await balances([order.tokenIn], order.owner);
    await mined(to, 'refund to the owner', walletOn(to).writeContract({ ...execute, functionName: 'refund', args: [order, order.tokenIn] } as never));
    const [has] = await balances([order.tokenIn], order.owner);
    if (has - had < order.minAmountIn) throw new Error(`Only ${has - had} came back.`);
    console.log(`DONE ${has - had} of ${order.tokenIn} came back to the owner`);
    return;
  }
  const start = before ?? (await holdings(order));
  if (buysBasket) await sleep(3_000);
  else await mined(to, 'buy the basket', walletOn(to).writeContract(execute as never));
  const after = await holdings(order);
  order.shares.forEach((s, i) => {
    const got = after[i] - start[i];
    if (got <= ZERO || got < s.minOut) throw new Error(`Too little of ${s.tokenOut} arrived.`);
    console.log(`DONE ${got} of ${s.tokenOut} (at least ${s.minOut})`);
  });
}

async function swap(id: NetworkId) {
  if (!isEvm(id)) throw new Error('Only on Base, Arbitrum and Robinhood Chain.');
  const { stable, weth, composer, search } = evm(id);
  const pay = asset('--asset', 'eth');
  const amountIn = parseUnits(option('--amount') ?? (pay === 'eth' ? '0.0003' : '1'), decimals(id, pay));
  const [plan] = await findRoutes(search, [{ tokenIn: pay === 'eth' ? weth : stable, tokenOut: pay === 'eth' ? stable : weth, amountIn }]);
  if (!plan) throw new Error('No pool can take this.');
  const leg = { tokenIn: pay === 'eth' ? zeroAddress : stable, amountIn, tokenOut: pay === 'eth' ? stable : zeroAddress, minOut: (plan.amountOut * BigInt(97)) / BigInt(100), hops: plan.parts[0].hops };
  if (pay === 'stable') await mined(id, 'approve', walletOn(id).writeContract({ address: stable, abi: erc20Abi, functionName: 'approve', args: [composer, amountIn] } as never));
  await mined(id, `swap for about ${formatUnits(plan.amountOut, decimals(id, pay === 'eth' ? 'stable' : 'eth'))}`, walletOn(id).writeContract({ address: composer, abi: BAG_COMPOSER_ABI, functionName: 'swap', args: [[leg], soon()], value: pay === 'eth' ? amountIn : ZERO } as never));
}

async function deploy(id: NetworkId) {
  if (!isEvm(id)) throw new Error('For Stellar use stellar/scripts/deploy.mjs.');
  const put = async (which: string, args: Hex[]) => {
    const { abi, bytecode } = JSON.parse(readFileSync(`artifacts/contracts/arrival/${which}.sol/${which}.json`, 'utf8')) as { abi: Abi; bytecode: Hex };
    const { contractAddress } = await mined(id, `deploy ${which}`, walletOn(id).deployContract({ abi, bytecode, args } as never));
    console.log(`     ${id} ${which} ${contractAddress}`);
  };
  const only = option('--only');
  if (!only || only === 'BagArrival') await put('BagArrival', [contract(id, 'composer')]);
  if (!only || only === 'BagCourier') await put('BagCourier', [evm(id).endpoint, contract(id, 'composer')]);
  // Belongs to the BagArrival that lib/config/deployments.ts names.
  if (only === 'BagLanding') await put('BagLanding', [cctpChain(id)!.messageTransmitter as Hex, contract(id, 'arrival')]);
}

const JOBS: Record<string, (a: NetworkId, b: NetworkId) => Promise<unknown>> = { quote: (a, b) => choose(wanted(a, b)), move, buy, swap, deploy };
const [command = '', a = '', b] = process.argv.slice(2);
Promise.resolve()
  .then(() => {
    if (!Object.hasOwn(JOBS, command)) throw new Error(`usage: testnet-arrival.ts <${Object.keys(JOBS).join('|')}> …`);
    return JOBS[command](network(a), command === 'swap' || command === 'deploy' ? 'base' : network(b ?? ''));
  })
  .then(() => process.exit(0), (e: Error) => {
    console.error(e.message.split('\n').slice(0, 6).join('\n'));
    process.exit(1);
  });
