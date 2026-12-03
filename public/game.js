'use strict';

// ══════════════════════════════════════════
// State
// ══════════════════════════════════════════
const S = {
  username: null,
  me: null,
  roomCode: null,
  players: [],
  role: null,
  word: null,
  voted: false,
  phase: 'auth',
};

// ══════════════════════════════════════════
// Helpers
// ══════════════════════════════════════════
const COLORS = ['#c51111', '#132ed2', '#117f2d', '#ed54ba', '#ef7d0e', '#f5f558', '#6b2fbb', '#71491e', '#3f474e', '#1aa0a0', '#e67e22', '#1abc9c'];

function aColor(id) {
  let h = 0;
  for (const c of id) h = (h * 31 + c.charCodeAt(0)) & 0xffff;
  return COLORS[h % COLORS.length];
}
function initials(name) { return name.split(' ').map(w => w[0]).join('').toUpperCase().slice(0, 2); }

function showScreen(name) {
  document.querySelectorAll('.screen').forEach(s => s.classList.remove('active'));
  document.getElementById(`screen-${name}`).classList.add('active');
}

function setErr(id, msg) {
  const el = document.getElementById(id);
  if (!el) return;
  el.textContent = msg;
  el.classList.toggle('hidden', !msg);
}

function clearErr(id) { setErr(id, ''); }

// Admin bar
function updateAdmin() {
  const bar = document.getElementById('adminBar');
  if (!bar) return;
  if (S.me?.isHost) {
    bar.classList.remove('hidden');
    document.body.classList.add('has-admin');
    document.getElementById('adminRoomCode').textContent = S.roomCode || '';
  } else {
    bar.classList.add('hidden');
    document.body.classList.remove('has-admin');
  }
}

// ══════════════════════════════════════════
// Socket
// ══════════════════════════════════════════
const socket = io();

// ── On connect: try token auto-login ──────
socket.on('connect', () => {
  const token = localStorage.getItem('imposter_token');
  if (token) socket.emit('autoLogin', { token });
});

// ── AUTH ──────────────────────────────────
socket.on('authErr', msg => setErr('authError', msg));

socket.on('authFail', () => {
  localStorage.removeItem('imposter_token');
  // Stay on auth screen — do nothing else
});

socket.on('authOk', ({ username, token }) => {
  S.username = username;
  if (token) localStorage.setItem('imposter_token', token);
  clearErr('authError');
  document.getElementById('homeWelcome').textContent = `👋 Hey, ${username}!`;

  // Try to rejoin saved room
  const savedRoom = localStorage.getItem('imposter_room');
  const savedPhase = localStorage.getItem('imposter_phase');
  if (savedRoom) {
    const isGamePhase = savedPhase === 'playing' || savedPhase === 'voting' || savedPhase === 'results';
    socket.emit(isGamePhase ? 'rejoinGame' : 'rejoinRoom', { code: savedRoom });
  } else {
    showScreen('home');
    S.phase = 'home';
  }
});

// ── ROOM ──────────────────────────────────
socket.on('err', msg => {
  if (S.phase === 'home') setErr('homeError', msg);
  else if (S.phase === 'lobby') setErr('lobbyError', msg);
});

function enterLobby({ code, me, players }) {
  S.roomCode = code;
  S.me = me;
  S.players = players;
  S.phase = 'lobby';
  localStorage.setItem('imposter_room', code);
  updateAdmin();
  updatePtFab();
  renderLobby();
  showScreen('lobby');
}

socket.on('roomCreated', enterLobby);
socket.on('roomJoined', enterLobby);
socket.on('rejoinOk', enterLobby);

socket.on('rejoinFail', () => {
  ['imposter_room', 'imposter_phase', 'imposter_role', 'imposter_word'].forEach(k => localStorage.removeItem(k));
  showScreen('home');
  S.phase = 'home';
});

// Rejoin mid-game after refresh
socket.on('rejoinGameOk', ({ code, me, players, state, isImpostor, word }) => {
  S.roomCode = code;
  S.me = me;
  S.players = players;
  S.role = isImpostor ? 'impostor' : 'crewmate';
  S.word = word;
  S.voted = false;
  S.phase = state;
  localStorage.setItem('imposter_room', code);
  localStorage.setItem('imposter_phase', state);
  localStorage.setItem('imposter_role', S.role);
  localStorage.setItem('imposter_word', word || '');
  updateAdmin();
  updatePtFab();
  if (state === 'voting') {
    renderVotingScreen();
    showScreen('voting');
  } else {
    renderPlayingScreen();
    showScreen('playing');
  }
});

