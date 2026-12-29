---
description: What protects a user today, what does not yet, and how to report a problem.
---
# Security

::: danger Not audited
No BAG contract has had an independent audit. That is why BAG stays on test networks. Do not use this code with real money.
:::

## How it is built

- **No custody.** What you buy goes to your own wallet, and lending positions are in your own name.
- **Exact approvals.** The app asks for the amount of this trade. An automatic plan asks for its budget, not for an unlimited amount.
- **A minimum on every swap.** If one is missed, the whole transaction is undone.
- **No free-form calls.** The trading contracts can only do a fixed set of things. A contract that runs any call it is given, while holding users' approvals, has been the cause of several large thefts at other projects.
- **No upgrades.** The contracts that run trades cannot be changed after deployment. A fix means a new contract at a new address.
- **Checked on the network.** The app records a trade from the finished transaction, never from the quote or from what a browser says.

## What you still trust

- **The website** to show you the truth. Read what your wallet shows before you sign.
- **The bridges, pools and lending protocols** that you use through BAG.
- **The network node** that prices are read from. A false price could make a poor quote. The minimum you sign is based on that quote.
- **BAG's server key for creator fees.** It confirms what you paid for a basket, which decides the profit. [What that key can do](/infrastructure/permissions#creator-fees)

## What is not done yet

- An independent audit.
- Automatic plans and rebalancing use test prices taken from the test pools. Anyone can move those, so they are not safe for real money.
- Trials with real wallet extensions. So far the tests used scripted wallets.

## Report a problem

[Open an issue](https://github.com/Foxecution/BagProtocolv2/issues). If it is something an attacker could use, only say that you found a security problem and leave out the details. We will arrange a private way to send them.
