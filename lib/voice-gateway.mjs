import { createHash, randomUUID } from 'node:crypto';
import { request as httpRequest } from 'node:http';
import { request as httpsRequest } from 'node:https';
import { createRequire } from 'node:module';
import { setTimeout as delay } from 'node:timers/promises';
import { RoomError, voiceRoomFor } from './rooms.mjs';
import { nominationSpeakers } from './nomination-audio.mjs';

const require = createRequire(import.meta.url);
const scopePattern = /^clocktower_([A-Z0-9]{6,16})_(?:town|(?:(?:check|listen)_)?[a-f0-9]{32})$/;
const checkScope = scope => /_check_[a-f0-9]{32}$/.test(scope);
const listenerScope = scope => /_listen_[a-f0-9]{32}$/.test(scope);
const signalPath = /^\/media\/rtc(?:\/v1)?$/;
const validatePath = /^\/media\/rtc(?:\/v1)?\/validate$/;

export function mediaScope(room, member) {
  const channel = voiceRoomFor(room, member);
  if (!channel) return null;
  const prefix = 'clocktower_' + room.code + '_';
  const speakers = channel.id === 'town-square' ? nominationSpeakers(room) : undefined;
  if (channel.id === 'town-square' && !channel.generation && !speakers) return prefix + 'town';

  // A changed private audience gets a separate media room. A cached LiveKit
  // token can never take its holder into a room with a different audience.
  const audience = JSON.stringify([channel.id, channel.generation ?? 0, ...(channel.memberIds ?? []).toSorted(),
    ...(speakers ? [[room.nomination.id, ...speakers]] : [])]);
  const digest = createHash('sha256').update(audience).digest('hex').slice(0, 32);
  return prefix + digest;
}

function spectatorAudioAudience(room) {
  if (room?.phase !== 'day') return null;
  const listeners = room.members.filter(({ kind, spectatorListening }) =>
    kind === 'spectator' && spectatorListening === true).map(({ id }) => id).sort();
  if (!listeners.length) return null;
  const speakers = nominationSpeakers(room);
  const broadcasters = room.members.filter(member => member.kind !== 'spectator' && !member.vacant
    && (!speakers || speakers.includes(member.id))
    && voiceRoomFor(room, member)?.id === 'town-square').map(({ id }) => id).sort();
  const digest = createHash('sha256')
    .update(JSON.stringify([room.gameId, room.day, room.voiceEpoch, listeners, broadcasters])).digest('hex').slice(0, 32);
  return { scope: 'clocktower_' + room.code + '_listen_' + digest, listeners, broadcasters };
}

export function spectatorAudioGrant(room, member) {
  const audience = spectatorAudioAudience(room);
  if (!audience) return null;
  const { scope, listeners, broadcasters } = audience;
  if (listeners.includes(member.id)) return { scope, listen: true };
  if (broadcasters.includes(member.id)) return { scope, listen: false, audienceSize: listeners.length };
  return null;
}

function audiences(room) {
  const result = new Map();
  for (const member of room?.members ?? []) {
    const scope = mediaScope(room, member);
    if (!scope) continue;
    if (!result.has(scope)) result.set(scope, new Set());
    result.get(scope).add(member.id);
  }
  const broadcast = spectatorAudioAudience(room);
  if (broadcast) result.set(broadcast.scope, new Set([...broadcast.listeners, ...broadcast.broadcasters]));
  return result;
}

function statusLine(status, label) {
  return 'HTTP/1.1 ' + status + ' ' + label + '\r\nConnection: close\r\nContent-Length: 0\r\n\r\n';
}