socket.on('leftRoom', () => {
  ['imposter_room', 'imposter_phase', 'imposter_role', 'imposter_word'].forEach(k => localStorage.removeItem(k));
  S.roomCode = null; S.me = null; S.players = []; S.phase = 'home';
  updateAdmin();
  updatePtFab();
  showScreen('home');
});

// ── KICKED ────────────────────────────────
socket.on('kicked', ({ by }) => {
  localStorage.removeItem('imposter_room');
  S.roomCode = null; S.me = null; S.players = []; S.phase = 'home';
  updateAdmin();
  showScreen('home');
  setErr('homeError', `You were removed from the room by ${by}.`);
});

socket.on('playerList', players => {
  S.players = players;
  const found = players.find(p => p.id === socket.id);
  if (found) { S.me.isHost = found.isHost; updateAdmin(); }
  if (S.phase === 'lobby') renderLobby();
});

// ── GAME ──────────────────────────────────
socket.on('roleAssigned', ({ isImpostor, word }) => {
  S.role = isImpostor ? 'impostor' : 'crewmate';
  S.word = word;
  S.voted = false;
  localStorage.setItem('imposter_phase', 'playing');
  localStorage.setItem('imposter_role', S.role);
  localStorage.setItem('imposter_word', word || '');
  renderRoleCard();
  stopPeek();
  showScreen('role');
  S.phase = 'role';
});

socket.on('gameStarted', ({ players }) => { S.players = players; });

socket.on('votingStarted', ({ players }) => {
  S.players = players; S.voted = false;
  renderVotingScreen();
  showScreen('voting');
  S.phase = 'voting';
});

socket.on('voteProgress', ({ voted, total }) => {
  const el = document.getElementById('voteProgressMsg');
  if (el) el.textContent = `${voted} / ${total} voted`;
});

socket.on('results', data => {
  S.players = data.players;
  updatePtFab();
  renderResults(data);
  showScreen('results');
  S.phase = 'results';
});

socket.on('roundSkipped', ({ players, code, by }) => {
  S.players = players; S.roomCode = code; S.phase = 'lobby';
  ['imposter_phase', 'imposter_role', 'imposter_word'].forEach(k => localStorage.removeItem(k));
  const found = players.find(p => p.id === socket.id);
  if (found) { S.me = found; }
  updateAdmin();
  updatePtFab();
  renderLobby();
  showScreen('lobby');
  setErr('lobbyError', `⏭ Round skipped by ${by}.`);
  setTimeout(() => clearErr('lobbyError'), 4000);
});

socket.on('backToLobby', ({ players, code }) => {
  S.players = players; S.roomCode = code; S.phase = 'lobby';
  ['imposter_phase', 'imposter_role', 'imposter_word'].forEach(k => localStorage.removeItem(k));
  const found = players.find(p => p.id === socket.id);
  if (found) { S.me.isHost = found.isHost; }
  updateAdmin();
  updatePtFab();
  renderLobby();
  showScreen('lobby');
});

// ══════════════════════════════════════════
// AUTH SCREEN
// ══════════════════════════════════════════
document.getElementById('goRegister').addEventListener('click', e => {
  e.preventDefault();
  document.getElementById('authLogin').classList.add('hidden');
  document.getElementById('authRegister').classList.remove('hidden');
  clearErr('authError');
});
document.getElementById('goLogin').addEventListener('click', e => {
  e.preventDefault();
  document.getElementById('authRegister').classList.add('hidden');
  document.getElementById('authLogin').classList.remove('hidden');
  clearErr('authError');
});

document.getElementById('loginBtn').addEventListener('click', () => {
  const u = document.getElementById('loginUser').value.trim();
  const p = document.getElementById('loginPass').value;
  if (!u) return setErr('authError', 'Enter your username.');
  if (!p) return setErr('authError', 'Enter your password.');
  socket.emit('login', { username: u, password: p });
});

