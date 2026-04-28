const $bots = document.getElementById('bots');
const $empty = document.getElementById('empty');
const $count = document.getElementById('bot-count');
const $form = document.getElementById('add-form');
const $formError = document.getElementById('form-error');
const $wsStatus = document.getElementById('ws-status');

const state = new Map();

function fmtTime(ts) {
  const d = new Date(ts);
  return d.toLocaleTimeString(undefined, { hour12: false });
}

function fmtUptime(ts) {
  if (!ts) return '—';
  const s = Math.floor((Date.now() - ts) / 1000);
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const sec = s % 60;
  if (h > 0) return `${h}h ${m}m`;
  if (m > 0) return `${m}m ${sec}s`;
  return `${sec}s`;
}

function escapeHtml(s) {
  return String(s ?? '').replace(/[&<>"']/g, (c) => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
  }[c]));
}

function renderLogs(logs) {
  if (!logs?.length) return '<div class="empty-log">Sin actividad todavía.</div>';
  return logs
    .slice(-60)
    .map(
      (l) => `<div class="row"><span class="ts">${fmtTime(l.ts)}</span><span class="lvl ${l.level}">${l.level}</span><span class="msg">${escapeHtml(l.message)}</span></div>`,
    )
    .join('');
}

function botCard(bot) {
  const stateLabel = {
    connected: 'Conectado',
    connecting: 'Conectando',
    disconnected: 'Desconectado',
    sleeping: 'Servidor dormido',
    stopped: 'Detenido',
    error: 'Error',
  }[bot.state] || bot.state;

  const isRunning = bot.state === 'connected' || bot.state === 'connecting' || bot.state === 'sleeping';

  return `
    <div class="bot" data-id="${bot.id}">
      <div class="bot-head">
        <div>
          <h3>${escapeHtml(bot.name)}</h3>
          <div class="addr">${escapeHtml(bot.host)}:${bot.port}</div>
        </div>
        <div class="state ${bot.state}"><span class="dot"></span>${stateLabel}</div>
      </div>

      <div class="meta">
        <div>Usuario<br/><b>${escapeHtml(bot.username)}</b></div>
        <div>Tiempo activo<br/><b data-uptime="${bot.connectedAt || ''}">${fmtUptime(bot.connectedAt)}</b></div>
        <div>Anti-AFK<br/><b>${bot.antiAfk ? `cada ${bot.antiAfkInterval}s` : 'desactivado'}</b></div>
        <div>Reconexión<br/><b>${bot.autoReconnect ? 'automática' : 'manual'}</b></div>
        ${bot.lastError ? `<div style="grid-column:1/-1;color:var(--red)">Último error: ${escapeHtml(bot.lastError)}</div>` : ''}
      </div>

      <div class="bot-actions">
        ${isRunning
          ? `<button class="ghost" data-action="stop">Detener</button>`
          : `<button class="primary" data-action="start">Iniciar</button>`}
        <button class="ghost" data-action="toggle-afk">${bot.antiAfk ? 'Pausar AFK' : 'Activar AFK'}</button>
        <button class="ghost" data-action="toggle-reconnect">${bot.autoReconnect ? 'Sin reconexión' : 'Con reconexión'}</button>
        <button class="danger" data-action="remove">Eliminar</button>
      </div>

      <div class="logs" data-logs>${renderLogs(bot.logs)}</div>
    </div>
  `;
}

function rerender() {
  const bots = [...state.values()].sort((a, b) => a.name.localeCompare(b.name));
  $count.textContent = `${bots.length} bot${bots.length === 1 ? '' : 's'}`;
  $empty.style.display = bots.length === 0 ? '' : 'none';
  $bots.innerHTML = bots.map(botCard).join('');
}

function patchCard(bot) {
  const el = $bots.querySelector(`.bot[data-id="${bot.id}"]`);
  if (!el) {
    rerender();
    return;
  }
  el.outerHTML = botCard(bot);
}

function appendLog(id, entry) {
  const el = $bots.querySelector(`.bot[data-id="${id}"] [data-logs]`);
  if (!el) return;
  if (el.querySelector('.empty-log')) el.innerHTML = '';
  const row = document.createElement('div');
  row.className = 'row';
  row.innerHTML = `<span class="ts">${fmtTime(entry.ts)}</span><span class="lvl ${entry.level}">${entry.level}</span><span class="msg">${escapeHtml(entry.message)}</span>`;
  el.appendChild(row);
  el.scrollTop = el.scrollHeight;
}

