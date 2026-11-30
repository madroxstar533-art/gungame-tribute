'use strict';

const http = require('node:http');
const crypto = require('node:crypto');
const fs = require('node:fs/promises');
const path = require('node:path');
const { WebSocketServer, WebSocket } = require('ws');
const { OAuth2Client } = require('google-auth-library');
const GOOGLE_CLIENT_ID = process.env.GOOGLE_CLIENT_ID || '955695119419-eas505kemms3m7fmop996fv5olfhbl7c.apps.googleusercontent.com';
const googleClient = new OAuth2Client(GOOGLE_CLIENT_ID);

const host = process.env.HOST || '0.0.0.0';
const port = Number(process.env.PORT || 3000);
const maxRoomClients = 100;
const messageWindowMs = 10_000;
const maxMessagesPerWindow = 6;
const maxGameStatesPerSecond = 30;
const maxCombatEventsPerTenSeconds = 80;
const isLoopbackHost = ['127.0.0.1', 'localhost', '::1'].includes(host);
const configuredOrigins = (process.env.ALLOWED_ORIGINS || '').trim();
const defaultLocalOrigins = 'http://127.0.0.1:4177,http://localhost:4177,null';
const allowedOrigins = new Set(
  (configuredOrigins || (isLoopbackHost ? defaultLocalOrigins : ''))
    .split(',')
    .map((origin) => origin.trim())
    .filter(Boolean)
);

function originAllowed(request) {
  const origin = request.headers.origin;
  // Same-origin GET fetches may omit Origin entirely; cross-origin browser
  // requests include it and are still checked against the allowlist below.
  if (typeof origin !== 'string') return true;
  if (allowedOrigins.has(origin)) return true;
  try {
    return new URL(origin).host === request.headers.host;
  } catch {
    return false;
  }
}

if (!Number.isInteger(port) || port < 0 || port > 65535) {
  throw new Error('PORT must be a whole number between 0 and 65535.');
}

const server = http.createServer((request, response) => {
  handleHttp(request, response).catch((error) => {
    if (error instanceof ApiError) {
      sendJson(response, error.status, { error: error.message });
      return;
    }

    console.error('HTTP request failed:', error);
    if (!response.headersSent) sendJson(response, 500, { error: 'Internal server error.' });
    else response.destroy();
  });
});

const sockets = new WebSocketServer({
  noServer: true,
  maxPayload: 2048,
  perMessageDeflate: false
});
const gameRooms = new Map();
const mediaRooms = new Map();
const rankedQueue = [];

function send(socket, value) {
  if (socket.readyState === WebSocket.OPEN) {
    socket.send(JSON.stringify(value));
  }
}

function broadcast(room, value, except) {
  const encoded = JSON.stringify(value);
  for (const client of sockets.clients) {
    if (client !== except && client.joined && client.room === room && client.readyState === WebSocket.OPEN) {
      client.send(encoded);
    }
  }
}

function getGameRoom(room) {
  let state = gameRooms.get(room);
  if (!state) {
    state = { match: null, hostId: null, nextTeam: 0, tiles: new Map(), customMap: null };
    gameRooms.set(room, state);
  }
  return state;
}

function broadcastGame(room, value, except) {
  for (const client of sockets.clients) {
    if (client !== except && client.joined && client.gameJoined && client.room === room && client.readyState === WebSocket.OPEN) {
      send(client, value);
    }
  }
}

function finiteNumber(value, min, max, fallback = 0) {
  return Number.isFinite(value) && value >= min && value <= max ? value : fallback;
}

function cleanPlayerState(value, socket) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const look = value.look && typeof value.look === 'object' ? value.look : {};
  const color = (name, fallback) => typeof look[name] === 'string' && /^#[\da-f]{6}$/i.test(look[name]) ? look[name] : fallback;
  const hair = ['none', 'short', 'spiky', 'mohawk', 'long', 'curly'].includes(look.hair) ? look.hair : 'none';
  return {
    id: socket.playerId,
    name: socket.name,
    x: finiteNumber(value.x, -10_000_000, 10_000_000),
    y: finiteNumber(value.y, -100_000, 100_000),
    vx: finiteNumber(value.vx, -2000, 2000),
    vy: finiteNumber(value.vy, -2000, 2000),
    ax: finiteNumber(value.ax, -10_000_000, 10_000_000),
    ay: finiteNumber(value.ay, -100_000, 100_000),
    f: value.f === -1 ? -1 : 1,
    wp: Number.isInteger(value.wp) && value.wp >= 0 && value.wp <= 20 ? value.wp : 0,
    team: socket.team || 0,
    dead: Boolean(socket.dead),
    look: {
      shirt: color('shirt', '#3f7a46'),
      trim: color('trim', '#2c5632'),
      pants: color('pants', '#2b2b2b'),
      skin: color('skin', '#d9a67a'),
      helmet: color('helmet', '#2c5632'),
      hair,
      hairColor: color('hairColor', '#30231c'),
      outfit: ['field', 'armor', 'hoodie', 'hazmat', 'tactical', 'sport'].includes(look.outfit) ? look.outfit : 'field'
    }
  };
}

function leaveGame(socket) {
  if (!socket.gameJoined) return;
  const { room, playerId } = socket;
  const state = gameRooms.get(room);
  if (state && state.match && state.match.ranked && !state.match.rankedFinished) {
    const opponent = [...sockets.clients].find((client) => client !== socket && client.joined && client.gameJoined && client.room === room);
    state.match.rankedFinished = true;
    const participants = opponent ? [socket, opponent] : [socket];
    for (const participant of participants) {
      const account = store.accounts.find((entry) => entry.id === participant.accountId);
      if (!account || (state.rankedCounted && state.rankedCounted.has(account.id))) continue;
      const current = rankedProfile(account);
      const forfeited = participant === socket;
      account.ranked = {
        rating: Math.max(0, Math.min(100000, current.rating + (opponent ? (forfeited ? -25 : 50) : 0))),
        matches: current.matches + 1,
        wins: current.wins + (opponent && !forfeited ? 1 : 0),
        losses: current.losses + (opponent && forfeited ? 1 : 0),
        kills: current.kills,
        deaths: current.deaths
      };
      if (state.rankedCounted) state.rankedCounted.add(account.id);
      send(participant, { type: 'ranked-update', ranked: rankedProfile(account) });
    }
    if (opponent) {
      const winner = store.accounts.find((entry) => entry.id === opponent.accountId);
      broadcastGame(room, {
        type: 'ranked-match-result',
        winner: winner ? winner.username : opponent.name,
        draw: false,
        forfeit: true
      });
    }
    persistStore().catch((error) => console.error('Could not save ranked forfeit result:', error));
  }
  socket.gameJoined = false;
  socket.gameHost = false;
  socket.playerState = null;
  socket.health = 100;
  socket.dead = false;
  socket.infiniteHealth = false;
  broadcastGame(room, { type: 'player-left', id: playerId });
  if (state && state.hostId === playerId) {
    const next = [...sockets.clients].find((client) => client !== socket && client.joined && client.gameJoined && client.room === room);
    state.hostId = next ? next.playerId : null;
    if (next) {
      next.gameHost = true;
      send(next, { type: 'game-host' });
    }
  }
  if (![...sockets.clients].some((client) => client !== socket && client.joined && client.gameJoined && client.room === room)) {
    gameRooms.delete(room);
  }
}

function rejectUpgrade(socket, status, message) {
  socket.write(`HTTP/1.1 ${status}\r\nConnection: close\r\nContent-Length: ${Buffer.byteLength(message)}\r\n\r\n${message}`);
  socket.destroy();
}

function cleanName(value) {
  if (typeof value !== 'string') return 'Player';
  const name = value.replace(/[\u0000-\u001f\u007f]/g, '').trim().slice(0, 24);
  return name || 'Player';
}

function cleanText(value) {
  if (typeof value !== 'string') return '';
  return value.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, '').trim();
}

const dataFile = process.env.GUNGAME_DATA_FILE || path.join(__dirname, 'data', 'accounts.json');
let store = { accounts: [], clans: [] };
let pendingWrite = Promise.resolve();

class ApiError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

function sendJson(response, status, value) {
  if (response.writableEnded) return;
  response.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff'
  });
  response.end(JSON.stringify(value));
}

async function parseStoreFile(file) {
  const saved = JSON.parse(await fs.readFile(file, 'utf8'));
  if (!saved || !Array.isArray(saved.accounts) || !Array.isArray(saved.clans)) {
    throw new Error('Account data has an invalid structure.');
  }
  return saved;
}