document.getElementById('registerBtn').addEventListener('click', () => {
  const u = document.getElementById('regUser').value.trim();
  const p = document.getElementById('regPass').value;
  const p2 = document.getElementById('regPass2').value;
  if (!u) return setErr('authError', 'Choose a username.');
  if (p.length < 4) return setErr('authError', 'Password must be at least 4 characters.');
  if (p !== p2) return setErr('authError', 'Passwords do not match.');
  socket.emit('register', { username: u, password: p });
});

['loginUser', 'loginPass'].forEach(id =>
  document.getElementById(id).addEventListener('keydown', e => { if (e.key === 'Enter') document.getElementById('loginBtn').click(); })
);
['regUser', 'regPass', 'regPass2'].forEach(id =>
  document.getElementById(id).addEventListener('keydown', e => { if (e.key === 'Enter') document.getElementById('registerBtn').click(); })
);

// ══════════════════════════════════════════
// HOME SCREEN
// ══════════════════════════════════════════
document.getElementById('createRoomBtn').addEventListener('click', () => {
  clearErr('homeError');
  socket.emit('createRoom');
});

document.getElementById('joinRoomBtn').addEventListener('click', () => {
  const code = document.getElementById('roomCodeInput').value.trim().toUpperCase();
  if (code.length !== 4) return setErr('homeError', 'Enter a 4-character room code.');
  clearErr('homeError');
  socket.emit('joinRoom', { code });
});

document.getElementById('roomCodeInput').addEventListener('keydown', e => {
  if (e.key === 'Enter') document.getElementById('joinRoomBtn').click();
});
document.getElementById('roomCodeInput').addEventListener('input', function () {
  this.value = this.value.toUpperCase();
});

document.getElementById('homeLogoutBtn').addEventListener('click', () => {
  ['imposter_token', 'imposter_room', 'imposter_phase', 'imposter_role', 'imposter_word'].forEach(k => localStorage.removeItem(k));
  S.username = null; S.phase = 'auth';
  showScreen('auth');
  ['loginUser', 'loginPass', 'regUser', 'regPass', 'regPass2'].forEach(id => {
    document.getElementById(id).value = '';
  });
  clearErr('authError');
});

// ══════════════════════════════════════════
// LOBBY
// ══════════════════════════════════════════
function renderLobby() {
  // Room code
  const codeEl = document.getElementById('lobbyCode');
  if (codeEl) codeEl.textContent = S.roomCode || '----';

  // Playing screen room code
  const playEl = document.getElementById('playingRoomCode');
  if (playEl) playEl.textContent = `Room ${S.roomCode}`;

  // Player count
  const countEl = document.getElementById('playerCount');
  if (countEl) countEl.textContent = `${S.players.length} / 12`;

  // Player list
  const list = document.getElementById('playerListLobby');
  if (list) {
    list.innerHTML = '';
    S.players.forEach(p => {
      const row = document.createElement('div');
      row.className = 'player-row' + (p.id === socket.id ? ' is-you' : '') + (p.isHost ? ' is-host' : '');
      row.innerHTML = `
        <span class="pr-dot" style="background:${aColor(p.id)}"></span>
        <span class="pr-name">${p.name}</span>
        ${p.isHost ? '<span class="pr-badge host">HOST</span>' : ''}
        ${p.id === socket.id ? '<span class="pr-badge you">YOU</span>' : ''}
        ${S.me?.isHost && !p.isHost && p.id !== socket.id
          ? `<button class="kick-btn" data-id="${p.id}" title="Remove">✕</button>` : ''}
      `;
      list.appendChild(row);
    });
    list.querySelectorAll('.kick-btn').forEach(btn => {
      btn.addEventListener('click', () => {
        const name = S.players.find(p => p.id === btn.dataset.id)?.name;
        if (name && confirm(`Remove ${name} from the room?`)) {
          socket.emit('kickPlayer', { targetId: btn.dataset.id });
        }
      });
    });
  }

  // Host controls
  const isHost = S.me?.isHost;
  document.getElementById('lobbyHostControls').classList.toggle('hidden', !isHost);
  document.getElementById('lobbyWaitMsg').classList.toggle('hidden', isHost);

  if (isHost) {
    const startBtn = document.getElementById('startBtn');
    const hintEl = document.getElementById('lobbyHint');
    const enough = S.players.length >= 3;
    startBtn.classList.toggle('hidden', !enough);
    if (hintEl) hintEl.textContent = enough ? 'Everyone joined? Start the game!' : `Need ${3 - S.players.length} more player(s) to start.`;
  }

  // Scoreboard
  const hasScores = S.players.some(p => (p.score || 0) > 0);
  const sbEl = document.getElementById('scoreboard');
  if (sbEl) {
    sbEl.classList.toggle('hidden', !hasScores);
    if (hasScores) renderScoreboard('scoreboardList', S.players);
  }

  clearErr('lobbyError');
}

