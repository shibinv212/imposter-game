'use strict';

const express = require('express');
const http = require('http');
const { Server } = require('socket.io');
const path = require('path');
const os = require('os');
const fs = require('fs');
const bcrypt = require('bcryptjs');
const crypto = require('crypto');

const app = express();
const server = http.createServer(app);

// On Render/production use WebSocket only (no sticky-session needed)
const io = new Server(server, {
  cors: { origin: '*' },
  transports: process.env.NODE_ENV === 'production' ? ['websocket'] : ['websocket', 'polling'],
});

app.use(express.static(path.join(__dirname, 'public')));

// Health check — shows DB status
app.get('/health', async (req, res) => {
  const info = { status: 'ok', db: process.env.DATABASE_URL ? 'postgres' : 'file', time: new Date() };
  if (process.env.DATABASE_URL) {
    try {
      const { Pool } = require('pg');
      const p = new Pool({ connectionString: process.env.DATABASE_URL.replace(/[&?]channel_binding=[^&]*/g, ''), ssl: { rejectUnauthorized: false } });
      await p.query('SELECT 1');
      await p.end();
      info.dbStatus = 'connected';
    } catch (e) { info.dbStatus = 'ERROR: ' + e.message; }
  }
  res.json(info);
});

// ─────────────────────────────────────────────
// User storage — PostgreSQL in production, JSON file in dev
// ─────────────────────────────────────────────
let userStore;

if (process.env.DATABASE_URL) {
  // ── Production: Supabase / Neon / any free PostgreSQL ──
  const { Pool } = require('pg');

  // Strip unsupported params (channel_binding) that some PG versions reject
  const cleanUrl = (process.env.DATABASE_URL || '')
    .replace(/[&?]channel_binding=[^&]*/g, '');

  const pool = new Pool({
    connectionString: cleanUrl || process.env.DATABASE_URL,
    ssl: { rejectUnauthorized: false },
  });

  pool.query(`
    CREATE TABLE IF NOT EXISTS users (
      key          TEXT PRIMARY KEY,
      display_name TEXT NOT NULL,
      hash         TEXT NOT NULL
    )
  `)
    .then(() => console.log('✓  PostgreSQL connected and table ready'))
    .catch(err => console.error('✗  DB init error:', err.message));

  userStore = {
    async find(key) {
      const { rows } = await pool.query('SELECT * FROM users WHERE key = $1', [key]);
      return rows[0] ? { displayName: rows[0].display_name, hash: rows[0].hash } : null;
    },
    async create(key, displayName, hash) {
      await pool.query(
        'INSERT INTO users (key, display_name, hash) VALUES ($1, $2, $3)',
        [key, displayName, hash]
      );
    },
  };
} else {
  // ── Development: JSON file ──
  const USERS_FILE = path.join(__dirname, 'users.json');
  let users = (() => {
    try { return JSON.parse(fs.readFileSync(USERS_FILE, 'utf8')); } catch { return {}; }
  })();

  userStore = {
    async find(key) { return users[key] || null; },
    async create(key, displayName, hash) {
      users[key] = { displayName, hash };
      fs.writeFileSync(USERS_FILE, JSON.stringify(users, null, 2));
    },
  };
  console.log('✓  Using local users.json (dev mode)');
}

// socketId → displayName
const authed = new Map();
// socketId → room code
const socketRoom = new Map();

// token → { username, expiresAt }  (persist across reconnects)
const tokens = new Map();
const TOKEN_TTL = 24 * 60 * 60 * 1000; // 24 hours

function issueToken(username) {
  const token = crypto.randomBytes(32).toString('hex');
  tokens.set(token, { username, expiresAt: Date.now() + TOKEN_TTL });
  return token;
}
// Prune expired tokens every hour
setInterval(() => {
  const now = Date.now();
  for (const [t, v] of tokens) if (v.expiresAt < now) tokens.delete(t);
}, 60 * 60 * 1000);

