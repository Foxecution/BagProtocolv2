---
description: What you can build on, and what is published today.
---
# Developers

| You want to | Use | State |
|---|---|---|
| Read or check a basket without trusting BAG | [bag.json](/developers/bag-json) and the [SDK](/developers/sdk) | Version 0.3.0 on npm |
| Quote and buy baskets on Stellar from your app | [Stellar SDK](/developers/stellar-sdk) | In the repository, not on npm |
| Offer baskets in your own wallet | [Partner API](/developers/partner-api) | Built, off by default |
| Let an AI assistant read baskets | [MCP server](/developers/mcp) | Built, needs a running site |
| Call the contracts yourself | [Contract addresses](/infrastructure/contracts) | Live on four test networks |

All code is public in [one repository](https://github.com/Foxecution/BagProtocolv2).

::: info No public host yet
The partner API and the MCP server are part of the full app, which has no public address at the moment. Until it does, [run it yourself](/developers/run-locally) and use your own address where these pages say `<bag-host>`.
:::

## Two rules everywhere

- **BAG never signs for a user.** Every interface returns unsigned transactions.
- **Amounts are whole numbers in the token's smallest unit.** USDC has 6 decimals on the EVM networks and 7 on Stellar.

## For AI assistants

These docs come as plain text too: [llms.txt](https://foxecution.github.io/BagProtocolv2/docs/llms.txt) lists the pages, and [llms-full.txt](https://foxecution.github.io/BagProtocolv2/docs/llms-full.txt) has all of them in one file.
