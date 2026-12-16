import { createServer } from 'node:http';
import { createHash, timingSafeEqual } from 'node:crypto';
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { isIP } from 'node:net';
import { resolve } from 'node:path';
import {
  advanceTimedVote, applyAction, authenticate, createRoom, expireSideRoomMembers, joinRoom,
  cancelUnfinishedManualBallot, isRoomOwner, nextVoteDeadline, projectRoom, RoomError, roomUsers, scopeLegacyChat, updateViewRevisions,
} from './lib/rooms.mjs';
import { getInstalledScript, getScripts, normalizeScript } from './lib/scripts.mjs';
import { createRoomPresence, createSideRoomPresence } from './lib/room-presence.mjs';
import { createVoiceGateway } from './lib/voice-gateway.mjs';
import { roleArt, communityContentLogo } from './public/role-art.mjs';

const publicRoot = new URL('./public/', import.meta.url);
const staticFiles = new Map([
  ['/app.mjs', ['app.mjs', 'text/javascript; charset=utf-8']],
  ['/ui.mjs', ['ui.mjs', 'text/javascript; charset=utf-8']],
  ['/room.mjs', ['room.mjs', 'text/javascript; charset=utf-8']],
  ['/room-users.mjs', ['room-users.mjs', 'text/javascript; charset=utf-8']],
  ['/pointing-vote.mjs', ['pointing-vote.mjs', 'text/javascript; charset=utf-8']],
  ['/reminder-ui.mjs', ['reminder-ui.mjs', 'text/javascript; charset=utf-8']],
  ['/reminder-presets.mjs', ['reminder-presets.mjs', 'text/javascript; charset=utf-8']],
  ['/role-art.mjs', ['role-art.mjs', 'text/javascript; charset=utf-8']],
  ['/voice.mjs', ['voice.mjs', 'text/javascript; charset=utf-8']],
  ['/voice-media.mjs', ['voice-media.mjs', 'text/javascript; charset=utf-8']],
  ['/voice-check.mjs', ['voice-check.mjs', 'text/javascript; charset=utf-8']],
  ['/voice-preferences.mjs', ['voice-preferences.mjs', 'text/javascript; charset=utf-8']],
  ['/voice-settings.mjs', ['voice-settings.mjs', 'text/javascript; charset=utf-8']],
  ['/spectator-audio.mjs', ['spectator-audio.mjs', 'text/javascript; charset=utf-8']],
  ['/setup-guide.mjs', ['setup-guide.mjs', 'text/javascript; charset=utf-8']],
  ['/role-bag.mjs', ['role-bag.mjs', 'text/javascript; charset=utf-8']],
  ['/night-card-data.mjs', ['night-card-data.mjs', 'text/javascript; charset=utf-8']],
  ['/seat-notes.mjs', ['seat-notes.mjs', 'text/javascript; charset=utf-8']],
  ['/seat-character-picker.mjs', ['seat-character-picker.mjs', 'text/javascript; charset=utf-8']],
  ['/resources.mjs', ['resources.mjs', 'text/javascript; charset=utf-8']],
  ['/styles.css', ['styles.css', 'text/css; charset=utf-8']],
  ['/clock.svg', ['clock.svg', 'image/svg+xml']],
  ['/scripts/deadly-penance-day.json', ['scripts/deadly-penance-day.json', 'application/json; charset=utf-8']],
  ...Object.values(roleArt).map(path => [path, [path.slice(1), 'image/webp']]),
  [communityContentLogo, [communityContentLogo.slice(1), 'image/png']],
]);
const pagePaths = new Set(['/', '/host', '/join', '/scripts', '/resources']);
const roomPath = /^\/room\/([a-z0-9]{6,16})\/?$/i;
const apiPath = /^\/api\/rooms\/([a-z0-9]{6,16})(?:\/(join|action|voice|presence|users))?$/i;
const maxBody = 256 * 1024;
const roomCookieMaxAge = 24 * 60 * 60;
const roomCookieName = code => 'clocktower_room_' + code;
const securityHeaders = {
  'Cache-Control': 'no-store',
  'Content-Security-Policy': "default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self'; connect-src 'self'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'",
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'no-referrer',
  'Permissions-Policy': 'camera=(), microphone=(), geolocation=()',
};
const mediaHeaders = {
  ...securityHeaders,
  'Content-Security-Policy': securityHeaders['Content-Security-Policy'] + "; media-src 'self' blob:",
  'Permissions-Policy': 'camera=(self), microphone=(self), geolocation=()',
};

