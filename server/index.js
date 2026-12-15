import fs from 'fs';
import { spawnSync } from 'child_process';
import express from 'express';
import cors from 'cors';
import path from 'path';
import { fileURLToPath } from 'url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const app = express();
app.use(cors());
app.use(express.json());

const rooms = new Map();
const MAX_PARTICIPANTS = 500;
// Media is a full mesh in every browser, so only the first MAX_MEDIA_PEERS + 1 admitted people
// connect video to each other; the rest see the roster. Sent to clients in the join response.
const MAX_MEDIA_PEERS = 15;

function createRoom(code) {
  return {
    code,
    created: Date.now(),
    settings: {
      waitingRoomEnabled: false,
      holdSuspiciousJoins: false,
      locked: false,
      maxParticipants: MAX_PARTICIPANTS
    },
    hostCode: '',
    participants: new Map(),
    signals: new Map(),
    joinLog: [],
    chat: []
  };
}

function getOrCreateRoom(code) {
  if (!rooms.has(code)) rooms.set(code, createRoom(code));
  return rooms.get(code);
}

function scoreSpam(name, ip, room) {
  let score = 0;
  const reasons = [];
  if (/https?:\/\/|t\.me\/|bit\.ly/i.test(name)) { score += 40; reasons.push('URL in name'); }
  if (/^[a-z0-9]{12,}$/i.test(name) && name.length > 15) { score += 25; reasons.push('random-looking name'); }
  const recent = room.joinLog.filter(j => Date.now() - j.ts < 60000 && j.ip === ip).length;
  if (recent > 3) { score += 30; reasons.push('high join rate'); }
  room.joinLog.push({ ip, ts: Date.now(), name });
  if (room.joinLog.length > 100) room.joinLog.shift();
  return { score, reasons };
}

app.get('/api/signal/:code/:id', (req, res) => {
  const { code, id } = req.params;
  const room = getOrCreateRoom(code);
  if (!room.signals.has(id)) room.signals.set(id, []);
  const queue = room.signals.get(id);
  if (queue.length > 0) return res.json({ messages: queue.splice(0) });
  const timeout = setTimeout(() => res.json({ messages: [] }), 20000);
  const check = setInterval(() => {
    if (queue.length > 0) {
      clearTimeout(timeout);
      clearInterval(check);
      res.json({ messages: queue.splice(0) });
    }
  }, 500);
  req.on('close', () => { clearTimeout(timeout); clearInterval(check); });
});

app.post('/api/signal/:code', (req, res) => {
  const { code } = req.params;
  const { to, from, type, payload } = req.body;
  const room = getOrCreateRoom(code);
  if (to === '*') {
    for (const [id, q] of room.signals) {
      if (id !== from) q.push({ from, type, payload });
    }
  } else if (room.signals.has(to)) {
    room.signals.get(to).push({ from, type, payload });
  }
  res.json({ ok: true });
});

app.post('/api/join/:code', (req, res) => {
  const { code } = req.params;
  const { name, id, hostCode } = req.body || {};
  if (typeof id !== 'string' || !/^[a-zA-Z0-9_-]{1,64}$/.test(id)) {
    return res.status(400).json({ error: 'A valid participant id is required.' });
  }
  const ip = req.ip || 'unknown';
  const room = getOrCreateRoom(code);
  const activeCount = Array.from(room.participants.values()).filter(p => p.status !== 'left').length;
  if (activeCount >= (room.settings.maxParticipants || MAX_PARTICIPANTS)) {
    return res.status(403).json({ error: 'Room full', max: room.settings.maxParticipants || MAX_PARTICIPANTS });
  }
  const { score, reasons } = scoreSpam(name || 'Guest', ip, room);
  const hostAlive = Array.from(room.participants.values()).some(p => p.role === 'host' && p.status !== 'left');
  let role = 'guest';
  let notice = '';
  if (hostCode && !room.hostCode) {
    room.hostCode = hostCode;
    role = 'host';
  } else if (hostCode && room.hostCode === hostCode && !hostAlive) {
    role = 'host';
  } else if (hostCode) {
    notice = 'That host code does not match this room, so you joined as a guest.';
  }
  let status = 'in';
  if (room.settings.locked) status = 'waiting';
  else if (room.settings.waitingRoomEnabled && role !== 'host') status = 'waiting';
  else if (room.settings.holdSuspiciousJoins && score > 40 && role !== 'host') status = 'waiting';
  room.participants.set(id, { name: name || 'Guest', role, status, spamScore: score, reasons, pinned: false, audioMode: 'standard' });
  for (const [pid, q] of room.signals) {
    if (pid !== id) q.push({ from: 'server', type: 'participant-update', payload: { id, ...room.participants.get(id) } });
  }
  if (!room.signals.has(id)) room.signals.set(id, []);
  const existing = {};
  const order = [];
  for (const [pid, p] of room.participants) {
    // Skip people who left: with up to 500 participants this payload is sent on every join.
    if (pid !== id && p.status !== 'left') {
      existing[pid] = { id: pid, ...p };
      order.push(pid);
    }
  }
  room.signals.get(id).push({ from: 'server', type: 'full-state', payload: { participants: existing, order, settings: room.settings } });
  res.json({ ok: true, role, status, spamScore: score, reasons, settings: room.settings, participantCount: activeCount + 1, mediaPeerLimit: MAX_MEDIA_PEERS, notice });
});

