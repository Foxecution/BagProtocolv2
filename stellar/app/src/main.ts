import { BagClient, BagError, StrategyClient, parseUnits, type Bag, type BagQuote, type ContractSigner, type Signer } from "@bagprotocol/stellar";
import {
  SOURCES, USDC, closePayment, collect, findArrival, leastArriving, openPayments, payFrom, type Payment, type Source,
} from "./cross-pay";
import { mountStrategies, type StrategyView } from "./strategies";
import { isHiddenBag } from "./hidden-bags";
import { bar, el, percent, show } from "./ui";

interface Token { symbol: string; name: string; address: string; faucet: boolean }
interface Deployment {
  rpcUrl: string; networkPassphrase: string; registry: string; composer: string; arrival?: string;
  venue: { name: string; address: string }; tokens: Token[];
  strategies?: { address: string; base: Omit<Token, "faucet">; pools: { name: string; address: string }[] };
}

const EXPLORER = "https://stellar.expert/explorer/testnet";
const $ = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;

/** quantum.html is this same app with the built-in testnet wallet instead of an extension. It only buys and creates bags. */
const QUANTUM = document.documentElement.dataset.wallet === "quantum";
const confirming = (what: string) => QUANTUM ? `Signing ${what} with your quantum-resistant key…` : `Confirm ${what} in your wallet…`;

let deployment: Deployment;
let client: BagClient;
let cash: Token;
let signer: Signer | ContractSigner | undefined;
/** The signer when it is an extension: other chains and strategies need one. */
const extension = () => (signer && !("signPayload" in signer) ? signer : undefined);
let bags: { bag: Bag; buys: number }[] = [];
let selected: number | undefined;
let quote: BagQuote | undefined;
let quoteRun = 0;
/** Where the money comes from: another chain, or Stellar when null. */
let source: Source | null = null;
let busy = false;
let strategies: StrategyView | undefined;

function status(message: string, kind: "" | "good" | "bad" = "", hash?: string) {
  const box = $("status");
  box.hidden = false;
  box.className = `status ${kind}`;
  box.replaceChildren(message);
  if (hash) box.append(" ", el("a", { href: `${EXPLORER}/tx/${hash}`, target: "_blank", rel: "noopener" }, "View transaction"));
}

function explain(error: unknown): string {
  if (error instanceof BagError) {
    if (error.code === "SIMULATION_FAILED") {
      return "The network says this transaction would fail, so it was not sent. Check your balance and get a new quote.";
    }
    if (error.code === "NO_ROUTE") return "There is no pool for one of these assets at this amount.";
    return error.message;
  }
  const message = error instanceof Error ? error.message : String(error);
  return message.includes("Account not found")
    ? "This account does not exist on testnet yet. Fund it with test XLM in your wallet, then try again."
    : message;
}

/** Runs one wallet action at a time and reports how it ended. */
async function act(waiting: string, action: () => Promise<{ message: string; hash?: string }>) {
  if (busy) return;
  busy = true;
  render();
  status(waiting);
  try {
    const { message, hash } = await action();
    status(message, "good", hash);
  } catch (error) {
    console.error(error);
    status(explain(error), "bad", error instanceof BagError ? error.txHash : undefined);
  } finally {
    busy = false;
    render();
  }
}

const tokenOf = (address: string) => address === USDC ? { symbol: "USDC" } : deployment.tokens.find((t) => t.address === address);
const symbolOf = (address: string) =>
  tokenOf(address)?.symbol ?? (address === deployment.strategies?.base.address ? deployment.strategies.base.symbol : undefined) ?? `${address.slice(0, 4)}…${address.slice(-4)}`;
function renderBags() {
  if (!bags.length) return $("bags").replaceChildren(el("p", { className: "muted" }, "No bags yet. Create the first one."));
  $("bags").replaceChildren(...bags.map(({ bag, buys }) => {
    const parts = bag.assets.map((asset) => ({ label: symbolOf(asset.token), weightBps: asset.weightBps }));
    const card = el("button", { type: "button", className: "bag", onclick: () => select(bag.id) },
      el("span", { className: "meta" }, buys === 1 ? "1 buy" : `${buys} buys`), el("strong", {}, bag.name), ...bar(parts));
    card.setAttribute("aria-pressed", String(bag.id === selected));
    return card;
  }));
}