function normalizeStore() {
  for (const account of store.accounts) {
    if (!Array.isArray(account.friends)) account.friends = [];
    if (!Array.isArray(account.friendRequests)) account.friendRequests = [];
    if (!Array.isArray(account.sessions)) account.sessions = [];
    if (account.sessionHash && account.sessionExpires > Date.now() && !account.sessions.some((session) => session.hash === account.sessionHash)) {
      account.sessions.push({ hash: account.sessionHash, expires: account.sessionExpires });
    }
  }
  for (const clan of store.clans) {
    if (typeof clan.inviteOnly !== 'boolean') clan.inviteOnly = false;
    if (!Array.isArray(clan.invitedIds)) clan.invitedIds = [];
    if (!clan.memberRanks || typeof clan.memberRanks !== 'object' || Array.isArray(clan.memberRanks)) clan.memberRanks = {};
  }
}

async function loadStore() {
  try {
    store = await parseStoreFile(dataFile);
  } catch (primaryError) {
    if (primaryError.code === 'ENOENT') {
      try { store = await parseStoreFile(dataFile + '.bak'); }
      catch (backupError) {
        if (backupError.code === 'ENOENT') return;
        throw new Error('Account data and its backup could not be read: ' + backupError.message);
      }
      console.error('Recovered account data from the last known-good backup.');
      await fs.copyFile(dataFile + '.bak', dataFile);
    } else {
      try {
        store = await parseStoreFile(dataFile + '.bak');
        console.error('Main account data was invalid; recovered the last known-good backup.');
        await fs.copyFile(dataFile + '.bak', dataFile);
      } catch (backupError) {
        throw new Error('Account data is damaged and backup recovery failed: ' + backupError.message);
      }
    }
  }
  normalizeStore();
}

function persistStore() {
  const write = pendingWrite.then(async () => {
    await fs.mkdir(path.dirname(dataFile), { recursive: true });
    const temporaryFile = `${dataFile}.${crypto.randomBytes(6).toString('hex')}.tmp`;
    const backupTemporaryFile = `${dataFile}.bak.tmp`;
    await fs.writeFile(temporaryFile, JSON.stringify(store), { encoding: 'utf8', mode: 0o600 });
    try {
      await fs.copyFile(dataFile, backupTemporaryFile);
      await fs.rename(backupTemporaryFile, dataFile + '.bak');
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
    }
    await fs.rename(temporaryFile, dataFile);
  });
  pendingWrite = write.catch((error) => {
    console.error('Could not persist account data:', error);
  });
  return write;
}

function configureApiCors(request, response) {
  const origin = request.headers.origin;
  if (!originAllowed(request)) {
    throw new ApiError(403, 'Origin not allowed.');
  }
  if (typeof origin === 'string') response.setHeader('access-control-allow-origin', origin);
  response.setHeader('access-control-allow-methods', 'GET, POST, PUT, PATCH, DELETE, OPTIONS');
  response.setHeader('access-control-allow-headers', 'Authorization, Content-Type');
  response.setHeader('access-control-max-age', '600');
  response.setHeader('vary', 'Origin');
}

async function readJson(request) {
  const chunks = [];
  let size = 0;
  for await (const chunk of request) {
    size += chunk.length;
    if (size > 16_384) throw new ApiError(413, 'Request body is too large.');
    chunks.push(chunk);
  }
  if (size === 0) return {};
  try {
    const value = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    if (!value || typeof value !== 'object' || Array.isArray(value)) {
      throw new ApiError(400, 'Request body must be a JSON object.');
    }
    return value;
  } catch (error) {
    if (error instanceof ApiError) throw error;
    throw new ApiError(400, 'Request body must be valid JSON.');
  }
}

function cleanProfile(value) {
  const profile = value && typeof value === 'object' && !Array.isArray(value) ? value : {};
  const integer = (name, fallback, min, max) => {
    const number = profile[name];
    return Number.isSafeInteger(number) && number >= min && number <= max ? number : fallback;
  };
  const indices = (name, fallback, min, max) => {
    if (!Array.isArray(profile[name])) return fallback;
    return [...new Set(profile[name].filter((number) => Number.isSafeInteger(number) && number >= min && number <= max))].slice(0, 32);
  };
  const look = profile.look && typeof profile.look === 'object' ? profile.look : {};
  const color = (name, fallback) => typeof look[name] === 'string' && /^#[\da-f]{6}$/i.test(look[name]) ? look[name] : fallback;
  const level = integer('lv', 1, 1, 9999);
  const own = indices('own', [0], 0, 20);
  if (own.length === 0) own.push(0);
  const weapon = integer('wp', 0, 0, 20);
  const handle = typeof profile.handle === 'string' ? profile.handle.replace(/[\u0000-\u001f\u007f]/g, '').trim().slice(0, 16) : '';
  return {
    handle: handle || 'Player',
    look: {
      shirt: color('shirt', '#3f7a46'),
      trim: color('trim', '#2c5632'),
      pants: color('pants', '#2b2b2b'),
      skin: color('skin', '#d9a67a'),
      helmet: color('helmet', '#2c5632'),
      hair: ['none', 'short', 'spiky', 'mohawk', 'long', 'curly'].includes(look.hair) ? look.hair : 'none',
      hairColor: color('hairColor', '#30231c'),
      outfit: ['field', 'armor', 'hoodie', 'hazmat', 'tactical', 'sport'].includes(look.outfit) ? look.outfit : 'field'
    },
    cash: integer('$', 1500, 0, 9999999),
    up: integer('up', 1, 0, 9999999),
    lv: level,
    xp: integer('xp', 0, 0, level * 100 - 1),
    own,
    wp: own.includes(weapon) ? weapon : own[0],
    oj: indices('oj', [1], 1, 4),
    jt: integer('jt', 1, 1, 4),
    ob: indices('ob', [1], 1, 3),
    bo: integer('bo', 1, 1, 3),
    kills: integer('k', 0, 0, 999999999),
    deaths: integer('dd', 0, 0, 999999999)
  };
}

function tokenHash(token) {
  return crypto.createHash('sha256').update(token).digest('hex');
}

function createSession(account) {
  const token = crypto.randomBytes(32).toString('base64url');
  const now = Date.now();
  if (!Array.isArray(account.sessions)) account.sessions = [];
  account.sessions = account.sessions.filter((session) => session && session.expires > now).slice(-19);
  account.sessions.push({ hash: tokenHash(token), expires: now + 365 * 24 * 60 * 60 * 1000 });
  return token;
}

function findAccount(request) {
  const match = /^Bearer ([\\w-]{30,100})$/.exec(request.headers.authorization || '');
  if (!match) throw new ApiError(401, 'Sign in to continue.');
  const hash = tokenHash(match[1]);
  const account = store.accounts.find((entry) => (Array.isArray(entry.sessions) && entry.sessions.some((session) => session.hash === hash && session.expires > Date.now())) || (entry.sessionHash === hash && entry.sessionExpires > Date.now()));
  if (!account) throw new ApiError(401, 'Session expired. Sign in again.');
  return account;
}
function clanSummary(clan) {
  return {
    id: clan.id,
    name: clan.name,
    tag: clan.tag,
    ownerId: clan.ownerId,
    inviteOnly: clan.inviteOnly,
    memberCount: clan.memberIds.length,
    level: clan.level,
    xp: clan.xp,
    members: clan.memberIds.map((id) => {
      const member = store.accounts.find((entry) => entry.id === id);
      return member ? { id, username: member.username, rank: clan.memberRanks[id] || '' } : null;
    }).filter(Boolean)
  };
}

function rankedProfile(account) {
  const saved = account && account.ranked && typeof account.ranked === 'object' ? account.ranked : {};
  const integer = (key, fallback, min, max) => Number.isSafeInteger(saved[key]) && saved[key] >= min && saved[key] <= max ? saved[key] : fallback;
  const rating = integer('rating', 1000, 0, 100000);
  const tier = rating >= 2200 ? 'Elite' : rating >= 1900 ? 'Diamond' : rating >= 1650 ? 'Platinum' : rating >= 1400 ? 'Gold' : rating >= 1200 ? 'Silver' : 'Bronze';
  return { rating, tier, matches: integer('matches', 0, 0, 999999999), wins: integer('wins', 0, 0, 999999999), losses: integer('losses', 0, 0, 999999999), kills: integer('kills', 0, 0, 999999999), deaths: integer('deaths', 0, 0, 999999999) };
}

