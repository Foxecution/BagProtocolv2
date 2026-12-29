import { bytesToHex, concat, createPublicClient, createWalletClient, encodeAbiParameters, encodeFunctionData, erc20Abi, formatEther, getContractAddress, hexToBytes, http, pad, parseAbi, parseEther, parseEventLogs, sha256, stringToHex, toHex, zeroAddress, zeroHash, type Hex } from "viem";
import { entryPoint07Abi, entryPoint07Address } from "viem/account-abstraction";
import { privateKeyToAccount, type PrivateKeyAccount } from "viem/accounts";
import { baseSepolia } from "viem/chains";
import { leanSphincsKey, type LeanSphincsKey } from "./lean-sphincs";
import { QUANTUM_ACCOUNT_BYTECODE } from "./quantum-account-bytecode";
import { storedSeed } from "./quantum-wallet";
import { el } from "./ui";

/**
 * The Base Sepolia half of the testnet wallet: an ERC-4337 account owned by a leanSPHINCS key buys test stocks through
 * BagComposer. An ordinary key, derived from the same seed, sends the transactions and pays for them.
 */
const EXPLORER = "https://sepolia.basescan.org";
/** Deployed by scripts/quantum/buy-on-testnet.ts. The account refuses to exist with any other verifier code. */
const VERIFIER = "0x436be0dA8899BC2594442e23e228eE5E05624cf9";
const COMPOSER = "0xe9a418D072d545D882Ab3f2A647cFbBec6e8f8Be";
const STOCKS: { symbol: string; address: Hex }[] = [
  { symbol: "tAAPL", address: "0x33c6Dff10b47B93aeC2Bc5AB5892394f2b8f7f1f" },
  { symbol: "tNVDA", address: "0x96ca3C4B4fB6954EA53F342191742b238a3b3B38" },
  { symbol: "tTSLA", address: "0xeEFEb126296975B693cBcbfAF0E9A29aa2B8CA9b" },
];
/** The usual CREATE2 factory: the account's address follows from its key alone. */
const FACTORY = "0x4e59b44847b379578588920cA78FbF26c0B4956C";
/** Kept back for network fees. */
const FEES = parseEther("0.00005");
const MAX_IMPACT_BPS = 500n;

const ACCOUNT_ABI = parseAbi(["struct Call { address target; uint256 value; bytes data; }", "function execute(Call[] calls)"]);
const COMPOSER_ABI = parseAbi([
  "struct Hop { uint8 venue; bool nativeEth; address tokenOut; uint24 fee; int24 tickSpacing; address hooks; }",
  "struct Leg { address tokenIn; uint256 amountIn; address tokenOut; uint256 minOut; Hop[] hops; }",
  "function swap(Leg[] legs, uint256 deadline) payable returns (uint256[] amountsOut)",
]);

const pub = createPublicClient({ chain: baseSepolia, transport: http("https://sepolia.base.org", { retryCount: 5 }) });
const $ = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;

interface Wallet { key: LeanSphincsKey; account: Hex; initCode: Hex; payer: PrivateKeyAccount }
interface Quote { amount: bigint; outs: readonly bigint[] }
let wallet: Wallet | undefined;
let quote: Quote | undefined;
let quoteRun = 0;
let busy = false;

function status(message: string, kind: "" | "good" | "bad" = "", hash?: string) {
  const box = $("base-status");
  box.hidden = false;
  box.className = `status ${kind}`;
  box.replaceChildren(message);
  if (hash) box.append(" ", el("a", { href: `${EXPLORER}/tx/${hash}`, target: "_blank", rel: "noopener" }, "View transaction"));
}

async function act(waiting: string, action: () => Promise<{ message: string; hash?: string }>) {
  if (busy) return;
  busy = true;
  render();
  status(waiting);
  // Lets the message appear before key work blocks the page.
  await new Promise((done) => setTimeout(done, 50));
  try {
    const { message, hash } = await action();
    status(message, "good", hash);
  } catch (error) {
    console.error(error);
    status(error instanceof Error ? (error as { shortMessage?: string }).shortMessage ?? error.message : String(error), "bad");
  } finally {
    busy = false;
    render();
  }
}

function openWallet(): Wallet {
  const derive = (use: string) => sha256(concat([stringToHex(use), bytesToHex(storedSeed())]));
  const key = leanSphincsKey(hexToBytes(derive("BAG testnet Base owner")));
  const initCode = concat([QUANTUM_ACCOUNT_BYTECODE as Hex, encodeAbiParameters(
    [{ type: "address" }, { type: "address" }, { type: "bytes" }], [entryPoint07Address, VERIFIER, bytesToHex(key.publicKey)],
  )]);
  return { key, initCode, account: getContractAddress({ opcode: "CREATE2", from: FACTORY, salt: zeroHash, bytecode: initCode }), payer: privateKeyToAccount(derive("BAG testnet Base fee payer")) };
}

