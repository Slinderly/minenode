import bedrock from 'bedrock-protocol';
import { EventEmitter } from 'events';
import { nanoid } from 'nanoid';
import fs from 'fs';
import path from 'path';

const DATA_DIR = path.resolve('data');
const STORE_FILE = path.join(DATA_DIR, 'servers.json');

function ensureStore() {
  if (!fs.existsSync(DATA_DIR)) fs.mkdirSync(DATA_DIR, { recursive: true });
  if (!fs.existsSync(STORE_FILE)) fs.writeFileSync(STORE_FILE, '[]');
}

function loadStore() {
  ensureStore();
  try {
    return JSON.parse(fs.readFileSync(STORE_FILE, 'utf8'));
  } catch {
    return [];
  }
}

function saveStore(list) {
  ensureStore();
  fs.writeFileSync(STORE_FILE, JSON.stringify(list, null, 2));
}

const MAX_LOG_LINES = 100;

export class BotManager extends EventEmitter {
  constructor() {
    super();
    this.bots = new Map(); // id -> { config, state, client, logs, reconnectTimer, antiAfkTimer, attempts }
    this._loadFromDisk();
  }

  _loadFromDisk() {
    const stored = loadStore();
    for (const cfg of stored) {
      this._registerBot(cfg, false);
    }
  }

  _persist() {
    const list = [...this.bots.values()].map((b) => b.config);
    saveStore(list);
  }

  _registerBot(config, persist = true) {
    const bot = {
      config,
      state: 'disconnected',
      client: null,
      logs: [],
      reconnectTimer: null,
      antiAfkTimer: null,
      attempts: 0,
      lastError: null,
      connectedAt: null,
    };
    this.bots.set(config.id, bot);
    if (persist) this._persist();
    this._log(config.id, 'info', `Bot "${config.name}" registered for ${config.host}:${config.port}`);
    return bot;
  }

  list() {
    return [...this.bots.values()].map((b) => this._serialize(b));
  }

  get(id) {
    const b = this.bots.get(id);
    return b ? this._serialize(b) : null;
  }

  _serialize(b) {
    return {
      id: b.config.id,
      name: b.config.name,
      host: b.config.host,
      port: b.config.port,
      username: b.config.username,
      autoReconnect: b.config.autoReconnect !== false,
      antiAfk: b.config.antiAfk !== false,
      antiAfkInterval: b.config.antiAfkInterval || 30,
      offline: b.config.offline !== false,
      version: b.config.version || null,
      state: b.state,
      attempts: b.attempts,
      lastError: b.lastError,
      connectedAt: b.connectedAt,
      logs: b.logs.slice(-MAX_LOG_LINES),
    };
  }

  add(input) {
    const id = nanoid(10);
    const config = {
      id,
      name: (input.name || '').trim() || `Bot ${this.bots.size + 1}`,
      host: (input.host || '').trim(),
      port: Number(input.port) || 19132,
      username: (input.username || '').trim() || `MineNode_${id.slice(0, 4)}`,
      autoReconnect: input.autoReconnect !== false,
      antiAfk: input.antiAfk !== false,
      antiAfkInterval: Math.max(5, Number(input.antiAfkInterval) || 30),
      offline: input.offline !== false,
      version: input.version || null,
    };
    if (!config.host) throw new Error('host is required');
    if (!Number.isFinite(config.port) || config.port < 1 || config.port > 65535) {
      throw new Error('port must be between 1 and 65535');
    }
    const bot = this._registerBot(config);
    this.emit('update', this._serialize(bot));
    return this._serialize(bot);
  }

  update(id, input) {
    const b = this.bots.get(id);
    if (!b) throw new Error('bot not found');
    const wasRunning = b.state === 'connected' || b.state === 'connecting';
    if (wasRunning) this._stop(b, 'updated');
    Object.assign(b.config, {
      name: (input.name ?? b.config.name).trim() || b.config.name,
      host: (input.host ?? b.config.host).trim() || b.config.host,
      port: Number(input.port) || b.config.port,
      username: (input.username ?? b.config.username).trim() || b.config.username,
      autoReconnect: input.autoReconnect !== undefined ? !!input.autoReconnect : b.config.autoReconnect,
      antiAfk: input.antiAfk !== undefined ? !!input.antiAfk : b.config.antiAfk,
      antiAfkInterval: input.antiAfkInterval !== undefined ? Math.max(5, Number(input.antiAfkInterval) || 30) : b.config.antiAfkInterval,
      offline: input.offline !== undefined ? !!input.offline : b.config.offline,
      version: input.version !== undefined ? input.version || null : b.config.version,
    });
    this._persist();
    this._log(id, 'info', 'Configuration updated');
    if (wasRunning) this.start(id);
    this.emit('update', this._serialize(b));
    return this._serialize(b);
  }

  remove(id) {
    const b = this.bots.get(id);
    if (!b) return false;
    this._stop(b, 'removed');
    this.bots.delete(id);
    this._persist();
    this.emit('remove', { id });
    return true;
  }

  start(id) {
    const b = this.bots.get(id);
    if (!b) throw new Error('bot not found');
    if (b.state === 'connected' || b.state === 'connecting') {
      return this._serialize(b);
    }
    b.attempts = 0;
    this._connect(b);
    return this._serialize(b);
  }

  stop(id) {
    const b = this.bots.get(id);
    if (!b) throw new Error('bot not found');
    this._stop(b, 'stopped by user');
    return this._serialize(b);
  }