export function createVoiceGateway(getRoom, env = process.env, onPresenceChange = () => {}) {
  const { LIVEKIT_URL, LIVEKIT_API_KEY, LIVEKIT_API_SECRET } = env;
  if (!LIVEKIT_URL && !LIVEKIT_API_KEY && !LIVEKIT_API_SECRET) return null;
  if (!LIVEKIT_URL || !LIVEKIT_API_KEY || !LIVEKIT_API_SECRET || LIVEKIT_API_SECRET.length < 32) {
    throw new Error('Configure LIVEKIT_URL, LIVEKIT_API_KEY and a LiveKit secret of at least 32 characters.');
  }
  const origin = new URL(LIVEKIT_URL);
  if (!['http:', 'https:'].includes(origin.protocol) || origin.username || origin.password || origin.pathname !== '/' || origin.search || origin.hash) {
    throw new Error('LIVEKIT_URL must be the internal LiveKit HTTP or HTTPS origin.');
  }
  const { AccessToken, RoomServiceClient, TokenVerifier, TrackSource } = require('livekit-server-sdk');
  const verifier = new TokenVerifier(LIVEKIT_API_KEY, LIVEKIT_API_SECRET);
  const livekit = new RoomServiceClient(origin.origin, LIVEKIT_API_KEY, LIVEKIT_API_SECRET, { requestTimeout: 3 });
  const sockets = new Set();
  let closed = false;

  function roomForScope(scope) {
    const code = scopePattern.exec(scope)?.[1];
    if (!code) return null;
    try {
      return getRoom(code);
    } catch (error) {
      if (error instanceof RoomError) return null;
      throw error;
    }
  }

  function authorised(scope, identity) {
    const room = roomForScope(scope);
    const member = room?.members.find(member => member.id === identity);
    if (!member) return false;
    if (listenerScope(scope)) return spectatorAudioGrant(room, member)?.scope === scope;
    const current = mediaScope(room, member);
    return checkScope(scope) ? room.phase === 'lobby' && current !== null : current === scope;
  }

  function isConnected(room, member) {
    const scope = mediaScope(room, member) ?? spectatorAudioGrant(room, member)?.scope;
    for (const connection of sockets) {
      if (connection.active && connection.identity === member.id && connection.scope === scope) return true;
    }
    return false;
  }

  async function retire(scope, identity) {
    for (const pause of [0, 250]) {
      if (pause) await delay(pause);
      if (identity ? authorised(scope, identity) : audiences(roomForScope(scope)).has(scope)) return;
      try {
        if (identity) await livekit.removeParticipant(scope, identity);
        else await livekit.deleteRoom(scope);
        return;
      } catch (error) {
        if (error.code === 'not_found' || error.status === 404) return;
        if (pause) throw error;
      }
    }
  }

  async function verify(url) {
    const token = url.searchParams.get('access_token');
    if (!token || token.length > 8192 || url.searchParams.getAll('access_token').length !== 1) return null;
    let claims;
    try {
      claims = await verifier.verify(token, 5);
    } catch {
      return null;
    }
    const scope = claims.video?.room;
    if (!claims.sub || !claims.video?.roomJoin || typeof scope !== 'string' || !authorised(scope, claims.sub)) return null;
    return { scope, identity: claims.sub };
  }

  function target(url) {
    return new URL(url.pathname.slice('/media'.length) + url.search, origin);
  }

  function connect(server) {
    server.on('upgrade', (request, socket, head) => {
      socket.on('error', () => socket.destroy());
      void upgrade(request, socket, head).catch(() => {
        if (!socket.destroyed) socket.end(statusLine(502, 'Bad Gateway'));
      });
    });
    server.on('close', () => {
      closed = true;
      for (const connection of sockets) connection.close();
    });
  }

  async function upgrade(request, socket, head) {
    const url = new URL(request.url, 'http://localhost');
    if (request.method !== 'GET' || !signalPath.test(url.pathname) ||
      request.headers.upgrade?.toLowerCase() !== 'websocket' || !request.headers['sec-websocket-key']) {
      socket.end(statusLine(404, 'Not Found'));
      return;
    }
    const auth = await verify(url);
    if (!auth) {
      socket.end(statusLine(401, 'Unauthorized'));
      return;
    }
    if (socket.destroyed) return;

    const send = origin.protocol === 'https:' ? httpsRequest : httpRequest;
    const upstream = send(target(url), {
      headers: {
        Connection: 'Upgrade', Upgrade: 'websocket',
        'Sec-WebSocket-Key': request.headers['sec-websocket-key'],
        'Sec-WebSocket-Version': request.headers['sec-websocket-version'] ?? '13',
      },
      timeout: 8000,
    });
    socket.once('close', () => upstream.destroy());
    upstream.once('timeout', () => upstream.destroy());
    upstream.once('error', () => { if (!socket.destroyed) socket.end(statusLine(502, 'Bad Gateway')); });
    upstream.once('response', response => {
      response.resume();
      if (!socket.destroyed) socket.end(statusLine(response.statusCode ?? 502, 'LiveKit rejected the connection'));
    });
    upstream.once('upgrade', (response, peer, upstreamHead) => {
      if (closed || socket.destroyed || !authorised(auth.scope, auth.identity)) {
        peer.destroy();
        if (!socket.destroyed) socket.end(statusLine(401, 'Unauthorized'));
        return;
      }
      peer.setTimeout(0);
      const close = () => {
        if (!sockets.delete(connection)) return;
        socket.destroy();
        peer.destroy();
        const room = !closed && roomForScope(auth.scope);
        if (room) onPresenceChange(room);
      };
      const connection = { ...auth, get active() { return !socket.destroyed && !peer.destroyed; }, close };
      sockets.add(connection);
      const room = roomForScope(auth.scope);
      if (room) onPresenceChange(room);
      socket.once('end', close);
      socket.once('close', close);
      peer.once('end', close);
      peer.once('close', close);
      peer.once('error', close);
      const upgradeHeaders = [];
      for (let index = 0; index < response.rawHeaders.length; index += 2) {
        upgradeHeaders.push(response.rawHeaders[index] + ': ' + response.rawHeaders[index + 1]);
      }
      socket.write('HTTP/1.1 101 Switching Protocols\r\n' + upgradeHeaders.join('\r\n') + '\r\n\r\n');
      if (upstreamHead.length) socket.write(upstreamHead);
      if (head.length) peer.write(head);
      socket.pipe(peer);
      peer.pipe(socket);
    });
    upstream.end();
  }

  return {
    connect,
    mediaScope,
    spectatorAudioGrant,
    viewScope(room, member) {
      return [mediaScope(room, member), spectatorAudioGrant(room, member)?.scope].join(':');
    },
    isConnected,
    async credentials(room, member, expectedScope, { check = false } = {}) {
      const broadcast = !check && listenerScope(expectedScope ?? '') && spectatorAudioGrant(room, member);
      const scope = broadcast?.scope ?? mediaScope(room, member);
      if (!scope || scope !== expectedScope) throw new RoomError(409, 'Your voice room changed. Try again.');
      if (check && room.phase !== 'lobby') throw new RoomError(409, 'Check voice before the game starts.');
      // A temporary room gives the check a separate LiveKit session.
      const targetScope = check ? 'clocktower_' + room.code + '_check_' + randomUUID().replaceAll('-', '') : scope;
      const channel = voiceRoomFor(room, member);
      const speakers = !broadcast && channel?.id === 'town-square' ? nominationSpeakers(room) : undefined;
      const anonymous = broadcast?.listen || channel?.kind === 'spectator';
      const access = new AccessToken(LIVEKIT_API_KEY, LIVEKIT_API_SECRET, {
        identity: member.id, name: anonymous ? 'Spectator' : member.name, ttl: check ? '30s' : '2m',
      });
      access.addGrant({
        room: targetScope, roomJoin: true, canPublishData: false,
        ...(broadcast
          ? { canSubscribe: broadcast.listen, canPublish: !broadcast.listen,
            ...(!broadcast.listen && { canPublishSources: [TrackSource.MICROPHONE] }) }
          : { canSubscribe: !check, canPublish: !check,
            ...(!check && { canPublishSources: member.kind === 'spectator' ? [TrackSource.MICROPHONE]
              : speakers && !speakers.includes(member.id) ? [TrackSource.CAMERA] : [TrackSource.MICROPHONE, TrackSource.CAMERA] }) }),
      });
      const token = await access.toJwt();
      if (!authorised(targetScope, member.id) || !authorised(scope, member.id)) {
        throw new RoomError(409, 'Your voice room changed. Try again.');
      }
      return { path: '/media', token, channelId: scope };
    },
    async validate(url) {
      if (!validatePath.test(url.pathname)) return 404;
      if (!await verify(url)) return 401;
      try {
        const response = await fetch(target(url), { redirect: 'manual', signal: AbortSignal.timeout(3000) });
        await response.body?.cancel();
        return response.status;
      } catch {
        return 502;
      }
    },
    async reconcile(previous, next) {
      const before = audiences(previous);
      const after = audiences(next);
      const cleanup = [];
      for (const connection of sockets) {
        if (checkScope(connection.scope)) {
          if (scopePattern.exec(connection.scope)?.[1] === previous?.code && !authorised(connection.scope, connection.identity)) {
            connection.close();
            cleanup.push(retire(connection.scope));
          }
        } else if (before.has(connection.scope) && !after.get(connection.scope)?.has(connection.identity)) connection.close();
      }
      for (const [scope, identities] of before) {
        const remaining = after.get(scope);
        if (!remaining) {
          cleanup.push(retire(scope));
        } else {
          for (const identity of identities) if (!remaining.has(identity)) cleanup.push(retire(scope, identity));
        }
      }
      const results = await Promise.allSettled(cleanup);
      if (results.some(result => result.status === 'rejected')) {
        console.error('LiveKit could not disconnect an outdated voice session.');
      }
    },
  };
}