// ─────────────────────────────────────────────
// Word pool (Datamuse API)
// ─────────────────────────────────────────────
const FALLBACK_WORDS = [
  // Classic spots
  'Airport', 'Hospital', 'Beach', 'Restaurant', 'Bank', 'School',
  'Prison', 'Cinema', 'Zoo', 'Circus', 'Casino', 'Hotel', 'Library',
  'Supermarket', 'Stadium', 'Museum', 'University', 'Cathedral',
  'Spa', 'Tavern', 'Bakery', 'Pharmacy', 'Gym', 'Night Club',
  'Train Station', 'Police Station', 'Fire Station', 'Post Office',
  'Army Base', 'Navy Ship', 'Space Station', 'Submarine',
  // Buildings & venues
  'Church', 'Temple', 'Mosque', 'Synagogue', 'Palace', 'Castle',
  'Theater', 'Opera House', 'Concert Hall', 'Art Gallery', 'Courthouse',
  'Embassy', 'City Hall', 'Shopping Mall', 'Coffee Shop', 'Bookstore', 'Pet Shop', 'Toy Store', 'Jewelry Store',
  'Car Dealership', 'Hardware Store', 'Clothing Store', 'Shoe Store',
  'Electronics Store', 'Antique Shop', 'Pawn Shop',
  // Food & drink
  'Cafe', 'Diner', 'Pub', 'Bar', 'Food Court', 'Fast Food Joint',
  'Sushi Bar', 'Buffet Restaurant', 'Winery', 'Brewery', 'Distillery',
  'Candy Store', 'Food Truck Park',
  // Education & culture
  'Kindergarten', 'High School', 'College Campus', 'Science Lab',
  'Art Studio', 'Dance Studio', 'Music School',
  'Convention Centre', 'Community Centre',
  // Healthcare
  'Clinic', 'Dental Office', 'Eye Clinic', 'Veterinary Clinic',
  'Nursing Home', 'Rehabilitation Centre',
  // Outdoors & nature
  'Forest', 'Park', 'Mountain', 'Lake', 'Desert', 'Cave', 'Farm',
  'Volcano', 'Jungle', 'Harbor', 'Port', 'Ranch', 'Vineyard', 'Mine',
  'Waterfall', 'Canyon', 'Glacier', 'Swamp', 'Coral Reef', 'Savanna',
  'Hot Spring', 'Rice Field', 'Tulip Field',
  // Urban
  'City Square', 'Street Market', 'Flea Market', 'Bazaar',
  'Bus Terminal', 'Metro Station', 'Ferry Terminal',
  'Parking Garage', 'Gas Station', 'Car Wash', 'Junkyard',
  'Construction Site', 'Skyscraper', 'Rooftop', 'Alleyway',
  // Fun & entertainment
  'Amusement Park', 'Ski Resort', 'Haunted House', 'Ice Rink',
  'Swimming Pool', 'Bowling Alley', 'Golf Course', 'Race Track',
  'Boxing Ring', 'Aquarium', 'Planetarium', 'Lighthouse',
  'Pirate Ship', 'Cruise Ship', 'Secret Bunker', 'Escape Room',
  'Laser Tag Arena', 'Mini Golf', 'Go-Kart Track',
  'Arcade', 'Billiard Hall', 'Dance Club', 'Comedy Club',
  'Karaoke Bar', 'Trampoline Park',
  // Travel & transit
  'Cruise Terminal', 'Helipad', 'Cargo Ship', 'Oil Tanker',
  // Historic & landmark
  'Ancient Ruins', 'Pyramid', 'Medieval Dungeon',
  'Underground Bunker', 'Ghost Town', 'Abandoned Factory',
  'Haunted Mansion', 'Viking Ship', 'Samurai Dojo',
  // Science & industry
  'Laboratory', 'Research Lab', 'Nuclear Plant', 'Power Plant',
  'Oil Rig', 'Factory', 'Warehouse', 'Observatory',
  'Weather Station', 'Seed Vault', 'Recycling Plant',
  // Space & sci-fi
  'Mars Colony', 'Underwater Lab', 'Antarctic Base',
  'Arctic Outpost', 'Moon Base', 'Space Launch Pad',
  // Animals
  'Lion', 'Tiger', 'Elephant', 'Giraffe', 'Zebra', 'Penguin',
  'Dolphin', 'Shark', 'Eagle', 'Crocodile', 'Gorilla', 'Cheetah',
  'Polar Bear', 'Kangaroo', 'Koala', 'Panda', 'Chimpanzee', 'Hippo',
  'Rhino', 'Flamingo', 'Peacock', 'Parrot', 'Cobra', 'Leopard',
  'Wolf', 'Fox', 'Deer', 'Rabbit', 'Squirrel', 'Owl', 'Bat', 'Swan',
  'Whale', 'Octopus', 'Jellyfish', 'Seahorse', 'Stingray',
  'Scorpion', 'Python', 'Komodo Dragon', 'Snow Leopard',
  'Manta Ray', 'Hammerhead', 'Blue Whale',
];
let WORDS = [...FALLBACK_WORDS];
// No external API — the curated list is clean and sufficient.
console.log(`✓  Word pool ready: ${WORDS.length} words`);

