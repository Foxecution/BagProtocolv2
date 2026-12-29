/**
 * Moves 1 test USDC from Base Sepolia to Arbitrum Sepolia and waits until it has arrived.
 * Needs EVM_PRIVATE_KEY, a testnet-only key with a little ETH on both networks and 1 test USDC on Base Sepolia.
 * Set BURN_HASH to resume a transfer whose burn already happened. Testnet only.
 *   npx tsx packages/stellar-bridge/scripts/base-to-arbitrum.mjs
 */
import { createPublicClient, createWalletClient, erc20Abi, http } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { arbitrumSepolia, baseSepolia } from "viem/chains";
import { CHAINS, evmBurnCalls, evmMintCall, fetchAttestation, planBurn } from "../src/index.ts";

const { base, arbitrum } = CHAINS.testnet;
const account = privateKeyToAccount(process.env.EVM_PRIVATE_KEY);
const side = (chain) => ({ pub: createPublicClient({ chain, transport: http() }), wallet: createWalletClient({ account, chain, transport: http() }) });
const from = side(baseSepolia);
const to = side(arbitrumSepolia);

async function send({ pub, wallet }, label, { to, data }) {
  const hash = await wallet.sendTransaction({ to, data });
  if ((await pub.waitForTransactionReceipt({ hash, confirmations: 2 })).status !== "success") throw new Error(`${label}: reverted ${hash}`);
  console.log(`ok  ${label}  ${hash}`);
  return hash;
}
const balance = () => to.pub.readContract({ address: arbitrum.usdc, abi: erc20Abi, functionName: "balanceOf", args: [account.address] });

const burn = planBurn({ from: base, to: arbitrum, recipient: account.address, amount: 1_000_000n, maxFee: 10_000n, speed: "fast" });
const [approve, burnCall] = evmBurnCalls(burn);
let burnHash = process.env.BURN_HASH;
if (!burnHash) {
  await send(from, "Base: approve", approve);
  burnHash = await send(from, "Base: burn", burnCall);
}
let signed = null;
for (let i = 0; i < 60 && !signed; i++) {
  signed = await fetchAttestation("testnet", burn, burnHash);
  if (!signed) await new Promise((r) => setTimeout(r, 5_000));
}
if (!signed) throw new Error(`Circle has not signed yet. Resume later with BURN_HASH=${burnHash}`);
const before = await balance();
await send(to, "Arbitrum: mint", evmMintCall(burn, signed.message, signed.attestation));
console.log(`arrived ${(await balance()) - before} of ${burn.amount}, fee ${signed.decoded.feeExecuted} (USDC, 6 decimals)`);