function accountSummary(account) {
  const clan = store.clans.find((entry) => entry.id === account.clanId) || null;
  const clanInvites = store.clans.filter((entry) => entry.invitedIds && entry.invitedIds.includes(account.id)).map(clanSummary);
  return { id: account.id, username: account.username, profile: account.profile, ranked: rankedProfile(account), clan: clan ? clanSummary(clan) : null, clanInvites };
}

function accountForSocketToken(token) {
  if (typeof token !== 'string' || !/^[\w-]{30,100}$/.test(token)) return null;
  const hash = tokenHash(token);
  return store.accounts.find((entry) => (Array.isArray(entry.sessions) && entry.sessions.some((session) => session && session.hash === hash && session.expires > Date.now())) || (entry.sessionHash === hash && entry.sessionExpires > Date.now())) || null;
}

function removeRankedQueue(socket, notify = false) {
  const index = rankedQueue.findIndex((entry) => entry.socket === socket);
  if (index < 0) return false;
  rankedQueue.splice(index, 1);
  if (notify) send(socket, { type: 'ranked-queue-cancelled' });
  return true;
}

function tryMatchRankedQueue() {
  rankedQueue.splice(0, rankedQueue.length, ...rankedQueue.filter((entry) => entry.socket.readyState === WebSocket.OPEN && entry.socket.joined && !entry.socket.gameJoined));
  while (rankedQueue.length >= 2) {
    const first = rankedQueue[0];
    const now = Date.now();
    const maxGap = now - first.joinedAt > 20000 ? 1200 : 350;
    let opponentIndex = -1;
    let bestGap = Infinity;
    for (let i = 1; i < rankedQueue.length; i++) {
      const gap = Math.abs(first.rating - rankedQueue[i].rating);
      if (gap <= maxGap && gap < bestGap) { bestGap = gap; opponentIndex = i; }
    }
    if (opponentIndex < 0) break;
    const second = rankedQueue.splice(opponentIndex, 1)[0];
    rankedQueue.shift();
    const players = [first.socket, second.socket];
    const room = 'ranked-' + crypto.randomUUID().replace(/-/g, '').slice(0, 12);
    const map = crypto.randomInt(1, 7);
    const state = getGameRoom(room);
    state.match = { map, mode: 1, pvp: 1, infiniteHealth: false, ranked: true };
    state.rankedStartedAt = Date.now();
    state.hostId = players[0].playerId;
    state.rankedCounted = new Set();
    state.rankedStats = new Map();
    for (let i = 0; i < players.length; i++) {
      const player = players[i];
      player.room = room;
      player.gameJoined = true;
      player.gameHost = i === 0;
      player.team = 0;
      player.health = 100;
      player.dead = false;
      player.infiniteHealth = false;
      player.playerState = null;
      player.rankedMatchId = room;
      state.rankedStats.set(player.accountId, { kills: 0, deaths: 0 });
      const opponent = players[1 - i];
      send(player, { type: 'ranked-match-found', room, rating: rankedProfile(store.accounts.find((entry) => entry.id === player.accountId)).rating });
      send(player, { type: 'game-joined', playerId: player.playerId, team: 0, isHost: i === 0, ranked: true, match: state.match, players: [] });
      send(player, { type: 'system', message: 'Ranked match found against ' + opponent.name + '.' });
    }
    broadcastGame(room, { type: 'player-joined', id: players[0].playerId, name: players[0].name, team: 0 }, players[1]);
    broadcastGame(room, { type: 'player-joined', id: players[1].playerId, name: players[1].name, team: 0 }, players[0]);
  }
}

function updateRankedForSocket(socket, delta, stat) {
  const account = store.accounts.find((entry) => entry.id === socket.accountId);
  if (!account) return;
  const current = rankedProfile(account);
  account.ranked = { rating: Math.max(0, Math.min(100000, current.rating + delta)), matches: current.matches, wins: current.wins, losses: current.losses, kills: current.kills + (stat === 'kills' ? 1 : 0), deaths: current.deaths + (stat === 'deaths' ? 1 : 0) };
  send(socket, { type: 'ranked-update', ranked: rankedProfile(account) });
}

function setAccountPassword(account, password) {
  account.passwordSalt = crypto.randomBytes(16).toString('hex');
  account.passwordHash = crypto.scryptSync(password, account.passwordSalt, 64).toString('hex');
}

