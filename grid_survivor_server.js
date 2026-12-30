const http = require('http');
const crypto = require('crypto');
const { WebSocketServer, WebSocket } = require('ws');

const PORT = Number(process.env.PORT || 8080);
const MAX_PLAYERS = 8;
const ALLOWED_DURATIONS = new Set([60, 180, 300, 600, 0]);
const COUNTDOWN_MS = 5000;
const SCORE_INTERVAL_MS = 1000;
const rooms = new Map();
const clients = new Map();

const server = http.createServer((req, res) => {
  const url = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
  if (url.pathname === '/health' || url.pathname === '/') {
    res.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'no-store' });
    res.end(JSON.stringify({
      service: 'GRID//SURVIVOR multiplayer relay',
      status: 'online',
      rooms: rooms.size,
      clients: clients.size
    }));
    return;
  }
  res.writeHead(404, { 'content-type': 'text/plain' });
  res.end('Not found');
});

const wss = new WebSocketServer({ server });
const normalizeCode = value => String(value || '').toUpperCase().replace(/[\s-]/g, '').replace(/[^A-Z0-9]/g, '').slice(0, 6);
const makeCode = () => {
  let value;
  do { value = crypto.randomBytes(4).toString('hex').slice(0, 6).toUpperCase(); }
  while (rooms.has(value));
  return value;
};
const send = (ws, message) => {
  if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(message));
};
const roster = room => [...room.players.values()].map(p => ({ id: p.id, name: p.name, spawn: p.spawn }));
const broadcast = (room, message) => {
  for (const p of room.players.values()) send(p.ws, message);
};
const durationValue = value => {
  if ((typeof value !== 'number' && typeof value !== 'string') || String(value).trim() === '') return null;
  const n = Number(value);
  return Number.isInteger(n) && ALLOWED_DURATIONS.has(n) ? n : null;
};
const scoreRows = room => [...room.players.values()].map(p => ({
  id: p.id,
  name: p.name,
  score: room.scores.get(p.id) || 0,
  alive: room.alive.get(p.id) !== false
})).sort((a, b) => b.score - a.score || a.name.localeCompare(b.name));

function spawn(index) {
  const slots = [
    [-48,-48,0,[0,0,-1]], [0,-48,1,[1,0,0]], [48,-48,2,[0,0,1]],
    [-48,0,0,[-1,0,0]], [48,0,1,[0,0,-1]], [-48,48,2,[1,0,0]],
    [0,48,0,[0,0,1]], [48,48,1,[-1,0,0]]
  ];
  const [x,z,layer,dir] = slots[index % slots.length];
  return { x, z, layer, dir, y: layer * 10 - .05 };
}

function clearMatchTimer(room) {
  if (room.timer) clearInterval(room.timer);
  room.timer = null;
}
function finishMatch(room, reason) {
  if (!room || !room.started || room.ended) return;
  room.ended = true;
  clearMatchTimer(room);
  const scores = scoreRows(room);
  const winner = scores[0] || null;
  broadcast(room, {
    type: 'ended',
    reason,
    duration: room.duration,
    remaining: room.duration === 0 ? null : 0,
    scores,
    winnerId: winner?.id || null,
    winnerName: winner?.name || null
  });
  console.log(`[match] ended ${room.code}; reason=${reason}; winner=${winner?.name || 'none'}`);
}
function scoreTick(room) {
  if (!room.started || room.ended) return;
  const now = Date.now();
  if (now < room.startsAt) {
    broadcast(room, {
      type: 'scores',
      scores: scoreRows(room),
      duration: room.duration,
      remaining: room.duration === 0 ? null : room.duration
    });
    return;
  }

  const completedSeconds = Math.floor((now - room.startsAt) / SCORE_INTERVAL_MS);
  while (room.lastScoredSecond < completedSeconds) {
    room.lastScoredSecond += 1;
    for (const id of room.players.keys()) {
      if (room.alive.get(id) !== false) room.scores.set(id, (room.scores.get(id) || 0) + 1);
    }
  }

  const remaining = room.duration === 0
    ? null
    : Math.max(0, Math.ceil((room.endsAt - now) / 1000));
  broadcast(room, { type: 'scores', scores: scoreRows(room), duration: room.duration, remaining });

  if (room.duration !== 0 && now >= room.endsAt) finishMatch(room, 'time');
}

