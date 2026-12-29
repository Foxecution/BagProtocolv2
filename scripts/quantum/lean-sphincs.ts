/**
 * leanSPHINCS key generation and signing: a direct port of the reference signer, evm/sphincs.py in
 * https://github.com/ethereum/lean-sphincs at 4731335 (MIT or Apache-2.0). Signing is deterministic, and the contract
 * test compares the output with the reference's byte for byte. For the test-network trial only: the scheme is still
 * under audit, and nothing here is hardened against side channels or enforces the 130,687 signatures per key.
 */
import { keccak_256, shake256 } from '@noble/hashes/sha3.js';

type Bytes = Uint8Array;
type Node = (z: number, i: number, x: Bytes) => Bytes;

const N = 20;
/** Tree heights, bottom layer first. */
const LAYERS = [5, 5, 20] as const;
const [K, A] = [17, 10];
const [V, W, T] = [40, 16, 375];
/** The "standard" profile: the signer keeps the first 2^10 leaves of the top tree. */
const KEPT = 10;
const [CHAIN, WOTS_PK, TREE, FORS_TREE, FORS_ROOTS, WOTS_PRF, FORS_PRF, ENCODING, SURROGATE, KEYS] = [0, 1, 2, 3, 4, 5, 6, 7, 8, 9];

const ascii = (s: string) => new TextEncoder().encode(s);
const cat = (...parts: Bytes[]): Bytes => {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let at = 0;
  for (const p of parts) {
    out.set(p, at);
    at += p.length;
  }
  return out;
};
const be32 = (x: number): Bytes => new Uint8Array([x >>> 24, x >>> 16, x >>> 8, x]);
const chunks = (x: Bytes, size: number) => Array.from({ length: x.length / size }, (_, i) => x.subarray(i * size, (i + 1) * size));
const toInt = (b: Bytes) => b.reduce((n, x) => (n << BigInt(8)) | BigInt(x), BigInt(0));
const toBytes = (x: bigint, length: number): Bytes => Uint8Array.from({ length }, (_, i) => Number((x >> BigInt(8 * (length - 1 - i))) & BigInt(255)));

const FRAME = cat(new Uint8Array([0, 18]), ascii('leanSPHINCS:160-v1'));

/** `tree` stays below 2^25 in every layer, so its upper four bytes are zero. */
const adrs = (layer: number, tree: number, type: number, keypair = 0, word2 = 0, word3 = 0): Bytes =>
  cat(new Uint8Array([layer, 0, 0, 0, 0]), be32(tree), new Uint8Array([type]), be32(keypair), be32(word2), be32(word3));
const th = (P: Bytes, address: Bytes, x: Bytes) => keccak_256(cat(P, address, x)).slice(0, N);
const secrets = (P: Bytes, S: Bytes, count: number, address: Bytes) => chunks(shake256(cat(P, address, S), { dkLen: count * N }), N);

function merkle(leaves: Bytes[], node: Node): Bytes[][] {
  const levels = [leaves];
  while (levels[levels.length - 1].length > 1) {
    const [low, z] = [levels[levels.length - 1], levels.length];
    levels.push(Array.from({ length: low.length / 2 }, (_, i) => node(z, i, cat(low[2 * i], low[2 * i + 1]))));
  }
  return levels;
}
const treeNode = (P: Bytes, layer: number, tree: number): Node => (z, i, x) => th(P, adrs(layer, tree, TREE, 0, z, i), x);

function chain(P: Bytes, layer: number, tree: number, leaf: number, i: number, value: Bytes, end: number): Bytes {
  for (let j = 0; j < end; j++) value = th(P, adrs(layer, tree, CHAIN, leaf, i, j), value);
  return value;
}
function wotsPk(P: Bytes, S: Bytes, layer: number, tree: number, leaf: number): Bytes {
  const ends = secrets(P, S, V, adrs(layer, tree, WOTS_PRF, leaf)).map((x, i) => chain(P, layer, tree, leaf, i, x, W - 1));
  return th(P, adrs(layer, tree, WOTS_PK, leaf), cat(...ends));
}
function wotsSign(P: Bytes, S: Bytes, layer: number, tree: number, leaf: number, M: Bytes): Bytes {
  const address = adrs(layer, tree, ENCODING, leaf);
  for (let c = 0; c < 2 ** 32; c++) {
    const digits = Array.from(keccak_256(cat(P, address, M, be32(c))).subarray(0, V / 2)).flatMap((b) => [b >> 4, b & 15]);
    if (digits.reduce((a, b) => a + b, 0) !== T) continue;
    const starts = secrets(P, S, V, adrs(layer, tree, WOTS_PRF, leaf));
    return cat(be32(c), ...digits.map((d, i) => chain(P, layer, tree, leaf, i, starts[i], d)));
  }
  throw new Error('No WOTS+C counter found.');
}

