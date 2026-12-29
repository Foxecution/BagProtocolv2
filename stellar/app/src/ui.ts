import { formatUnits } from "@bagprotocol/stellar";

export const COLORS = ["#ff9a5c", "#f6d28b", "#7fb8d6", "#b79ae0", "#7fd6a4", "#e88fb0", "#9fb0c0", "#d6b27f"];

/** Builds elements from text only: names come from strangers. */
export function el(tag: string, props: Record<string, unknown> = {}, ...children: (Node | string)[]): HTMLElement {
  const node = Object.assign(document.createElement(tag), props);
  node.append(...children);
  return node;
}

export const show = (value: bigint, digits = 4) => {
  const [whole = "0", fraction = ""] = formatUnits(value).split(".");
  const grouped = whole.replace(/\B(?=(\d{3})+$)/g, ",");
  const short = fraction.slice(0, digits);
  // A small amount keeps every digit instead of reading as zero.
  return fraction ? `${grouped}.${whole === "0" && !Number(short) ? fraction : short}` : grouped;
};

export const percent = (bps: number) => `${bps / 100}%`;

/** A weight bar and its legend. */
export function bar(parts: { label: string; weightBps: number }[]): [HTMLElement, HTMLElement] {
  const track = el("div", { className: "bar" });
  const key = el("div", { className: "key" });
  parts.forEach(({ label, weightBps }, i) => {
    const color = COLORS[i % COLORS.length]!;
    const part = el("i");
    part.style.cssText = `flex:${weightBps};background:${color}`;
    track.append(part);
    const dot = el("i");
    dot.style.background = color;
    key.append(el("span", {}, dot, `${label} ${percent(weightBps)}`));
  });
  return [track, key];
}
