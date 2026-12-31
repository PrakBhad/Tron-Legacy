const http = require('http');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { WebSocketServer, WebSocket } = require('ws');

const PORT = Number(process.env.PORT || 8080);
const MAX_PLAYERS = 8;
const DEFAULT_MATCH_SECONDS = 180;

const MATCH_LENGTHS = {
  '1': 60,
  '3': 180,
  '5': 300,
  '10': 600,
  endless: 0
};

const rooms = new Map();
const clients = new Map();

const server = http.createServer((req, res) => {
  const url = new URL(req.url, `http://${req.headers.host || 'localhost'}`);

  // Health check for Render
  if (url.pathname === '/health') {
    res.writeHead(200, {
      'content-type': 'application/json',
      'cache-control': 'no-store'
    });

    res.end(JSON.stringify({
      service: 'GRID//SURVIVOR multiplayer relay',
      status: 'online',
      rooms: rooms.size,
      clients: clients.size
    }));

    return;
  }

  // Serve the actual game
  if (url.pathname === '/' || url.pathname === '/index.html') {
    const filePath = path.join(__dirname, 'grid_survivor_online.html');

    fs.readFile(filePath, (err, data) => {
      if (err) {
        console.error('Could not load game HTML:', err);

        res.writeHead(500, {
          'content-type': 'text/plain'
        });

        res.end('Game HTML file not found. Check the filename in your repository.');
        return;
      }

      res.writeHead(200, {
        'content-type': 'text/html; charset=utf-8',
        'cache-control': 'no-cache'
      });

      res.end(data);
    });

    return;
  }

  res.writeHead(404, {
    'content-type': 'text/plain'
  });

  res.end('Not found');
});

const wss = new WebSocketServer({ server });
function heartbeat() {
  this.isAlive = true;
}

wss.on('connection', ws => {
  ws.isAlive = true;
  ws.on('pong', heartbeat);
});

const heartbeatInterval = setInterval(() => {
  for (const ws of wss.clients) {
    if (ws.isAlive === false) {
      console.log('[disconnect] Terminating inactive socket');
      ws.terminate();
      continue;
    }

    ws.isAlive = false;
    ws.ping();
  }
}, 10000);

wss.on('close', () => clearInterval(heartbeatInterval));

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
const durationLabel = seconds =>
  seconds === 0 ? 'ENDLESS' :
  `${seconds / 60} MINUTE${seconds === 60 ? '' : 'S'}`;

function scoreTable(room) {
  return [...room.players.values()]
    .map(p => ({
      id: p.id,
      name: p.name,
      score: p.score || 0,
      alive: p.alive !== false
    }))
    .sort((a, b) => b.score - a.score);
}

function finishMatch(room, reason) {
  if (room.ended) return;

  room.ended = true;
  const scores = scoreTable(room);

  broadcast(room, {
    type: 'ended',
    reason,
    scores,
    winnerId: scores[0]?.id || null,
    remaining: 0
  });

  console.log(`[match] ended ${room.code}: ${reason}`);
}
function spawn(index) {
  const slots = [
    [-48,-48,0,[0,0,-1]], [0,-48,1,[1,0,0]], [48,-48,2,[0,0,1]],
    [-48,0,0,[-1,0,0]], [48,0,1,[0,0,-1]], [-48,48,2,[1,0,0]],
    [0,48,0,[0,0,1]], [48,48,1,[-1,0,0]]
  ];
  const [x,z,layer,dir] = slots[index % slots.length];
  return { x, z, layer, dir, y: layer * 10 - .05 };
}
function detach(ws, removeClient = false) {
  const p = clients.get(ws);
  if (!p) return;
  const room = p.room ? rooms.get(p.room) : null;
  if (room) {
    room.players.delete(p.id);
    room.states.delete(p.id);
    if (!room.players.size) {
      rooms.delete(room.code);
      console.log(`[room] ${room.code} closed (empty)`);
    } else {
      if (room.hostId === p.id) {
        room.hostId = room.players.keys().next().value;
      }

      broadcast(room, {
        type: 'roster',
        players: roster(room),
        hostId: room.hostId
      });

      broadcast(room, { type: 'left', id: p.id });

      const alivePlayers = [...room.players.values()]
        .filter(p => p.alive !== false);

      if (room.started && !room.ended && alivePlayers.length <= 1) {
        finishMatch(room, 'not_enough_players');
      }
    }
  }
  p.room = null;
  if (removeClient) clients.delete(ws);
}

