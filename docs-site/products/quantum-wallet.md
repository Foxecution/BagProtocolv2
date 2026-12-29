---
description: A test wallet with signatures meant to resist quantum computers.
---
# Quantum wallet trial

Today's wallets use signatures that a large quantum computer could one day break. BAG has a trial wallet that uses newer signatures, built to resist that.

**[Open the trial wallet](https://foxecution.github.io/BagProtocolv2/quantum.html)**. It runs in your browser and needs no extension.

::: danger Not for real money
This is an experiment on test networks. It has not been audited, the key cannot be changed later, and it is kept unencrypted in your browser.
:::

| | Stellar Testnet | Base Sepolia |
|---|---|---|
| Signature | ML-DSA-65 | A hash-based signature (SPHINCS family) |
| What you can do | Create and buy baskets | Buy one fixed basket of test stocks |
| Getting started | Opens an account for you | Needs test ETH sent to the address it shows |

## Recovery code

One 64-character code restores the wallet on both networks. Write it down. Nobody can recover it for you.

## What is not protected yet

- On Stellar, a separate ordinary account still pays the network fee. It cannot spend what the wallet holds.
- The networks themselves still use today's signatures.