  _stop(b, reason) {
    if (b.reconnectTimer) {
      clearTimeout(b.reconnectTimer);
      b.reconnectTimer = null;
    }
    if (b.antiAfkTimer) {
      clearInterval(b.antiAfkTimer);
      b.antiAfkTimer = null;
    }
    if (b.client) {
      try {
        b.client.disconnect?.('disconnect.quitting');
      } catch {}
      try {
        b.client.close?.();
      } catch {}
      b.client = null;
    }
    b.state = 'stopped';
    b.connectedAt = null;
    this._log(b.config.id, 'info', `Disconnected (${reason})`);
    this.emit('update', this._serialize(b));
  }

  _connect(b) {
    if (b.state === 'connecting' || b.state === 'connected') return;
    b.state = 'connecting';
    b.attempts += 1;
    b.lastError = null;
    this._log(b.config.id, 'info', `Connecting to ${b.config.host}:${b.config.port} as ${b.config.username} (attempt ${b.attempts})`);
    this.emit('update', this._serialize(b));

    const opts = {
      host: b.config.host,
      port: b.config.port,
      username: b.config.username,
      offline: b.config.offline !== false,
      useNativeRaknet: false,
      conLog: () => {},
    };
    if (b.config.version) opts.version = b.config.version;

    let client;
    try {
      client = bedrock.createClient(opts);
    } catch (err) {
      b.lastError = err.message;
      b.state = 'error';
      this._log(b.config.id, 'error', `Connect threw: ${err.message}`);
      this.emit('update', this._serialize(b));
      this._scheduleReconnect(b);
      return;
    }

    b.client = client;

    client.on('join', () => {
      b.state = 'connected';
      b.connectedAt = Date.now();
      b.attempts = 0;
      this._log(b.config.id, 'success', 'Joined the server');
      this.emit('update', this._serialize(b));
      this._startAntiAfk(b);
    });

    client.on('spawn', () => {
      this._log(b.config.id, 'success', 'Spawned in world');
      this.emit('update', this._serialize(b));
    });

    client.on('text', (packet) => {
      const msg = packet?.message || packet?.source_name || '';
      if (msg) this._log(b.config.id, 'chat', `${packet.source_name || ''}: ${msg}`.trim());
    });

    client.on('kick', (reason) => {
      const r = typeof reason === 'string' ? reason : reason?.message || JSON.stringify(reason);
      this._log(b.config.id, 'warn', `Kicked: ${r}`);
    });

    client.on('disconnect', (reason) => {
      const r = typeof reason === 'string' ? reason : reason?.message || JSON.stringify(reason);
      this._log(b.config.id, 'warn', `Disconnected: ${r}`);
      b.lastError = r;
      this._handleDrop(b);
    });

    client.on('close', () => {
      this._log(b.config.id, 'warn', 'Connection closed');
      this._handleDrop(b);
    });

    client.on('error', (err) => {
      const msg = err?.message || String(err);
      b.lastError = msg;
      this._log(b.config.id, 'error', `Error: ${msg}`);
      this._handleDrop(b);
    });
  }

  _handleDrop(b) {
    if (b.antiAfkTimer) {
      clearInterval(b.antiAfkTimer);
      b.antiAfkTimer = null;
    }
    if (b.state === 'stopped') return;
    if (b.client) {
      try { b.client.removeAllListeners?.(); } catch {}
      b.client = null;
    }
    b.state = 'disconnected';
    b.connectedAt = null;
    this.emit('update', this._serialize(b));
    this._scheduleReconnect(b);
  }

  _scheduleReconnect(b) {
    if (!b.config.autoReconnect) {
      this._log(b.config.id, 'info', 'Auto-reconnect disabled');
      b.state = 'stopped';
      this.emit('update', this._serialize(b));
      return;
    }
    if (b.reconnectTimer) clearTimeout(b.reconnectTimer);
    const delay = Math.min(60000, 3000 * Math.pow(1.5, Math.min(b.attempts, 8)));
    this._log(b.config.id, 'info', `Reconnecting in ${Math.round(delay / 1000)}s`);
    b.reconnectTimer = setTimeout(() => {
      b.reconnectTimer = null;
      this._connect(b);
    }, delay);
  }

  _startAntiAfk(b) {
    if (b.antiAfkTimer) clearInterval(b.antiAfkTimer);
    if (!b.config.antiAfk) return;
    const intervalMs = Math.max(5, b.config.antiAfkInterval || 30) * 1000;
    let toggle = false;
    b.antiAfkTimer = setInterval(() => {
      if (!b.client || b.state !== 'connected') return;
      try {
        toggle = !toggle;
        b.client.queue('player_auth_input', {
          pitch: toggle ? 5 : -5,
          yaw: toggle ? 90 : -90,
          position: { x: 0, y: 0, z: 0 },
          move_vector: { x: 0, z: 0 },
          head_yaw: 0,
          input_data: {},
          input_mode: 'mouse',
          play_mode: 'normal',
          interaction_model: 'crosshair',
          tick: 0n,
          delta: { x: 0, y: 0, z: 0 },
          analog_move_vector: { x: 0, z: 0 },
        });
      } catch (err) {
        // Some servers/protocol versions reject player_auth_input from server-bound bots.
        // Fall back to a harmless chat ping.
        try {
          b.client.queue('text', {
            type: 'chat',
            needs_translation: false,
            source_name: b.config.username,
            xuid: '',
            platform_chat_id: '',
            filtered_message: '',
            message: '.',
          });
        } catch {}
      }
    }, intervalMs);
  }

  _log(id, level, message) {
    const b = this.bots.get(id);
    if (!b) return;
    const entry = { ts: Date.now(), level, message };
    b.logs.push(entry);
    if (b.logs.length > MAX_LOG_LINES) b.logs.splice(0, b.logs.length - MAX_LOG_LINES);
    this.emit('log', { id, entry });
  }
}

export const botManager = new BotManager();