// ─────────────────────────────────────────────
// Rooms
// ─────────────────────────────────────────────
const rooms = new Map(); // code → room

function makeRoom(code) {
  return { code, players: [], state: 'lobby', word: null, impostorId: null, votes: {}, round: 0 };
}

function generateCode() {
  const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  let code;
  do { code = Array.from({ length: 4 }, () => chars[Math.floor(Math.random() * chars.length)]).join(''); }
  while (rooms.has(code));
  return code;
}

function getRoom(socketId) {
  const code = socketRoom.get(socketId);
  return code ? rooms.get(code) : null;
}

function pub(room) {
  return room.players.map(p => ({ id: p.id, name: p.name, isHost: p.isHost, score: p.score || 0 }));
}

function bcast(room, ev, data) { io.to(room.code).emit(ev, data); }

// Pending deletion timers: code → timeout handle
const roomTimers = new Map();

function cancelRoomTimer(code) {
  if (roomTimers.has(code)) {
    clearTimeout(roomTimers.get(code));
    roomTimers.delete(code);
  }
}

function scheduleRoomDelete(code, delayMs) {
  cancelRoomTimer(code);
  const t = setTimeout(() => {
    rooms.delete(code);
    roomTimers.delete(code);
    console.log(`cleanup  room ${code} deleted (empty)`);
  }, delayMs);
  roomTimers.set(code, t);
}

function leaveRoom(socket, { isDisconnect = false } = {}) {
  const code = socketRoom.get(socket.id);
  if (!code) return;
  const room = rooms.get(code);
  if (!room) return;

  const idx = room.players.findIndex(p => p.id === socket.id);
  if (idx === -1) return;

  const leaving = room.players.splice(idx, 1)[0];
  socket.leave(code);
  socketRoom.delete(socket.id);

  if (room.players.length === 0) {
    // Keep room alive 2 min on disconnect so the user can refresh and rejoin;
    // delete quickly (5s) on explicit leave.
    scheduleRoomDelete(code, isDisconnect ? 120_000 : 5_000);
    return;
  }

  if (leaving.isHost) room.players[0].isHost = true;
  bcast(room, 'playerList', pub(room));
  console.log(`leave    ${leaving.name} from ${code}  (${room.players.length} left)`);
}

// ─────────────────────────────────────────────
// Vote tally + point award
// ─────────────────────────────────────────────
function revealResults(room) {
  const tally = {};
  for (const tid of Object.values(room.votes)) {
    if (tid && tid !== 'skip') tally[tid] = (tally[tid] || 0) + 1;
  }
  let max = 0, ejectedId = null;
  for (const [id, n] of Object.entries(tally)) {
    if (n > max) { max = n; ejectedId = id; }
    else if (n === max) ejectedId = null;
  }

  const caught = ejectedId === room.impostorId;
  const impostor = room.players.find(p => p.id === room.impostorId);
  const ejected = ejectedId ? room.players.find(p => p.id === ejectedId) : null;
  const earnedPts = [];

  room.players.forEach(p => {
    if (p.id === room.impostorId) {
      if (!caught) { p.score = (p.score || 0) + 1; earnedPts.push({ id: p.id, name: p.name, reason: 'Impostor survived! ☠' }); }
    } else {
      if (room.votes[p.id] === room.impostorId) { p.score = (p.score || 0) + 1; earnedPts.push({ id: p.id, name: p.name, reason: 'Correct vote! ✔' }); }
    }
  });

  room.state = 'results';
  bcast(room, 'results', {
    ejectedId, ejectedName: ejected?.name || null,
    impostorId: room.impostorId, impostorName: impostor?.name || '?',
    impostorCaught: caught, word: room.word,
    voteMap: room.votes, earnedPoints: earnedPts, players: pub(room),
  });
  console.log(`results  [${room.code}] ejected=${ejected?.name || 'nobody'}  caught=${caught}`);
}