async function handleApi(request, response, url) {
  configureApiCors(request, response);
  if (request.method === 'OPTIONS') {
    response.writeHead(204);
    response.end();
    return;
  }


  if (request.method === 'GET' && url.pathname === '/api/config') {
    sendJson(response, 200, { googleClientId: GOOGLE_CLIENT_ID });
    return;
  }

  if (request.method === 'POST' && url.pathname === '/api/google-auth') {
    if (!GOOGLE_CLIENT_ID) throw new ApiError(503, 'Google sign-in is not configured yet.');
    const body = await readJson(request);
    const credential = typeof body.credential === 'string' ? body.credential : '';
    if (credential.length < 100 || credential.length > 10000) throw new ApiError(400, 'Google sign-in credential is invalid.');
    let payload;
    try {
      const ticket = await googleClient.verifyIdToken({ idToken: credential, audience: GOOGLE_CLIENT_ID });
      payload = ticket.getPayload();
    } catch {
      throw new ApiError(401, 'Google could not verify this sign-in. Please try again.');
    }
    if (!payload || !payload.sub || !payload.email || payload.email_verified !== true) {
      throw new ApiError(401, 'Use a Google account with a verified email address.');
    }
    let account = store.accounts.find((entry) => entry.googleSub === payload.sub);
    if (!account) {
      const base = String(payload.email).split('@')[0].toLowerCase().replace(/[^a-z0-9_]/g, '_').replace(/^_+|_+$/g, '').slice(0, 15) || 'google_player';
      let username = base;
      let suffix = 1;
      while (store.accounts.some((entry) => entry.username === username)) {
        const tail = '_' + suffix++;
        username = base.slice(0, 24 - tail.length) + tail;
      }
      account = {
        id: crypto.randomUUID(), username, googleSub: payload.sub,
        googleEmail: String(payload.email).toLowerCase(),
        googleName: cleanName(payload.name || username), clanId: null,
        profile: cleanProfile({ ...(body.profile || {}), handle: (body.profile && body.profile.handle) || payload.name || username }),
        friends: [], friendRequests: [], dailyClanXp: 0, dailyClanXpDate: ''
      };
      store.accounts.push(account);
    } else {
      account.googleEmail = String(payload.email).toLowerCase();
      account.googleName = cleanName(payload.name || account.googleName || account.username);
      if (!account.profile) account.profile = cleanProfile(body.profile);
    }
    const token = createSession(account);
    await persistStore();
    sendJson(response, 200, { token, user: accountSummary(account) });
    return;
  }

  if (request.method === 'POST' && url.pathname === '/api/signup') {
    const body = await readJson(request);
    const username = typeof body.username === 'string' ? body.username.trim().toLowerCase() : '';
    const password = typeof body.password === 'string' ? body.password : '';
    if (!/^[a-z0-9_]{3,24}$/.test(username)) throw new ApiError(400, 'Username must be 3–24 letters, numbers, or underscores.');
    if (password.length < 10 || password.length > 128) throw new ApiError(400, 'Password must be 10–128 characters.');
    if (store.accounts.some((account) => account.username === username)) throw new ApiError(409, 'That username is already registered.');

    const account = {
      id: crypto.randomUUID(),
      username,
      clanId: null,
      profile: cleanProfile(body.profile),
      friends: [],
      friendRequests: [],
      dailyClanXp: 0,
      dailyClanXpDate: ''
    };
    setAccountPassword(account, password);
    const recoveryCode = crypto.randomBytes(8).toString('hex').toUpperCase();
    account.recoveryCodeHash = tokenHash(recoveryCode);
    const token = createSession(account);
    store.accounts.push(account);
    await persistStore();
    sendJson(response, 201, { token, recoveryCode, user: accountSummary(account) });
    return;
  }

  if (request.method === 'POST' && url.pathname === '/api/signin') {
    const body = await readJson(request);
    const username = typeof body.username === 'string' ? body.username.trim().toLowerCase() : '';
    const password = typeof body.password === 'string' ? body.password : '';
    const account = store.accounts.find((entry) => entry.username === username);
    if (!account || !account.passwordSalt || !account.passwordHash) throw new ApiError(401, 'Username or password is incorrect. Use Google sign-in for this account.');
    const actual = Buffer.from(crypto.scryptSync(password, account.passwordSalt, 64).toString('hex'), 'hex');
    const expected = Buffer.from(account.passwordHash, 'hex');
    if (!crypto.timingSafeEqual(actual, expected)) throw new ApiError(401, 'Username or password is incorrect.');
    const token = createSession(account);
    await persistStore();
    sendJson(response, 200, { token, user: accountSummary(account) });
    return;
  }

  if (request.method === 'GET' && url.pathname === '/api/clans') {
    sendJson(response, 200, { clans: store.clans.map(clanSummary) });
    return;
  }

  if (request.method === 'GET' && url.pathname === '/api/ranked-leaderboard') {
    const players = store.accounts.map((entry) => ({ username: entry.username, ...rankedProfile(entry) }))
      .filter((player) => player.matches > 0 || player.rating !== 1000)
      .sort((a, b) => b.rating - a.rating || b.kills - a.kills || a.username.localeCompare(b.username))
      .slice(0, 50).map((player, index) => ({ rank: index + 1, ...player }));
    sendJson(response, 200, { players });
    return;
  }

  if (request.method === 'GET' && url.pathname === '/api/leaderboard') {
    const players = store.accounts.map((entry) => ({
      username: entry.username,
      level: entry.profile && Number.isSafeInteger(entry.profile.lv) ? entry.profile.lv : 1,
      kills: entry.profile && Number.isSafeInteger(entry.profile.kills) ? entry.profile.kills : 0,
      deaths: entry.profile && Number.isSafeInteger(entry.profile.deaths) ? entry.profile.deaths : 0
    })).sort((a, b) => (b.kills * 100 + b.level * 25) - (a.kills * 100 + a.level * 25) || b.level - a.level || a.username.localeCompare(b.username))
      .slice(0, 50).map((player, index) => {
        const points = player.kills * 100 + player.level * 25;
        const tier = points >= 50000 ? 'Diamond' : points >= 20000 ? 'Platinum' : points >= 8000 ? 'Gold' : points >= 2000 ? 'Silver' : 'Bronze';
        return { rank: index + 1, ...player, points, tier };
      });
    sendJson(response, 200, { players });
    return;
  }

  if (request.method === 'POST' && url.pathname === '/api/recover') {
    const body = await readJson(request);
    const username = typeof body.username === 'string' ? body.username.trim().toLowerCase() : '';
    const recoveryCode = typeof body.recoveryCode === 'string' ? body.recoveryCode.trim().toUpperCase() : '';
    const newPassword = typeof body.newPassword === 'string' ? body.newPassword : '';
    const account = store.accounts.find((entry) => entry.username === username);
    const supplied = Buffer.from(tokenHash(recoveryCode || 'invalid-recovery-code'), 'hex');
    const expected = account && account.recoveryCodeHash ? Buffer.from(account.recoveryCodeHash, 'hex') : Buffer.alloc(32, 0);
    if (!account || !account.recoveryCodeHash || !crypto.timingSafeEqual(supplied, expected)) {
      throw new ApiError(401, 'Username or recovery code is incorrect.');
    }
    if (newPassword.length < 10 || newPassword.length > 128) throw new ApiError(400, 'New password must be 10–128 characters.');
    setAccountPassword(account, newPassword);
    account.recoveryCodeHash = '';
    const token = createSession(account);
    await persistStore();
    sendJson(response, 200, { token, user: accountSummary(account) });
    return;
  }

  const account = findAccount(request);
  if (request.method === 'POST' && url.pathname === '/api/recovery-code') {
    const recoveryCode = crypto.randomBytes(8).toString('hex').toUpperCase();
    account.recoveryCodeHash = tokenHash(recoveryCode);
    await persistStore();
    sendJson(response, 200, { recoveryCode });
    return;
  }
  if (request.method === 'GET' && url.pathname === '/api/me') {
    sendJson(response, 200, { user: accountSummary(account) });
    return;
  }

  if (request.method === 'GET' && url.pathname === '/api/friends') {
    const friends = account.friends.map((id) => store.accounts.find((entry) => entry.id === id)).filter(Boolean)
      .map((entry) => ({ id: entry.id, username: entry.username }));
    const incoming = account.friendRequests.map((id) => store.accounts.find((entry) => entry.id === id)).filter(Boolean)
      .map((entry) => ({ id: entry.id, username: entry.username }));
    const outgoing = store.accounts.filter((entry) => entry.friendRequests.includes(account.id))
      .map((entry) => ({ id: entry.id, username: entry.username }));
    sendJson(response, 200, { friends, incoming, outgoing });
    return;
  }

  if (request.method === 'POST' && url.pathname === '/api/friends/requests') {
    const body = await readJson(request);
    const username = typeof body.username === 'string' ? body.username.trim().toLowerCase() : '';
    const target = store.accounts.find((entry) => entry.username === username);
    if (!target) throw new ApiError(404, 'Player account not found.');
    if (target.id === account.id) throw new ApiError(400, 'You cannot add yourself as a friend.');
    if (account.friends.includes(target.id)) throw new ApiError(409, 'You are already friends.');
    if (account.friendRequests.includes(target.id)) throw new ApiError(409, 'Accept or reject this player’s incoming request.');
    if (target.friendRequests.includes(account.id)) throw new ApiError(409, 'A request is already pending for this player.');
    target.friendRequests.push(account.id);
    await persistStore();
    sendJson(response, 201, { accepted: false });
    return;
  }

  if (request.method === 'POST' && url.pathname === '/api/friends/accept') {
    const body = await readJson(request);
    const friendId = typeof body.userId === 'string' ? body.userId : '';
    const target = store.accounts.find((entry) => entry.id === friendId);
    if (!target || !account.friendRequests.includes(friendId)) throw new ApiError(404, 'Friend request not found.');
    if (!account.friends.includes(friendId)) account.friends.push(friendId);
    if (!target.friends.includes(account.id)) target.friends.push(account.id);
    account.friendRequests = account.friendRequests.filter((id) => id !== friendId);
    target.friendRequests = target.friendRequests.filter((id) => id !== account.id);
    await persistStore();
    sendJson(response, 200, { accepted: true });
    return;
  }

  if (request.method === 'DELETE' && url.pathname === '/api/friends/requests') {
    const body = await readJson(request);
    const requestId = typeof body.userId === 'string' ? body.userId : '';
    const target = store.accounts.find((entry) => entry.id === requestId);
    account.friendRequests = account.friendRequests.filter((id) => id !== requestId);
    if (target) target.friendRequests = target.friendRequests.filter((id) => id !== account.id);
    await persistStore();
    sendJson(response, 200, { ok: true });
    return;
  }

  if (request.method === 'DELETE' && url.pathname === '/api/friends') {
    const body = await readJson(request);
    const friendId = typeof body.userId === 'string' ? body.userId : '';
    const target = store.accounts.find((entry) => entry.id === friendId);
    account.friends = account.friends.filter((id) => id !== friendId);
    if (target) target.friends = target.friends.filter((id) => id !== account.id);
    await persistStore();
    sendJson(response, 200, { ok: true });
    return;
  }

  if (request.method === 'POST' && url.pathname === '/api/signout') {
    const match = /^Bearer ([\\w-]{30,100})$/.exec(request.headers.authorization || '');
    const hash = match ? tokenHash(match[1]) : '';
    if (Array.isArray(account.sessions)) account.sessions = account.sessions.filter((session) => session.hash !== hash);
    if (account.sessionHash === hash) { account.sessionHash = ''; account.sessionExpires = 0; }
    await persistStore();
    sendJson(response, 200, { ok: true });
    return;
  }

  if (request.method === 'PUT' && url.pathname === '/api/profile') {
    const body = await readJson(request);
    account.profile = cleanProfile(body.profile);
    await persistStore();
    sendJson(response, 200, { user: accountSummary(account) });
    return;
  }

  if (request.method === 'POST' && url.pathname === '/api/clans') {
    const body = await readJson(request);
    const name = typeof body.name === 'string' ? body.name.replace(/[\u0000-\u001f\u007f]/g, '').trim() : '';
    const tag = typeof body.tag === 'string' ? body.tag.trim().toUpperCase() : '';
    if (!/^[\p{L}\p{N} _-]{3,32}$/u.test(name)) throw new ApiError(400, 'Clan name must be 3–32 letters, numbers, spaces, underscores, or hyphens.');
    if (!/^[A-Z0-9]{2,6}$/.test(tag)) throw new ApiError(400, 'Clan tag must be 2–6 letters or numbers.');
    if (body.inviteOnly !== undefined && typeof body.inviteOnly !== 'boolean') throw new ApiError(400, 'Choose whether the clan is open or invite-only.');
    const existingClan = store.clans.find((clan) => clan.id === account.clanId);
    if (account.clanId && !existingClan) account.clanId = null;
    else if (existingClan && !existingClan.memberIds.includes(account.id)) existingClan.memberIds.push(account.id);
    if (account.clanId) throw new ApiError(409, 'You are already in a clan. Leave that clan from Clan Center before creating another.');
    if (store.clans.some((clan) => clan.tag === tag || clan.name.toLowerCase() === name.toLowerCase())) {
      throw new ApiError(409, 'A clan with that name or tag already exists.');
    }
    const clan = { id: crypto.randomUUID(), name, tag, ownerId: account.id, memberIds: [account.id], memberRanks: {}, inviteOnly: body.inviteOnly === true, invitedIds: [], level: 1, xp: 0 };
    store.clans.push(clan);
    account.clanId = clan.id;
    await persistStore();
    sendJson(response, 201, { clan: clanSummary(clan), user: accountSummary(account) });
    return;
  }

  const clanManagementRoute = /^\/api\/clans\/([0-9a-f-]{36})\/(settings|invite|rank)$/.exec(url.pathname);
  if (clanManagementRoute) {
    const clan = store.clans.find((entry) => entry.id === clanManagementRoute[1]);
    if (!clan) throw new ApiError(404, 'Clan not found.');
    if (clanManagementRoute[2] === 'invite' && request.method === 'DELETE') {
      if (!clan.invitedIds.includes(account.id)) throw new ApiError(404, 'Clan invite not found.');
      clan.invitedIds = clan.invitedIds.filter((id) => id !== account.id);
      await persistStore();
      sendJson(response, 200, { ok: true, user: accountSummary(account) });
      return;
    }
    if (clan.ownerId !== account.id) throw new ApiError(403, 'Only the clan owner can manage clan settings, invites, and ranks.');
    const action = clanManagementRoute[2];
    const body = await readJson(request);

    if (action === 'settings' && request.method === 'PATCH') {
      if (typeof body.inviteOnly !== 'boolean') throw new ApiError(400, 'inviteOnly must be true or false.');
      clan.inviteOnly = body.inviteOnly;
    } else if (action === 'invite' && request.method === 'POST') {
      const username = typeof body.username === 'string' ? body.username.trim().toLowerCase() : '';
      const target = store.accounts.find((entry) => entry.username === username);
      if (!target) throw new ApiError(404, 'Player account not found.');
      if (clan.memberIds.includes(target.id)) throw new ApiError(409, 'That player is already in this clan.');
      if (clan.invitedIds.includes(target.id)) throw new ApiError(409, 'That player already has a clan invite.');
      clan.invitedIds.push(target.id);
    } else if (action === 'rank' && request.method === 'PUT') {
      const memberId = typeof body.memberId === 'string' ? body.memberId : '';
      const rank = typeof body.rank === 'string' ? body.rank.trim() : null;
      if (!clan.memberIds.includes(memberId) || memberId === clan.ownerId) throw new ApiError(404, 'Clan member not found.');
      if (rank === null || rank.length > 24 || rank && !/^[\p{L}\p{N} _-]+$/u.test(rank)) {
        throw new ApiError(400, 'Rank must be empty or 1–24 letters, numbers, spaces, underscores, or hyphens.');
      }
      if (rank) clan.memberRanks[memberId] = rank;
      else delete clan.memberRanks[memberId];
    } else {
      throw new ApiError(405, 'Unsupported clan management action.');
    }

    await persistStore();
    sendJson(response, 200, { clan: clanSummary(clan), user: accountSummary(account) });
    return;
  }

  const clanRoute = /^\/api\/clans\/([0-9a-f-]{36})\/(join|leave)$/.exec(url.pathname);
  if (request.method === 'POST' && clanRoute) {
    const clan = store.clans.find((entry) => entry.id === clanRoute[1]);
    if (!clan) throw new ApiError(404, 'Clan not found.');
    if (clanRoute[2] === 'join') {
      if (account.clanId && account.clanId !== clan.id) throw new ApiError(409, 'Leave your current clan before joining another.');
      if (!account.clanId) {
        if (clan.inviteOnly && !clan.invitedIds.includes(account.id)) throw new ApiError(403, 'This clan is invite-only.');
        account.clanId = clan.id;
        clan.memberIds.push(account.id);
        clan.invitedIds = clan.invitedIds.filter((id) => id !== account.id);
      }
    } else {
      if (account.clanId !== clan.id) throw new ApiError(409, 'You are not a member of this clan.');
      clan.memberIds = clan.memberIds.filter((id) => id !== account.id);
      delete clan.memberRanks[account.id];
      account.clanId = null;
      if (clan.ownerId === account.id) {
        if (clan.memberIds.length) clan.ownerId = clan.memberIds[0];
        else store.clans = store.clans.filter((entry) => entry.id !== clan.id);
      }
    }
    await persistStore();
    sendJson(response, 200, { clan: store.clans.find((entry) => entry.id === account.clanId) ? clanSummary(store.clans.find((entry) => entry.id === account.clanId)) : null, user: accountSummary(account) });
    return;
  }

  if (request.method === 'POST' && url.pathname === '/api/clans/xp') {
    const clan = store.clans.find((entry) => entry.id === account.clanId);
    if (!clan) throw new ApiError(409, 'Join a clan to contribute clan XP.');
    const today = new Date().toISOString().slice(0, 10);
    if (account.dailyClanXpDate !== today) {
      account.dailyClanXpDate = today;
      account.dailyClanXp = 0;
    }
    if (account.dailyClanXp >= 100) throw new ApiError(429, 'Your clan XP contribution limit for today has been reached.');
    account.dailyClanXp += 10;
    clan.xp += 10;
    while (clan.xp >= clan.level * 100 && clan.level < 9999) {
      clan.xp -= clan.level * 100;
      clan.level++;
    }
    await persistStore();
    sendJson(response, 200, { clan: clanSummary(clan) });
    return;
  }

  throw new ApiError(404, 'API endpoint not found.');
}