wss.on('connection', ws => {
  const id = crypto.randomBytes(8).toString('hex');
  const player = {
    id,
    ws,
    name: 'RIDER',
    room: null,
    spawn: null,
    lastBroadcast: 0,
    lastDerezzAt: 0,
    collisionCooldownUntil: 0,
    collisionLockUntil: 0,
    score: 0,
    alive: true
  };
  clients.set(ws, player);
  send(ws, { type: 'welcome', id });
  console.log(`[connect] ${id}; clients=${clients.size}`);

  ws.on('message', raw => {
    let message;
    try { message = JSON.parse(raw.toString()); }
    catch { return send(ws, { type: 'error', message: 'INVALID MESSAGE' }); }

    if (message.type === 'create') {
      detach(ws, false);
      const code = makeCode();
      const room = {
        code,
        hostId: id,
        players: new Map(),
        states: new Map(),
        started: false,
        ended: false,
        startedAt: null,
        lastScoredSecond: 0,
        matchDuration: DEFAULT_MATCH_SECONDS
      };
      rooms.set(code, room);
      player.room = code;
      player.name = String(message.name || 'RIDER').trim().slice(0, 16) || 'RIDER';
      player.spawn = spawn(0);
      player.score = 0;
      player.alive = true;
      room.players.set(id, player);
      console.log(`[room] created ${code} by ${player.name}; rooms=${rooms.size}`);
      return send(ws, {
        type: 'room',
        code,
        hostId: id,
        players: roster(room),
        duration: room.matchDuration,
        durationLabel: durationLabel(room.matchDuration)
      });
    }

    if (message.type === 'join') {
      const code = normalizeCode(message.code);
      const room = rooms.get(code);
      console.log(`[room] join attempt code=${code || '(empty)'} exists=${Boolean(room)} client=${id}`);
      if (!code || code.length !== 6) return send(ws, { type: 'error', message: 'ENTER THE 6-CHARACTER ROOM CODE' });
      if (!room) return send(ws, { type: 'error', message: `ROOM NOT FOUND (${code}) — CHECK THE HOST CODE AND SERVER` });
      if (room.started && !room.ended) {
        return send(ws, {
          type: 'error',
          message: 'MATCH ALREADY STARTED'
        });
      }
      if (room.players.size >= MAX_PLAYERS) return send(ws, { type: 'error', message: 'ROOM IS FULL' });
      if (player.room) detach(ws, false);
      player.room = code;
      player.name = String(message.name || 'RIDER').trim().slice(0, 16) || 'RIDER';
      player.spawn = spawn(room.players.size);
      room.players.set(id, player);
      console.log(`[room] ${player.name} joined ${code}; players=${room.players.size}`);
      send(ws, {
        type: 'room',
        code,
        hostId: room.hostId,
        players: roster(room),
        duration: room.matchDuration,
        durationLabel: durationLabel(room.matchDuration)
      });
      broadcast(room, {
        type: 'roster',
        players: roster(room),
        hostId: room.hostId,
        duration: room.matchDuration,
        durationLabel: durationLabel(room.matchDuration)
      });
      return;
    }

    const room = player.room ? rooms.get(player.room) : null;
    if (!room) return send(ws, { type: 'error', message: 'CREATE OR JOIN A ROOM FIRST' });
    if (message.type === 'settings') {
      if (room.started) {
        return send(ws, { type: 'error', message: 'MATCH ALREADY STARTED' });
      }

      if (room.hostId !== id) {
        return send(ws, { type: 'error', message: 'ONLY THE HOST CAN CHANGE SETTINGS' });
      }

      const durationKey = String(message.duration);

      if (!Object.prototype.hasOwnProperty.call(MATCH_LENGTHS, durationKey)) {
        return send(ws, { type: 'error', message: 'INVALID MATCH LENGTH' });
      }

      room.matchDuration = MATCH_LENGTHS[durationKey];

      broadcast(room, {
        type: 'settings',
        duration: room.matchDuration,
        durationLabel: durationLabel(room.matchDuration)
      });

      return;
    }
    if (message.type === 'start' || message.type === 'rematch') {
      if (room.hostId !== id) {
        return send(ws, { type: 'error', message: 'ONLY THE HOST CAN START' });
      }

      if (message.type === 'start' && (room.started || room.ended)) return;
      if (message.type === 'rematch' && !room.ended) return;

      if (room.players.size < 2) {
        return send(ws, { type: 'error', message: 'NEED AT LEAST 2 PLAYERS' });
      }

      const durationKey = message.duration != null
      ? String(message.duration)
      : (room.matchDuration === 0
          ? 'endless'
          : String(room.matchDuration / 60));

      if (!Object.prototype.hasOwnProperty.call(MATCH_LENGTHS, durationKey)) {
        return send(ws, { type: 'error', message: 'INVALID MATCH LENGTH' });
      }

      room.matchDuration = MATCH_LENGTHS[durationKey];
      room.started = true;
      room.ended = false;
      room.paused = false;
      room.pausedAt = null;
      room.states.clear();

      // Start the actual match clock after the 5-second countdown.
      room.startedAt = Date.now() + 5000;
      room.lastScoredSecond = 0;

      for (const p of room.players.values()) {
        p.score = 0;
        p.alive = true;
      }

      console.log(
        `[match] started ${room.code}; duration=${durationLabel(room.matchDuration)}`
      );

      broadcast(room, {
        type: 'started',
        players: roster(room),
        duration: room.matchDuration,
        endless: room.matchDuration === 0,
        durationLabel: durationLabel(room.matchDuration),
        countdown: 5
      });

      return;
    }
    // Pause the multiplayer match for everyone.
    if (message.type === 'pause') {
      if (!room.started || room.ended || room.paused) return;

      room.paused = true;
      room.pausedAt = Date.now();

      broadcast(room, {
        type: 'paused',
        name: player.name
      });

      console.log(`[match] paused ${room.code} by ${player.name}`);
      return;
    }

    // Resume the multiplayer match for everyone.
    if (message.type === 'resume') {
      if (!room.started || room.ended || !room.paused) return;

      // Exclude paused time from the match clock.
      if (room.pausedAt) {
        room.startedAt += Date.now() - room.pausedAt;
      }

      room.paused = false;
      room.pausedAt = null;

      broadcast(room, { type: 'resumed' });

      console.log(`[match] resumed ${room.code}`);
      return;
    }
    if (message.type === 'state' &&
    room.started &&
    !room.ended &&
    !room.paused) {
      // Keep the server's player status synchronized.
      player.alive = message.alive !== false &&
      Date.now() >= (player.collisionLockUntil || 0);
      
      room.states.set(id, {
        id,
        x: Number(message.x) || 0,
        y: Number(message.y) || 0,
        z: Number(message.z) || 0,
        yaw: Number(message.yaw) || 0,
        speed: Number(message.speed) || 0,
        immune: message.immune === true,
        alive: player.alive
      });

      // AUTHORITATIVE BIKE-TO-BIKE COLLISION DETECTION
      const current = room.states.get(id);
      
      if (
        current.alive &&
        !current.immune &&
        Date.now() >= (player.collisionCooldownUntil || 0)
      ) {        
        for (const otherState of room.states.values()) {
          if (otherState.id === id) continue;
          if (!otherState.alive || otherState.immune) continue;
      
          // Different arena floors cannot collide.
          if (Math.abs(current.y - otherState.y) > 3.2) continue;
      
          const dx = current.x - otherState.x;
          const dz = current.z - otherState.z;
      
          // Collision distance: 2.6 units.
          if (dx * dx + dz * dz >= 6.76) continue;
      
          const otherPlayer = room.players.get(otherState.id);
          if (!otherPlayer || !otherPlayer.alive) continue;

          const collisionNow = Date.now();

          if (collisionNow < (otherPlayer.collisionCooldownUntil || 0)) {
            continue;
          }
      
          const mySpeed = Math.abs(current.speed);
          const otherSpeed = Math.abs(otherState.speed);
          const difference = Math.abs(mySpeed - otherSpeed);
      
          function serverDerezz(victim, killer) {
            if (!victim.alive) return;
      
            victim.alive = false;
            victim.collisionLockUntil = Date.now() + 2500;
      
            const victimState = room.states.get(victim.id);
            if (victimState) victimState.alive = false;
      
            broadcast(room, {
              type: 'derezz',
              victimId: victim.id,
              victimName: victim.name,
              killerId: killer ? killer.id : null,
              killerName: killer ? killer.name : null,
              text: killer
                ? `${killer.name} derezzed ${victim.name}`
                : `${victim.name} was derezzed`
            });
          }
      
          // Prevent this collision from being processed repeatedly.
          player.collisionCooldownUntil = collisionNow + 3000;
          otherPlayer.collisionCooldownUntil = collisionNow + 3000;
          
          if (difference <= 1.25) {
            // Almost equal speeds: both riders are derezzed.
            serverDerezz(player, otherPlayer);
            serverDerezz(otherPlayer, player);
          } else if (mySpeed > otherSpeed) {
            serverDerezz(otherPlayer, player);
          } else {
            serverDerezz(player, otherPlayer);
          }
      
          break;
        }
      }

      const now = Date.now();

      if (now - player.lastBroadcast >= 40) {
        player.lastBroadcast = now;

        broadcast(room, {
          type: 'state',
          players: [...room.states.values()]
        });
      }

      return;
    }

    // Process player derezz notifications.
    if (message.type === 'derezz' && room.started && !room.ended) {
      const victimId = String(message.victimId || '');
      const killerId = message.killerId
        ? String(message.killerId)
        : null;

      // Only the victim can report their own death.
      if (victimId !== id) return;

      if (room.paused || !player.alive) return;

      const now = Date.now();

      if (now - player.lastDerezzAt < 500) return;

      player.lastDerezzAt = now;
      player.alive = false;

      const state = room.states.get(id);
      if (state) state.alive = false;

      const killer = killerId ? room.players.get(killerId) : null;

      if (killer && killer.id !== player.id) {
        broadcast(room, {
          type: 'derezz',
          killerId: killer.id,
          killerName: killer.name,
          victimId: player.id,
          victimName: player.name,
          text: `${killer.name} derezzed ${player.name}`
        });
      } else {
        broadcast(room, {
          type: 'derezz',
          killerId: null,
          killerName: null,
          victimId: player.id,
          victimName: player.name,
          text: `${player.name} was derezzed`
        });
      }

      return;
    }

  });

  ws.on('close', () => { detach(ws, true); console.log(`[disconnect] ${id}; clients=${clients.size}`); });
  ws.on('error', error => console.error(`[socket error] ${id}:`, error.message));
});