/** Equal parts of each stock, the last one taking the rounding. ETH in, one pool per stock. */
function legs(amount: bigint, mins: readonly bigint[]) {
  const part = amount / BigInt(STOCKS.length);
  return STOCKS.map(({ address }, i) => ({
    tokenIn: zeroAddress, amountIn: i === STOCKS.length - 1 ? amount - part * BigInt(i) : part, tokenOut: address, minOut: mins[i]!,
    hops: [{ venue: 0, nativeEth: false, tokenOut: address, fee: 3000, tickSpacing: 0, hooks: zeroAddress }],
  }));
}
const deadline = () => BigInt(Math.floor(Date.now() / 1000) + 600);

/** What the composer would pay out now. Only simulated, as if the account already held the ETH. */
async function amountsFor(from: Hex, amount: bigint): Promise<readonly bigint[]> {
  const { result } = await pub.simulateContract({ address: COMPOSER, abi: COMPOSER_ABI, functionName: "swap", args: [legs(amount, STOCKS.map(() => 1n)), deadline()], value: amount, account: from, stateOverride: [{ address: from, balance: parseEther("1") + amount }] });
  return result;
}

async function refreshQuote() {
  if (!wallet) return;
  const run = ++quoteRun;
  quote = undefined;
  render();
  const box = $("base-quote");
  box.replaceChildren(el("p", { className: "muted" }, "Asking the pools…"));
  try {
    const text = $<HTMLInputElement>("base-amount").value.trim();
    if (!/^\d+(\.\d{1,18})?$/.test(text) || parseEther(text) < 1_000_000n) throw new Error("Enter an amount in ETH, such as 0.00003.");
    const amount = parseEther(text);
    const [funds, held] = await Promise.all([pub.getBalance({ address: wallet.payer.address }), pub.getBalance({ address: wallet.account })]);
    if (run !== quoteRun) return;
    if (funds + held < amount + FEES) throw new Error(`Add at least ${formatEther(amount + FEES - funds - held)} test ETH to buy this much.`);
    const [outs, small] = await Promise.all([amountsFor(wallet.account, amount), amountsFor(wallet.account, amount / 100n)]);
    if (run !== quoteRun) return; // a newer amount replaced this one
    const impact = outs.reduce((worst, out, i) => {
      const ideal = small[i]! * 100n;
      const bps = ideal > out ? ((ideal - out) * 10_000n) / ideal : 0n;
      return bps > worst ? bps : worst;
    }, 0n);
    if (impact > MAX_IMPACT_BPS) throw new Error("The test pools are too small for this amount. Try less.");
    quote = { amount, outs };
    box.replaceChildren(
      el("table", {}, el("thead", {}, el("tr", {}, ...["Asset", "Expect", "At least"].map((h) => el("th", { scope: "col" }, h)))),
        el("tbody", {}, ...STOCKS.map(({ symbol }, i) => el("tr", {}, el("td", {}, symbol), el("td", {}, units(outs[i]!)), el("td", {}, units(least(outs[i]!))))))),
      el("p", { className: "muted", style: "margin-top:10px;font-size:.875rem" }, `Highest price impact ${(Number(impact) / 100).toFixed(2)}%.`));
  } catch (error) {
    if (run !== quoteRun) return;
    box.replaceChildren(el("p", { className: "bad" }, error instanceof Error ? (error as { shortMessage?: string }).shortMessage ?? error.message : String(error)));
  }
  render();
}
/** 1% slippage. */
const least = (out: bigint) => (out * 99n) / 100n;
const units = (value: bigint) => String(Number(Number(formatEther(value)).toPrecision(5)));

