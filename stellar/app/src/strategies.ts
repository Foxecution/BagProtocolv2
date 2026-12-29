import { parseUnits, type Arm, type Bag, type OpenQuote, type Signer, type Strategy, type StrategyClient, type StrategyPosition } from "@bagprotocol/stellar";
import { bar, el, percent, show } from "./ui";

interface Context {
  client: StrategyClient;
  base: { symbol: string; name: string; address: string };
  pools: { name: string; address: string }[];
  symbolOf(address: string): string;
  explain(error: unknown): string;
  act(waiting: string, action: () => Promise<{ message: string; hash?: string }>): Promise<void>;
  connect(): Promise<void>;
  signer(): Signer | undefined;
  busy(): boolean;
  bags(): Bag[];
  /** Clears the bag selection, because both sections share one panel. */
  takePanel(): void;
  showPanel(): void;
  refreshBalances(): Promise<void>;
}

export interface StrategyView {
  load(): Promise<void>;
  /** Reloads the connected wallet's positions. */
  refresh(): Promise<void>;
  render(): void;
  deselect(): void;
  selectFirst(): boolean;
}

/** Stellar accounts must keep a small XLM reserve, and fees are paid in XLM. */
const RESERVE = parseUnits("5");
const REFRESH_MS = 15_000;
const $ = (id: string) => document.getElementById(id);