function forsSign(P: Bytes, S: Bytes, tree: number, leaf: number, indices: number[]): { root: Bytes; sig: Bytes } {
  const [roots, sig]: [Bytes[], Bytes[]] = [[], []];
  indices.forEach((s, c) => {
    const node: Node = (z, i, x) => th(P, adrs(0, tree, FORS_TREE, leaf, z, c * 2 ** (A - z) + i), x);
    const sk = secrets(P, S, 2 ** A, adrs(0, tree, FORS_PRF, leaf, 0, c * 2 ** A));
    const levels = merkle(sk.map((x, j) => node(0, j, x)), node);
    roots.push(levels[A][0]);
    sig.push(sk[s], ...Array.from({ length: A }, (_, z) => levels[z][(s >> z) ^ 1]));
  });
  return { root: th(P, adrs(0, tree, FORS_ROOTS, leaf), cat(...roots)), sig: cat(...sig) };
}

/** The leaf (30 bits, bottom layer lowest) and the FORS secrets a message picks. */
function digest(R: Bytes, P: Bytes, root: Bytes, m: Bytes): { index: number; indices: number[] } {
  const d = keccak_256(cat(R, P, root, FRAME, m));
  const md = Math.ceil((K * A) / 8);
  const bits = toInt(d.subarray(0, md));
  const index = Number(toInt(d.subarray(md, md + 4)) % BigInt(2 ** 25)) * 32 + (d[md + 4] % 32);
  return { index, indices: Array.from({ length: K }, (_, c) => Number((bits >> BigInt(8 * md - A * (c + 1))) & BigInt(2 ** A - 1))) };
}
function position(index: number, layer: number): { tree: number; leaf: number } {
  const e = Math.floor(index / 2 ** LAYERS.slice(0, layer).reduce((a: number, b) => a + b, 0));
  return { tree: Math.floor(e / 2 ** LAYERS[layer]), leaf: e % 2 ** LAYERS[layer] };
}

export interface LeanSphincsKey {
  publicKey: Bytes;
  /** `message` is exactly 40 bytes; the signature is 6,772. */
  sign(message: Bytes): Bytes;
}

/** Takes a few seconds: it builds 1,024 one-time keys. */
export function leanSphincsKey(S: Bytes): LeanSphincsKey {
  if (S.length !== 32) throw new Error('The seed must be 32 bytes.');
  const o = shake256(cat(ascii('leanSPHINCS'), new Uint8Array(N - 12), new Uint8Array([KEPT]), adrs(0, 0, KEYS), S), { dkLen: N + 32 });
  const [P, prf] = [o.slice(0, N), o.slice(N)];
  const top = treeNode(P, 2, 0);
  const kept = merkle(Array.from({ length: 2 ** KEPT }, (_, j) => wotsPk(P, S, 2, 0, j)), top);
  const surrogates = secrets(P, S, LAYERS[2] - KEPT, adrs(2, 0, SURROGATE));
  const root = surrogates.reduce((r, s, i) => top(KEPT + 1 + i, 0, cat(r, s)), kept[KEPT][0]);

  const sign = (m: Bytes): Bytes => {
    if (m.length !== 40) throw new Error('The message must be 40 bytes.');
    let R = keccak_256(cat(prf, P, FRAME, m)).slice(0, N);
    let picked = digest(R, P, root, m);
    while (position(picked.index, 2).leaf >= 2 ** KEPT) {
      R = toBytes((toInt(R) + BigInt(1)) % BigInt(2) ** BigInt(8 * N), N);
      picked = digest(R, P, root, m);
    }
    const bottom = position(picked.index, 0);
    const fors = forsSign(P, S, bottom.tree, bottom.leaf, picked.indices);
    const parts = [R, fors.sig];
    let M = fors.root;
    for (const layer of [0, 1, 2]) {
      const { tree, leaf } = position(picked.index, layer);
      const levels = layer === 2 ? kept : merkle(Array.from({ length: 2 ** LAYERS[layer] }, (_, j) => wotsPk(P, S, layer, tree, j)), treeNode(P, layer, tree));
      parts.push(wotsSign(P, S, layer, tree, leaf, M));
      for (let z = 0; z < levels.length - 1; z++) parts.push(levels[z][(leaf >> z) ^ 1]);
      if (layer === 2) parts.push(...surrogates);
      M = levels[levels.length - 1][0];
    }
    return cat(...parts);
  };
  return { publicKey: cat(P, root), sign };
}