function detach(ws, removeClient = false) {
  const p = clients.get(ws);
  if (!p) return;
  const room = p.room ? rooms.get(p.room) : null;
  if (room) {
    if (room.started && !room.ended) {
      // Include the departing player's final accumulated score before ending.
      const now = Date.now();
      if (now >= room.startsAt) {
        const completedSeconds = Math.floor((now - room.startsAt) / SCORE_INTERVAL_MS);
        while (room.lastScoredSecond < completedSeconds) {
          room.lastScoredSecond += 1;
          for (const id of room.players.keys()) {
            if (room.alive.get(id) !== false) room.scores.set(id, (room.scores.get(id) || 0) + 1);
          }
        }
      }
      finishMatch(room, 'player_left');
    }
    room.players.delete(p.id);
    room.states.delete(p.id);
    room.scores.delete(p.id);
    room.alive.delete(p.id);
    if (!room.players.size) {
      clearMatchTimer(room);
      rooms.delete(room.code);
      console.log(`[room] ${room.code} closed (empty)`);
    } else {
      if (room.hostId === p.id) room.hostId = room.players.keys().next().value;
      broadcast(room, {
        type: 'roster',
        players: roster(room),
        hostId: room.hostId,
        duration: room.duration
      });
      broadcast(room, { type: 'left', id: p.id });
    }
  }
  p.room = null;
  if (removeClient) clients.delete(ws);
}

