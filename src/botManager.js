import bedrock from 'bedrock-protocol';
import { EventEmitter } from 'events';
import { nanoid } from 'nanoid';
import fs from 'fs';
import path from 'path';
import dns from 'dns/promises';
import net from 'net';
import { createRequire } from 'module';
const require = createRequire(import.meta.url);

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

  async _connect(b) {
    if (b.state === 'connecting' || b.state === 'connected') return;
    b.state = 'connecting';
    b.attempts += 1;
    b.lastError = null;
    this._log(b.config.id, 'info', `Pinging ${b.config.host}:${b.config.port} (attempt ${b.attempts})`);
    this.emit('update', this._serialize(b));

    // 1) Resolve hostname → IP up front. raknet-node's Rust core panics
    //    with AddrParseError when given a hostname, both for ping and
    //    connect. We also keep the resolved IP for the actual connect.
    let resolvedHost = b.config.host;
    try {
      resolvedHost = await this._resolveHost(b.config.host);
      if (resolvedHost !== b.config.host) {
        this._log(b.config.id, 'info', `Resolved ${b.config.host} → ${resolvedHost}`);
      }
    } catch (err) {
      this._log(b.config.id, 'warn', `DNS lookup failed: ${err.message}`);
    }

    // 2a) Probe for RakNet security cookies (Aternos anti-bot signature).
    //     If the server requires cookies, no public RakNet client can
    //     complete the handshake — bail early with a clear message
    //     instead of hammering the server with timeouts.
    try {
      const probe = await this._probeRakNetSecurity(resolvedHost, b.config.port);
      if (probe.ok && probe.useSecurity) {
        const msg =
          'El servidor exige cookies de seguridad RakNet (protección anti-bot, ' +
          'típica de Aternos gratuito). Las librerías públicas de Minecraft Bedrock ' +
          'no pueden completar este handshake. Prueba con un servidor que no use ' +
          'esta protección (auto-hospedado, NetherGames, MineVille, hosts de pago, etc.).';
        this._log(b.config.id, 'error', msg);
        b.lastError = msg;
        b.state = 'error';
        this.emit('update', this._serialize(b));
        // Reconnect at a slow cadence — maybe the host disables the
        // protection at some point — but don't spam with fast retries.
        this._scheduleReconnect(b, 60_000);
        return;
      }
    } catch (_) {
      // Probe failure is non-fatal; fall through to the regular connect path.
    }

    // 2) Ping ourselves with a generous timeout to (a) confirm reachability,
    //    (b) auto-detect the protocol version, (c) detect the sleeping
    //    Aternos / free-host signature so we can warn the user clearly.
    //    bedrock-protocol's internal ping has a 1s hardcoded timeout which
    //    is too short for many free-tier servers.
    let detectedVersion = b.config.version || null;
    let advertisement = null;
    let pingOk = false;
    try {
      advertisement = await this._pingWithTimeout(resolvedHost, b.config.port, 8000);
      pingOk = true;
      const adVersion = advertisement?.version?.split('.').slice(0, 3).join('.');
      if (!detectedVersion && adVersion) {
        detectedVersion = bedrock.options?.Versions?.[adVersion] ? adVersion : null;
      }
      this._log(
        b.config.id,
        'info',
        `Server replied: "${advertisement.motd || '?'}" v${advertisement.version || '?'} (${advertisement.playersOnline || 0}/${advertisement.playersMax || 0})`,
      );
    } catch (err) {
      this._log(b.config.id, 'warn', `Ping failed (${err.message}); the server may be offline or unreachable.`);
    }
    b.lastPingOk = pingOk;

    if (b.state !== 'connecting') return; // stopped while we were pinging

    // Detect the "server is asleep" signature used by Aternos and similar
    // free hosts: the load balancer answers pings with motd="Offline" and
    // playersMax=1, but rejects every actual connection attempt until the
    // owner manually starts the server from the host's dashboard.
    const isSleeping =
      advertisement &&
      (String(advertisement.motd).toLowerCase() === 'offline' ||
        String(advertisement.levelName).toLowerCase() === 'aternos') &&
      Number(advertisement.playersMax) <= 1;

    if (isSleeping) {
      const msg =
        'El servidor parece estar apagado (Aternos/host gratuito). Inícialo desde el panel de tu host; MineNode intentará entrar cuando esté encendido.';
      b.lastError = msg;
      this._log(b.config.id, 'warn', msg);
      b.state = 'sleeping';
      this.emit('update', this._serialize(b));
      // Slow polling — keep checking every 30s if the server has woken up.
      if (b.reconnectTimer) clearTimeout(b.reconnectTimer);
      if (!b.config.autoReconnect) {
        b.state = 'stopped';
        this.emit('update', this._serialize(b));
        return;
      }
      b.reconnectTimer = setTimeout(() => {
        b.reconnectTimer = null;
        this._connect(b);
      }, 30000);
      return;
    }

    this._log(
      b.config.id,
      'info',
      `Connecting as ${b.config.username}${detectedVersion ? ` using v${detectedVersion}` : ''}`,
    );
    this.emit('update', this._serialize(b));

    const opts = {
      host: resolvedHost,
      port: b.config.port,
      username: b.config.username,
      offline: b.config.offline !== false,
      // Pure-JS RakNet implementation (no native build tools needed and
      // no Rust runtime panics on hostnames or mid-handshake timeouts).
      raknetBackend: 'jsp-raknet',
      // Critical: many hosts (Aternos, etc.) advertise an *internal* portV4 in
      // the ping response that is NOT externally reachable. Disabling
      // followPort keeps us connecting on the original public port the user
      // typed in the UI.
      followPort: false,
      // We did our own ping above with a longer timeout — skip the built-in
      // 1-second ping that fails on slower hosts.
      skipPing: true,
      conLog: (...args) => {
        const id = b.config.id;
        const msg = args
          .map((a) => (typeof a === 'string' ? a : JSON.stringify(a)))
          .join(' ');
        // Forward bedrock-protocol's internal log to our per-bot log
        // (helps diagnose handshake issues mid-flight).
        this._log(id, 'info', `[bedrock] ${msg.slice(0, 240)}`);
      },
      connectTimeout: 20000,
    };
    if (detectedVersion) opts.version = detectedVersion;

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
      const raw = err?.message || String(err);
      const friendly = this._explainConnectError(raw, b);
      b.lastError = friendly;
      this._log(b.config.id, 'error', `Error: ${friendly}`);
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

  async _resolveHost(host) {
    if (net.isIP(host)) return host;
    const records = await dns.lookup(host, { family: 4 });
    return records.address;
  }

  /**
   * Send a raw RakNet OPEN_CONNECTION_REQUEST_1 and inspect the REPLY_1.
   * Aternos and a few other free hosts enable RakNet security cookies
   * (the `useSecurity` byte in REPLY_1) as anti-bot protection. No public
   * RakNet client implementation (raknet-native, raknet-node, jsp-raknet)
   * echoes this cookie back in REQUEST_2, so the server silently drops
   * subsequent packets and we see only a generic "Connect timed out".
   * This probe lets us surface a clear Spanish warning instead.
   */
  async _probeRakNetSecurity(ip, port, timeoutMs = 4000) {
    return new Promise((resolve) => {
      const dgram = require('node:dgram');
      const sock = dgram.createSocket('udp4');
      const magic = Buffer.from(
        '00ffff00fefefefefdfdfdfd12345678',
        'hex',
      );
      let done = false;
      const finish = (result) => {
        if (done) return;
        done = true;
        try { sock.close(); } catch (_) {}
        resolve(result);
      };
      sock.on('error', () => finish({ ok: false }));
      sock.on('message', (msg) => {
        if (msg[0] !== 0x06 || msg.length < 27) return;
        const useSecurity = msg[25] === 1;
        finish({ ok: true, useSecurity });
      });
      const req1 = Buffer.concat([
        Buffer.from([0x05]),
        magic,
        Buffer.from([0x0b]),
        Buffer.alloc(1400, 0),
      ]);
      sock.send(req1, port, ip, (err) => {
        if (err) finish({ ok: false });
      });
      setTimeout(() => finish({ ok: false }), timeoutMs);
    });
  }

  /**
   * Turn a raw bedrock-protocol/raknet error into an actionable Spanish
   * message. The most common failure mode is "Connect timed out" after
   * the 20s connectTimeout, which has three very different root causes
   * depending on whether our preceding ping/probe succeeded.
   */
  _explainConnectError(raw, b) {
    const lower = String(raw).toLowerCase();
    const isTimeout =
      lower.includes('timed out') ||
      lower.includes('timeout') ||
      lower.includes('etimedout');

    if (isTimeout) {
      if (b.lastPingOk) {
        // Ping worked → host/port are correct and the server is online,
        // but the actual login handshake never completes. On Bedrock that
        // almost always means: (a) Xbox Live auth required (xbox-auth=true
        // on PocketMine, online-mode=true on vanilla), (b) the server
        // version is newer than what bedrock-protocol supports, or
        // (c) an anti-bot plugin silently drops offline-mode logins.
        return (
          'Tiempo de conexión agotado tras el ping. El servidor responde, ' +
          'pero rechaza el login. Causas habituales: ' +
          '1) xbox-auth=true / online-mode=true en server.properties ' +
          '(MineNode solo soporta modo offline); ' +
          '2) versión del servidor más nueva que la soportada por la librería ' +
          '(prueba a fijar una versión concreta en el formulario); ' +
          '3) un plugin anti-bot que descarta logins offline silenciosamente.'
        );
      }
      // Ping never replied either → no UDP traffic getting through.
      return (
        'Tiempo de conexión agotado y el ping tampoco respondió. ' +
        'Verifica que el host y el puerto sean los correctos (el puerto ' +
        'Bedrock suele ser 19132 o el que indica el panel de tu host, ' +
        'no el puerto del panel web). Confirma también que el servidor ' +
        'esté encendido y acepte tráfico UDP entrante.'
      );
    }

    return raw;
  }

  _pingWithTimeout(host, port, timeoutMs) {
    return Promise.race([
      bedrock.ping({ host, port }),
      new Promise((_, reject) =>
        setTimeout(() => reject(new Error('ping timeout')), timeoutMs),
      ),
    ]);
  }

  _scheduleReconnect(b, fixedDelayMs = null) {
    if (!b.config.autoReconnect) {
      this._log(b.config.id, 'info', 'Auto-reconnect disabled');
      b.state = 'stopped';
      this.emit('update', this._serialize(b));
      return;
    }
    if (b.reconnectTimer) clearTimeout(b.reconnectTimer);
    const delay =
      fixedDelayMs ??
      Math.min(60000, 3000 * Math.pow(1.5, Math.min(b.attempts, 8)));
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
