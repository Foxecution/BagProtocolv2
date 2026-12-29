import { ml_dsa65 } from "@noble/post-quantum/ml-dsa.js";
import { keypairSigner, type ContractSigner } from "@bagprotocol/stellar";
import {
  Account, Address, BASE_FEE, Contract, Keypair, Operation, StrKey, TransactionBuilder, hash, nativeToScVal, rpc, scValToNative, xdr,
} from "@stellar/stellar-sdk";

/**
 * Testnet trial: a wallet inside the page. One 32-byte seed gives everything: the ML-DSA-65 key that owns the
 * account, the ordinary account that pays the fees, and the address, so the seed is also the recovery code.
 * quantum-base.ts derives its own keys for Base from the same seed.
 */
const STORAGE = "bag-quantum-testnet-seed";
/** contracts/quantum-account, uploaded to testnet by scripts/quantum.mjs. */
const WASM_HASH = "7995387385d95a2879a58282e09a20fee424fa1e8441cbe4ffed070faa020795";
const SALT = new Uint8Array(32);
const EXPLORER = "https://stellar.expert/explorer/testnet/contract/";

const toHex = (b: Uint8Array) => Array.from(b, (x) => x.toString(16).padStart(2, "0")).join("");
const fromHex = (s: string) => Uint8Array.from(s.match(/../g)!, (x) => parseInt(x, 16));
const bytes = (v: Uint8Array) => nativeToScVal(v, { type: "bytes" });
const byId = (id: string) => document.getElementById(id)!;

export function storedSeed(): Uint8Array {
  let code = localStorage.getItem(STORAGE);
  if (!code || !/^[0-9a-f]{64}$/.test(code)) {
    code = toHex(crypto.getRandomValues(new Uint8Array(32)));
    localStorage.setItem(STORAGE, code);
  }
  byId("recovery").textContent = code;
  byId("recovery-box").hidden = false;
  return fromHex(code);
}

export async function connectWallet(networkPassphrase: string, rpcUrl: string): Promise<ContractSigner> {
  if (networkPassphrase !== "Test SDF Network ; September 2015") throw new Error("This wallet works on testnet only.");
  const server = new rpc.Server(rpcUrl);
  const seed = storedSeed();
  const keys = ml_dsa65.keygen(seed);
  // One-way: breaking the fee payer's Ed25519 key reveals this hash, not the seed.
  const payer = Keypair.fromRawEd25519Seed(hash(new Uint8Array([...new TextEncoder().encode("BAG testnet fee payer"), ...seed])));
  const address = accountAddress(payer, networkPassphrase);

  let source: Account;
  try {
    source = await server.getAccount(payer.publicKey());
  } catch {
    await server.fundAddress(payer.publicKey());
    source = await server.getAccount(payer.publicKey());
  }
  let owner = await readOwner(server, address, source, networkPassphrase);
  if (!owner) {
    await create(server, payer, keys.publicKey, networkPassphrase);
    owner = await readOwner(server, address, source, networkPassphrase);
  }
  if (!owner || toHex(owner) !== toHex(keys.publicKey)) throw new Error("The account on the network does not belong to this key.");

  Object.assign(byId("account"), { textContent: address, href: EXPLORER + address });
  return {
    address,
    feePayer: keypairSigner(payer),
    signPayload: async (payload) => bytes(ml_dsa65.sign(payload, keys.secretKey)),
  };
}

function accountAddress(payer: Keypair, networkPassphrase: string): string {
  const preimage = xdr.HashIdPreimage.envelopeTypeContractId(new xdr.HashIdPreimageContractId({
    networkId: hash(new TextEncoder().encode(networkPassphrase)),
    contractIdPreimage: xdr.ContractIdPreimage.contractIdPreimageFromAddress(
      new xdr.ContractIdPreimageFromAddress({ address: new Address(payer.publicKey()).toScAddress(), salt: SALT }),
    ),
  }));
  return StrKey.encodeContract(hash(preimage.toXdr()));
}

/** The key that owns the account, or null when it does not exist yet. */
async function readOwner(server: rpc.Server, address: string, source: Account, networkPassphrase: string): Promise<Uint8Array | null> {
  const tx = new TransactionBuilder(new Account(source.accountId(), "0"), { fee: BASE_FEE, networkPassphrase })
    .addOperation(new Contract(address).call("owner")).setTimeout(60).build();
  const sim = await server.simulateTransaction(tx);
  if (!rpc.Api.isSimulationError(sim)) return scValToNative(sim.result!.retval) as Uint8Array;
  if (/MissingValue/.test(sim.error)) return null;
  throw new Error("Could not read the account from the network. Try again.");
}

async function create(server: rpc.Server, payer: Keypair, publicKey: Uint8Array, networkPassphrase: string): Promise<void> {
  const operation = Operation.createCustomContract({
    address: new Address(payer.publicKey()), wasmHash: fromHex(WASM_HASH), salt: SALT, constructorArgs: [bytes(publicKey)],
  });
  const tx = await server.prepareTransaction(
    new TransactionBuilder(await server.getAccount(payer.publicKey()), { fee: BASE_FEE, networkPassphrase }).addOperation(operation).setTimeout(120).build(),
  );
  tx.sign(payer);
  const sent = await server.sendTransaction(tx);
  const done = sent.status === "PENDING" ? await server.pollTransaction(sent.hash, { attempts: 30 }) : undefined;
  if (done?.status !== rpc.Api.GetTransactionStatus.SUCCESS) throw new Error("The network did not create the account. Try again.");
}

byId("restore-form").addEventListener("submit", (event) => {
  event.preventDefault();
  localStorage.setItem(STORAGE, (byId("restore-code") as HTMLInputElement).value.trim().toLowerCase());
  location.reload();
});
(byId("restore-button") as HTMLButtonElement).disabled = false;