function select(id: number, scroll = true) {
  selected = id;
  quote = undefined;
  strategies?.deselect();
  const bag = bags.find((b) => b.bag.id === id)!.bag;
  const amount = el("input", { id: "amount", inputMode: "decimal", autocomplete: "off", value: source ? "0.1" : "100" }) as HTMLInputElement;
  const sources = el("select", { id: "source", onchange: (e: Event) => {
    source = ((e.target as HTMLSelectElement).value || null) as Source | null;
    select(id, false);
    $("source").focus();
  } }, el("option", { value: "" }, `${cash.symbol} on Stellar`),
    ...Object.entries(SOURCES).map(([key, { chain }]) => el("option", { value: key, selected: key === source }, `USDC on ${chain.name}`)));
  const form = el("form", { onsubmit: (e: Event) => { e.preventDefault(); void buy(); } },
    el("h2", {}, `Buy ${bag.name}`),
    ...(deployment.arrival ? [el("label", {}, "Pay with", sources)] : []),
    el("label", {}, source ? "Amount in USDC" : `Amount in ${cash.symbol}`, amount),
    el("div", { id: "quote" }),
    el("button", { id: "buy", type: "submit" }, "Buy"));
  $("panel").replaceChildren(form);
  let timer = 0;
  amount.oninput = () => {
    quote = undefined;
    render();
    clearTimeout(timer);
    timer = window.setTimeout(refreshQuote, 350);
  };
  renderBags();
  void refreshQuote();
  if (scroll) showPanel();
}

function showPanel() {
  if (matchMedia("(max-width: 760px)").matches) $("panel").scrollIntoView({ behavior: "smooth", block: "start" });
}

/** Leaves the bag screens, so that another section can use the panel. */
function leaveBags() {
  selected = undefined;
  quote = undefined;
  quoteRun++;
  renderBags();
}

async function refreshQuote() {
  const box = document.getElementById("quote");
  const input = document.getElementById("amount") as HTMLInputElement | null;
  if (!box || !input || selected === undefined) return;
  const run = ++quoteRun;
  quote = undefined;
  box.replaceChildren(el("p", { className: "muted" }, "Finding the best routes…"));
  render();
  try {
    // The price can move while the money travels, so these orders accept 3% instead of 0.5%.
    const fresh = source
      ? await client.quoteBag(selected, USDC, leastArriving(usdcAmount(input.value)), { slippageBps: 300 })
      : await client.quoteBag(selected, cash.address, parseUnits(input.value));
    if (run !== quoteRun) return; // a newer amount or bag replaced this one
    quote = fresh;
    const rows = fresh.positions.map((p) => el("tr", {},
      el("td", {}, symbolOf(p.token)), el("td", {}, show(p.amountIn)),
      el("td", {}, show(p.leg?.expectedOut ?? p.amountIn)), el("td", {}, show(p.leg?.minOut ?? p.amountIn))));
    const impact = Math.max(0, ...fresh.positions.map((p) => p.leg?.priceImpactBps ?? 0));
    box.replaceChildren(
      el("table", {}, el("thead", {}, el("tr", {}, ...["Asset", "Spend", "Expect", "At least"].map((h) => el("th", { scope: "col" }, h)))), el("tbody", {}, ...rows)),
      el("p", { className: "muted", style: "margin-top:10px;font-size:.875rem" }, `Via ${deployment.venue.name}. Highest price impact ${(impact / 100).toFixed(2)}%.${source ? ` Up to 1% goes to Circle for the transfer. You confirm twice on ${SOURCES[source].chain.name} and twice on Stellar.` : ""}`));
  } catch (error) {
    if (run !== quoteRun) return;
    box.replaceChildren(el("p", { className: "bad" }, explain(error)));
  }
  render();
}

/** USDC has 6 decimals on other chains, 7 on Stellar. */
function usdcAmount(text: string): bigint {
  const units = parseUnits(text);
  if (units % 10n !== 0n) throw new Error("USDC has at most 6 decimals.");
  return units / 10n;
}

function buyFrom(from: Source, wallet: Signer, current: BagQuote) {
  const name = bags.find((b) => b.bag.id === current.bagId)!.bag.name;
  const amount = usdcAmount(($("amount") as HTMLInputElement).value);
  return act(`Connecting your ${SOURCES[from].chain.name} wallet…`, async () => {
    try {
      const hash = await payFrom(from, client, current, name, amount, wallet.address, status);
      return await collectWhenReady({ source: from, hash }, wallet);
    } finally {
      renderPayments();
    }
  });
}