document.getElementById('startBtn').addEventListener('click', () => socket.emit('startGame'));
document.getElementById('leaveRoomBtn').addEventListener('click', () => socket.emit('leaveRoom'));

// Leave room from playing / voting / results screens
['leaveRoomPlaying', 'leaveRoomVoting', 'leaveRoomResults'].forEach(id => {
  const el = document.getElementById(id);
  if (el) el.addEventListener('click', () => {
    if (confirm('Leave the room? You will go back to the home screen.')) {
      socket.emit('leaveRoom');
    }
  });
});

// Copy code button
document.getElementById('copyCodeBtn').addEventListener('click', function () {
  if (!S.roomCode) return;
  navigator.clipboard.writeText(S.roomCode).then(() => {
    this.textContent = '✔ Copied!';
    this.classList.add('copied');
    setTimeout(() => { this.textContent = '📋 Copy'; this.classList.remove('copied'); }, 2000);
  }).catch(() => {
    this.textContent = S.roomCode;
    setTimeout(() => { this.textContent = '📋 Copy'; }, 2000);
  });
});

// Admin reset
document.getElementById('adminResetBtn').addEventListener('click', () => {
  if (!confirm('Reset and clear this room? Everyone goes back to the lobby.')) return;
  socket.emit('newGame');
});

// ══════════════════════════════════════════
// ROLE REVEAL
// ══════════════════════════════════════════
const peekBtn = document.getElementById('peekBtn');
const roleWrapper = document.querySelector('.role-wrapper');

function startPeek() { roleWrapper.classList.add('peeking'); peekBtn.classList.add('active'); peekBtn.textContent = '👁 Showing…'; }
function stopPeek() { roleWrapper.classList.remove('peeking'); peekBtn.classList.remove('active'); peekBtn.textContent = '👁 Hold to Reveal'; }

peekBtn.addEventListener('mousedown', e => { e.preventDefault(); startPeek(); });
document.addEventListener('mouseup', stopPeek);
peekBtn.addEventListener('touchstart', e => { e.preventDefault(); startPeek(); }, { passive: false });
peekBtn.addEventListener('touchend', e => { e.preventDefault(); stopPeek(); }, { passive: false });
peekBtn.addEventListener('touchcancel', stopPeek);

function renderRoleCard() {
  const card = document.getElementById('roleCard');
  const title = document.getElementById('roleTitle');
  const word = document.getElementById('roleWord');
  const hint = document.getElementById('roleHint');
  if (S.role === 'impostor') {
    card.className = 'role-card impostor';
    title.textContent = '☠ IMPOSTOR';
    word.textContent = '???';
    hint.textContent = 'You do NOT know the word. Listen carefully and blend in!';
  } else {
    card.className = 'role-card crewmate';
    title.textContent = '✔ CREWMATE';
    word.textContent = S.word;
    hint.textContent = 'Everyone knows this word — except the impostor. Find them!';
  }
  // Show meaning button for everyone (content differs for impostor)
  const rmb = document.getElementById('roleMeaningBtn');
  if (rmb) rmb.classList.remove('hidden');
}

document.getElementById('roleMeaningBtn').addEventListener('click', () => openMeaning());
document.getElementById('readyBtn').addEventListener('click', () => {
  renderPlayingScreen();
  showScreen('playing');
  S.phase = 'playing';
});