export function mountStrategies(ctx: Context): StrategyView {
  const { client, base } = ctx;
  let list: Strategy[] = [];
  let positions = new Map<number, StrategyPosition>();
  let rates = new Map<string, number>();
  let bagNames = new Map<number, string>();
  let selected: number | undefined;
  let quote: OpenQuote | undefined;
  let run = 0;

  const poolName = (address: string) => ctx.pools.find((p) => p.address === address)?.name ?? "a lending pool";
  const armName = (arm: Arm) => (arm.kind === "bag" ? bagNames.get(arm.bagId) ?? `Bag ${arm.bagId}` : `Lend on ${poolName(arm.pool)}`);
  const signed = (value: bigint) => `${value < 0n ? "−" : "+"}${show(value < 0n ? -value : value, 5)}`;
  const isOpen = (p: StrategyPosition | undefined) => Boolean(p && p.arms.some((a) => a.value !== 0n));

  function renderList() {
    $("strategies")!.replaceChildren(...list.map((s) => {
      const p = positions.get(s.id);
      const card = el("button", { type: "button", className: "bag", onclick: () => select(s.id) },
        el("span", { className: "meta" }, isOpen(p) && p!.value !== null ? `You have ${show(p!.value, 2)} ${base.symbol}` : ""),
        el("strong", {}, s.name),
        ...bar(s.arms.map((arm) => ({ label: armName(arm), weightBps: arm.weightBps }))));
      card.setAttribute("aria-pressed", String(s.id === selected));
      return card;
    }));
  }

  function select(id: number, scroll = true) {
    ctx.takePanel();
    selected = id;
    quote = undefined;
    const strategy = list.find((s) => s.id === id)!;
    const amount = el("input", { id: "strategy-amount", inputMode: "decimal", autocomplete: "off", value: "100" }) as HTMLInputElement;
    $("panel")!.replaceChildren(
      el("form", { onsubmit: (e: Event) => { e.preventDefault(); void open(); } },
        el("h2", {}, strategy.name),
        el("label", {}, `Pay with ${base.symbol}`, amount),
        el("div", { id: "strategy-quote" }),
        el("button", { id: "open", type: "submit" }, "Invest")),
      el("div", { id: "position" }));
    let timer = 0;
    amount.oninput = () => {
      quote = undefined;
      render();
      clearTimeout(timer);
      timer = window.setTimeout(refreshQuote, 350);
    };
    renderList();
    renderPosition();
    void refreshQuote();
    if (scroll) ctx.showPanel();
  }

  async function refreshQuote() {
    const box = $("strategy-quote");
    const input = $("strategy-amount") as HTMLInputElement | null;
    if (!box || !input || selected === undefined) return;
    const mine = ++run;
    quote = undefined;
    box.replaceChildren(el("p", { className: "muted" }, "Finding the best routes…"));
    render();
    try {
      const fresh = await client.quoteOpen(selected, parseUnits(input.value));
      if (mine !== run) return; // a newer amount or strategy replaced this one
      quote = fresh;
      const rows = fresh.arms.map((arm) => {
        const rate = arm.kind === "lend" ? rates.get(arm.pool) : undefined;
        const gets = arm.bag
          ? arm.bag.positions.map((p) => el("div", {}, `${show(p.leg?.minOut ?? p.amountIn)} ${ctx.symbolOf(p.token)}`))
          : [rate === undefined ? "Interest" : `${(rate * 100).toFixed(rate < 0.1 ? 2 : 0)}% a year now`];
        return el("tr", {}, el("td", {}, armName(arm)), el("td", {}, show(arm.amountIn)), el("td", {}, ...gets));
      });
      box.replaceChildren(el("table", {},
        el("thead", {}, el("tr", {}, ...["Goes to", base.symbol, "You get at least"].map((h) => el("th", { scope: "col" }, h)))),
        el("tbody", {}, ...rows)));
    } catch (error) {
      if (mine !== run) return;
      box.replaceChildren(el("p", { className: "bad" }, ctx.explain(error)));
    }
    render();
  }

  /** Reloads what the wallet has. A failed reload must not look like a failed transaction. */
  async function settle(id: number) {
    const total = () => { const p = positions.get(id); return p ? p.deposited + p.withdrawn : 0n; };
    const before = total();
    // The next read can come from a server that has not seen the transaction yet.
    for (let i = 0; i < 4 && total() === before; i++) {
      if (i) await new Promise((done) => setTimeout(done, 1_500));
      await refresh().catch(console.error);
    }
    await ctx.refreshBalances().catch(console.error);
  }

  function open() {
    const wallet = ctx.signer();
    if (!wallet) return ctx.connect();
    const current = quote;
    if (!current) return;
    return ctx.act("Confirm in your wallet…", async () => {
      // Fail before the wallet opens when the balance is short.
      if ((await client.bags.balance(base.address, wallet.address)) < current.amountIn + RESERVE) {
        throw new Error(`You need this amount plus about ${show(RESERVE)} ${base.symbol} for fees and the account reserve.`);
      }
      try {
        const { hash } = await client.open(current, wallet);
        await settle(current.strategyId);
        return { message: `${show(current.amountIn)} ${base.symbol} is now in ${current.arms.length} ${current.arms.length === 1 ? "place" : "places"}, all in your name.`, hash };
      } finally {
        void refreshQuote();
      }
    });
  }

  /** Takes back one arm, or everything when no arm is given. */
  function close(id: number, only?: number) {
    const wallet = ctx.signer();
    if (!wallet) return ctx.connect();
    const strategy = list.find((s) => s.id === id)!;
    const shares = strategy.arms.map((_, i) => (only === undefined || only === i ? 10_000 : 0));
    return ctx.act("Finding the best routes back, then confirm in your wallet…", async () => {
      try {
        const { hash, value } = await client.close(await client.quoteClose(wallet.address, id, shares), wallet);
        await settle(id);
        return { message: `${show(value)} ${base.symbol} is back in your wallet.`, hash };
      } finally {
        void refreshQuote();
      }
    });
  }

  function renderPosition() {
    const box = $("position");
    if (!box || selected === undefined) return;
    const id = selected;
    const p = positions.get(id);
    if (!p) return box.replaceChildren();
    const figure = (name: string, value: string, className = "") => el("div", {}, el("dt", {}, name), el("dd", { className }, value));
    const profit = p.profit === null
      ? figure("Profit or loss", "Unknown")
      : figure("Profit or loss", `${signed(p.profit)} (${percentOf(p.profit, p.deposited)})`, p.profit < 0n ? "bad" : "good");
    const some = isOpen(p);
    box.replaceChildren(el("div", { className: "position" },
      el("h2", {}, "Your position"),
      el("dl", { className: "figures" },
        figure("Put in", show(p.deposited)), figure("Taken out", show(p.withdrawn)),
        figure("Worth now", p.value === null ? "Unknown" : show(p.value, 5)), profit),
      ...(some ? p.arms.map((held, i) => el("div", { className: "arm" },
        el("div", {}, el("div", {}, armName(held.arm)),
          el("div", { className: "muted" }, held.value === null ? "Value unknown" : `${show(held.value, 5)} ${base.symbol}`),
          ...(held.moved ? [el("div", { className: "muted" }, "Part of it was moved out of this wallet.")] : [])),
        el("button", { type: "button", className: "quiet", disabled: ctx.busy() || held.value === 0n, onclick: () => void close(id, i) }, "Take back"))) : []),
      ...(some ? [el("button", { type: "button", className: "quiet", disabled: ctx.busy(), onclick: () => void close(id) }, "Take everything back")] : []),
      el("p", { className: "muted small" }, `In ${base.symbol}, at the price you would get by selling now. Swap fees count as a loss at first.`)));
  }

  function openCreate() {
    ctx.takePanel();
    selected = undefined;
    quote = undefined;
    run++;
    renderList();
    const name = el("input", { maxLength: 48, required: true, autocomplete: "off", placeholder: "My strategy" }) as HTMLInputElement;
    const targets: ({ label: string } & ({ kind: "bag"; bagId: number } | { kind: "lend"; pool: string }))[] = [
      ...ctx.pools.map((p) => ({ label: `Lend on ${p.name}`, kind: "lend" as const, pool: p.address })),
      ...ctx.bags().slice(0, 8).map((b) => ({ label: b.name, kind: "bag" as const, bagId: b.id })),
    ];
    const inputs = targets.map((target) => {
      const input = el("input", { type: "number", min: "0", max: "100", step: "0.01", placeholder: "0", inputMode: "decimal" }) as HTMLInputElement;
      return { target, input, bps: () => Math.round(Number(input.value || 0) * 100) };
    });
    const total = el("p", { className: "muted" }, "Total 0%");
    const submit = el("button", { type: "submit", id: "create-strategy", disabled: true }, "Create strategy") as HTMLButtonElement;
    const check = () => {
      const used = inputs.filter((i) => i.bps() > 0);
      const sum = used.reduce((s, i) => s + i.bps(), 0);
      total.textContent = used.length > 5 ? "Choose at most five places" : `Total ${percent(sum)}${sum === 10_000 ? "" : ", needs to be 100%"}`;
      submit.disabled = ctx.busy() || sum !== 10_000 || used.length > 5 || !name.value.trim();
    };
    $("panel")!.replaceChildren(el("form", {
      oninput: check,
      onsubmit: (e: Event) => {
        e.preventDefault();
        const wallet = ctx.signer();
        if (!wallet) return void ctx.connect();
        const arms = inputs.filter((i) => i.bps() > 0).map(({ target: { label: _, ...target }, bps }) => ({ ...target, weightBps: bps() }));
        void ctx.act("Confirm the new strategy in your wallet…", async () => {
          const { hash, value } = await client.create(name.value.trim(), base.address, arms, wallet);
          await load();
          if (list.some((s) => s.id === value)) select(value);
          return { message: "Your strategy is live.", hash };
        });
      },
    }, el("h2", {}, "Create a strategy"), el("label", {}, "Name", name),
      ...inputs.map(({ target, input }) => el("label", { className: "weight" }, `${target.label}, %`, input)),
      total, el("p", { className: "muted" }, "Shares cannot be changed later."), submit));
    name.focus();
    ctx.showPanel();
  }

  function render() {
    const button = $("open") as HTMLButtonElement | null;
    if (button) {
      const wallet = ctx.signer();
      button.textContent = wallet ? "Invest" : "Connect wallet to invest";
      button.disabled = ctx.busy() || (Boolean(wallet) && !quote);
    }
    ($("create-strategy") as HTMLButtonElement | null)?.form?.dispatchEvent(new Event("input"));
    $("position")?.querySelectorAll("button").forEach((b) => { if (ctx.busy()) b.disabled = true; });
    if (!ctx.busy()) renderPosition();
  }

  async function load() {
    const count = await client.count();
    const ids = Array.from({ length: Math.min(count, 20) }, (_, i) => count - 1 - i);
    list = await Promise.all(ids.map((id) => client.get(id)));
    const bagIds = [...new Set(list.flatMap((s) => s.arms.flatMap((a) => (a.kind === "bag" ? [a.bagId] : []))))];
    const pools = [...new Set(list.flatMap((s) => s.arms.flatMap((a) => (a.kind === "lend" ? [a.pool] : []))))];
    const [names, found] = await Promise.all([
      Promise.all(bagIds.map(async (id) => [id, (await client.bags.getBag(id)).name] as const)),
      Promise.all(pools.map(async (pool) => [pool, await client.lendingRate(pool, base.address)] as const)),
    ]);
    bagNames = new Map(names);
    rates = new Map(found);
    $("strategies-section")!.hidden = false;
    renderList();
  }

  async function refresh() {
    const wallet = ctx.signer();
    if (!wallet) return;
    const found = await Promise.all(list.map(async (s) => [s.id, await client.position(wallet.address, s.id)] as const));
    positions = new Map(found.flatMap(([id, p]) => (p ? [[id, p] as const] : [])));
    renderList();
    renderPosition();
  }

  $("new-strategy")!.onclick = openCreate;
  setInterval(() => {
    // Interest grows by the ledger. Only the open position is worth watching.
    if (!ctx.busy() && !document.hidden && selected !== undefined && isOpen(positions.get(selected))) refresh().catch(console.error);
  }, REFRESH_MS);

  return {
    load, refresh, render,
    deselect() {
      selected = undefined;
      quote = undefined;
      run++;
      renderList();
    },
    selectFirst() {
      if (!list[0]) return false;
      select(list[0].id, false);
      return true;
    },
  };
}

function percentOf(part: bigint, whole: bigint): string {
  const bps = Number((part * 10_000n) / whole) / 100;
  return `${bps > 0 ? "+" : ""}${bps.toFixed(2)}%`;
}
