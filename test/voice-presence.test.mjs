import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { existsSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { createServer, request } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { createApp } from '../server.mjs';

const voiceSdkInstalled = existsSync(new URL('../node_modules/livekit-client/dist/livekit-client.umd.js', import.meta.url));

async function listen(server) {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return 'http://127.0.0.1:' + server.address().port;
}

function close(server) {
  return new Promise((resolve, reject) => {
    server.close(error => error ? reject(error) : resolve());
  });
}

test('signalling presence protects side rooms during reconnect and clears vacancies', {
  skip: !voiceSdkInstalled && 'Install the media SDK dependencies to run the voice integration test.',
  timeout: 15_000,
}, async t => {
  const dataDir = await mkdtemp(join(tmpdir(), 'clocktower-presence-'));
  const upstream = createServer((_req, response) => {
    response.writeHead(404, { 'Content-Type': 'application/json' }).end('{"code":"not_found","msg":"Room not found"}');
  });
  const peers = new Set();
  const clients = new Set();
  let server;
  let origin;
  const original = {};
  t.after(async () => {
    for (const socket of [...clients, ...peers]) socket.destroy();
    if (server?.listening) await close(server);
    if (upstream.listening) await close(upstream);
    for (const [name, value] of Object.entries(original)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
    await rm(dataDir, { recursive: true, force: true });
  });
  upstream.on('upgrade', (_req, peer) => {
    peers.add(peer);
    peer.once('close', () => peers.delete(peer));
    peer.once('end', () => peer.destroy());
    peer.on('error', () => peer.destroy());
    peer.write('HTTP/1.1 101 Switching Protocols\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n\r\n');
    peer.resume();
  });
  const config = {
    LIVEKIT_URL: await listen(upstream), LIVEKIT_API_KEY: 'voice-test-key', LIVEKIT_API_SECRET: randomBytes(32).toString('hex'),
  };
  for (const [name, value] of Object.entries(config)) {
    original[name] = process.env[name];
    process.env[name] = value;
  }
  t.mock.timers.enable({ apis: ['Date', 'setInterval'], now: Date.now() });
  async function startApp() {
    server = createApp({ dataDir, ttlHours: 1, maxRooms: 3 });
    origin = await listen(server);
  }
  await startApp();

  async function api(path, { cookie, body, expected = 200 } = {}) {
    const response = await fetch(origin + path, {
      method: body ? 'POST' : 'GET', signal: AbortSignal.timeout(4000),
      headers: { ...(cookie && { Cookie: cookie }), ...(body && { 'Content-Type': 'application/json' }) },
      body: body && JSON.stringify(body),
    });
    assert.equal(response.status, expected, path.split('?')[0]);
    if (expected === 204) return;
    const payload = await response.json();
    if (expected === 201) return { ...payload, cookie: response.headers.get('set-cookie').split(';', 1)[0] };
    return payload;
  }
  function connect(grant) {
    return new Promise((resolve, reject) => {
      const url = new URL(grant.path + '/rtc', origin);
      url.searchParams.set('access_token', grant.token);
      const socketRequest = request(url, {
        headers: {
          Connection: 'Upgrade', Upgrade: 'websocket',
          'Sec-WebSocket-Key': randomBytes(16).toString('base64'), 'Sec-WebSocket-Version': '13',
        },
        timeout: 4000,
      });
      socketRequest.on('response', response => {
        response.resume();
        reject(new Error('Signalling refused: ' + response.statusCode));
      });
      socketRequest.on('upgrade', (_response, socket) => {
        clients.add(socket);
        socket.once('close', () => clients.delete(socket));
        socket.on('error', () => socket.destroy());
        resolve({ socket, peer: [...peers].at(-1) });
      });
      socketRequest.on('timeout', () => socketRequest.destroy(new Error('Signalling timed out.')));
      socketRequest.on('error', reject);
      socketRequest.end();
    });
  }
  async function disconnect({ socket, peer }) {
    const upstreamClosed = once(peer, 'close', { signal: AbortSignal.timeout(4000) });
    socket.destroy();
    await upstreamClosed;
  }

  const host = await api('/api/rooms', { body: { hostName: 'Storyteller' }, expected: 201 });
  const path = '/api/rooms/' + host.room.code;
  const guest = name => api(path + '/join', { body: { name }, expected: 201 });
  const [alice, bob] = await Promise.all(['Alice', 'Bob', 'Cara', 'Drew', 'Emil'].map(guest));
  const act = async ({ cookie }, type, details = {}, expected = 200) =>
    (await api(path + '/action', { cookie, body: { type, ...details }, expected })).room;
  const state = async ({ cookie }) => (await api(path, { cookie })).room;
  const grant = ({ cookie }, { voice }) => api(path + '/voice?channel=' + encodeURIComponent(voice.mediaKey), { cookie });
  const enter = (session, channelId = 'library') => act(session, 'voiceEnterRoom', { channelId });
  const checkPath = path + '/voice?check=1&channel=' + encodeURIComponent(alice.room.voice.mediaKey);
  const probe = await api(checkPath, { cookie: alice.cookie });
  const originalGrant = await grant(alice, alice.room);
  const claims = value => JSON.parse(Buffer.from(value.token.split('.')[1], 'base64url').toString());
  const probeClaims = claims(probe);
  assert.equal(probe.channelId, originalGrant.channelId);
  assert.notEqual(probeClaims.video.room, claims(originalGrant).video.room);
  assert.equal(probeClaims.video.canPublish, false);
  assert.equal(probeClaims.video.canSubscribe, false);
  assert.equal(probeClaims.video.canPublishData, false);
  assert.notEqual(claims(await api(checkPath, { cookie: alice.cookie })).video.room, probeClaims.video.room);
  const { peer: probePeer } = await connect(probe);
  const probeClosed = once(probePeer, 'close', { signal: AbortSignal.timeout(4000) });
  await act(host, 'deal', { roleIds: ['chef', 'imp', 'empath', 'monk', 'washerwoman'] });
  await act(host, 'phase', { phase: 'day' });
  await probeClosed;
  await api(checkPath, { cookie: alice.cookie, expected: 409 });

  const spectator = await guest('Hidden Guest');
  const spectatorVoice = await act(spectator, 'spectatorListening', { listening: true });
  const spectatorCall = claims(await grant(spectator, spectatorVoice));
  assert.equal(spectatorCall.name, 'Spectator');
  assert.equal(spectatorCall.video.canPublish, true);
  assert.equal(spectatorCall.video.canSubscribe, true);
  const broadcastPath = path + '/voice?channel=' + encodeURIComponent(spectatorVoice.voice.broadcastKey);
  const listener = claims(await api(broadcastPath, { cookie: spectator.cookie }));
  assert.equal(listener.name, 'Spectator');
  assert.equal(listener.video.canPublish, false);
  assert.equal(listener.video.canSubscribe, true);
  assert.notEqual(listener.video.room, spectatorCall.video.room);
  assert.equal((await state(alice)).voice.spectatorListeners, 1);
  await api(path + '/voice?channel=' + encodeURIComponent(spectatorVoice.voice.mediaKey), { cookie: alice.cookie, expected: 409 });
  const townVoice = (await state(alice)).voice.mediaKey;
  await api(path + '/voice?channel=' + encodeURIComponent(townVoice), { cookie: spectator.cookie, expected: 409 });

  const aliceInLibrary = await enter(alice);
  const requestToJoin = (await enter(bob)).voice.outgoing[0];
  assert.equal(requestToJoin.channelId, 'library');
  await act(alice, 'voiceRespond', { requestId: requestToJoin.id, accept: true }, 409);

  const aliceGrant = await grant(alice, aliceInLibrary);
  let aliceSignal = await connect(aliceGrant);
  t.mock.timers.tick(9_000);
  assert.equal((await state(alice)).voice.channelId, 'library');
  await disconnect(aliceSignal);
  t.mock.timers.tick(4_000);
  assert.equal((await state(bob)).voice.outgoing[0].id, requestToJoin.id);
  aliceSignal = await connect(aliceGrant);
  t.mock.timers.tick(9_000);
  assert.equal((await state(alice)).voice.channelId, 'library');
  await act(alice, 'voiceRespond', { requestId: requestToJoin.id, accept: true });
  assert.equal((await state(bob)).voice.channelId, 'library');
  const bobAfterLeave = await act(bob, 'voiceLeave');
  assert.equal(bobAfterLeave.voice.channelId, 'town-square');
  const secondRequest = (await enter(bob)).voice.outgoing[0];
  const beforeExpiry = await state(bob);
  t.mock.timers.tick(9_000);
  const refreshed = (await api(path + '?since=' + beforeExpiry.revision, { cookie: bob.cookie })).room;
  assert.deepEqual(refreshed.voice.outgoing, []);
  assert.equal((await state(alice)).voice.channelId, 'town-square');
  await act(alice, 'voiceRespond', { requestId: secondRequest.id, accept: true }, 404);
  const stale = await fetch(origin + '/media/rtc/validate?access_token=' + encodeURIComponent(aliceGrant.token));
  assert.equal(stale.status, 401);

  assert.equal((await enter(bob)).voice.channelId, 'library');
  await close(server);
  await startApp();
  assert.equal((await state(bob)).voice.channelId, 'library');
  t.mock.timers.tick(9_000);
  assert.equal((await state(bob)).voice.channelId, 'town-square');
  await act(host, 'phase', { phase: 'night' });
  const cottage = (await state(alice)).voice.mediaKey;
  t.mock.timers.tick(9_000);
  assert.equal((await state(alice)).voice.mediaKey, cottage);
});