function sendResponse(response, status, body, type = 'application/json; charset=utf-8') {
  const data = body === undefined ? undefined : Buffer.isBuffer(body) ? body : JSON.stringify(body);
  response.writeHead(status, { 'Content-Type': type });
  response.end(data);
}

function fail(status, message) {
  throw new RoomError(status, message);
}

function roomCookieToken(request, code) {
  const prefix = roomCookieName(code) + '=';
  const cookies = request.headers.cookie?.split(';').map(cookie => cookie.trim()).filter(cookie => cookie.startsWith(prefix));
  if (!cookies?.length) return undefined;
  return cookies.length === 1 ? cookies[0].slice(prefix.length) : null;
}

function cookieMember(room, token) {
  if (!token) return null;
  try {
    return authenticate(room, token);
  } catch (error) {
    if (error instanceof RoomError && error.status === 401) return null;
    throw error;
  }
}

function requireSameOriginMutation(request) {
  const site = request.headers['sec-fetch-site'];
  const origin = request.headers.origin;
  const host = request.headers.host;
  if ((site && site !== 'same-origin') || (origin && origin !== 'https://' + host && origin !== 'http://' + host)) {
    fail(403, 'Open the room directly to change the game.');
  }
}

async function readBody(request) {
  if (request.headers['content-type']?.split(';')[0].trim().toLowerCase() !== 'application/json') {
    fail(415, 'Send JSON with Content-Type application/json.');
  }
  if (Number(request.headers['content-length']) > maxBody) fail(413, 'This request is too large.');
  const chunks = [];
  let size = 0;
  // Leave the socket open long enough to return an error on oversized uploads.
  for await (const chunk of request.iterator({ destroyOnReturn: false })) {
    size += chunk.length;
    if (size > maxBody) fail(413, 'This request is too large.');
    chunks.push(chunk);
  }
  let data;
  try {
    data = JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } catch {
    fail(400, 'The request contains invalid JSON.');
  }
  if (!data || typeof data !== 'object' || Array.isArray(data)) fail(400, 'Send a JSON object.');
  return data;
}

function scriptFrom(value) {
  try {
    return normalizeScript(value);
  } catch (error) {
    fail(400, error.message);
  }
}

function storeAt(dataDir, ttlHours) {
  mkdirSync(dataDir, { recursive: true, mode: 0o700 });
  const filename = resolve(dataDir, 'rooms.json');
  const temporary = resolve(dataDir, 'rooms.json.tmp');
  let rooms = new Map();
  try {
    const saved = JSON.parse(readFileSync(filename, 'utf8'));
    if (saved.version !== 1 || !Array.isArray(saved.rooms)) throw new Error('Unrecognised room storage format.');
    rooms = new Map(saved.rooms.map(room => [room.code.toUpperCase(), room]));
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }
  function active(room) {
    return Date.now() - new Date(room.updatedAt).getTime() < ttlHours * 3_600_000;
  }
  function commit(next) {
    writeFileSync(temporary, JSON.stringify({ version: 1, rooms: [...next.values()] }), { mode: 0o600, flush: true });
    renameSync(temporary, filename);
    rooms = next;
  }
  function sweep() {
    const expired = [...rooms.values()].filter(room => !active(room));
    if (expired.length) commit(new Map([...rooms].filter(([, room]) => active(room))));
    return expired;
  }
  sweep();
  let migrated = false;
  for (const room of rooms.values()) {
    const cancelled = cancelUnfinishedManualBallot(room);
    const scopedChat = scopeLegacyChat(room);
    if (!cancelled && !scopedChat && room.revealed !== true) continue;
    // Invalidate snapshots that older clients could still have on screen.
    if (room.revealed === true) delete room.revealed;
    room.revision++;
    for (const member of room.members) {
      if (member.viewRevision !== undefined) member.viewRevision++;
    }
    migrated = true;
  }
  if (migrated) commit(rooms);
  return {
    get(code) {
      const room = rooms.get(code);
      if (!room || !active(room)) fail(404, 'This room was not found or has expired.');
      return room;
    },
    codes() {
      return new Set([...rooms].filter(([, room]) => active(room)).map(([code]) => code));
    },
    save(code, room) {
      const next = new Map(rooms);
      if (room) next.set(code, room);
      else next.delete(code);
      commit(next);
    },
    sweep,
  };
}

