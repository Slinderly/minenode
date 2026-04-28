# MineNode

AFK bot manager for Minecraft Bedrock servers. Connects bots that pretend to be real players to keep servers from going to sleep.

## Stack

- **Runtime:** Node.js 20 (ES modules)
- **Backend:** Express + `ws` (WebSocket) on port `5000` (host `0.0.0.0`)
- **Bedrock client:** `bedrock-protocol` (using the pure-JS `raknet-node` fallback — `useNativeRaknet: false` — so no native build tools are required)
- **Frontend:** Vanilla HTML/CSS/JS served from `public/` (no build step)
- **Persistence:** Server configs stored as JSON in `data/servers.json`

## Project layout

```
server.js              # Express + WebSocket entrypoint
src/botManager.js      # Bot lifecycle: connect, anti-AFK, reconnect, logs
public/index.html      # UI
public/styles.css
public/app.js          # Frontend logic + WS client
data/servers.json      # Persisted bot list (gitignored)
```

## API

- `GET  /api/health`
- `GET  /api/bots`
- `POST /api/bots`            — add a bot `{name, host, port, username, antiAfk, antiAfkInterval, autoReconnect, offline, version}`
- `GET  /api/bots/:id`
- `PATCH /api/bots/:id`       — update config (restarts bot if running)
- `DELETE /api/bots/:id`
- `POST /api/bots/:id/start`
- `POST /api/bots/:id/stop`
- `WS   /ws`                  — pushes `snapshot`, `update`, `remove`, `log` events

## Workflow

`Start application` runs `npm start` (= `node server.js`) on port 5000.

## Deploying to Railway

Replit's dev container does not have UDP egress that works with Bedrock RakNet, so the bots can never complete the handshake from here. Railway (and any normal cloud VM) does. Files added for Railway:

- `railway.json` — Nixpacks build with `npm install --ignore-scripts && node scripts/patch-bedrock.mjs` (the `--ignore-scripts` is mandatory: it skips the `raknet-native` C++ build, which fails everywhere without a full toolchain; we still run the Bedrock patch manually). Start command is `node server.js`. Healthcheck hits `/api/health`.
- `.nvmrc` — pins Node 20 for Nixpacks.

Server already binds to `process.env.PORT || 5000`, which is what Railway needs.

**Persistence note:** `data/servers.json` is on the local filesystem (`data/` is gitignored). Railway's filesystem is ephemeral, so bot configs are wiped on every redeploy unless a Volume is mounted at `/app/data`.

## Notes

- npm install must use `--ignore-scripts` to skip the optional `raknet-native` C++ build; `scripts/patch-bedrock.mjs` (postinstall) does two things:
  1. Rewrites `node_modules/bedrock-protocol/src/createClient.js` to use the pure-JS `jsp-raknet` backend, and `botManager.js` passes `raknetBackend: 'jsp-raknet'` for the connect path too.
  2. **Bumps `RAKNET_PROTOCOL` from 10 to 11 in `node_modules/jsp-raknet/js/Client.js`.** This is critical: jsp-raknet upstream is stuck on RakNet protocol 10, but every modern Bedrock server (PocketMine-MP, vanilla bedrock-server, Magmanode, Aternos) uses 11. Without this patch the server replies with `INCOMPATIBLE_PROTOCOL_VERSION` (0x19) and jsp-raknet silently retries with smaller MTU values forever, eventually firing a misleading "Raknet Connected!" log even though no real connection exists.
- Anti-AFK sends a small `player_auth_input` movement; if the server rejects it, falls back to a chat keep-alive.
- Reconnect uses exponential backoff capped at 60s.
- `process.on('unhandledRejection'/'uncaughtException')` handlers in `server.js` catch raknet runtime errors so a single bad server can't crash the whole process.

## Connection pipeline

For each connect attempt:

1. **DNS resolve** the host to an IPv4 address (raknet-node panics on hostnames; jsp-raknet doesn't, but a stable IP avoids per-attempt DNS variance).
2. **RakNet security probe** (raw `OPEN_CONNECTION_REQUEST_1` + decode `REPLY_1`). If `useSecurity=1`, bail out with a Spanish "RakNet security cookies required" error and slow-retry every 60s. No public RakNet client implements the cookie echo.
3. **Bedrock ping** with an 8s timeout (the built-in 1s timeout is too short for free hosts). Auto-detects protocol version. If MOTD looks like Aternos's "Offline" sleeping signature, set state to `sleeping` and slow-poll every 30s.
4. **Connect** with `followPort:false` (free hosts often advertise an unreachable internal port in `portV4`), `skipPing:true`, and `connectTimeout:20000`. `conLog` is forwarded into the per-bot log buffer for diagnostics.

## Server compatibility (important)

MineNode works with Bedrock servers that accept **offline-mode** logins: self-hosted servers, NetherGames, MineVille, most paid hosts.

**Aternos free tier is fundamentally incompatible** for AFK bots, regardless of which client library you pick. We confirmed each layer of their protection:

- The hostname resolves and pings work — `bedrock.ping()` returns the real MOTD.
- `OPEN_CONNECTION_REQUEST_1` is answered, but **the server intermittently sets `useSecurity=1` in `REPLY_1` with a 4-byte rotating cookie**. No public RakNet client (`raknet-native`, `raknet-node`, `jsp-raknet`) echoes that cookie correctly in `REQUEST_2`, so the handshake silently dies.
- Even when security is off and the raw RakNet handshake completes (we verified `REPLY_2` arrives), Aternos's Bedrock server **requires Xbox Live (online-mode) authentication** and immediately closes the connection on offline-mode logins.
- Their idle-shutdown timer kicks back in within minutes, so a bot that did connect would still get killed.

**PocketMine-MP servers (Magmanode, etc.)** work *if and only if* the server has `xbox-auth=false` in `server.properties`. With `xbox-auth=true` (PocketMine's default), the server kicks the bot with `Packet processing error (Error ID: …)` immediately after LOGIN because it can't validate the missing Xbox Live JWT chain.

The UI carries a yellow notice card explaining this so users don't waste time debugging on their end.