app.post('/api/leave/:code', (req, res) => {
  const { code } = req.params;
  const { id } = req.body || {};
  const room = rooms.get(code);
  const person = room && room.participants.get(id);
  if (!person) return res.json({ ok: true });
  person.status = 'left';
  person.pinned = false;
  room.signals.delete(id);
  for (const [pid, q] of room.signals) {
    q.push({ from: 'server', type: 'participant-update', payload: { id, ...person } });
  }
  res.json({ ok: true });
});

app.post('/api/room/:code/settings', (req, res) => {
  const { code } = req.params;
  const room = getOrCreateRoom(code);
  const { actorId, ...changes } = req.body || {};
  const actor = room.participants.get(actorId);
  if (!actor || actor.status === 'left' || (actor.role !== 'host' && actor.role !== 'cohost')) {
    return res.status(403).json({ error: 'not authorized' });
  }
  for (const key of ['waitingRoomEnabled', 'holdSuspiciousJoins', 'locked']) {
    if (typeof changes[key] === 'boolean') room.settings[key] = changes[key];
  }
  if (Number.isInteger(changes.maxParticipants)) {
    room.settings.maxParticipants = Math.min(MAX_PARTICIPANTS, Math.max(1, changes.maxParticipants));
  }
  for (const [pid, q] of room.signals) {
    q.push({ from: 'server', type: 'settings', payload: room.settings });
  }
  res.json({ ok: true, settings: room.settings });
});

app.post('/api/room/:code/action', (req, res) => {
  const { code } = req.params;
  const { actorId, targetId, action } = req.body;
  const room = getOrCreateRoom(code);
  const actor = room.participants.get(actorId);
  if (!actor || (actor.role !== 'host' && actor.role !== 'cohost')) return res.status(403).json({ error: 'not authorized' });
  const target = room.participants.get(targetId);
  if (!target) return res.status(404).json({ error: 'not found' });
  if (action === 'admit') target.status = 'in';
  if (action === 'deny') target.status = 'left';
  if (action === 'send-to-waiting') {
    if (target.role === 'host') return res.status(403).json({ error: 'cannot send host' });
    target.status = 'waiting';
  }
  if (action === 'pin') {
    const pinnedCount = Array.from(room.participants.values()).filter(p => p.pinned && p.status === 'in').length;
    if (pinnedCount >= 9 && !target.pinned) return res.status(400).json({ error: 'Max 9 pins allowed' });
    target.pinned = true;
  }
  if (action === 'unpin') target.pinned = false;
  if (action === 'grant-cohost') target.role = 'cohost';
  if (action === 'revoke-cohost') target.role = 'guest';
  for (const [pid, q] of room.signals) {
    q.push({ from: 'server', type: 'participant-update', payload: { id: targetId, ...target } });
  }
  res.json({ ok: true });
});

app.get('/api/room/:code/state', (req, res) => {
  const room = getOrCreateRoom(req.params.code);
  const participants = Object.fromEntries(room.participants);
  res.json({ settings: room.settings, participants });
});

const distPath = path.join(__dirname, '..', 'dist');
const indexFile = path.join(distPath, 'index.html');

function missingClientPage() {
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <title>Unity</title>
  <style>
    body { margin: 0; min-height: 100vh; display: grid; place-items: center; background: #0f172a; color: #f1f5f9; font-family: system-ui, sans-serif; }
    main { max-width: 36rem; padding: 32px; }
    code { display: block; margin: 8px 0 16px; padding: 10px 12px; background: #1e293b; border-radius: 8px; }
    p { color: #94a3b8; }
  </style>
</head>
<body>
  <main>
    <h1>Unity client was not found</h1>
    <p>Build the client, then refresh this page:</p>
    <code>npm run build</code>
    <p>Or run the Vite dev server and open http://localhost:5173 :</p>
    <code>npm run client</code>
  </main>
</body>
</html>`;
}

if (!fs.existsSync(indexFile) && !process.env.ELECTRON_RUN_AS_NODE) {
  const built = spawnSync('npm', ['run', 'build'], {
    cwd: path.join(__dirname, '..'),
    stdio: 'inherit',
    shell: true,
  });
  if (built.status !== 0) {
    console.error('Client build failed. Run `npm run build` or `npm run client`.');
  }
}

app.use(express.static(distPath));
app.get('*', (req, res) => {
  if (req.path.startsWith('/api')) return res.status(404).json({ error: 'not found' });
  if (fs.existsSync(indexFile)) return res.sendFile(indexFile);
  res.status(503).type('html').send(missingClientPage());
});

const PORT = process.env.PORT || 3001;
app.listen(PORT, () => console.log(`Signaling server on :${PORT}`));
