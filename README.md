# wms-mini

A small warehouse management system (lots, expiry dates, double-entry stock moves) with an **MCP server**, so an AI assistant can look up stock and draft warehouse documents in plain language. **The AI can never post to the ledger**: it only creates drafts, and a storekeeper confirms them.

> The user interface and the AI prompts are in **Vietnamese** only. The project targets small Vietnamese warehouses (raw materials, chemicals, plastics). There is no i18n yet.

```
Web screens ──/api──┐
Chat (LibreChat,    ├──► core (rules + permissions) ──► PostgreSQL
 Claude, ...) ─/mcp─┤
CLI ────────────────┘
```

One core, three entry points. The core checks permissions and business rules itself, so every entry point behaves the same. How a request flows, where permissions are checked and where the guardrails live: [docs/how-it-works.md](docs/how-it-works.md) (Vietnamese). Design references (Odoo, ERPNext, OpenBoxes, InvenTree): [docs/research.md](docs/research.md).

## Quick start (Docker)

Requires Docker (Docker Desktop, Rancher Desktop or Podman) and Node.js 20+.

```bash
git clone --depth 1 https://github.com/danny-avila/LibreChat.git   # next to this folder
cd wms-mini && yarn install
node librechat/setup.mjs                  # copies the chat config, creates LibreChat/.env with random secrets
cd ../LibreChat && docker compose up -d --build
docker compose exec wms-mini yarn cli token create minh.kho STOREKEEPER 90   # prints the token once
```

| URL | What |
|---|---|
| http://localhost:3333 | Warehouse web screens. Log in with the token |
| http://localhost:3333/guide | Step-by-step guide for the chat |
| http://localhost:3080 | Chat (LibreChat). Sign up, pick the "Trợ lý kho" preset, enter your model API key and the warehouse token |

An empty database is seeded with demo data. Model API keys are entered by each user in the chat UI, so no file holds one. Details and troubleshooting: [librechat/README.md](librechat/README.md).

## Without Docker

```bash
yarn install
yarn test            # 45 tests
yarn cli seed        # demo data
yarn mcp:http        # web + API + MCP on http://127.0.0.1:3333
```

The default database is PGlite (embedded Postgres in `.data/wms`), which allows only one process at a time. Set `DATABASE_URL=postgres://…` to use a real PostgreSQL.

## Roles

Each person gets a token (`yarn cli token create <user> <VIEWER|STOREKEEPER> [days]`). Only a SHA-256 hash is stored, and tokens expire and can be revoked at once (`yarn cli token revoke <id>`).

| Action | VIEWER | STOREKEEPER |
|---|---|---|
| View stock, expiry, documents, lot trace | ✅ | ✅ |
| Ask the AI to draft documents | ❌ (the tools are hidden) | ✅ |
| Confirm / cancel documents, import Excel, close a period | ❌ | ✅ |

The rules are in one table ([src/core/access.ts](src/core/access.ts)) and enforced inside the core functions.

## Web screens (menus)

| Menu | What it does |
|---|---|
| Tổng quan (Dashboard) | Drafts waiting for approval, expired lots still in stock, lots expiring within 30 days, items below minimum |
| Tồn kho (Stock) | Totals per item (total / usable) and detail by lot and location; expired lots in red |
| Sắp hết hạn (Expiring) | Lots expiring in the next 7–180 days, including already expired ones |
| Dưới tồn tối thiểu (Below minimum) | Items under their minimum, with a suggested reorder quantity |
| Phiếu kho (Documents) | Documents by status. A draft opens with **Confirm & post** / **Cancel** (storekeeper only). The badge counts open drafts |
| Truy vết lot (Lot trace) | Every movement of a lot, oldest first |
| Nhập từ Excel (Excel import) | Download a template; check a file (row-by-row errors, nothing written); import items, locations and opening stock. Opening stock becomes one draft to confirm |
| **?** button | Replay the guided tour, open the chat guide, turn the tour's auto-start on or off |

A guided tour (spotlight, arrows, step by step) starts once per browser session after login. Tick *Không hiện lại lần sau* to stop it; turn it back on from the **?** button.

## Chat (MCP tools)

| Tool | Kind | What |
|---|---|---|
| `search_items`, `list_locations` | read | Find item codes, list locations |
| `stock_on_hand` | read | Stock by lot and location, with total and usable (not expired) quantity |
| `expiring_lots`, `below_min_items` | read | Expiring / expired lots, items under minimum |
| `trace_lot`, `get_document`, `list_documents` | read | Lot history, documents |
| `propose_issue` | draft | Issue to production or a customer, or scrap. Lots are picked FEFO by the engine |
| `propose_transfer` | draft | Move between two locations |
| `propose_adjustment` | draft | Record a counted quantity; the engine books the difference |
| `cancel_draft` | draft | Cancel a draft |

There is no confirm tool. With clients that support [MCP Apps](https://blog.modelcontextprotocol.io/posts/2026-01-26-mcp-apps/), results show as tables and draft cards inside the chat, with a link to the confirmation page.

Other MCP clients:
- **Claude Code**: `claude mcp add --transport http wms-mini http://127.0.0.1:3333/mcp --header "Authorization: Bearer wms_…"`.
- **Local stdio**: `claude mcp add wms-mini -- node <path-to>/wms-mini/bin/wms-mcp.mjs`, with optional `WMS_ACTOR` and `WMS_ROLE`.
- **claude.ai custom connector**: needs a public HTTPS URL, and the hostname must be listed in `WMS_ALLOWED_HOSTS`.

## Business rules (checked when a draft is confirmed, in one transaction)

- No stock may go negative. If two drafts take the same lot, the second confirmation is refused.
- Expired lots cannot go to production or customers. They can only be scrapped, or moved internally when named explicitly.
- Nothing can be posted on or before the closed period date. A period can only be closed when no drafts are left in it.
- Double entry: every move has a source and a destination (virtual locations for supplier, customer, production, adjustment, scrap). The ledger is append-only.

## Measuring the AI

```bash
yarn eval                                                      # Claude: needs `ant auth login` or ANTHROPIC_API_KEY
EVAL_MODEL=gemini-3.5-flash-lite GEMINI_API_KEY=… yarn eval    # Gemini (a free key works)
```

Runs 12 scenarios from [eval/scenarios.json](eval/scenarios.json) against a fresh seeded database and scores tool choice, the drafts created, the answer, and rule violations (which must always be 0).

## Project layout

```
src/core/      access (roles), allocate (FEFO/FIFO), ledger (drafts, posting, period close),
               operations (issue/transfer/count/receipt), queries (reports), import (Excel)
src/mcp/       MCP server, stdio and HTTP entry points, MCP Apps view
src/web/       JSON API for the web screens
public/        web screens, guided tour, chat guide (plain HTML/CSS/JS, no build)
src/cli.ts     admin commands: tokens, confirm, close period, import
eval/          AI accuracy suite
librechat/     LibreChat config + Docker Compose override
docs/          how it works, research notes
```

## Not done yet

- OAuth / SSO instead of pasted tokens (also needed for ChatGPT connectors)
- Permissions per warehouse; approver must differ from creator; more roles (accounting, manager)
- Rate limiting and an audit log of chat conversations
- Reservations for drafts, receipts from purchase orders, stock valuation
- i18n (English UI)

## License

[MIT](LICENSE). LibreChat, used as the chat UI, is a separate project under its own MIT license and is not included here.
