---
description: Connect an AI assistant to BAG's public baskets, read-only.
---
# MCP server for AI tools

BAG has a server for the [Model Context Protocol](https://modelcontextprotocol.io). An AI assistant can use it to list baskets, read their rules and check a new definition. It is read-only and needs no key.

- Address: `POST https://<bag-host>/api/mcp`
- Transport: Streamable HTTP, stateless

For example, in Claude Code:

```bash
claude mcp add --transport http bag https://<bag-host>/api/mcp
```

## Tools

| Tool | Answers |
|---|---|
| `list_strategies` | Which public baskets exist? |
| `get_strategy` | What is this basket? |
| `get_strategy_history` | What changed, version by version? |
| `get_strategy_definition` | What exactly is in version N? Returns [bag.json](/developers/bag-json) |
| `validate_bag` | Is this definition allowed by BAG's rules? |

`validate_bag` checks rules only. It does not quote a price or promise that a purchase will succeed.

## What it cannot do

- It cannot build, sign or send a transaction.
- It sees what a visitor without an account sees. It never reads your session.
- It does not show personal purchases.

The limit is 60 requests per minute for each IP address.

The same data is available over plain HTTP: `GET /api/strategies/:id`, `GET /api/strategies/:id/versions` and `POST /api/strategies/validate`.
