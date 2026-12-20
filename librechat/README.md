# LibreChat as the chat UI for wms-mini

[LibreChat](https://github.com/danny-avila/LibreChat) is an open-source, self-hosted chat app (MIT license). It has per-user accounts, supports many model providers and can call MCP servers. wms-mini does not include or modify LibreChat's code: this folder only holds configuration for a stock LibreChat checkout. Tested with LibreChat **v0.8.9**.

```
Browser ──► LibreChat (:3080) ──MCP over HTTP + user's token──► wms-mini (:3333) ──► PostgreSQL (wms-db)
                │
                └──► Gemini / Claude API (each user enters their own key in the UI)
```

## Files

| File | Purpose |
|---|---|
| `librechat.yaml` | Registers the `wms-mini` MCP server (each user pastes their own token), two presets "Trợ lý kho (Gemini)" (default) and "Trợ lý kho (Claude)", hides menus a warehouse user does not need, enables MCP Apps |
| `docker-compose.override.yaml` | Adds the `wms-mini` and `wms-db` (PostgreSQL) services and mounts `librechat.yaml` |
| `setup.mjs` | Copies both files into the LibreChat folder and creates `.env` with random secrets, the warehouse DB password and the footer links. API keys stay `user_provided`. An existing `.env` only gets the keys it is missing |

## Setup

```bash
git clone --depth 1 https://github.com/danny-avila/LibreChat.git   # next to the wms-mini folder
cd wms-mini
node librechat/setup.mjs
cd ../LibreChat
docker compose up -d --build        # first run downloads images and builds wms-mini
docker compose exec wms-mini yarn cli token create minh.kho STOREKEEPER 90
docker compose exec wms-mini yarn cli token create lan.ketoan VIEWER 30
```

Tokens are printed once; hand each one to its owner. Warehouse data lives in the `wms-db-data` volume and survives restarts.

## Using the chat

The full walkthrough is at http://localhost:3333/guide (Vietnamese). The chat footer links to it ("Hướng dẫn").

1. Open http://localhost:3080 and **Sign up**. The first account becomes the admin.
2. Pick the **Trợ lý kho (Gemini)** or **Trợ lý kho (Claude)** preset.
3. Enter your model API key when asked. It is encrypted and tied to your account.
4. Enter your warehouse token: left sidebar → **MCP Servers** → *Kho WMS* → gear → paste `wms_…`.
5. Ask, for example *"HC-A còn bao nhiêu?"* (how much HC-A is left?) or *"Xuất 50 kg HC-A cho sản xuất"* (issue 50 kg of HC-A to production). Drafts come with a link to the confirmation page on the warehouse web.

## Troubleshooting

| Symptom | Fix (already in the provided files) |
|---|---|
| `EACCES` / permission denied (LibreChat, MongoDB, Meilisearch) on Windows | `UID=0`, `GID=0` in `.env` (local demo only) |
| LibreChat thinks wms-mini needs OAuth | `requiresOAuth: false` in `librechat.yaml` |
| "No tools available" | The warehouse token was not entered (step 4) |
| Tables / draft cards do not render in the chat | `mcpSettings.apps: true` and `mcpAppSandbox.url` on another origin (`127.0.0.1:3080`) in `librechat.yaml`, plus `MCP_SANDBOX_FRAME_ANCESTORS=http://localhost:3080` in `.env`. After changing `.env`, run `docker compose up -d --force-recreate --no-deps api` |
| Gemini answers "503 high demand" | Free-tier Flash models are often overloaded. The preset uses Flash-Lite |

## Notes

- **Cost**: LibreChat is free. You pay the model provider per token. Consumer plans (Claude Pro, ChatGPT Plus) cannot be used here. The Gemini free tier has rate limits, and Google may use free-tier data.
- **`rag_api` container** (chat over uploaded files) needs an OpenAI key for embeddings. wms-mini does not use it.
- **Running wms-mini outside Docker** (while developing): run `yarn mcp:http` with `WMS_ALLOWED_HOSTS=localhost,127.0.0.1,host.docker.internal`, and point `url` in `librechat.yaml` to `http://host.docker.internal:3333/mcp`.
- **Updating LibreChat**: `git pull && docker compose pull`, then run `node ../wms-mini/librechat/setup.mjs` again.