// ══════════════════════════════════════════
// PLAYING SCREEN
// ══════════════════════════════════════════
function renderPlayingScreen() {
  const badge = document.getElementById('myRoleBadge');
  if (S.role === 'impostor') {
    badge.className = 'impostor';
    badge.innerHTML = '☠ IMPOSTOR';
  } else {
    badge.className = 'crewmate';
    badge.innerHTML = '✔ CREWMATE';
  }

  const list = document.getElementById('playerListPlaying');
  if (list) {
    list.innerHTML = '';
    S.players.forEach(p => {
      const row = document.createElement('div');
      row.className = 'player-row' + (p.id === socket.id ? ' is-you' : '') + (p.isHost ? ' is-host' : '');
      row.innerHTML = `
        <span class="pr-dot" style="background:${aColor(p.id)}"></span>
        <span class="pr-name">${p.name}</span>
        ${p.isHost ? '<span class="pr-badge host">HOST</span>' : ''}
        ${p.id === socket.id ? '<span class="pr-badge you">YOU</span>' : ''}
      `;
      list.appendChild(row);
    });
  }

  const hvc = document.getElementById('hostVoteControl');
  const wfh = document.getElementById('waitingForHost');
  if (S.me?.isHost) { hvc.classList.remove('hidden'); wfh.classList.add('hidden'); }
  else { hvc.classList.add('hidden'); wfh.classList.remove('hidden'); }

  // Meaning button — show for everyone (impostor gets different message)
  const mb = document.getElementById('meaningBtn');
  if (mb) mb.classList.remove('hidden');
}

document.getElementById('startVotingBtn').addEventListener('click', () => socket.emit('startVoting'));

function doSkipRound() {
  if (confirm('Skip this round? No points will be awarded and everyone returns to the lobby.')) {
    socket.emit('skipRound');
  }
}
document.getElementById('skipRoundBtnPlay').addEventListener('click', doSkipRound);
document.getElementById('skipRoundBtnVote').addEventListener('click', doSkipRound);

// ── Meaning button ─────────────────────────
const meaningModal = document.getElementById('meaningModal');
const mmBody = document.getElementById('mmBody');
const mmWordEl = document.getElementById('mmWord');

document.getElementById('meaningBtn').addEventListener('click', () => openMeaning());
document.getElementById('mmClose').addEventListener('click', closeMeaning);
document.getElementById('mmBackdrop').addEventListener('click', closeMeaning);

// ══════════════════════════════════════════
// POINT TABLE
// ══════════════════════════════════════════
const ptModal = document.getElementById('pointTableModal');
const ptBody = document.getElementById('ptBody');
const ptFab = document.getElementById('pointTableBtn');

function updatePtFab() {
  // Show the FAB whenever the user is in a room
  ptFab.classList.toggle('hidden', !S.roomCode);
}

function openPointTable() {
  document.getElementById('ptRoomCode').textContent = S.roomCode || '';
  renderPointTable();
  ptModal.classList.remove('hidden');
}

function closePointTable() {
  ptModal.classList.add('hidden');
}

// Competition rank: players tied get the same rank; next rank skips (1,1,1,4,5…)
function competitionRank(sorted, index) {
  const myScore = sorted[index].score || 0;
  return sorted.filter(p => (p.score || 0) > myScore).length + 1;
}

function medalFor(rank) {
  return rank === 1 ? '🥇' : rank === 2 ? '🥈' : rank === 3 ? '🥉' : `${rank}.`;
}

function renderPointTable() {
  ptBody.innerHTML = '';

  if (!S.players.length) {
    ptBody.innerHTML = '<p class="hint">No players in room.</p>';
    return;
  }

  const sorted = [...S.players].sort((a, b) => (b.score || 0) - (a.score || 0));
  const topScore = sorted[0].score || 0;
  const totalRounds = topScore > 0 ? `Top score: ${topScore} pt${topScore !== 1 ? 's' : ''}` : 'No rounds played yet';

  sorted.forEach((p, i) => {
    const rank = competitionRank(sorted, i);
    const score = p.score || 0;

    const row = document.createElement('div');
    row.className = `pt-row${p.id === socket.id ? ' is-me' : ''} rank-${rank}`;
    row.innerHTML = `
      <span class="pt-medal">${medalFor(rank)}</span>
      <span class="pt-dot" style="background:${aColor(p.id)}"></span>
      <span class="pt-name">${p.name}${p.id === socket.id ? ' <span style="color:var(--muted);font-size:.78rem">(you)</span>' : ''}</span>
      <span class="pt-score ${score === 0 ? 'pt-zero' : ''}">${score} pt${score !== 1 ? 's' : ''}</span>
    `;
    ptBody.appendChild(row);
  });

  const badge = document.createElement('div');
  badge.className = 'pt-round-badge';
  badge.textContent = totalRounds;
  ptBody.appendChild(badge);
}

