---
description: The open format for a basket, its fingerprint and how to check it on the network.
---
# bag.json format

A basket is described by a small JSON document. Its rules are open and version 1 is frozen, so anyone can read, check and fingerprint a basket without BAG.

```json
{
  "bagJson": 1,
  "definition": {
    "kind": "STATIC_BASKET",
    "chain": "arbitrum",
    "mutability": "MUTABLE",
    "assets": [
      { "chain": "arbitrum", "address": "0x0000000000000000000000000000000000000001", "decimals": 18, "weightBps": 5000 },
      { "chain": "arbitrum", "address": "0x0000000000000000000000000000000000000002", "decimals": 18, "weightBps": 5000 }
    ],
    "rules": {
      "weightBounds": { "minBps": 100, "maxBps": 7000 },
      "maxAssets": 10,
      "minInvestment": { "amount": "0", "measuredAs": "PAYMENT_TOKEN_AMOUNT" },
      "swapSlippageBps": 100,
      "rebalance": { "frequency": "MANUAL", "driftThresholdBps": 500 },
      "performanceFeeBps": 0,
      "noRouteAssetPolicy": "BLOCK"
    }
  }
}
```

The two addresses are placeholders. `Bps` means hundredths of a percent, so 5000 is 50%.

## Fields

| Field | Meaning |
|---|---|
| `chain` | `robinhood`, `base` or `arbitrum`. A basket lives on one network |
| `assets[]` | Network, address, decimals and weight. Weights add up to exactly 10000 |
| `weightBounds`, `maxAssets` | Limits the creator set for later versions |
| `minInvestment` | The smallest purchase, in the payment token |
| `swapSlippageBps` | How much less than quoted a swap may give |
| `rebalance` | How often, or from which drift |
| `performanceFeeBps` | The creator's share of the profit, 0 to 3000 |
| `noRouteAssetPolicy` | `BLOCK`, `HOLD_INPUT` or `REFUND` when an asset cannot be bought |

Every key is required. `null` means the creator did not set it, and has a [fixed meaning](https://github.com/Foxecution/BagProtocolv2/blob/main/packages/bag-sdk/README.md#null-and-its-default-normative). Baskets on Stellar do not use this format.

## The fingerprint

```txt
definitionHash = keccak256("bag.json/v1\n" + canonical JSON of definition)
```

The canonical form is RFC 8785, with lowercase addresses and assets sorted by address. So the order of assets and keys does not change the hash, and any change to a weight or rule does. The name, the description and the creator are not part of it.

## Check a basket on the network

The `StrategyRegistry` contract stores the fingerprint of every registered version under its creator. It has no owner, and nothing in it can be edited or deleted.

```flow
Take the bag.json | From any source
Compute the fingerprint yourself | Do not trust the one written in the file
Read the registry | With the creator's address that you expect
Compare | Equal means this is exactly what that creator published
```

The [SDK](/developers/sdk#check-the-registry) does this in one call.