async function collectWhenReady(payment: Pick<Payment, "source" | "hash">, wallet: Signer, refund = false) {
  status("Paid. Waiting for Circle to sign the transfer, usually under a minute. You can close this page and collect later.");
  renderPayments();
  let arrived = await findArrival(client, payment);
  for (let i = 0; !arrived && i < 24; i++) {
    await new Promise((resolve) => setTimeout(resolve, 5_000));
    arrived = await findArrival(client, payment);
  }
  if (!arrived) return { message: "The transfer is still on its way. Use Collect below in a few minutes." };
  const { hash: done, received } = await collect(client, arrived, wallet, refund, status);
  closePayment(payment.hash);
  await Promise.allSettled([loadBags(), loadBalances()]);
  return { message: received ? "The bag you paid for is in the owner's Stellar wallet." : "The USDC was refunded to the owner's Stellar wallet.", hash: done };
}

function renderPayments() {
  const list = QUANTUM ? [] : openPayments();
  $("payments").hidden = !list.length;
  $("payment-list").replaceChildren(...list.map(({ source: from, hash, bag, amount }) => el("li", {},
    el("span", {}, `${amount} USDC on ${SOURCES[from].chain.name} for ${bag} `, el("a", { href: `${SOURCES[from].explorer}/tx/${hash}`, target: "_blank", rel: "noopener" }, "View payment")),
    el("span", { className: "actions" },
      ...[false, true].map((refund) => el("button", { type: "button", className: refund ? "quiet" : "", disabled: busy, onclick: () => {
        const wallet = extension();
        if (!wallet) return void connect();
        void act("Looking for your payment…", () => collectWhenReady({ source: from, hash }, wallet, refund));
      } }, refund ? "Refund" : "Collect")),
      el("button", { type: "button", className: "quiet", disabled: busy, onclick: () => {
        if (!confirm(`Remove this payment from the list? Its hash is the only way to collect the bag:\n${hash}`)) return;
        closePayment(hash);
        renderPayments();
      } }, "Remove")))));
}

function buy() {
  if (!signer) return connect();
  const current = quote;
  if (!current) return;
  const [wallet, external] = [signer, extension()];
  if (source && external) return buyFrom(source, external, current);
  return act(confirming("the purchase"), async () => {
    // Fail before the wallet opens when the balance is short.
    if ((await client.balance(cash.address, wallet.address)) < current.amountIn) {
      throw new Error(`You do not have enough ${cash.symbol}. Get some from the faucet below.`);
    }
    try {
      const { hash, value } = await client.buyBag(current, wallet);
      const got = current.positions.map((p, i) => `${show(value[i]!)} ${symbolOf(p.token)}`).join(", ");
      return { message: `Bought ${got}.`, hash };
    } finally {
      await Promise.allSettled([loadBags(), loadBalances()]);
      void refreshQuote();
    }
  });
}

function openCreate() {
  leaveBags();
  strategies?.deselect();
  const name = el("input", { maxLength: 48, required: true, autocomplete: "off", placeholder: "My bag" }) as HTMLInputElement;
  const inputs = deployment.tokens.map((token) => {
    const input = el("input", { type: "number", min: "0", max: "100", step: "0.01", placeholder: "0", inputMode: "decimal" }) as HTMLInputElement;
    return { token, input, bps: () => Math.round(Number(input.value || 0) * 100) };
  });
  const total = el("p", { className: "muted" }, "Total 0%");
  const submit = el("button", { type: "submit", id: "create", disabled: true }, "Create bag") as HTMLButtonElement;
  const check = () => {
    const used = inputs.filter((i) => i.bps() > 0);
    const sum = used.reduce((s, i) => s + i.bps(), 0);
    total.textContent = sum === 10_000 && used.length < 2 ? "Choose at least two assets" : `Total ${percent(sum)}${sum === 10_000 ? "" : ", needs to be 100%"}`;
    submit.disabled = busy || sum !== 10_000 || used.length < 2 || !name.value.trim();
  };
  const form = el("form", {
    oninput: check,
    onsubmit: (e: Event) => {
      e.preventDefault();
      if (!signer) return void connect();
      const wallet = signer;
      const assets = inputs.filter((i) => i.bps() > 0).map((i) => ({ token: i.token.address, weightBps: i.bps() }));
      void act(confirming("the new bag"), async () => {
        const { hash, value } = await client.createBag(name.value.trim(), assets, wallet);
        await loadBags();
        if (bags.some((b) => b.bag.id === value)) select(value);
        return { message: "Your bag is live.", hash };
      });
    },
  }, el("h2", {}, "Create a bag"), el("label", {}, "Name", name),
    ...inputs.map(({ token, input }) => el("label", { className: "weight" }, `${token.symbol} (${token.name}), %`, input)),
    total, el("p", { className: "muted" }, "Weights cannot be changed later."), submit);
  $("panel").replaceChildren(form);
  name.focus();
}