ptFab.addEventListener('click', openPointTable);
document.getElementById('ptClose').addEventListener('click', closePointTable);
document.getElementById('ptBackdrop').addEventListener('click', closePointTable);
document.addEventListener('keydown', e => { if (e.key === 'Escape') { closePointTable(); closeMeaning(); } });

function openMeaning() {
  if (S.role === 'impostor') {
    mmWordEl.textContent = '???';
    mmBody.innerHTML = `
      <div class="mm-no-result">
        <p style="font-size:2rem;text-align:center">🕵️</p>
        <p class="hint" style="margin-top:8px">You are the <b>Impostor</b>.<br>You don't know the word!<br><br>
        Listen carefully to others and try to blend in.</p>
      </div>`;
    meaningModal.classList.remove('hidden');
    return;
  }
  if (!S.word) return;
  mmWordEl.textContent = S.word;
  mmBody.innerHTML = '<p class="hint">Loading…</p>';
  meaningModal.classList.remove('hidden');
  fetchMeanings(S.word);
}

function closeMeaning() {
  meaningModal.classList.add('hidden');
}

async function fetchMeanings(word) {
  try {
    // Try the first word if multi-word (e.g. "Space Station" → "space")
    const query = word.split(' ')[0].toLowerCase();
    const res = await fetch(`https://api.dictionaryapi.dev/api/v2/entries/en/${encodeURIComponent(query)}`);

    if (!res.ok) {
      mmBody.innerHTML = `<div class="mm-no-result"><p class="hint">No dictionary entry found for <b>"${word}"</b>.</p></div>`;
      return;
    }

    const data = await res.json();
    let html = '';

    for (const entry of data.slice(0, 2)) {
      for (const meaning of entry.meanings.slice(0, 4)) {
        html += `<div class="mm-meaning-block">`;
        html += `<span class="mm-pos">${meaning.partOfSpeech}</span>`;
        const defs = meaning.definitions.slice(0, 3);
        for (const d of defs) {
          html += `<div class="mm-def">${d.definition}</div>`;
          if (d.example) html += `<div class="mm-example">"${d.example}"</div>`;
        }
        html += `</div>`;
      }
    }

    mmBody.innerHTML = html || `<div class="mm-no-result"><p class="hint">No definitions found.</p></div>`;
  } catch (err) {
    mmBody.innerHTML = `<div class="mm-no-result"><p class="hint">Could not load definitions. Check your connection.</p></div>`;
  }
}

// ══════════════════════════════════════════
// VOTING
// ══════════════════════════════════════════
function renderVotingScreen() {
  const grid = document.getElementById('voteGrid');
  grid.innerHTML = '';
  S.players.filter(p => p.id !== socket.id).forEach(p => {
    const card = document.createElement('div');
    card.className = 'vote-card';
    card.dataset.id = p.id;
    card.innerHTML = `
      <div class="vote-avatar" style="background:${aColor(p.id)}">${initials(p.name)}</div>
      <div class="vote-name">${p.name}</div>
    `;
    card.addEventListener('click', () => castVote(p.id));
    grid.appendChild(card);
  });
  document.getElementById('voteProgressMsg').textContent = '';
  document.getElementById('alreadyVotedMsg').classList.add('hidden');
  document.getElementById('skipVoteBtn').classList.remove('hidden');
  const hsvEl = document.getElementById('hostSkipVoting');
  if (hsvEl) hsvEl.classList.toggle('hidden', !S.me?.isHost);
}

function castVote(targetId) {
  if (S.voted) return;
  S.voted = true;
  document.querySelectorAll('.vote-card').forEach(c => {
    c.classList.add('disabled');
    if (c.dataset.id === targetId) c.classList.add('selected');
  });
  document.getElementById('alreadyVotedMsg').classList.remove('hidden');
  document.getElementById('skipVoteBtn').classList.add('hidden');
  socket.emit('castVote', { targetId });
}

document.getElementById('skipVoteBtn').addEventListener('click', () => {
  if (S.voted) return;
  S.voted = true;
  document.querySelectorAll('.vote-card').forEach(c => c.classList.add('disabled'));
  document.getElementById('alreadyVotedMsg').classList.remove('hidden');
  document.getElementById('skipVoteBtn').classList.add('hidden');
  socket.emit('castVote', { targetId: null });
});