function positiveInt(value, fallback, max) {
  const number = Number(value ?? fallback);
  if (!Number.isInteger(number) || number < 1 || number > max) {
    throw new Error('Expected a positive integer configuration value up to ' + max + '.');
  }
  return number;
}

export function createApp({
  dataDir = resolve(process.env.DATA_DIR || './data'),
  ttlHours = positiveInt(process.env.ROOM_TTL_HOURS, 168, 8760),
  maxRooms = positiveInt(process.env.MAX_ROOMS, 40, 200),
  trustCloudflareIp = process.env.TRUST_CLOUDFLARE_IP === 'true',
  hostGamePassword = process.env.HOST_GAME_PASSWORD || '',
  requireHostGamePassword = process.env.HOST_GAME_PASSWORD_REQUIRED === 'true',
  presenceGraceMs = 8_000,
  emptyRoomGraceMs = 300_000,
} = {}) {
  if (requireHostGamePassword && !hostGamePassword) throw new Error('Set HOST_GAME_PASSWORD before starting this deployment.');
  const hostingPasswordHash = hostGamePassword ? createHash('sha256').update(hostGamePassword).digest() : null;
  const store = storeAt(dataDir, ttlHours);
  const voiceGateway = createVoiceGateway(store.get, process.env, room => sideRoomPresence.observe(room));
  const voteTimers = new Map();

  function clearVoteTimer(code) {
    clearTimeout(voteTimers.get(code));
    voteTimers.delete(code);
  }

  function scheduleVote(room, retryDelay = 0) {
    const { code } = room;
    clearVoteTimer(code);
    const deadline = nextVoteDeadline(room);
    if (deadline === null) return;
    const timer = setTimeout(() => {
      voteTimers.delete(code);
      let saved;
      try {
        saved = store.get(code);
        if (settleVote(saved) === saved) scheduleVote(saved);
      } catch (error) {
        if (error instanceof RoomError && error.status === 404) return;
        console.error('Vote clock update failed.', error);
        if (saved) scheduleVote(saved, 1_000);
      }
    }, Math.max(1, retryDelay, deadline - Date.now()));
    timer.unref();
    voteTimers.set(code, timer);
  }

  function settleVote(previous) {
    const deadline = nextVoteDeadline(previous);
    const now = Date.now();
    if (deadline === null || deadline > now) return previous;
    const room = structuredClone(previous);
    advanceTimedVote(room, now);
    updateViewRevisions(previous, room, voiceGateway?.viewScope);
    store.save(room.code, room);
    presence.reconcile(room);
    scheduleVote(room);
    if (previous.nomination && !room.nomination) void voiceGateway?.reconcile(previous, room);
    return room;
  }

  const presence = createRoomPresence({
    emptyRoomGraceMs,
    memberPresenceGraceMs: presenceGraceMs,
    changed: code => sideRoomPresence.refresh(code),
    expire(code) {
      let room;
      try {
        room = store.get(code);
      } catch (error) {
        if (error instanceof RoomError && error.status === 404) return;
        throw error;
      }
      closeSavedRoom(room)?.catch(error => console.error('Expired room voice cleanup failed.', error));
    },
  });
  function roomConnected(room, member, options) {
    return presence.hasStream(room, member, options) || Boolean(voiceGateway?.isConnected(room, member));
  }
  const memberActivity = new Map();
  function noteMemberActivity(room, member) {
    let activity = memberActivity.get(room.code);
    if (!activity) {
      activity = new Map();
      memberActivity.set(room.code, activity);
    }
    activity.set(member.id, Date.now() + presenceGraceMs);
    return activity;
  }
  function offlineLobbyPlayers(room) {
    const activity = memberActivity.get(room.code);
    const now = Date.now();
    // Members who have not been observed by this server may still be reconnecting after a restart.
    return new Set(room.members.filter(member => member.kind === 'player' && activity?.get(member.id) <= now
      && !roomConnected(room, member) && presence.pollDeadline(room, member) <= now).map(({ id }) => id));
  }
  const sideRoomPresence = createSideRoomPresence({
    getRoom: store.get,
    graceMs: presenceGraceMs,
    connected: (room, member) => roomConnected(room, member, { participantOnly: room.phase !== 'lobby' }),
    pollDeadline: presence.pollDeadline,
    expire(previous, playerIds) {
      const room = structuredClone(previous);
      if (!expireSideRoomMembers(room, playerIds)) return;
      updateViewRevisions(previous, room, voiceGateway?.viewScope);
      store.save(room.code, room);
      presence.reconcile(room);
      sideRoomPresence.observe(room);
      void voiceGateway?.reconcile(previous, room);
    },
  });
  function closeSavedRoom(room) {
    store.save(room.code, null);
    clearVoteTimer(room.code);
    memberActivity.delete(room.code);
    presence.remove(room.code);
    sideRoomPresence.remove(room.code);
    return voiceGateway?.reconcile(room, null);
  }
  const headers = voiceGateway ? mediaHeaders : securityHeaders;
  function setSecurityHeaders(response, responseHeaders = headers) {
    for (const [name, value] of Object.entries(responseHeaders)) response.setHeader(name, value);
    const host = response.req.headers.host;
    if (voiceGateway && /^[a-z0-9.-]+(?::\d{1,5})?$/i.test(host ?? '')) {
      response.setHeader('Content-Security-Policy', responseHeaders['Content-Security-Policy']
        .replace("connect-src 'self'", "connect-src 'self' ws://" + host + ' wss://' + host));
    }
  }
  function reply(response, status, body, type, responseHeaders) {
    setSecurityHeaders(response, responseHeaders);
    return sendResponse(response, status, body, type);
  }
  function projection(room, member) {
    const state = projectRoom(room, member);
    if (state.timerEndsAt || state.nomination?.clock || state.riot?.deadlineAt) state.serverTime = Date.now();
    state.voice.enabled = Boolean(voiceGateway);
    state.voice.mediaKey = voiceGateway?.mediaScope(room, member) ?? null;
    const broadcast = voiceGateway?.spectatorAudioGrant(room, member);
    if (broadcast) {
      state.voice.broadcastKey = broadcast.scope;
      if (!broadcast.listen) state.voice.spectatorListeners = broadcast.audienceSize;
    }
    return state;
  }
  function setRoomCookie(response, code, token = '') {
    const request = response.req;
    const secure = request.socket.encrypted || (trustCloudflareIp && request.headers['x-forwarded-proto'] === 'https');
    const maxAge = token ? Math.min(roomCookieMaxAge, ttlHours * 3600) : 0;
    response.setHeader('Set-Cookie', `${roomCookieName(code)}=${token}; Path=/api/rooms/${code}; Max-Age=${maxAge}; HttpOnly; SameSite=Strict${secure ? '; Secure' : ''}`);
  }
  function roomSession(request, response, code) {
    const token = roomCookieToken(request, code);
    if (request.method !== 'GET') requireSameOriginMutation(request);
    try {
      const saved = store.get(code);
      const member = authenticate(saved, token);
      const room = settleVote(saved);
      return {
        room, member: room === saved ? member : room.members.find(candidate => candidate.id === member.id),
      };
    } catch (error) {
      if (token !== undefined && error instanceof RoomError
        && (error.status === 404 || error.status === 401)) setRoomCookie(response, code);
      throw error;
    }
  }
  const scripts = getScripts();
  const limits = new Map();
  const assets = new Map([...staticFiles].map(([route, [filename, type]]) => [
    route, [readFileSync(new URL(filename, publicRoot)), type],
  ]));
  if (voiceGateway) {
    const browserSdk = new URL('./node_modules/livekit-client/dist/livekit-client.umd.js', import.meta.url);
    assets.set('/livekit-client.umd.js', [readFileSync(browserSdk), 'text/javascript; charset=utf-8']);
  }
  const index = readFileSync(new URL('index.html', publicRoot));

  function rateLimit(request, group, max, {
    windowMs = 60_000, message = 'Too many requests. Try again in a minute.', commit,
  } = {}) {
    const now = Date.now();
    const connectingIp = request.headers['cf-connecting-ip'];
    const address = trustCloudflareIp && typeof connectingIp === 'string' && isIP(connectingIp)
      ? connectingIp : request.socket.remoteAddress;
    const key = group + ':' + address;
    const previous = limits.get(key);
    const active = previous && previous.until > now;
    if (active && previous.count >= max) {
      const error = new RoomError(429, message);
      error.retryAfter = Math.ceil((previous.until - now) / 1000);
      throw error;
    }
    if (!active && limits.size >= 10_000) fail(429, 'The server is busy. Try again in a minute.');
    commit?.();
    if (active) previous.count++;
    else limits.set(key, { count: 1, until: now + windowMs });
  }

  const server = createServer({ requestTimeout: 15_000, headersTimeout: 10_000 }, async (request, response) => {
    try {
      const url = new URL(request.url, 'http://localhost');
      const path = url.pathname;
      const method = request.method;
      if (method === 'GET' && path === '/health') return reply(response, 200, { ok: true });
      if (method === 'GET' && path === '/api/config') {
        return reply(response, 200, { hostPasswordRequired: Boolean(hostingPasswordHash) });
      }
      if (method === 'GET' && path === '/api/scripts') return reply(response, 200, { scripts });
      if (method === 'GET' && path.startsWith('/media/')) {
        if (!voiceGateway) return reply(response, 404);
        return reply(response, await voiceGateway.validate(url), undefined, 'text/plain; charset=utf-8');
      }
      if (method === 'POST' && path === '/api/rooms') {
        requireSameOriginMutation(request);
        rateLimit(request, 'host-attempt', 12, { message: 'Too many hosting attempts. Wait a minute and try again.' });
        const data = await readBody(request);
        if (hostingPasswordHash) {
          const attempted = typeof data.hostPassword === 'string' ? data.hostPassword : '';
          const attemptedHash = createHash('sha256').update(attempted).digest();
          if (!timingSafeEqual(hostingPasswordHash, attemptedHash)) fail(403, 'Enter the correct hosting password.');
        }
        const codes = store.codes();
        if (codes.size >= maxRooms) fail(503, 'This instance has reached its room limit.');
        const script = data.script === undefined ? scripts[0] : scriptFrom(data.script);
        const { room, token } = createRoom({
          name: data.name, hostName: data.hostName, script, manualSeating: data.manualSeating,
        }, codes);
        rateLimit(request, 'create', 6, {
          windowMs: 3_600_000,
          message: 'Too many games created in the past hour. Use an existing room or try again later.',
          commit: () => store.save(room.code.toUpperCase(), room),
        });
        setRoomCookie(response, room.code, token);
        return reply(response, 201, { room: projection(room, authenticate(room, token)) });
      }

      const match = apiPath.exec(path);
      if (match) {
        const code = match[1].toUpperCase();
        const endpoint = match[2];
        if (method === 'POST' && endpoint === 'join') {
          requireSameOriginMutation(request);
          rateLimit(request, 'join', 60);
          const data = await readBody(request);
          const previous = store.get(code);
          if (cookieMember(previous, roomCookieToken(request, code))) {
            fail(409, 'This browser is already in the room. Open the room to resume your session.');
          }
          const room = structuredClone(previous);
          const { token } = joinRoom(room, { name: data.name, spectator: data.spectator === true });
          updateViewRevisions(previous, room, voiceGateway?.viewScope);
          store.save(code, room);
          presence.reconcile(room);
          const member = authenticate(room, token);
          noteMemberActivity(room, member);
          setRoomCookie(response, code, token);
          return reply(response, 201, { room: projection(room, member) });
        }

        if (method === 'GET' && !endpoint) {
          const { room, member } = roomSession(request, response, code);
          const since = url.searchParams.get('since');
          if (since !== null && url.searchParams.get('presence') === '0') {
            requireSameOriginMutation(request);
            presence.notePoll(room, member);
          }
          noteMemberActivity(room, member);
          if (since === String(member.viewRevision ?? room.revision)) return reply(response, 204);
          return reply(response, 200, { room: projection(room, member) });
        }
        if (method === 'GET' && endpoint === 'presence') {
          requireSameOriginMutation(request);
          rateLimit(request, 'presence', 240);
          const { room, member } = roomSession(request, response, code);
          setSecurityHeaders(response);
          if (!presence.open(room, member, response, url.searchParams.get('since'))) fail(429, 'Too many tabs are connected to this room.');
          const activity = noteMemberActivity(room, member);
          response.once('close', () => {
            if (memberActivity.get(code) === activity && activity.has(member.id)) {
              activity.set(member.id, Date.now() + presenceGraceMs);
            }
          });
          return;
        }
        if (method === 'GET' && endpoint === 'voice') {
          requireSameOriginMutation(request);
          rateLimit(request, 'voice', 240);
          if (!voiceGateway) fail(503, 'Voice and video are disabled on this server.');
          const { room, member } = roomSession(request, response, code);
          const check = url.searchParams.get('check') === '1';
          if (check) rateLimit(request, 'voice-check', 20);
          return reply(response, 200, await voiceGateway.credentials(room, member, url.searchParams.get('channel'), { check }));
        }
        if (method === 'GET' && endpoint === 'users') {
          const { room, member } = roomSession(request, response, code);
          const activity = memberActivity.get(code);
          const now = Date.now();
          return reply(response, 200, { users: roomUsers(room, member, candidate =>
            presence.hasStream(room, candidate, { participantOnly: false })
            || voiceGateway?.isConnected(room, candidate) || activity?.get(candidate.id) > now) });
        }
        if (method === 'POST' && endpoint === 'action') {
          rateLimit(request, 'action', 360);
          // Read the body first so two concurrent requests always mutate the latest saved room.
          const action = await readBody(request);
          const { room: previous, member: actor } = roomSession(request, response, code);
          const room = structuredClone(previous);
          const member = room.members.find(candidate => candidate.id === actor.id);
          if (action.type === 'script') {
            if (member.kind !== 'host') fail(403, 'Only the Storyteller can change the script.');
            if (action.presetId === undefined) action.script = scriptFrom(action.script);
            else {
              action.script = getInstalledScript(action.presetId);
              if (!action.script) fail(400, 'Choose an installed script.');
            }
          }
          const roomPresent = action.type !== 'voiceRespond' || roomConnected(previous, actor)
            || presence.pollDeadline(previous, actor) > Date.now();
          const offlinePlayerIds = action.type === 'clearSeats' && action.emptyOnly === true && actor.kind === 'host'
            ? offlineLobbyPlayers(previous) : undefined;
          applyAction(room, member, action, { roomPresent, offlinePlayerIds });
          updateViewRevisions(previous, room, voiceGateway?.viewScope);
          store.save(code, room);
          noteMemberActivity(room, member);
          if (action.type === 'removeMember') memberActivity.get(code)?.delete(action.playerId);
          scheduleVote(room);
          presence.reconcile(room);
          sideRoomPresence.observe(room);
          await voiceGateway?.reconcile(previous, room);
          return reply(response, 200, { room: projection(room, member) });
        }
        if (method === 'DELETE' && !endpoint) {
          rateLimit(request, 'action', 360);
          const { room: previous, member } = roomSession(request, response, code);
          if (!isRoomOwner(previous, member)) fail(403, 'Only the room owner can close the room.');
          await closeSavedRoom(previous);
          setRoomCookie(response, code);
          return reply(response, 204);
        }
      }

      if (method === 'GET') {
        const asset = assets.get(path);
        if (asset) return reply(response, 200, ...asset);
        const pagePath = path.replace(/\/+$/, '') || '/';
        if (pagePaths.has(pagePath)) return reply(response, 200, index, 'text/html; charset=utf-8', securityHeaders);
        if (roomPath.test(path)) return reply(response, 200, index, 'text/html; charset=utf-8', headers);
        if (!path.startsWith('/api/')) return reply(response, 404, index, 'text/html; charset=utf-8');
      }
      return reply(response, 404, { error: 'This endpoint was not found.' });
    } catch (error) {
      if (error instanceof RoomError) {
        if (error.retryAfter !== undefined) response.setHeader('Retry-After', error.retryAfter);
        if (error.status === 413 || error.status === 415) {
          response.setHeader('Connection', 'close');
          request.resume();
        }
        return reply(response, error.status, { error: error.message });
      }
      console.error(error);
      return reply(response, 500, { error: 'The server could not complete this request.' });
    }
  });
  voiceGateway?.connect(server);
  for (const code of store.codes()) {
    const room = store.get(code);
    sideRoomPresence.observe(room);
    scheduleVote(room);
  }
  const cleanup = setInterval(() => {
    const now = Date.now();
    for (const [key, value] of limits) if (value.until <= now) limits.delete(key);
    try {
      for (const room of store.sweep()) {
        clearVoteTimer(room.code);
        memberActivity.delete(room.code);
        presence.remove(room.code);
        sideRoomPresence.remove(room.code);
        void voiceGateway?.reconcile(room, null);
      }
    } catch (error) {
      console.error('Room cleanup failed.', error);
    }
  }, 60_000);
  cleanup.unref();
  server.on('close', () => {
    clearInterval(cleanup);
    for (const code of voteTimers.keys()) clearVoteTimer(code);
    memberActivity.clear();
    presence.close();
    sideRoomPresence.close();
  });
  return server;
}

if (import.meta.main) {
  const host = process.env.HOST || '127.0.0.1';
  const port = positiveInt(process.env.PORT, 8080, 65_535);
  const server = createApp();
  server.listen(port, host, () => {
    console.log('Clocktower Rooms is listening at http://' + host + ':' + port);
  });
}