// ─────────────────────────────────────────────
// Socket events
// ─────────────────────────────────────────────
io.on('connection', socket => {
  console.log(`connect  ${socket.id}`);

  // ── REGISTER ──────────────────────────────
  socket.on('register', async ({ username, password }) => {
    const display = (username || '').trim().slice(0, 20);
    const key = display.toLowerCase();
    if (display.length < 2) return socket.emit('authErr', 'Username must be at least 2 characters.');
    if (!/^[a-zA-Z0-9_ ]+$/.test(display)) return socket.emit('authErr', 'Letters, numbers, spaces and _ only.');
    if (!password || password.length < 4) return socket.emit('authErr', 'Password must be at least 4 characters.');

    try {
      if (await userStore.find(key)) return socket.emit('authErr', 'Username already taken.');
      const hash = await bcrypt.hash(password, 10);
      await userStore.create(key, display, hash);
      authed.set(socket.id, display);
      socket.emit('authOk', { username: display, token: issueToken(display) });
      console.log(`register ${display}`);
    } catch (e) {
      console.error('register error:', e.message);
      socket.emit('authErr', 'Server error. Try again.');
    }
  });

  // ── LOGIN ─────────────────────────────────
  socket.on('login', async ({ username, password }) => {
    const key = (username || '').trim().toLowerCase();
    try {
      const user = await userStore.find(key);
      if (!user) return socket.emit('authErr', 'Username not found.');
      const ok = await bcrypt.compare(password || '', user.hash);
      if (!ok) return socket.emit('authErr', 'Incorrect password.');
      authed.set(socket.id, user.displayName);
      socket.emit('authOk', { username: user.displayName, token: issueToken(user.displayName) });
      console.log(`login    ${user.displayName}`);
    } catch (e) {
      console.error('login error:', e.message);
      socket.emit('authErr', 'Server error. Try again.');
    }
  });

  // ── AUTO-LOGIN (token from localStorage) ──
  socket.on('autoLogin', ({ token }) => {
    if (!token) return socket.emit('authFail');
    const entry = tokens.get(token);
    if (!entry || entry.expiresAt < Date.now()) {
      tokens.delete(token);
      return socket.emit('authFail');
    }
    authed.set(socket.id, entry.username);
    entry.expiresAt = Date.now() + TOKEN_TTL; // refresh TTL
    socket.emit('authOk', { username: entry.username, token });
    console.log(`autologin ${entry.username}`);
  });

  // ── CREATE ROOM ───────────────────────────
  socket.on('createRoom', () => {
    const name = authed.get(socket.id);
    if (!name) return socket.emit('err', 'Please log in first.');
    leaveRoom(socket);

    const code = generateCode();
    const room = makeRoom(code);
    const player = { id: socket.id, name, isHost: true, score: 0 };
    room.players.push(player);
    rooms.set(code, room);
    socketRoom.set(socket.id, code);
    socket.join(code);

    socket.emit('roomCreated', { code, me: player, players: pub(room) });
    console.log(`create   room ${code} by ${name}`);
  });

  // ── JOIN ROOM ─────────────────────────────
  socket.on('joinRoom', ({ code }) => {
    const name = authed.get(socket.id);
    if (!name) return socket.emit('err', 'Please log in first.');
    const upper = (code || '').trim().toUpperCase();
    const room = rooms.get(upper);
    if (!room) return socket.emit('err', `Room "${upper}" not found.`);
    if (room.state !== 'lobby') return socket.emit('err', 'Game already in progress in that room.');
    if (room.players.length >= 12) return socket.emit('err', 'Room is full (max 12).');
    if (room.players.some(p => p.name.toLowerCase() === name.toLowerCase()))
      return socket.emit('err', `${name} is already in this room.`);
    // Cancel any pending deletion (someone is joining the room)
    cancelRoomTimer(upper);

    leaveRoom(socket, { isDisconnect: false });

    const player = { id: socket.id, name, isHost: false, score: 0 };
    room.players.push(player);
    socketRoom.set(socket.id, upper);
    socket.join(upper);

    socket.emit('roomJoined', { code: upper, me: player, players: pub(room) });
    socket.to(upper).emit('playerList', pub(room));
    console.log(`join     ${name} → room ${upper}  (${room.players.length} players)`);
  });

  // ── REJOIN ROOM (after refresh) ───────────
  socket.on('rejoinRoom', ({ code }) => {
    const name = authed.get(socket.id);
    if (!name) return socket.emit('rejoinFail');
    const upper = (code || '').trim().toUpperCase();
    const room = rooms.get(upper);
    if (!room || room.state !== 'lobby') return socket.emit('rejoinFail');
    if (room.players.length >= 12) return socket.emit('rejoinFail');
    if (room.players.some(p => p.name.toLowerCase() === name.toLowerCase()))
      return socket.emit('rejoinFail');

    // Cancel pending deletion — the user is back
    cancelRoomTimer(upper);

    leaveRoom(socket, { isDisconnect: false });

    // Become host if room is currently empty
    const isHost = room.players.length === 0;
    const player = { id: socket.id, name, isHost, score: 0 };
    room.players.push(player);
    socketRoom.set(socket.id, upper);
    socket.join(upper);

    socket.emit('rejoinOk', { code: upper, me: player, players: pub(room) });
    socket.to(upper).emit('playerList', pub(room));
    console.log(`rejoin   ${name} → room ${upper}  (${room.players.length} players)`);
  });

  // ── REJOIN GAME (refresh mid-game) ────────
  socket.on('rejoinGame', ({ code }) => {
    const name = authed.get(socket.id);
    if (!name) return socket.emit('rejoinFail');
    const upper = (code || '').trim().toUpperCase();
    const room = rooms.get(upper);
    if (!room) return socket.emit('rejoinFail');

    const roleData = room.playerRoles?.[name.toLowerCase()];
    if (!roleData) return socket.emit('rejoinFail'); // wasn't in this game

    cancelRoomTimer(upper);

    // Update player's socket ID (old ID disconnected)
    let player = room.players.find(p => p.name.toLowerCase() === name.toLowerCase());
    if (player) {
      socketRoom.delete(player.id);
      player.id = socket.id;
    } else {
      player = { id: socket.id, name, isHost: false, score: 0 };
      room.players.push(player);
    }
    socketRoom.set(socket.id, upper);
    socket.join(upper);

    socket.emit('rejoinGameOk', {
      code: upper,
      me: { id: socket.id, name: player.name, isHost: player.isHost, score: player.score || 0 },
      players: pub(room),
      state: room.state,
      isImpostor: roleData.isImpostor,
      word: roleData.word,
    });
    socket.to(upper).emit('playerList', pub(room));
    console.log(`rejoinG  ${name} → room ${upper} (state=${room.state})`);
  });

  // ── KICK PLAYER ───────────────────────────
  socket.on('kickPlayer', ({ targetId }) => {
    const room = getRoom(socket.id);
    if (!room || room.state !== 'lobby') return;
    const kicker = room.players.find(p => p.id === socket.id);
    if (!kicker?.isHost) return;
    if (targetId === socket.id) return; // can't kick yourself

    const target = room.players.find(p => p.id === targetId);
    if (!target) return;

    // Remove from room
    room.players = room.players.filter(p => p.id !== targetId);
    socketRoom.delete(targetId);
    const targetSocket = io.sockets.sockets.get(targetId);
    if (targetSocket) { targetSocket.leave(room.code); targetSocket.emit('kicked', { by: kicker.name }); }

    bcast(room, 'playerList', pub(room));
    console.log(`kick     ${target.name} from ${room.code} by ${kicker.name}`);
  });

  // ── LEAVE ROOM ────────────────────────────
  socket.on('leaveRoom', () => {
    leaveRoom(socket);
    socket.emit('leftRoom');
  });

  // ── START GAME ────────────────────────────
  socket.on('startGame', () => {
    const room = getRoom(socket.id);
    if (!room) return;
    const p = room.players.find(x => x.id === socket.id);
    if (!p?.isHost) return;
    if (room.players.length < 3) return socket.emit('err', 'Need at least 3 players.');

    room.state = 'playing';
    room.round++;
    room.word = WORDS[Math.floor(Math.random() * WORDS.length)];
    room.votes = {};
    room.impostorId = room.players[Math.floor(Math.random() * room.players.length)].id;

    // Store roles by username so players can rejoin after refresh
    room.playerRoles = {};
    room.players.forEach(pl => {
      room.playerRoles[pl.name.toLowerCase()] = {
        isImpostor: pl.id === room.impostorId,
        word: pl.id === room.impostorId ? null : room.word,
      };
    });

    room.players.forEach(pl => {
      io.to(pl.id).emit('roleAssigned', {
        isImpostor: pl.id === room.impostorId,
        word: pl.id === room.impostorId ? null : room.word,
        total: room.players.length,
      });
    });

    bcast(room, 'gameStarted', { players: pub(room), round: room.round });
    console.log(`start    [${room.code}] round ${room.round}  word="${room.word}"  impostor="${room.players.find(x => x.id === room.impostorId)?.name}"`);
  });

  // ── START VOTING ──────────────────────────
  socket.on('startVoting', () => {
    const room = getRoom(socket.id);
    if (!room) return;
    const p = room.players.find(x => x.id === socket.id);
    if (!p?.isHost || room.state !== 'playing') return;
    room.state = 'voting';
    room.votes = {};
    bcast(room, 'votingStarted', { players: pub(room) });
  });

  // ── CAST VOTE ─────────────────────────────
  socket.on('castVote', ({ targetId }) => {
    const room = getRoom(socket.id);
    if (!room || room.state !== 'voting') return;
    if (!room.players.find(x => x.id === socket.id)) return;

    room.votes[socket.id] = targetId ?? 'skip';
    const voted = Object.keys(room.votes).length;
    bcast(room, 'voteProgress', { voted, total: room.players.length });
    if (voted >= room.players.length) revealResults(room);
  });

  // ── SKIP ROUND ────────────────────────────
  socket.on('skipRound', () => {
    const room = getRoom(socket.id);
    if (!room) return;
    const p = room.players.find(x => x.id === socket.id);
    if (!p?.isHost) return;
    if (room.state === 'lobby') return;

    const carry = room.players.map(pl => ({ id: pl.id, name: pl.name, score: pl.score || 0, isHost: pl.isHost }));
    room.state = 'lobby'; room.word = null; room.impostorId = null;
    room.votes = {}; room.playerRoles = {};
    room.players = carry;

    bcast(room, 'roundSkipped', { players: pub(room), code: room.code, by: p.name });
    console.log(`skip     [${room.code}] round skipped by ${p.name}`);
  });

  // ── NEW GAME ──────────────────────────────
  socket.on('newGame', () => {
    const room = getRoom(socket.id);
    if (!room) return;
    const p = room.players.find(x => x.id === socket.id);
    if (!p?.isHost) return;
    // Carry scores, reset everything else
    const carry = room.players.map(pl => ({ id: pl.id, name: pl.name, score: pl.score || 0, isHost: pl.isHost }));
    room.state = 'lobby'; room.word = null; room.impostorId = null; room.votes = {}; room.round = 0;
    room.players = carry;
    bcast(room, 'backToLobby', { players: pub(room), code: room.code });
  });

  // ── DISCONNECT ────────────────────────────
  socket.on('disconnect', () => {
    authed.delete(socket.id);
    leaveRoom(socket, { isDisconnect: true });
  });
});

// ─────────────────────────────────────────────
// Start server
// ─────────────────────────────────────────────
const PORT = process.env.PORT || 3000;
server.listen(PORT, '0.0.0.0', () => {
  const ips = [];
  for (const iface of Object.values(os.networkInterfaces()))
    for (const info of iface)
      if (info.family === 'IPv4' && !info.internal) ips.push(info.address);
  console.log('\n🚀  Imposter Game is running!\n');
  ips.forEach(ip => console.log(`    http://${ip}:${PORT}`));
  if (!ips.length) console.log(`    http://localhost:${PORT}`);
  console.log('\n   Share the URL — players can Create or Join rooms.\n');
});
