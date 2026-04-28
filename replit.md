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

## Notes

- npm install must use `--ignore-scripts` to skip the optional `raknet-native` C++ build; the bot manager opts into the JS raknet implementation.
- Anti-AFK sends a small `player_auth_input` movement; if the server rejects it, falls back to a chat keep-alive.
- Reconnect uses exponential backoff capped at 60s.