function connect() {
  return act(QUANTUM ? "Opening your quantum wallet. The first time takes about half a minute…" : "Waiting for your wallet…", async () => {
    const { connectWallet } = QUANTUM ? await import("./quantum-wallet") : await import("./wallet");
    signer = await connectWallet(deployment.networkPassphrase, deployment.rpcUrl);
    await Promise.all([loadBalances(), strategies?.refresh().catch(console.error)]);
    return { message: "Wallet connected." };
  });
}

function render() {
  $<HTMLButtonElement>("connect").disabled = busy;
  $("connect").textContent = signer ? `${signer.address.slice(0, 4)}…${signer.address.slice(-4)}` : QUANTUM ? "Open quantum wallet" : "Connect wallet";
  $("wallet").hidden = !signer;
  $<HTMLButtonElement>("faucet").disabled = busy;
  const button = document.getElementById("buy") as HTMLButtonElement | null;
  if (button) {
    button.textContent = !signer ? (QUANTUM ? "Open quantum wallet to buy" : "Connect Stellar wallet to buy") : source ? `Pay on ${SOURCES[source].chain.name}` : "Buy";
    button.disabled = busy || (Boolean(signer) && !quote);
  }
  renderPayments();
  const create = document.getElementById("create") as HTMLButtonElement | null;
  if (create) create.form?.dispatchEvent(new Event("input"));
  strategies?.render();
}

async function loadBags() {
  const count = await client.bagCount();
  const newest = Array.from({ length: count }, (_, i) => count - 1 - i).filter((id) => !isHiddenBag(id, deployment.registry)).slice(0, 20);
  bags = await Promise.all(newest.map(async (id) => {
    const [bag, buys] = await Promise.all([client.getBag(id), client.buys(id)]);
    return { bag, buys };
  }));
  renderBags();
}

async function loadBalances() {
  if (!signer) return;
  const owner = signer.address;
  const rows = await Promise.all(deployment.tokens.map(async (t) => [t, await client.balance(t.address, owner)] as const));
  const base = deployment.strategies?.base;
  if (base) rows.push([{ ...base, faucet: false }, await client.balance(base.address, owner)]);
  $("balances").replaceChildren(...rows.map(([t, value]) => el("div", {}, el("dt", {}, t.symbol), el("dd", {}, show(value)))));
}

async function start() {
  const response = await fetch("./deployment.json", { cache: "no-store" });
  if (!response.ok || !response.headers.get("content-type")?.includes("json")) {
    $("bags").replaceChildren(el("p", { className: "muted" }, "The contracts are not deployed yet. Run the deploy script, then reload."));
    return;
  }
  deployment = await response.json() as Deployment;
  if (QUANTUM) deployment = { ...deployment, arrival: undefined, strategies: undefined };
  cash = deployment.tokens.find((t) => t.faucet)!;
  client = new BagClient({ ...deployment, venues: [deployment.venue.address], hubs: [cash.address] });
  $("connect").onclick = () => { if (!signer) void connect(); };
  $("new-bag").onclick = openCreate;
  $("faucet").onclick = () => signer && act(confirming("the faucet claim"), async () => {
    const { hash } = await client.claimFaucet(cash.address, signer!);
    await loadBalances();
    return { message: `1,000 ${cash.symbol} added.`, hash };
  });
  const link = (name: string, address: string) => el("a", { href: `${EXPLORER}/contract/${address}`, target: "_blank", rel: "noopener" }, name);
  $("contracts").replaceChildren("Contracts: ", link("Registry", deployment.registry), ", ", link("Composer", deployment.composer), ", ", link(deployment.venue.name, deployment.venue.address));
  renderPayments();
  await loadBags();
  const plan = deployment.strategies;
  if (plan) {
    $("contracts").append(", ", link("Strategy", plan.address), ", ", ...plan.pools.map((p) => link(p.name, p.address)));
    strategies = mountStrategies({
      client: new StrategyClient(client, plan.address), base: plan.base, pools: plan.pools, symbolOf, explain, act, connect,
      signer: extension, busy: () => busy, bags: () => bags.map((b) => b.bag),
      takePanel: leaveBags, showPanel, refreshBalances: loadBalances,
    });
    // The bags above keep working even if this section cannot load.
    await strategies.load().catch((error) => { console.error(error); $("strategies-section").hidden = true; strategies = undefined; });
  }
  if (!strategies?.selectFirst() && bags[0]) select(bags[0].bag.id, false);
}

start().catch((error) => {
  console.error(error);
  $("bags").replaceChildren(el("p", { className: "bad" }, "Could not reach Stellar testnet. Reload to try again."));
});
