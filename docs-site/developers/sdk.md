---
description: Read, check and fingerprint a basket with the npm package.
---
# SDK

`@bagprotocol/sdk` reads, checks and fingerprints [bag.json](/developers/bag-json) files. It needs no BAG server, key or database.

```bash
npm install @bagprotocol/sdk@0.3.0 viem
```

::: warning Which version has what
npm has **0.3.0**. Reading, checking and hashing work with it. It was made before BAG moved to test networks, so its built-in registry addresses are the old ones. Version **0.4.0**, with the test networks and the partner API client, is in the [repository](https://github.com/Foxecution/BagProtocolv2/tree/main/packages/bag-sdk) and not on npm yet.
:::

## Check a file

```js
import { readFile } from 'node:fs/promises';
import { parseBag, validateBag, normalizeBag, hashBag } from '@bagprotocol/sdk';

const parsed = parseBag(await readFile('./bag.json', 'utf8'));
if (!parsed.ok) throw new Error(parsed.issues.map((i) => `${i.code} ${i.path}`).join('\n'));

const check = validateBag(parsed.bag);
if (!check.valid) throw new Error(check.errors.map((e) => e.code).join('\n'));

console.log(hashBag(normalizeBag(parsed.bag)));
```

| Function | Does |
|---|---|
| `parseBag(text)` | Checks the shape. Unknown keys, duplicate keys and wrong types are refused |
| `validateBag(bag)` | Checks the rules, such as weights that add up to 10000 |
| `normalizeBag(bag)` | Returns the canonical copy |
| `hashBag(bag)` | Returns the fingerprint |
| `resolveV1Rules(definition)` | Says what every rule means, with defaults filled in |

A warning called `DECIMALS_NOT_CHECKED` is normal here. It means the decimals were not compared with the network.

Pass the file's **text** to `parseBag`, not a parsed object. Some mistakes are only visible in the text.

## Check the registry

```js
import { createPublicClient, http } from 'viem';
import { baseSepolia } from 'viem/chains';
import { verifyRegistryCommitment } from '@bagprotocol/sdk'; // 0.4.0 for the test networks

const client = createPublicClient({ chain: baseSepolia, transport: http() });
const result = await verifyRegistryCommitment({ bag: parsed.bag, expectedCreator, registry, client });
```

`registry` is the `StrategyRegistry` address from [Contract addresses](/infrastructure/contracts). Get `expectedCreator` from somewhere you trust, not from the file. The file also needs its `ref`, with the basket's id and version.

## A working example

[`examples/sdk-consumer`](https://github.com/Foxecution/BagProtocolv2/tree/main/examples/sdk-consumer) is a small project you can copy. The [package README](https://github.com/Foxecution/BagProtocolv2/tree/main/packages/bag-sdk) has the full specification.