wss.on('connection', ws => {
  const id = crypto.randomBytes(8).toString('hex');
  const player = { id, ws, name: 'RIDER', room: null, spawn: null, lastBroadcast: 0 };
  clients.set(ws, player);
  send(ws, { type: 'welcome', id });
  console.log(`[connect] ${id}; clients=${clients.size}`);

  ws.on('message', raw => {
    let message;
    try { message = JSON.parse(raw.toString()); }
    catch { return send(ws, { type: 'error', message: 'INVALID MESSAGE' }); }
    if (!message || typeof message !== 'object' || typeof message.type !== 'string') {
      return send(ws, { type: 'error', message: 'INVALID MESSAGE' });
    }

    if (message.type === 'create') {
      detach(ws, false);
      const code = makeCode();
      const room = {
        code,
        hostId: id,
        players: new Map(),
        states: new Map(),
        scores: new Map(),
        alive: new Map(),
        deadAt: new Map(),
        duration: 180,
        started: false,
        ended: false,
        startsAt: 0,
        endsAt: 0,
        lastScoredSecond: 0,
        timer: null
      };
      rooms.set(code, room);
      player.room = code;
      player.name = String(message.name || 'RIDER').trim().slice(0, 16) || 'RIDER';
      player.spawn = spawn(0);
      room.players.set(id, player);
      room.scores.set(id, 0);
      room.alive.set(id, true);
      room.deadAt.set(id, 0);
      console.log(`[room] created ${code} by ${player.name}; rooms=${rooms.size}`);
      return send(ws, {
        type: 'room',
        code,
        hostId: id,
        duration: room.duration,
        players: roster(room)
      });
    }

    if (message.type === 'join') {
      const code = normalizeCode(message.code);
      const room = rooms.get(code);
      console.log(`[room] join attempt code=${code || '(empty)'} exists=${Boolean(room)} client=${id}`);
      if (!code || code.length !== 6) return send(ws, { type: 'error', message: 'ENTER THE 6-CHARACTER ROOM CODE' });
      if (!room) return send(ws, { type: 'error', message: `ROOM NOT FOUND (${code}) — CHECK THE HOST CODE AND SERVER` });
      if (room.started) return send(ws, { type: 'error', message: 'MATCH ALREADY STARTED' });
      if (room.players.size >= MAX_PLAYERS) return send(ws, { type: 'error', message: 'ROOM IS FULL' });
      if (player.room) detach(ws, false);
      player.room = code;
      player.name = String(message.name || 'RIDER').trim().slice(0, 16) || 'RIDER';
      player.spawn = spawn(room.players.size);
      room.players.set(id, player);
      room.scores.set(id, 0);
      room.alive.set(id, true);
      room.deadAt.set(id, 0);
      console.log(`[room] ${player.name} joined ${code}; players=${room.players.size}`);
      send(ws, {
        type: 'room',
        code,
        hostId: room.hostId,
        duration: room.duration,
        players: roster(room)
      });
      broadcast(room, {
        type: 'roster',
        players: roster(room),
        hostId: room.hostId,
        duration: room.duration
      });
      return;
    }

    const room = player.room ? rooms.get(player.room) : null;
    if (!room) return send(ws, { type: 'error', message: 'CREATE OR JOIN A ROOM FIRST' });

    if (message.type === 'setDuration') {
      if (room.started) return send(ws, { type: 'error', message: 'MATCH ALREADY STARTED' });
      if (room.hostId !== id) return send(ws, { type: 'error', message: 'ONLY THE HOST CAN CHANGE MATCH LENGTH' });
      const duration = durationValue(message.duration);
      if (duration === null) return send(ws, { type: 'error', message: 'INVALID MATCH LENGTH' });
      room.duration = duration;
      broadcast(room, { type: 'duration', duration: room.duration, hostId: room.hostId });
      return;
    }

    if (message.type === 'start') {
      if (room.hostId !== id) return send(ws, { type: 'error', message: 'ONLY THE HOST CAN START' });
      if (room.started) return;
      if (room.players.size < 2) return send(ws, { type: 'error', message: 'NEED AT LEAST 2 PLAYERS' });
      const requestedDuration = durationValue(message.duration);
      if (requestedDuration === null) return send(ws, { type: 'error', message: 'INVALID MATCH LENGTH' });
      room.duration = requestedDuration;
      room.started = true;
      room.ended = false;
      room.startsAt = Date.now() + COUNTDOWN_MS;
      room.endsAt = room.duration === 0 ? Infinity : room.startsAt + room.duration * 1000;
      room.lastScoredSecond = 0;
      for (const p of room.players.values()) {
        room.scores.set(p.id, 0);
        room.alive.set(p.id, true);
      }
      const payload = {
        type: 'started',
        players: roster(room),
        duration: room.duration,
        countdown: COUNTDOWN_MS / 1000
      };
      broadcast(room, payload);
      room.timer = setInterval(() => scoreTick(room), 250);
      console.log(`[match] started ${room.code} with ${room.players.size} players; duration=${room.duration || 'endless'}`);
      return;
    }

    if (message.type === 'state' && room.started && !room.ended) {
      const now = Date.now();
      // A client cannot declare itself dead/alive through position snapshots.
      // Death is committed by a validated derezz event; respawn is accepted
      // only after the client's 2.5-second reboot window has elapsed.
      if (message.alive === true && room.alive.get(id) === false && now - (room.deadAt.get(id) || now) >= 2400) {
        room.alive.set(id, true);
      }
      const state = {
        id,
        x: Number.isFinite(Number(message.x)) ? Number(message.x) : 0,
        y: Number.isFinite(Number(message.y)) ? Number(message.y) : 0,
        z: Number.isFinite(Number(message.z)) ? Number(message.z) : 0,
        yaw: Number.isFinite(Number(message.yaw)) ? Number(message.yaw) : 0,
        alive: room.alive.get(id) !== false
      };
      room.states.set(id, state);
      if (now - player.lastBroadcast >= 40) {
        player.lastBroadcast = now;
        broadcast(room, { type: 'state', players: [...room.states.values()] });
      }
      return;
    }

    if (message.type === 'derezz' && room.started && !room.ended) {
      const victimId = String(message.victimId || '');
      if (!room.players.has(victimId)) return send(ws, { type: 'error', message: 'INVALID DEREZZ TARGET' });
      if (victimId === id) {
        if (room.alive.get(id) === false) return;
        room.alive.set(id, false);
        room.deadAt.set(id, Date.now());
        broadcast(room, {
          type: 'derezz',
          killerId: null,
          killerName: null,
          victimId: id,
          victimName: player.name,
          self: true
        });
        return;
      }
      if (room.alive.get(id) === false || room.alive.get(victimId) === false) return;
      const victim = room.players.get(victimId);
      room.alive.set(victimId, false);
      room.deadAt.set(victimId, Date.now());
      broadcast(room, {
        type: 'derezz',
        killerId: id,
        killerName: player.name,
        victimId,
        victimName: victim.name,
        self: false
      });
      return;
    }
  });

  ws.on('close', () => { detach(ws, true); console.log(`[disconnect] ${id}; clients=${clients.size}`); });
  ws.on('error', error => console.error(`[socket error] ${id}:`, error.message));
});

server.listen(PORT, '0.0.0.0', () => console.log(`GRID//SURVIVOR relay listening on ${PORT}`));