// ==========================================
// AUTHORITATIVE MULTIPLAYER TIMER AND SCORE
// ==========================================

setInterval(() => {
  for (const room of rooms.values()) {
    if (!room.started || room.ended || room.paused || !room.startedAt) {
      continue;
    }

    const now = Date.now();

    // Fractional elapsed time keeps all clients synchronized.
    const elapsed = Math.max(
      0,
      (now - room.startedAt) / 1000
    );

    // Award one point for each complete second alive.
    const completedSeconds = Math.floor(elapsed);

    if (completedSeconds > room.lastScoredSecond) {
      const pointsToAward = completedSeconds - room.lastScoredSecond;

      for (const p of room.players.values()) {
        if (p.alive !== false) {
          p.score = (p.score || 0) + pointsToAward;
        }
      }

      room.lastScoredSecond = completedSeconds;
    }

    // Endless matches count upwards.
    // Timed matches count downwards.
    const remaining = room.matchDuration === 0
      ? null
      : Math.max(0, room.matchDuration - elapsed);

    // Send the same clock and scores to every player.
    broadcast(room, {
      type: 'scores',
      scores: scoreTable(room),
      remaining,
      elapsed
    });

    // End timed matches on the server.
    if (room.matchDuration > 0 && remaining <= 0) {
      finishMatch(room, 'time_up');
    }
  }
}, 250);

server.listen(PORT, '0.0.0.0', () => console.log(`GRID//SURVIVOR relay listening on ${PORT}`));