$bots.addEventListener('click', async (e) => {
  const btn = e.target.closest('button[data-action]');
  if (!btn) return;
  const card = btn.closest('.bot');
  const id = card?.dataset.id;
  if (!id) return;
  const action = btn.dataset.action;
  btn.disabled = true;
  try {
    if (action === 'start') {
      await fetch(`/api/bots/${id}/start`, { method: 'POST' });
    } else if (action === 'stop') {
      await fetch(`/api/bots/${id}/stop`, { method: 'POST' });
    } else if (action === 'remove') {
      if (!confirm('¿Eliminar este bot?')) return;
      await fetch(`/api/bots/${id}`, { method: 'DELETE' });
    } else if (action === 'toggle-afk') {
      const cur = state.get(id);
      await fetch(`/api/bots/${id}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ antiAfk: !cur.antiAfk }),
      });
    } else if (action === 'toggle-reconnect') {
      const cur = state.get(id);
      await fetch(`/api/bots/${id}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ autoReconnect: !cur.autoReconnect }),
      });
    }
  } catch (err) {
    console.error(err);
  } finally {
    btn.disabled = false;
  }
});

$form.addEventListener('submit', async (e) => {
  e.preventDefault();
  $formError.textContent = '';
  const fd = new FormData($form);
  const payload = {
    name: fd.get('name'),
    host: fd.get('host'),
    port: Number(fd.get('port')),
    username: fd.get('username'),
    version: fd.get('version') || null,
    antiAfkInterval: Number(fd.get('antiAfkInterval')) || 30,
    autoReconnect: fd.get('autoReconnect') === 'on',
    antiAfk: fd.get('antiAfk') === 'on',
    offline: fd.get('offline') === 'on',
  };
  try {
    const res = await fetch('/api/bots', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    });
    const data = await res.json();
    if (!res.ok) {
      $formError.textContent = data.error || 'Error al agregar';
      return;
    }
    $form.reset();
    $form.querySelector('[name="port"]').value = 19132;
    $form.querySelector('[name="antiAfkInterval"]').value = 30;
    ['autoReconnect', 'antiAfk', 'offline'].forEach((n) => {
      const cb = $form.querySelector(`[name="${n}"]`);
      if (cb) cb.checked = true;
    });
  } catch (err) {
    $formError.textContent = err.message;
  }
});

async function loadInitial() {
  try {
    const res = await fetch('/api/bots');
    const list = await res.json();
    state.clear();
    list.forEach((b) => state.set(b.id, b));
    rerender();
  } catch (err) {
    console.error('Failed to load bots', err);
  }
}

let ws;
let reconnectTimer;

function setWsStatus(online) {
  $wsStatus.classList.toggle('online', online);
  $wsStatus.classList.toggle('offline', !online);
  $wsStatus.querySelector('.label').textContent = online ? 'en vivo' : 'desconectado';
}

function connectWs() {
  const proto = location.protocol === 'https:' ? 'wss' : 'ws';
  ws = new WebSocket(`${proto}://${location.host}/ws`);
  ws.onopen = () => setWsStatus(true);
  ws.onclose = () => {
    setWsStatus(false);
    clearTimeout(reconnectTimer);
    reconnectTimer = setTimeout(connectWs, 2000);
  };
  ws.onerror = () => { try { ws.close(); } catch {} };
  ws.onmessage = (evt) => {
    let msg;
    try { msg = JSON.parse(evt.data); } catch { return; }
    if (msg.type === 'snapshot') {
      state.clear();
      msg.bots.forEach((b) => state.set(b.id, b));
      rerender();
    } else if (msg.type === 'update') {
      state.set(msg.bot.id, msg.bot);
      patchCard(msg.bot);
    } else if (msg.type === 'remove') {
      state.delete(msg.id);
      rerender();
    } else if (msg.type === 'log') {
      const bot = state.get(msg.id);
      if (bot) {
        bot.logs = [...(bot.logs || []), msg.entry].slice(-100);
      }
      appendLog(msg.id, msg.entry);
    }
  };
}

setInterval(() => {
  document.querySelectorAll('[data-uptime]').forEach((el) => {
    const ts = Number(el.getAttribute('data-uptime'));
    if (ts) el.textContent = fmtUptime(ts);
  });
}, 1000);

loadInitial().then(connectWs);