async function handleHttp(request, response) {
  const url = new URL(request.url, `http://${request.headers.host || 'localhost'}`);
  if (request.method === 'GET' && url.pathname === '/healthz') {
    sendJson(response, 200, { status: 'ok' });
    return;
  }
  if (url.pathname.startsWith('/api/')) {
    await handleApi(request, response, url);
    return;
  }

  // Serve textures and other public game assets without exposing server files.
  if ((request.method === 'GET' || request.method === 'HEAD') && url.pathname.startsWith('/assets/')) {
    let assetRelativePath;
    try {
      assetRelativePath = decodeURIComponent(url.pathname.slice('/assets/'.length));
    } catch {
      response.writeHead(400, { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store' });
      response.end('Invalid asset path');
      return;
    }

    if (!assetRelativePath || assetRelativePath.includes(String.fromCharCode(0))) {
      response.writeHead(404, { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store' });
      response.end('Asset not found');
      return;
    }

    const assetRoot = path.resolve(__dirname, 'assets');
    const assetPath = path.resolve(assetRoot, assetRelativePath);
    if (assetPath !== assetRoot && !assetPath.startsWith(assetRoot + path.sep)) {
      response.writeHead(404, { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store' });
      response.end('Asset not found');
      return;
    }

    const contentTypes = {
      '.webp': 'image/webp',
      '.png': 'image/png',
      '.jpg': 'image/jpeg',
      '.jpeg': 'image/jpeg',
      '.gif': 'image/gif',
      '.svg': 'image/svg+xml',
      '.avif': 'image/avif',
      '.ico': 'image/x-icon'
    };
    const contentType = contentTypes[path.extname(assetPath).toLowerCase()];
    if (!contentType) {
      response.writeHead(404, { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store' });
      response.end('Asset not found');
      return;
    }

    try {
      const asset = await fs.readFile(assetPath);
      response.writeHead(200, {
        'content-type': contentType,
        'content-length': asset.length,
        'cache-control': 'no-cache',
        'x-content-type-options': 'nosniff'
      });
      response.end(request.method === 'HEAD' ? undefined : asset);
    } catch (error) {
      if (error.code !== 'ENOENT' && error.code !== 'ENOTDIR') throw error;
      response.writeHead(404, { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store' });
      response.end('Asset not found');
    }
    return;
  }

  if (request.method === 'GET' && (url.pathname === '/' || url.pathname === '/index.html')) {
    const page = await fs.readFile(path.join(__dirname, 'index.html'));
    response.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-cache' });
    response.end(page);
    return;
  }
  response.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' });
  response.end('Not found');
}

server.on('upgrade', (request, socket, head) => {
  let url;
  try {
    url = new URL(request.url, 'http://localhost');
  } catch {
    rejectUpgrade(socket, '400 Bad Request', 'Bad request');
    return;
  }

  if (url.pathname !== '/chat') {
    rejectUpgrade(socket, '404 Not Found', 'Not found');
    return;
  }

  const room = url.searchParams.get('room') || 'lobby';
  if (!/^[a-zA-Z0-9_-]{1,32}$/.test(room)) {
    rejectUpgrade(socket, '400 Bad Request', 'Invalid room');
    return;
  }

  if (!originAllowed(request)) {
    rejectUpgrade(socket, '403 Forbidden', 'Origin not allowed');
    return;
  }

  const roomSize = [...sockets.clients].filter((client) => client.room === room).length;
  if (roomSize >= maxRoomClients) {
    rejectUpgrade(socket, '503 Service Unavailable', 'Room is full');
    return;
  }

  sockets.handleUpgrade(request, socket, head, (client) => {
    client.room = room;
    client.name = 'Player';
    client.playerId = crypto.randomUUID();
    client.joined = false;
    client.gameJoined = false;
    client.gameHost = false;
    client.team = 0;
    client.health = 100;
    client.dead = false;
    client.infiniteHealth = false;
    client.playerState = null;
    client.stateTimes = [];
    client.shotTimes = [];
    client.hitTimes = [];
    client.tileTimes = [];
    client.funEffectAt = 0;
    client.messageTimes = [];
    client.environmentHitAt = 0;
    client.mediaTimes = [];
    sockets.emit('connection', client, request);
  });
});

sockets.on('connection', (socket) => {
  socket.isAlive = true;
  socket.accountId = null;
  socket.rankedMatchId = '';
  socket.on('pong', () => { socket.isAlive = true; });
  socket.on('message', (data) => {
    let message;
    try {
      message = JSON.parse(data.toString());
    } catch {
      send(socket, { type: 'error', message: 'Message must be valid JSON.' });
      return;
    }

    if (!message || typeof message !== 'object' || Array.isArray(message)) {
      send(socket, { type: 'error', message: 'Unsupported message format.' });
      return;
    }

    if (message.type === 'join') {
      if (socket.joined) {
        send(socket, { type: 'error', message: 'You have already joined this room.' });
        return;
      }

      socket.name = cleanName(message.name);
      const account = accountForSocketToken(message.token);
      socket.accountId = account ? account.id : null;
      if (account) socket.name = cleanName(message.name || account.username);
      socket.joined = true;
      send(socket, { type: 'system', message: `Connected to room ${socket.room}.` });
      send(socket, { type: 'welcome', playerId: socket.playerId });
      const currentMedia = mediaRooms.get(socket.room);
      if (currentMedia) send(socket, { type: 'youtube-sync', action: 'load', videoId: currentMedia.videoId });
      broadcast(socket.room, { type: 'system', message: `${socket.name} joined the chat.` }, socket);
      return;
    }

    if (message.type === 'ranked-queue-join') {
      if (!socket.joined || socket.gameJoined) { send(socket, { type: 'error', message: 'Join chat first and leave any current match before queueing.' }); return; }
      if (!socket.accountId) { send(socket, { type: 'error', message: 'Sign in to play ranked matches.' }); return; }
      if (rankedQueue.some((entry) => entry.socket === socket || entry.socket.accountId === socket.accountId)) { send(socket, { type: 'ranked-queue-joined', position: rankedQueue.findIndex((entry) => entry.socket === socket) + 1 }); return; }
      const account = store.accounts.find((entry) => entry.id === socket.accountId);
      const rating = rankedProfile(account).rating;
      rankedQueue.push({ socket, rating, joinedAt: Date.now() });
      send(socket, { type: 'ranked-queue-joined', position: rankedQueue.length, rating, tier: rankedProfile(account).tier });
      tryMatchRankedQueue();
      return;
    }

    if (message.type === 'ranked-queue-cancel') {
      removeRankedQueue(socket, true);
      return;
    }

    if (message.type === 'lobby-list') {
      const rooms = [...gameRooms.entries()].flatMap(([room, state]) => {
        const players = [...sockets.clients].filter((client) => client.joined && client.gameJoined && client.room === room);
        if (!state.match || players.length === 0) return [];
        const host = players.find((client) => client.playerId === state.hostId);
        const modes = ['Sandbox', 'Deathmatch', 'Team Deathmatch', 'Capture the Flag', 'Survival', 'Tutorial'];
        const maps = ['Blank', 'CTF Valley', 'CTF Facing Castles', 'UFO', 'CTF Cavern', 'CTF Turbine', 'LargeOpen'];
        return [{ room, players: players.length, host: host ? host.name : 'Player', mode: modes[state.match.mode] || 'Match', map: maps[state.match.map] || 'Arena' }];
      }).sort((a, b) => b.players - a.players || a.room.localeCompare(b.room));
      send(socket, { type: 'lobby-list', rooms });
      return;
    }

    if (message.type === 'game-join') {
      if (!socket.joined) {
        send(socket, { type: 'error', message: 'Connect to the room before joining its game.' });
        return;
      }
      if (socket.gameJoined) {
        send(socket, { type: 'error', message: 'You already joined this room’s game.' });
        return;
      }
      const state = getGameRoom(socket.room);
      socket.gameJoined = true;
      socket.gameHost = !state.hostId;
      if (socket.gameHost) state.hostId = socket.playerId;
      socket.team = state.match && state.match.pvp === 2 ? (state.nextTeam++ % 2) + 1 : 0;
      socket.health = 100;
      socket.dead = false;
      socket.infiniteHealth = !!(state.match && state.match.infiniteHealth);
      const players = [...sockets.clients]
        .filter((client) => client !== socket && client.joined && client.gameJoined && client.room === socket.room && client.playerState)
        .map((client) => ({ ...client.playerState, hp: client.health, dead: client.dead }));
      send(socket, {
        type: 'game-joined',
        playerId: socket.playerId,
        team: socket.team,
        isHost: socket.gameHost,
        match: state.match,
        customMap: state.customMap,
        players,
        tiles: [...state.tiles].map(([coordinate, tile]) => {
          const [y, x] = coordinate.split(',').map(Number);
          return { x, y, tile };
        })
      });
      broadcastGame(socket.room, { type: 'player-joined', id: socket.playerId, name: socket.name, team: socket.team }, socket);
      return;
    }

    if (message.type === 'match-start') {
      if (!socket.gameJoined) {
        send(socket, { type: 'error', message: 'Join the room game before starting a match.' });
        return;
      }
      const { map, mode, pvp } = message;
      if (!Number.isInteger(map) || map < 0 || map > 6 || !Number.isInteger(mode) || mode < 0 || mode > 5 || !Number.isInteger(pvp) || pvp < 0 || pvp > 2) {
        send(socket, { type: 'error', message: 'Match settings are invalid.' });
        return;
      }
      if (mode === 3) {
        send(socket, { type: 'error', message: 'Capture the Flag is currently available offline only.' });
        return;
      }
      const state = getGameRoom(socket.room);
      if (state.match && state.hostId !== socket.playerId) {
        send(socket, { type: 'error', message: 'Only the room host can start a new match.' });
        return;
      }
      state.match = { map, mode, pvp, infiniteHealth: false };
      state.hostId = socket.playerId;
      state.customMap = null;
      state.tiles.clear();
      socket.gameHost = true;
      let team = 0;
      for (const client of sockets.clients) {
        if (!client.joined || !client.gameJoined || client.room !== socket.room) continue;
        client.gameHost = client === socket;
        client.team = pvp === 2 ? (team++ % 2) + 1 : 0;
        client.health = 100;
        client.dead = false;
        client.deadAt = 0;
        client.infiniteHealth = false;
        client.playerState = null;
        send(client, { type: 'match-start', match: state.match, team: client.team });
      }
      return;
    }

    if (message.type === 'ranked-match-finish') {
      const state = gameRooms.get(socket.room);
      if (!socket.gameJoined || !state || !state.match || !state.match.ranked || state.hostId !== socket.playerId || state.match.rankedFinished) return;
      if (Date.now() - (state.rankedStartedAt || Date.now()) < 330000) { send(socket, { type: 'error', message: 'Ranked matches cannot be finished before the six-minute round ends.' }); return; }
      state.match.rankedFinished = true;
      const scores = [...(state.rankedStats || new Map()).entries()];
      const winnerEntry = scores.reduce((best, entry) => !best || entry[1].kills > best[1].kills ? entry : best, null);
      const tied = scores.length < 2 || scores[0][1].kills === scores[1][1].kills;
      const winnerId = tied ? null : winnerEntry[0];
      for (const client of sockets.clients) {
        if (!client.joined || !client.gameJoined || client.room !== socket.room) continue;
        const account = store.accounts.find((entry) => entry.id === client.accountId);
        if (!account) continue;
        const current = rankedProfile(account);
        const won = winnerId === client.accountId;
        const lost = winnerId !== null && !won;
        account.ranked = { rating: Math.max(0, Math.min(100000, current.rating + (won ? 50 : lost ? -25 : 0))), matches: current.matches + 1, wins: current.wins + (won ? 1 : 0), losses: current.losses + (lost ? 1 : 0), kills: current.kills, deaths: current.deaths };
        state.rankedCounted.add(client.accountId);
        send(client, { type: 'ranked-update', ranked: rankedProfile(account) });
      }
      persistStore().catch((error) => console.error('Could not save ranked match result:', error));
      const winner = winnerId ? store.accounts.find((entry) => entry.id === winnerId) : null;
      broadcastGame(socket.room, { type: 'ranked-match-result', winner: winner ? winner.username : '', draw: !winner, scores: scores.map(([id, score]) => ({ username: store.accounts.find((entry) => entry.id === id)?.username || 'Player', kills: score.kills })) });
      return;
    }

    if (message.type === 'map-change') {
      if (!socket.gameJoined) return;
      const state = gameRooms.get(socket.room);
      if (!state || !state.match || state.hostId !== socket.playerId || !Number.isInteger(message.map) || message.map < 0 || message.map > 6) {
        send(socket, { type: 'error', message: 'Only the host can select a valid map.' });
        return;
      }
      state.match.map = message.map;
      state.customMap = null;
      state.tiles.clear();
      for (const client of sockets.clients) {
        if (!client.joined || !client.gameJoined || client.room !== socket.room) continue;
        client.health = 100;
        client.dead = false;
        client.deadAt = 0;
        client.playerState = null;
        send(client, { type: 'map-change', match: state.match, team: client.team });
      }
      return;
    }

    if (message.type === 'admin-health') {
      if (!socket.gameJoined) return;
      const state = gameRooms.get(socket.room);
      if (!state || !state.match || state.hostId !== socket.playerId || typeof message.enabled !== 'boolean') {
        send(socket, { type: 'error', message: 'Only the room host can change this health setting.' });
        return;
      }
      state.match.infiniteHealth = message.enabled;
      for (const client of sockets.clients) {
        if (!client.joined || !client.gameJoined || client.room !== socket.room) continue;
        client.infiniteHealth = message.enabled;
        client.health = 100;
        client.dead = false;
        client.deadAt = 0;
        send(client, { type: 'admin-health', enabled: client.infiniteHealth, hp: client.health });
      }
      return;
    }

    if (message.type === 'fun-effect') {
      if (!socket.gameJoined || !socket.gameHost || !['confetti', 'big-heads'].includes(message.effect)) {
        send(socket, { type: 'error', message: 'Only the host can trigger an available visual effect.' });
        return;
      }
      const now = Date.now();
      if (now - socket.funEffectAt < 1500) return;
      socket.funEffectAt = now;
      broadcastGame(socket.room, { type: 'fun-effect', effect: message.effect, player: socket.name });
      return;
    }

    if (message.type === 'match-settings') {
      if (!socket.gameJoined) return;
      const state = gameRooms.get(socket.room);
      if (!state || !state.match || state.hostId !== socket.playerId || state.match.mode !== 0 || !Number.isInteger(message.pvp) || message.pvp < 0 || message.pvp > 2) {
        send(socket, { type: 'error', message: 'These PvP settings cannot be changed by this player.' });
        return;
      }
      state.match.pvp = message.pvp;
      let team = 0;
      const players = [];
      for (const client of sockets.clients) {
        if (!client.joined || !client.gameJoined || client.room !== socket.room) continue;
        client.team = message.pvp === 2 ? (team++ % 2) + 1 : 0;
        if (client.playerState) client.playerState.team = client.team;
        players.push({ id: client.playerId, team: client.team });
      }
      for (const client of sockets.clients) {
        if (!client.joined || !client.gameJoined || client.room !== socket.room) continue;
        send(client, { type: 'match-settings', pvp: message.pvp, team: client.team, players });
      }
      return;
    }

    if (message.type === 'player-state') {
      if (!socket.gameJoined) return;
      const now = Date.now();
      socket.stateTimes = socket.stateTimes.filter((time) => now - time < 1000);
      if (socket.stateTimes.length >= maxGameStatesPerSecond) return;
      socket.stateTimes.push(now);
      const playerState = cleanPlayerState(message.state, socket);
      if (!playerState) return;
      if (socket.dead && message.state.dead === false && now - socket.deadAt >= 1500) {
        socket.dead = false;
        socket.health = 100;
      }
      socket.playerState = { ...playerState, hp: socket.health, dead: socket.dead };
      broadcastGame(socket.room, { type: 'player-state', player: socket.playerState }, socket);
      return;
    }

    if (message.type === 'player-shot') {
      if (!socket.gameJoined) return;
      const now = Date.now();
      socket.shotTimes = socket.shotTimes.filter((time) => now - time < 1000);
      if (socket.shotTimes.length >= 40) return;
      socket.shotTimes.push(now);
      const { weapon } = message;
      const weaponCooldowns = [300,70,220,600,180,900,800,90,80,700,1000,250,800,200,1100,1200,50,1000,900,110,200];
      if (!Number.isInteger(weapon) || weapon < 0 || weapon > 20) return;
      if (now < (socket.weaponReadyAt || 0)) return;
      const x = finiteNumber(message.x, -10_000_000, 10_000_000, NaN);
      const y = finiteNumber(message.y, -100_000, 100_000, NaN);
      const ax = finiteNumber(message.ax, -10_000_000, 10_000_000, NaN);
      const ay = finiteNumber(message.ay, -100_000, 100_000, NaN);
      if (![x, y, ax, ay].every(Number.isFinite)) return;
      if (socket.playerState && Math.hypot(x - (socket.playerState.x + 16), y - (socket.playerState.y + 10)) > 110) return;
      socket.weaponReadyAt = now + weaponCooldowns[weapon] * 0.82;
      socket.lastShot = { weapon, at: now, x, y };
      broadcastGame(socket.room, { type: 'player-shot', id: socket.playerId, weapon, x, y, ax, ay }, socket);
      return;
    }

    if (message.type === 'player-hit') {
      if (!socket.gameJoined) return;
      const now = Date.now();
      socket.hitTimes = socket.hitTimes.filter((time) => now - time < 10_000);
      if (socket.hitTimes.length >= maxCombatEventsPerTenSeconds) return;
      socket.hitTimes.push(now);
      const victim = [...sockets.clients].find((client) => client.joined && client.gameJoined && client.room === socket.room && client.playerId === message.victimId);
      const weaponDamageCaps = [10,5,9,30,11,40,14,7,5,30,9,11,8,15,28,55,4,28,62,9,18];
      const weapon = message.weapon;
      const damage = finiteNumber(message.damage, 1, 100, 0);
      const shot = socket.lastShot;
      if (!victim || victim === socket || !damage || victim.dead || victim.infiniteHealth) return;
      if (!Number.isInteger(weapon) || weapon < 0 || weapon > 20 || !shot || shot.weapon !== weapon || now - shot.at > 1800 || now - shot.at < 0) return;
      if (damage > weaponDamageCaps[weapon]) return;
      if (!socket.playerState || !victim.playerState || Math.hypot(victim.playerState.x - shot.x, victim.playerState.y - shot.y) > 2600) return;
      socket.hitTargetTimes = socket.hitTargetTimes || new Map();
      if (now - (socket.hitTargetTimes.get(victim.playerId) || 0) < 75) return;
      socket.hitTargetTimes.set(victim.playerId, now);
      const state = gameRooms.get(socket.room);
      if (state && state.match && state.match.pvp === 0) return;
      if (state && state.match && state.match.pvp === 2 && socket.team === victim.team) return;
      victim.health = Math.max(0, victim.health - damage);
      const killed = victim.health === 0;
      if (killed) {
        victim.dead = true;
        victim.deadAt = now;
        if (state && state.match && state.match.ranked && !state.match.rankedFinished) {
          if (!state.rankedStats) state.rankedStats = new Map();
          const attackerStats = state.rankedStats.get(socket.accountId) || { kills: 0, deaths: 0 };
          const victimStats = state.rankedStats.get(victim.accountId) || { kills: 0, deaths: 0 };
          attackerStats.kills++;
          victimStats.deaths++;
          state.rankedStats.set(socket.accountId, attackerStats);
          state.rankedStats.set(victim.accountId, victimStats);
          updateRankedForSocket(socket, 24, 'kills');
          updateRankedForSocket(victim, -12, 'deaths');
          persistStore().catch((error) => console.error('Could not save ranked rating:', error));
        }
      }
      broadcastGame(socket.room, {
        type: 'player-hit',
        attackerId: socket.playerId,
        victimId: victim.playerId,
        hp: victim.health,
        killed
      });
      return;
    }

    if (message.type === 'custom-map') {
      if (!socket.gameJoined) return;
      const state = gameRooms.get(socket.room);
      if (!state || !state.match || state.hostId !== socket.playerId || state.match.mode !== 0 || !Array.isArray(message.tiles) || message.tiles.length > 5000) {
        send(socket, { type: 'error', message: 'Only the room host can synchronise a custom map in Sandbox.' });
        return;
      }
      const tiles = new Map();
      for (const item of message.tiles) {
        if (!item || !Number.isInteger(item.x) || Math.abs(item.x) > 1000000 || !Number.isInteger(item.y) || item.y < 0 || item.y >= 17 || !Number.isInteger(item.tile) || item.tile < 0 || item.tile > 37) continue;
        if (item.tile) tiles.set(`${item.y},${item.x}`, item.tile);
        if (tiles.size >= 5000) break;
      }
      const baseMap = Number.isInteger(message.baseMap) && message.baseMap >= 0 && message.baseMap <= 6 ? message.baseMap : state.match.map;
      state.match.map = baseMap;
      state.customMap = {
        name: typeof message.name === 'string' ? message.name.slice(0, 32) : 'Custom map',
        baseMap,
        min: Number.isInteger(message.min) ? Math.max(-1000000, Math.min(1000000, message.min)) : -30,
        max: Number.isInteger(message.max) ? Math.max(-1000000, Math.min(1000000, message.max)) : 59,
        tiles: [...tiles].map(([coordinate, tile]) => { const [y, x] = coordinate.split(',').map(Number); return { x, y, tile }; })
      };
      state.tiles = tiles;
      for (const client of sockets.clients) {
        if (!client.joined || !client.gameJoined || client.room !== socket.room) continue;
        client.health = 100;
        client.dead = false;
        client.playerState = null;
        send(client, { type: 'custom-map', map: state.customMap });
      }
      return;
    }

    if (message.type === 'tile-set') {
      if (!socket.gameJoined || !Number.isInteger(message.x) || Math.abs(message.x) > 1_000_000 || !Number.isInteger(message.y) || message.y < 0 || message.y >= 17 || !Number.isInteger(message.tile) || message.tile < 0 || message.tile > 37) return;
      const now = Date.now();
      socket.tileTimes = socket.tileTimes.filter((time) => now - time < 1000);
      if (socket.tileTimes.length >= 100) return;
      socket.tileTimes.push(now);
      const state = gameRooms.get(socket.room);
      const coordinate = `${message.y},${message.x}`;
      if (state) {
        if (state.tiles.size >= 5000 && !state.tiles.has(coordinate)) state.tiles.delete(state.tiles.keys().next().value);
        state.tiles.set(coordinate, message.tile);
        if (state.customMap) {
          state.customMap.tiles = [...state.tiles].map(([key, tile]) => {
            const [y, x] = key.split(',').map(Number);
            return { x, y, tile };
          });
        }
      }
      broadcastGame(socket.room, { type: 'tile-set', x: message.x, y: message.y, tile: message.tile }, socket);
      return;
    }

    if (message.type === 'environment-hit') {
      if (!socket.gameJoined || ![34, 35].includes(message.hazard)) return;
      const now = Date.now();
      if (now - (socket.environmentHitAt || 0) < 550) return;
      socket.environmentHitAt = now;
      if (socket.infiniteHealth || socket.dead) return;
      const damage = message.hazard === 34 ? 24 : 12;
      socket.health = Math.max(0, socket.health - damage);
      const killed = socket.health === 0;
      if (killed) { socket.dead = true; socket.deadAt = now; }
      broadcastGame(socket.room, { type: 'player-hit', attackerId: null, victimId: socket.playerId, hp: socket.health, killed, hazard: message.hazard === 34 ? 'lava' : 'acid' });
      return;
    }

    if (message.type === 'youtube-sync') {
      if (!socket.joined) { send(socket, { type: 'error', message: 'Join a room before sharing YouTube playback.' }); return; }
      const now = Date.now();
      socket.mediaTimes = (socket.mediaTimes || []).filter((time) => now - time < 1000);
      if (socket.mediaTimes.length >= 8) return;
      socket.mediaTimes.push(now);
      const action = message.action;
      if (action === 'load') {
        if (typeof message.videoId !== 'string' || !/^[A-Za-z0-9_-]{11}$/.test(message.videoId)) { send(socket, { type: 'error', message: 'That YouTube video ID is invalid.' }); return; }
        mediaRooms.set(socket.room, { videoId: message.videoId, updatedAt: now });
        broadcast(socket.room, { type: 'youtube-sync', action: 'load', videoId: message.videoId }, socket);
      } else if (action === 'stop') {
        mediaRooms.delete(socket.room);
        broadcast(socket.room, { type: 'youtube-sync', action: 'stop' }, socket);
      } else if (action === 'play' || action === 'pause') {
        const media = mediaRooms.get(socket.room);
        if (!media) return;
        media.updatedAt = now;
        broadcast(socket.room, { type: 'youtube-sync', action, videoId: media.videoId }, socket);
      } else send(socket, { type: 'error', message: 'Unsupported shared playback command.' });
      return;
    }

    if (message.type === 'game-leave') {
      leaveGame(socket);
      send(socket, { type: 'game-left' });
      return;
    }

    if (message.type !== 'chat' || !socket.joined) {
      send(socket, { type: 'error', message: 'Join the chat before sending messages.' });
      return;
    }

    const text = cleanText(message.text);
    if (!text || text.length > 500) {
      send(socket, { type: 'error', message: 'Messages must contain 1 to 500 characters.' });
      return;
    }

    const now = Date.now();
    socket.messageTimes = socket.messageTimes.filter((time) => now - time < messageWindowMs);
    if (socket.messageTimes.length >= maxMessagesPerWindow) {
      send(socket, { type: 'error', message: 'Please wait before sending more messages.' });
      return;
    }
    socket.messageTimes.push(now);

    broadcast(socket.room, {
      type: 'chat',
      name: socket.name,
      text,
      at: now
    });
  });

  socket.on('close', () => {
    removeRankedQueue(socket);
    leaveGame(socket);
    if (socket.joined) {
      broadcast(socket.room, { type: 'system', message: `${socket.name} left the chat.` });
    }
  });

  socket.on('error', (error) => {
    console.error('Chat socket error:', error.message);
  });
});

const heartbeatTimer = setInterval(() => {
  for (const socket of sockets.clients) {
    if (socket.isAlive === false) {
      socket.terminate();
      continue;
    }
    socket.isAlive = false;
    if (socket.readyState === WebSocket.OPEN) socket.ping();
  }
}, 30_000);
heartbeatTimer.unref();

server.on('error', (error) => {
  console.error('Chat server error:', error.message);
  process.exitCode = 1;
});

loadStore().then(() => {
  server.listen(port, host, () => {
    const address = server.address();
    const listeningPort = typeof address === 'object' && address ? address.port : port;
    console.log(`Gungame chat and account server listening on http://${host}:${listeningPort}`);
    console.log(`WebSocket endpoint: ws://${host}:${listeningPort}/chat?room=lobby`);
    console.log(`Account API endpoint: http://${host}:${listeningPort}/api`);
    console.log(`Allowed browser origins: ${[...allowedOrigins].join(', ')}`);
  });
}).catch((error) => {
  console.error('Could not load account data:', error);
  process.exitCode = 1;
});