async function buy({ key, account, initCode, payer }: Wallet, { amount, outs }: Quote): Promise<{ message: string; hash: Hex }> {
  const sender = createWalletClient({ account: payer, chain: baseSepolia, transport: http("https://sepolia.base.org", { retryCount: 5 }) });
  const mined = async (hash: Hex) => {
    const receipt = await pub.waitForTransactionReceipt({ hash, timeout: 120_000 });
    if (receipt.status !== "success") throw new Error(`A transaction failed: ${hash}`);
    // Public nodes sit behind a balancer: give the others time to see this block.
    await new Promise((done) => setTimeout(done, 2_500));
    return receipt;
  };
  if (!(await pub.getCode({ address: account }))) {
    status("Creating your quantum account on Base Sepolia…");
    await mined(await sender.sendTransaction({ to: FACTORY, data: concat([zeroHash, initCode]) }));
  }
  const held = await pub.getBalance({ address: account });
  if (held < amount) {
    status("Moving the test ETH into the quantum account…");
    await mined(await sender.sendTransaction({ to: account, value: amount - held }));
  }
  status("Signing the purchase with your quantum-resistant key…");
  await new Promise((done) => setTimeout(done, 50));
  const pair = (high: number, low: number) => concat([pad(toHex(high), { size: 16 }), pad(toHex(low), { size: 16 })]);
  const op = {
    sender: account,
    nonce: await pub.readContract({ address: entryPoint07Address, abi: entryPoint07Abi, functionName: "getNonce", args: [account, 0n] }),
    initCode: "0x" as Hex,
    callData: encodeFunctionData({ abi: ACCOUNT_ABI, functionName: "execute", args: [[{
      target: COMPOSER, value: amount, data: encodeFunctionData({ abi: COMPOSER_ABI, functionName: "swap", args: [legs(amount, outs.map(least)), deadline()] }),
    }]] }),
    accountGasLimits: pair(400_000, 1_500_000),
    preVerificationGas: 0n,
    // Zero: the ordinary key covers the network fee and the account owes nothing.
    gasFees: pair(0, 0),
    paymasterAndData: "0x" as Hex,
    signature: "0x" as Hex,
  };
  const opHash = await pub.readContract({ address: entryPoint07Address, abi: entryPoint07Abi, functionName: "getUserOpHash", args: [op] });
  const signature = bytesToHex(key.sign(hexToBytes(concat([stringToHex("BAG-UOP1"), opHash]))));
  const { request } = await pub.simulateContract({
    account: payer, address: entryPoint07Address, abi: entryPoint07Abi, functionName: "handleOps", args: [[{ ...op, signature }], payer.address], gas: 2_500_000n,
  });
  const receipt = await mined(await sender.writeContract(request));
  // The EntryPoint's transaction succeeds even when the purchase inside it does not.
  const [result] = parseEventLogs({ abi: entryPoint07Abi, eventName: "UserOperationEvent", logs: receipt.logs });
  if (!result?.args.success) throw new Error("The purchase did not go through, so nothing was bought. The price may have moved. Try again.");
  return { message: `Bought ${STOCKS.map((s) => s.symbol).join(", ")} for ${formatEther(amount)} test ETH.`, hash: receipt.transactionHash };
}

async function loadBalances({ account, payer }: Wallet) {
  const [eth, ...stocks] = await Promise.all([
    pub.getBalance({ address: payer.address }),
    ...STOCKS.map(({ address }) => pub.readContract({ address, abi: erc20Abi, functionName: "balanceOf", args: [account] })),
  ]);
  $("base-fund").hidden = eth >= FEES;
  const rows: [string, bigint][] = [["Test ETH for buying", eth], ...STOCKS.map(({ symbol }, i): [string, bigint] => [symbol, stocks[i]!])];
  $("base-balances").replaceChildren(...rows.map(([name, value]) => el("div", {}, el("dt", {}, name), el("dd", {}, units(value)))));
}

function render() {
  $("base-open").textContent = wallet ? "Check again" : "Open Base account";
  $("base-open").classList.toggle("quiet", Boolean(wallet));
  $<HTMLButtonElement>("base-open").disabled = busy;
  $<HTMLButtonElement>("base-buy").disabled = busy || !quote;
  $("base-panel").hidden = !wallet;
}

$("base-open").onclick = () => act(wallet ? "Checking your balance…" : "Making your key for Base. This takes a few seconds…", async () => {
  const opened = wallet ?? openWallet();
  await loadBalances(opened);
  wallet = opened;
  $("base-payer").textContent = opened.payer.address;
  Object.assign($("base-account"), { textContent: opened.account, href: `${EXPLORER}/address/${opened.account}` });
  void refreshQuote();
  return { message: "Your Base account is ready." };
});
$("base-copy").onclick = async () => {
  await navigator.clipboard.writeText($("base-payer").textContent ?? "");
  $("base-copy").textContent = "Copied";
  setTimeout(() => { $("base-copy").textContent = "Copy"; }, 2_000);
};
let timer = 0;
$("base-amount").oninput = () => {
  quote = undefined;
  quoteRun++;
  render();
  clearTimeout(timer);
  timer = window.setTimeout(refreshQuote, 400);
};
$("base-form").onsubmit = (event) => {
  event.preventDefault();
  const [current, order] = [wallet, quote];
  if (!current || !order) return;
  void act("Getting ready…", async () => {
    try {
      return await buy(current, order);
    } finally {
      await loadBalances(current).catch(console.error);
      void refreshQuote();
    }
  });
};
render();
