import express from 'express';
import http from 'http';
import { WebSocketServer } from 'ws';
import path from 'path';
import { fileURLToPath } from 'url';
import { botManager } from './src/botManager.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

const PORT = Number(process.env.PORT) || 5000;
const HOST = '0.0.0.0';

// raknet-node (the Rust-based RakNet binding) sometimes throws
// `Elapsed(())` rejections from its tokio runtime when a remote server
// stops responding mid-handshake. They reach Node as unhandledRejections —
// we log them instead of letting them crash the whole process.
process.on('unhandledRejection', (reason) => {
  const msg = reason?.message || String(reason);
  console.warn('[unhandledRejection]', msg);
});
process.on('uncaughtException', (err) => {
  console.warn('[uncaughtException]', err?.message || err);
});

const app = express();
app.use(express.json());

app.use((req, res, next) => {
  if (process.env.NODE_ENV !== 'production') {
    res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, proxy-revalidate');
    res.setHeader('Pragma', 'no-cache');
    res.setHeader('Expires', '0');
    res.setHeader('Surrogate-Control', 'no-store');
  }
  next();
});

app.get('/api/health', (_req, res) => {
  res.json({ ok: true, time: Date.now() });
});

app.get('/api/bots', (_req, res) => {
  res.json(botManager.list());
});

app.get('/api/bots/:id', (req, res) => {
  const bot = botManager.get(req.params.id);
  if (!bot) return res.status(404).json({ error: 'not found' });
  res.json(bot);
});

app.post('/api/bots', (req, res) => {
  try {
    const bot = botManager.add(req.body || {});
    res.status(201).json(bot);
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

app.patch('/api/bots/:id', (req, res) => {
  try {
    const bot = botManager.update(req.params.id, req.body || {});
    res.json(bot);
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

app.delete('/api/bots/:id', (req, res) => {
  const ok = botManager.remove(req.params.id);
  if (!ok) return res.status(404).json({ error: 'not found' });
  res.json({ ok: true });
});

app.post('/api/bots/:id/start', (req, res) => {
  try {
    res.json(botManager.start(req.params.id));
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

app.post('/api/bots/:id/stop', (req, res) => {
  try {
    res.json(botManager.stop(req.params.id));
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

app.use(express.static(path.join(__dirname, 'public')));

app.use((req, res, next) => {
  if (req.method !== 'GET') return next();
  if (req.path.startsWith('/api') || req.path.startsWith('/ws')) return next();
  res.sendFile(path.join(__dirname, 'public', 'index.html'));
});

const server = http.createServer(app);
const wss = new WebSocketServer({ server, path: '/ws' });

function broadcast(message) {
  const data = JSON.stringify(message);
  for (const client of wss.clients) {
    if (client.readyState === 1) {
      try { client.send(data); } catch {}
    }
  }
}

botManager.on('update', (bot) => broadcast({ type: 'update', bot }));
botManager.on('remove', (payload) => broadcast({ type: 'remove', ...payload }));
botManager.on('log', (payload) => broadcast({ type: 'log', ...payload }));

wss.on('connection', (ws) => {
  try {
    ws.send(JSON.stringify({ type: 'snapshot', bots: botManager.list() }));
  } catch {}
});

server.listen(PORT, HOST, () => {
  console.log(`MineNode listening on http://${HOST}:${PORT}`);
});

function shutdown(signal) {
  console.log(`Received ${signal}, shutting down...`);
  for (const bot of botManager.list()) {
    try { botManager.stop(bot.id); } catch {}
  }
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 2000).unref();
}
process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));