// ══════════════════════════════════════════
// RESULTS
// ══════════════════════════════════════════
function renderResults({ ejectedId, ejectedName, impostorId, impostorName, impostorCaught, word, voteMap, earnedPoints, players }) {
  // Eject msg
  const ejectEl = document.getElementById('ejectionMsg');
  if (ejectedName) {
    ejectEl.innerHTML = ejectedId === impostorId
      ? `🚀 <b>${ejectedName}</b> was ejected.`
      : `🚀 <b>${ejectedName}</b> was ejected — but they were innocent!`;
  } else {
    ejectEl.textContent = '🤝 No one was ejected (tie or all skipped).';
  }

  // Outcome
  const oc = document.getElementById('outcomeMsg');
  oc.className = `outcome-msg ${impostorCaught ? 'win' : 'lose'}`;
  oc.textContent = impostorCaught
    ? '✅ Crewmates win! The impostor was caught.'
    : `❌ Impostor wins! It was ${impostorName}.`;

  // Word
  document.getElementById('revealWord').textContent = word;

  // Points this round
  const rp = document.getElementById('roundPoints');
  rp.innerHTML = '';
  if (earnedPoints?.length) {
    earnedPoints.forEach(ep => {
      const row = document.createElement('div');
      row.className = 'rp-row' + (ep.id === socket.id ? ' is-me' : '');
      row.innerHTML = `<span class="rp-dot" style="background:${aColor(ep.id)}"></span><span class="rp-name">${ep.name}</span><span class="rp-reason">${ep.reason}</span><span class="rp-pts">+1</span>`;
      rp.appendChild(row);
    });
  } else {
    rp.innerHTML = '<p class="hint">Nobody scored this round.</p>';
  }

  // Scoreboard
  renderScoreboard('resultScoreboard', players);

  // Vote breakdown
  const tally = {};
  for (const tid of Object.values(voteMap)) if (tid && tid !== 'skip') tally[tid] = (tally[tid] || 0) + 1;
  const skips = Object.values(voteMap).filter(v => !v || v === 'skip').length;

  const bd = document.getElementById('voteBreakdown');
  bd.innerHTML = '';
  players.forEach(p => {
    const row = document.createElement('div');
    row.className = 'vb-row' + (p.id === ejectedId ? ' ejected' : '') + (p.id === impostorId ? ' impostor' : '');
    row.innerHTML = `<span>${p.name}${p.id === impostorId ? ' ☠' : ''}</span><span style="color:var(--muted)">${tally[p.id] || 0} vote${(tally[p.id] || 0) !== 1 ? 's' : ''}</span>`;
    bd.appendChild(row);
  });
  if (skips) {
    const row = document.createElement('div');
    row.className = 'vb-row';
    row.innerHTML = `<span>Skipped</span><span style="color:var(--muted)">${skips}</span>`;
    bd.appendChild(row);
  }

  // Host button
  const isHost = players.find(p => p.id === socket.id)?.isHost;
  document.getElementById('newGameBtn').classList.toggle('hidden', !isHost);
  document.getElementById('waitNewGame').classList.toggle('hidden', isHost);
}

document.getElementById('newGameBtn').addEventListener('click', () => socket.emit('newGame'));

// ══════════════════════════════════════════
// SCOREBOARD helper
// ══════════════════════════════════════════
function renderScoreboard(containerId, players) {
  const el = document.getElementById(containerId);
  if (!el) return;
  const sorted = [...players].sort((a, b) => (b.score || 0) - (a.score || 0));
  el.innerHTML = '';
  sorted.forEach((p, i) => {
    const rank = competitionRank(sorted, i);
    const row = document.createElement('div');
    row.className = 'sb-row' + (p.id === socket.id ? ' is-me' : '');
    row.innerHTML = `<span class="sb-rank">${medalFor(rank)}</span><span class="sb-dot" style="background:${aColor(p.id)}"></span><span class="sb-name">${p.name}</span><span class="sb-score">${p.score || 0} pt${(p.score || 0) !== 1 ? 's' : ''}</span>`;
    el.appendChild(row);
  });
}
