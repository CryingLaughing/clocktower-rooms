import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import test from 'node:test';
import { createApp } from '../server.mjs';
import { api } from '../public/ui.mjs';

async function withServer(dataDir, run, options = {}) {
  const server = createApp({ dataDir, ttlHours: 24, maxRooms: 3, ...options });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    await run((path, options) => fetch(base + path, options));
  } finally {
    await new Promise((resolve, reject) => {
      server.close(error => error ? reject(error) : resolve());
      server.closeAllConnections();
    });
  }
}

function requestOptions({ method = 'GET', cookie, body, headers: extraHeaders } = {}) {
  const headers = { ...extraHeaders };
  if (cookie) headers.Cookie = cookie;
  if (body !== undefined) headers['Content-Type'] = 'application/json';
  return { method, headers, body: body === undefined ? undefined : JSON.stringify(body) };
}

async function json(get, path, expected, options) {
  const response = await get(path, requestOptions(options));
  assert.equal(response.status, expected, path);
  const payload = await response.json();
  if (expected === 201) return { ...payload, cookie: roomCookie(response, payload) };
  return payload;
}

function roomCookie(response, session, secure = false) {
  const { code } = session.room;
  const header = response.headers.get('set-cookie');
  assert.ok(header?.startsWith(`clocktower_room_${code}=`));
  const [value] = header.split(';');
  assert.match(value.split('=')[1], /^[A-Za-z0-9_-]{20,128}$/u);
  assert.ok(!Object.hasOwn(session, 'token'));
  assert.equal(header,
    `${value}; Path=/api/rooms/${code}; Max-Age=86400; HttpOnly; SameSite=Strict${secure ? '; Secure' : ''}`);
  return value;
}

async function openPresence(get, route, options) {
  const controller = new AbortController();
  const { since, ...request } = options;
  const path = route + '/presence' + (since === undefined ? '' : '?since=' + since);
  const response = await get(path, { ...requestOptions(request), signal: controller.signal });
  assert.equal(response.status, 200);
  assert.match(response.headers.get('content-type'), /^text\/event-stream/u);
  assert.equal(response.headers.get('x-accel-buffering'), 'no');
  const reader = response.body.getReader();
  const opening = new TextDecoder().decode((await reader.read()).value);
  assert.match(opening, /: connected\n\n/u);
  return { abort: () => controller.abort(), reader, opening };
}

async function waitForRoomExpiry(get, route, options) {
  const deadline = Date.now() + 2_000;
  do {
    const response = await get(route, requestOptions(options));
    if (response.status === 404) return response;
    await response.body?.cancel();
    await delay(30);
  } while (Date.now() < deadline);
  assert.fail('The unoccupied room did not expire.');
}

test('an observed room can reconnect during the empty-room grace and expires without a participant', async (t) => {
  const dataDir = await mkdtemp(join(tmpdir(), 'clocktower-test-'));
  t.after(() => rm(dataDir, { recursive: true, force: true }));
  const emptyRoomGraceMs = 150;
  await withServer(dataDir, async (get) => {
    const created = await get('/api/rooms', requestOptions({ method: 'POST', body: { hostName: 'Host' } }));
    assert.equal(created.status, 201);
    const host = await created.json();
    const route = '/api/rooms/' + host.room.code;
    const hostHeaders = { Cookie: roomCookie(created, host) };
    const guest = await json(get, route + '/join', 201, { method: 'POST', body: { name: 'Alice' } });
    const watcher = await json(get, route + '/join', 201, { method: 'POST', body: { name: 'Spectator', spectator: true } });
    const { room: watcherRoom } = await json(get, route + '/action', 200, {
      method: 'POST', cookie: watcher.cookie, body: { type: 'voiceEnterRoom', channelId: 'library' },
    });
    assert.equal(watcherRoom.voice.channelId, 'library');
    const unobserved = await json(get, '/api/rooms', 201, { method: 'POST', body: { hostName: 'Unobserved' } });
    await json(get, route + '/presence', 401);
    await json(get, route + '/presence', 403, { headers: { ...hostHeaders, 'Sec-Fetch-Site': 'same-site' } });
    const hostStreams = await Promise.all(Array.from({ length: 8 }, () => openPresence(get, route, { headers: hostHeaders })));
    await json(get, route + '/presence', 429, { headers: hostHeaders });
    const guestOptions = { cookie: guest.cookie };
    const guestStream = await openPresence(get, route, guestOptions);
    const watcherStream = await openPresence(get, route, { cookie: watcher.cookie });

    for (const stream of hostStreams) stream.abort();
    await delay(emptyRoomGraceMs * 2);
    await json(get, route, 200, guestOptions);
    guestStream.abort();
    const resumed = await openPresence(get, route, guestOptions);
    await delay(emptyRoomGraceMs * 2);
    const { room } = await json(get, route, 200, guestOptions);
    assert.equal(room.you.id, guest.room.you.id);

    resumed.abort();
    const fallback = route + '?since=' + watcherRoom.revision + '&presence=0';
    const expired = await waitForRoomExpiry(get, fallback, { cookie: watcher.cookie });
    assert.match(expired.headers.get('set-cookie'), /Max-Age=0/u);
    assert.equal((await watcherStream.reader.read()).done, true);
    await json(get, '/api/rooms/' + unobserved.room.code, 200, { cookie: unobserved.cookie });
  }, { emptyRoomGraceMs });
});

test('participant fallback polling extends room closure past the last stream grace', async (t) => {
  const dataDir = await mkdtemp(join(tmpdir(), 'clocktower-test-'));
  t.after(() => rm(dataDir, { recursive: true, force: true }));
  const emptyRoomGraceMs = 180;
  const presenceGraceMs = 30;
  await withServer(dataDir, async (get) => {
    const host = await json(get, '/api/rooms', 201, { method: 'POST', body: { hostName: 'Host' } });
    const route = '/api/rooms/' + host.room.code;
    const guest = await json(get, route + '/join', 201, { method: 'POST', body: { name: 'Alice' } });
    const guestOptions = { cookie: guest.cookie };
    const stream = await openPresence(get, route, { cookie: host.cookie });
    const conditional = route + '?since=' + guest.room.revision;
    await json(get, conditional + '&presence=0', 403, {
      ...guestOptions, headers: { 'Sec-Fetch-Site': 'same-site' },
    });
    assert.equal((await get(conditional + '&presence=0', requestOptions(guestOptions))).status, 204);
    stream.abort();
    for (let i = 0; i < 5; i++) {
      await delay(emptyRoomGraceMs / 3);
      assert.equal((await get(conditional + '&presence=0', requestOptions(guestOptions))).status, 204);
    }
    await waitForRoomExpiry(get, conditional, guestOptions);
  }, { emptyRoomGraceMs, presenceGraceMs });
});

test('Clear Empty keeps fallback players only during the shorter member presence grace', async (t) => {
  const dataDir = await mkdtemp(join(tmpdir(), 'clocktower-test-'));
  t.after(() => rm(dataDir, { recursive: true, force: true }));
  const presenceGraceMs = 150;
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  await withServer(dataDir, async get => {
    const host = await json(get, '/api/rooms', 201, {
      method: 'POST', body: { hostName: 'Host', manualSeating: true },
    });
    const route = '/api/rooms/' + host.room.code;
    const act = async ({ cookie }, type, fields) => (await json(get, route + '/action', 200, {
      method: 'POST', cookie, body: { type, ...fields },
    })).room;
    for (let count = 0; count < 2; count++) await act(host, 'addSeat');
    const { seatSlots: [first, second] } = await act(host, 'addSeat');
    const guest = name => json(get, route + '/join', 201, { method: 'POST', body: { name } });
    const [alice, bob] = await Promise.all(['Alice', 'Bob'].map(guest));
    await act(alice, 'sit', { seatId: first.id });
    const seatedBob = await act(bob, 'sit', { seatId: second.id });
    const stream = await openPresence(get, route, { cookie: alice.cookie });
    try {
      const fallback = route + '?since=' + seatedBob.revision + '&presence=0';
      assert.equal((await get(fallback, requestOptions({ cookie: bob.cookie }))).status, 204);
      const protectedSeats = await act(host, 'clearSeats', { emptyOnly: true });
      assert.deepEqual(protectedSeats.seatSlots, [
        { id: first.id, playerId: alice.room.you.id },
        { id: second.id, playerId: bob.room.you.id },
      ]);

      t.mock.timers.tick(presenceGraceMs + 1);
      const cleared = await act(host, 'clearSeats', { emptyOnly: true });
      assert.deepEqual(cleared.seatSlots, [{ id: first.id, playerId: alice.room.you.id }]);
      const { room } = await json(get, route, 200, { cookie: bob.cookie });
      assert.equal(room.you.kind, 'spectator');
      assert.equal(room.you.id, bob.room.you.id);
    } finally {
      stream.abort();
    }
  }, { presenceGraceMs });
});

test('presence hints deliver visible chat changes without exposing private activity', async (t) => {
  const dataDir = await mkdtemp(join(tmpdir(), 'clocktower-test-'));
  t.after(() => rm(dataDir, { recursive: true, force: true }));
  await withServer(dataDir, async (get) => {
    const host = await json(get, '/api/rooms', 201, { method: 'POST', body: { hostName: 'Host' } });
    const route = '/api/rooms/' + host.room.code;
    const guest = name => json(get, route + '/join', 201, { method: 'POST', body: { name } });
    const [alice, bob] = await Promise.all(['Alice', 'Bob', 'Cara', 'Drew', 'Emil'].map(guest));
    const state = async ({ cookie }) => (await json(get, route, 200, { cookie })).room;
    const act = async ({ cookie }, type, fields) => (await json(get, route + '/action', 200,
      { method: 'POST', cookie, body: { type, ...fields } })).room;
    await act(host, 'deal', { roleIds: ['chef', 'imp', 'empath', 'monk', 'washerwoman'] });
    await act(host, 'phase', { phase: 'night' });
    const hostBefore = await state(host);
    const bobBefore = await state(bob);
    const hostStream = await openPresence(get, route, { cookie: host.cookie, since: hostBefore.revision });
    const bobStream = await openPresence(get, route, { cookie: bob.cookie, since: bobBefore.revision });
    async function expectHint(stream, expected, pending = stream.reader.read()) {
      const timeout = setTimeout(stream.abort, 2_000);
      try {
        const { value, done } = await pending;
        assert.equal(done, false);
        assert.equal(new TextDecoder().decode(value), `data: ${expected}\n\n`);
      } finally {
        clearTimeout(timeout);
      }
    }
    try {
      assert.equal(hostStream.opening, ': connected\n\n');
      assert.equal(bobStream.opening, ': connected\n\n');
      const waitingBob = bobStream.reader.read();
      await act(alice, 'chat', { to: host.room.you.id, text: 'Private whisper' });
      await expectHint(hostStream, hostBefore.revision + 1);
      assert.equal(await Promise.race([waitingBob.then(() => 'hint'), delay(40, 'quiet')]), 'quiet');
      assert.equal((await get(route + '?since=' + bobBefore.revision, requestOptions({ cookie: bob.cookie }))).status, 204);

      const blocked = await json(get, route + '/action', 403, { method: 'POST', cookie: alice.cookie,
        body: { type: 'chat', toTownSquare: true, text: 'Public player message' } });
      assert.equal(blocked.error, 'Public chat reopens at dawn.');
      await act(host, 'announce', { text: 'Public announcement' });
      await expectHint(bobStream, bobBefore.revision + 1, waitingBob);
      assert.deepEqual((await state(bob)).chat.map(({ text }) => text), ['Public announcement']);

      const reconnect = await openPresence(get, route, { cookie: bob.cookie, since: bobBefore.revision });
      try {
        const pendingHint = reconnect.opening.replace(': connected\n\n', '');
        if (pendingHint) assert.equal(pendingHint, `data: ${bobBefore.revision + 1}\n\n`);
        else await expectHint(reconnect, bobBefore.revision + 1);
      } finally {
        reconnect.abort();
      }
    } finally {
      hostStream.abort();
      bobStream.abort();
    }
  });
});

test('text-only occupants can approve entry and stay in side rooms until they disconnect', async (t) => {
  const dataDir = await mkdtemp(join(tmpdir(), 'clocktower-test-'));
  t.after(() => rm(dataDir, { recursive: true, force: true }));
  t.mock.timers.enable({ apis: ['Date', 'setInterval'], now: Date.now() });
  await withServer(dataDir, async (get) => {
    const host = await json(get, '/api/rooms', 201, { method: 'POST', body: { hostName: 'Host' } });
    const route = '/api/rooms/' + host.room.code;
    assert.equal(host.room.voice.enabled, false);
    const guest = name => json(get, route + '/join', 201, { method: 'POST', body: { name } });
    const [alice, bob] = await Promise.all(['Alice', 'Bob', 'Cara', 'Drew', 'Emil'].map(guest));
    const state = async ({ cookie }) => (await json(get, route, 200, { cookie })).room;
    const act = async ({ cookie }, type, fields, status = 200) => (await json(get, route + '/action', status,
      { method: 'POST', cookie, body: { type, ...fields } })).room;
    await act(host, 'deal', { roleIds: ['chef', 'imp', 'empath', 'monk', 'washerwoman'] });
    await act(host, 'phase', { phase: 'day' });
    const waitingLibrary = await act(alice, 'voiceEnterRoom', { channelId: 'library' });
    const requested = await act(bob, 'voiceEnterRoom', { channelId: 'library' });
    const approval = { requestId: requested.voice.outgoing[0].id, accept: true };
    await act(alice, 'voiceRespond', approval, 409);

    const aliceStream = await openPresence(get, route, { cookie: alice.cookie });
    const bobStream = await openPresence(get, route, { cookie: bob.cookie });
    try {
      t.mock.timers.tick(9_000);
      assert.equal((await state(alice)).chatChannelId, 'library');
      const joinedLibrary = await act(alice, 'voiceRespond', approval);
      assert.ok(waitingLibrary.chatAudienceKey);
      assert.ok(joinedLibrary.chatAudienceKey);
      assert.notEqual(joinedLibrary.chatAudienceKey, waitingLibrary.chatAudienceKey);
      const stale = await json(get, route + '/action', 409, { method: 'POST', cookie: alice.cookie, body: {
        type: 'chat', channelId: 'library', chatAudienceKey: waitingLibrary.chatAudienceKey, text: 'Text drafted before approval',
      } });
      assert.equal(stale.error, 'The private room audience changed. Your message was not sent.');
      assert.deepEqual((await state(bob)).chat, []);
      await act(alice, 'chat', { channelId: 'library', chatAudienceKey: joinedLibrary.chatAudienceKey, text: 'Text-only library chat' });
      assert.equal((await state(bob)).chat.at(-1).text, 'Text-only library chat');

      aliceStream.abort();
      for (let i = 0; i < 20 && (await state(alice)).chatChannelId === 'library'; i++) {
        await delay(15);
        t.mock.timers.tick(1_000);
      }
      assert.equal((await state(alice)).chatChannelId, 'town-square');
      assert.equal((await state(alice)).chat.at(-1).text, 'Text-only library chat');
      assert.equal((await state(bob)).chatChannelId, 'library');
    } finally {
      aliceStream.abort();
      bobStream.abort();
    }
  });
});

test('lobby spectators keep side-room occupancy through streams or fallback polling until they disconnect', async (t) => {
  const dataDir = await mkdtemp(join(tmpdir(), 'clocktower-test-'));
  t.after(() => rm(dataDir, { recursive: true, force: true }));
  const presenceGraceMs = 2_000;
  t.mock.timers.enable({ apis: ['Date', 'setInterval'], now: Date.now() });
  await withServer(dataDir, async get => {
    const host = await json(get, '/api/rooms', 201, { method: 'POST', body: { hostName: 'Host' } });
    const route = '/api/rooms/' + host.room.code;
    const joinSpectator = name => json(get, route + '/join', 201, {
      method: 'POST', body: { name, spectator: true },
    });
    const streamed = await joinSpectator('Streamed');
    const polling = await joinSpectator('Polling');
    const enter = ({ cookie }, channelId) => json(get, route + '/action', 200, {
      method: 'POST', cookie, body: { type: 'voiceEnterRoom', channelId },
    });
    const state = async ({ cookie }) => (await json(get, route, 200, { cookie })).room;
    const stream = await openPresence(get, route, { cookie: streamed.cookie });
    try {
      await enter(streamed, 'library');
      await enter(polling, 'dark-alley');
      const poll = async () => {
        const { revision } = await state(polling);
        const response = await get(route + '?since=' + revision + '&presence=0', requestOptions({ cookie: polling.cookie }));
        assert.equal(response.status, 204);
      };
      t.mock.timers.tick(1_000);
      await poll();
      t.mock.timers.tick(1_000);
      assert.equal((await state(streamed)).voice.channelId, 'library');
      assert.equal((await state(polling)).voice.channelId, 'dark-alley');

      stream.abort();
      for (let i = 0; i < 20 && (await state(streamed)).voice.channelId === 'library'; i++) {
        await delay(15);
        await poll();
        t.mock.timers.tick(1_000);
      }
      assert.equal((await state(streamed)).voice.channelId, 'town-square');
      assert.equal((await state(polling)).voice.channelId, 'dark-alley');

      t.mock.timers.tick(presenceGraceMs + 1_000);
      assert.equal((await state(polling)).voice.channelId, 'town-square');
    } finally {
      stream.abort();
    }
  }, { presenceGraceMs });
});

test('saved legacy Town Square chat stays available to existing members and excludes late joins', async (t) => {
  const dataDir = await mkdtemp(join(tmpdir(), 'clocktower-test-'));
  t.after(() => rm(dataDir, { recursive: true, force: true }));
  let host;
  let route;
  await withServer(dataDir, async (get) => {
    host = await json(get, '/api/rooms', 201, { method: 'POST', body: { hostName: 'Host' } });
    route = '/api/rooms/' + host.room.code;
    await json(get, route + '/action', 200, { method: 'POST', cookie: host.cookie, body: { type: 'chat', text: 'Saved message' } });
  });
  const filename = join(dataDir, 'rooms.json');
  const saved = JSON.parse(await readFile(filename, 'utf8'));
  delete saved.rooms[0].chat[0].channelId;
  delete saved.rooms[0].chat[0].audienceIds;
  await writeFile(filename, JSON.stringify(saved));
  await withServer(dataDir, async (get) => {
    const { room } = await json(get, route, 200, { cookie: host.cookie });
    assert.deepEqual(room.chat.map(({ channelId, text }) => [channelId, text]), [['town-square', 'Saved message']]);
    assert.equal(Object.hasOwn(room.chat[0], 'audienceIds'), false);
    const late = await json(get, route + '/join', 201, { method: 'POST', body: { name: 'Late' } });
    assert.deepEqual(late.room.chat, []);
  });
});

test('a hosting password protects new games while invites and existing sessions stay password-free', async (t) => {
  const dataDir = await mkdtemp(join(tmpdir(), 'clocktower-test-'));
  t.after(() => rm(dataDir, { recursive: true, force: true }));
  const hostGamePassword = 'fictional-testing-password';
  assert.throws(() => createApp({ dataDir, requireHostGamePassword: true, hostGamePassword: '' }), /Set HOST_GAME_PASSWORD/u);
  await withServer(dataDir, async (get) => {
    assert.deepEqual(await json(get, '/api/config', 200), { hostPasswordRequired: true });
    const create = hostPassword => ({ method: 'POST', body: { name: 'Test room', hostName: 'Morgan', hostPassword } });
    await json(get, '/api/rooms', 403, create(undefined));
    await json(get, '/api/rooms', 403, create('incorrect'));
    const host = await json(get, '/api/rooms', 201, create(hostGamePassword));
    const route = '/api/rooms/' + host.room.code;
    const { room } = await json(get, route + '/join', 201, { method: 'POST', body: { name: 'Alex' } });
    assert.equal(room.you.kind, 'player');
    assert.equal((await json(get, route, 200, { cookie: host.cookie })).room.you.kind, 'host');
    const saved = await readFile(join(dataDir, 'rooms.json'), 'utf8');
    assert.ok(!saved.includes(hostGamePassword));
  }, { hostGamePassword });
});

test('wrong hosting passwords do not spend the hourly room creation quota', async (t) => {
  const dataDir = await mkdtemp(join(tmpdir(), 'clocktower-test-'));
  t.after(() => rm(dataDir, { recursive: true, force: true }));
  const hostGamePassword = 'fictional-testing-password';
  await withServer(dataDir, async (get) => {
    const create = (address, hostPassword = hostGamePassword) => ({
      method: 'POST', headers: { 'CF-Connecting-IP': address }, body: { hostName: 'Morgan', hostPassword },
    });
    const retryingHost = '192.0.2.10';
    const otherHost = '192.0.2.11';
    for (let i = 0; i < 7; i++) {
      assert.deepEqual(await json(get, '/api/rooms', 403, create(retryingHost, 'incorrect')),
        { error: 'Enter the correct hosting password.' });
    }
    await json(get, '/api/rooms', 201, create(retryingHost));
    for (let i = 0; i < 4; i++) await json(get, '/api/rooms', 403, create(retryingHost, 'incorrect'));
    assert.match((await json(get, '/api/rooms', 429, create(retryingHost))).error, /^Too many hosting attempts/u);

    for (let i = 0; i < 6; i++) await json(get, '/api/rooms', 201, create(otherHost));
    assert.match((await json(get, '/api/rooms', 429, create(otherHost))).error, /^Too many games created/u);
  }, { hostGamePassword, trustCloudflareIp: true, maxRooms: 10 });
});

test('voice throttling shares a client IP bucket across rooms and reports its remaining cooldown', async t => {
  const dataDir = await mkdtemp(join(tmpdir(), 'clocktower-test-'));
  t.after(() => rm(dataDir, { recursive: true, force: true }));
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  const paths = ['/api/rooms/AAAAAAAAAA/voice', '/api/rooms/BBBBBBBBBB/voice'];
  await withServer(dataDir, async get => {
    for (let i = 0; i < 240; i++) {
      const response = await get(paths[i % paths.length]);
      assert.notEqual(response.status, 429);
      await response.body.cancel();
    }

    t.mock.timers.tick(27_125);
    const response = await get(paths[1], { headers: { 'CF-Connecting-IP': '192.0.2.10' } });
    assert.equal(response.status, 429, 'An untrusted proxy header cannot move the client to another bucket');
    assert.equal(response.headers.get('Retry-After'), '33');
    await response.body.cancel();
    await assert.rejects(api(response.url), { status: 429, retryAfter: '33' });

    t.mock.timers.tick(32_875);
    const available = await get(paths[0]);
    assert.notEqual(available.status, 429, 'The real quota resets at the original deadline');
    await available.body.cancel();
  }, { trustCloudflareIp: false });
});

test('room cookies resume locked games, protect mutations, and are cleared when sessions end', async (t) => {
  const dataDir = await mkdtemp(join(tmpdir(), 'clocktower-test-'));
  t.after(() => rm(dataDir, { recursive: true, force: true }));
  let route;
  let hostCookie;
  let playerCookie;
  let playerId;
  await withServer(dataDir, async (get) => {
    const created = await get('/api/rooms', requestOptions({
      method: 'POST', body: { hostName: 'Storyteller' }, headers: { 'X-Forwarded-Proto': 'https' },
    }));
    assert.equal(created.status, 201);
    const host = await created.json();
    route = '/api/rooms/' + host.room.code;
    hostCookie = roomCookie(created, host);
    await json(get, '/api/rooms', 403, {
      method: 'POST', body: { hostName: 'Other site' }, headers: { 'Sec-Fetch-Site': 'same-site' },
    });
    await json(get, route + '/join', 403, {
      method: 'POST', body: { name: 'Other site' }, headers: { 'Sec-Fetch-Site': 'same-site' },
    });
    const joined = await get(route + '/join', requestOptions({ method: 'POST', body: { name: 'Alice' } }));
    assert.equal(joined.status, 201);
    const player = await joined.json();
    playerId = player.room.you.id;
    playerCookie = roomCookie(joined, player);
    const duplicate = await json(get, route + '/join', 409, {
      method: 'POST', headers: { Cookie: playerCookie }, body: { name: 'Alice again' },
    });
    assert.match(duplicate.error, /resume your session/u);

    const badCookie = await get(route, { headers: { Cookie: playerCookie.replace(/=.*/u, '=invalid') } });
    assert.equal(badCookie.status, 401);
    assert.match(badCookie.headers.get('set-cookie'), /Max-Age=0/u);
    await json(get, route + '/action', 403, { method: 'POST',
      headers: { Cookie: hostCookie, Origin: 'https://other.example', 'Sec-Fetch-Site': 'same-site' },
      body: { type: 'lock', locked: true },
    });
    await json(get, route + '/action', 403, { method: 'POST',
      headers: { Cookie: hostCookie, Origin: 'https://other.example' }, body: { type: 'lock', locked: true },
    });
    const headers = { Cookie: hostCookie, Origin: new URL(created.url).origin, 'Sec-Fetch-Site': 'same-origin' };
    const act = body => json(get, route + '/action', 200, { method: 'POST', headers, body });
    const otherIds = [];
    for (const name of ['Bob', 'Cara', 'Drew', 'Emil']) {
      const { room } = await json(get, route + '/join', 201, { method: 'POST', body: { name } });
      otherIds.push(room.you.id);
      await act({ type: 'assign', playerId: room.you.id, roleId: 'chef' });
    }
    await act({ type: 'assign', playerId, roleId: 'chef' });
    await act({ type: 'phase', phase: 'night' });
    const locked = await act({ type: 'lock', locked: true });
    assert.equal(locked.room.locked, true);
    assert.deepEqual(locked.room.seats, [playerId, ...otherIds]);
  }, { trustCloudflareIp: false });

  await withServer(dataDir, async (get) => {
    const { room } = await json(get, route, 200, { headers: { Cookie: playerCookie } });
    assert.equal(room.you.id, playerId);
    assert.equal(room.you.roleId, 'chef');
    assert.equal(room.phase, 'night');
    assert.equal(room.locked, true);
    const poll = await get(route + '?since=' + room.revision, { headers: { Cookie: playerCookie } });
    assert.equal(poll.status, 204);
    assert.equal(poll.headers.get('set-cookie'), null);
    await json(get, route, 403, { method: 'DELETE', headers: { Cookie: playerCookie } });
    const closed = await get(route, { method: 'DELETE', headers: { Cookie: hostCookie } });
    assert.equal(closed.status, 204);
    assert.match(closed.headers.get('set-cookie'), /Max-Age=0/u);
    const expired = await get(route, { headers: { Cookie: playerCookie } });
    assert.equal(expired.status, 404);
    assert.match(expired.headers.get('set-cookie'), /Max-Age=0/u);
  });
});

test('one admitted guest can claim a vacant seat when two requests race in a locked room', async (t) => {
  const dataDir = await mkdtemp(join(tmpdir(), 'clocktower-test-'));
  t.after(() => rm(dataDir, { recursive: true, force: true }));
  await withServer(dataDir, async (get) => {
    const host = await json(get, '/api/rooms', 201, {
      method: 'POST', body: { hostName: 'Storyteller', manualSeating: true },
    });
    const route = '/api/rooms/' + host.room.code;
    const joinRequest = name => ({ method: 'POST', body: { name } });
    const guests = await Promise.all(['Alice', 'Bob'].map(name => json(get, route + '/join', 201, joinRequest(name))));
    assert.ok(guests.every(({ room }) => room.you.kind === 'spectator'));

    const action = (cookie, body) => ({ method: 'POST', cookie, body });
    const { room: withSeat } = await json(get, route + '/action', 200, action(host.cookie, { type: 'addSeat' }));
    const [{ id: seatId }] = withSeat.seatSlots;
    await json(get, route + '/action', 200, action(host.cookie, { type: 'lock', locked: true }));
    await json(get, route + '/join', 403, joinRequest('New guest'));

    const claims = await Promise.all(guests.map(async ({ cookie }) => {
      const response = await get(route + '/action', requestOptions(action(cookie, { type: 'sit', seatId })));
      return { status: response.status, payload: await response.json() };
    }));
    assert.deepEqual(claims.map(({ status }) => status).sort(), [200, 409]);
    const winner = claims.find(({ status }) => status === 200).payload.room.you.id;
    const { room } = await json(get, route, 200, { cookie: host.cookie });
    assert.deepEqual(room.seats, [winner]);
    assert.deepEqual(room.seatSlots, [{ id: seatId, playerId: winner }]);
    for (const { cookie, room: joined } of guests) {
      const { room: resumed } = await json(get, route, 200, { cookie });
      assert.equal(resumed.you.id, joined.you.id);
      assert.equal(resumed.you.kind, joined.you.id === winner ? 'player' : 'spectator');
    }
  });
});

test('trusted HTTPS proxies issue Secure room cookies, and only the cookie authenticates a seat', async (t) => {
  const dataDir = await mkdtemp(join(tmpdir(), 'clocktower-test-'));
  t.after(() => rm(dataDir, { recursive: true, force: true }));
  await withServer(dataDir, async (get) => {
    const proxy = { 'CF-Connecting-IP': '192.0.2.10', 'X-Forwarded-Proto': 'https' };
    const created = await get('/api/rooms', requestOptions({ method: 'POST', headers: proxy, body: { hostName: 'Host' } }));
    assert.equal(created.status, 201);
    const host = await created.json();
    const route = '/api/rooms/' + host.room.code;
    const hostCookie = roomCookie(created, host, true);
    const joined = await get(route + '/join', requestOptions({ method: 'POST', headers: proxy, body: { name: 'Alice' } }));
    assert.equal(joined.status, 201);
    const alice = await joined.json();
    const aliceCookie = roomCookie(joined, alice, true);
    const oldHeader = { Authorization: 'Bearer ' + aliceCookie.split('=')[1] };
    const rejected = await get(route, { headers: { ...proxy, ...oldHeader } });
    assert.equal(rejected.status, 401);
    assert.equal(rejected.headers.get('set-cookie'), null);
    const { room: hostRoom } = await json(get, route, 200, { cookie: hostCookie, headers: { ...proxy, ...oldHeader } });
    assert.equal(hostRoom.you.id, host.room.you.id);
    const { room: aliceRoom } = await json(get, route, 200, { cookie: aliceCookie, headers: proxy });
    assert.equal(aliceRoom.you.id, alice.room.you.id);
  }, { trustCloudflareIp: true });
});

test('serves the public pages and scripts under a same-origin security policy', async (t) => {
  const dataDir = await mkdtemp(join(tmpdir(), 'clocktower-test-'));
  t.after(() => rm(dataDir, { recursive: true, force: true }));
  await withServer(dataDir, async (get) => {
    for (const route of [
      '/', '/host', '/join', '/scripts', '/resources', '/room/0123456789',
    ]) {
      const response = await get(route);
      assert.equal(response.status, 200, route);
      assert.match(response.headers.get('content-type'), /^text\/html/u);
      assert.match(response.headers.get('content-security-policy'), /script-src 'self'/u);
      assert.match(response.headers.get('content-security-policy'), /frame-ancestors 'none'/u);
      assert.equal(response.headers.get('permissions-policy'), 'camera=(), microphone=(), geolocation=()');
      assert.equal(response.headers.get('cache-control'), 'no-store');
      const page = await response.text();
      assert.match(page, /<title>Clocktower Rooms<\/title>/u);
      assert.doesNotMatch(page, /<footer\b/u);
    }
    const { scripts } = await json(get, '/api/scripts', 200);
    assert.ok(scripts[0].roles.length > 0);
    const artModule = await get('/role-art.mjs');
    assert.equal(artModule.status, 200);
    const officialIcon = await get('/role-art/washerwoman.webp');
    assert.equal(officialIcon.status, 200);
    assert.equal(officialIcon.headers.get('content-type'), 'image/webp');
    const artwork = Buffer.from(await officialIcon.arrayBuffer());
    assert.equal(artwork.subarray(0, 4).toString(), 'RIFF');
    assert.equal(artwork.subarray(8, 12).toString(), 'WEBP');
    assert.deepEqual(await json(get, '/health', 200), { ok: true });
    await json(get, '/api/missing', 404);
    assert.equal((await get('/missing')).status, 404);
  });
});

test('selects a canonical installed script and shares its setup notes only with Storytellers', async (t) => {
  const dataDir = await mkdtemp(join(tmpdir(), 'clocktower-test-'));
  t.after(() => rm(dataDir, { recursive: true, force: true }));
  await withServer(dataDir, async (get) => {
    const host = await json(get, '/api/rooms', 201, { method: 'POST', body: { hostName: 'Host' } });
    const route = '/api/rooms/' + host.room.code;
    const guest = await json(get, route + '/join', 201, { method: 'POST', body: { name: 'Guest', spectator: true } });
    const { scripts } = await json(get, '/api/scripts', 200);
    const preset = scripts.find(script => script.presetId === 'string-theory');
    assert.ok(preset);
    assert.equal(preset.setupNotes, undefined);
    assert.equal(preset.guide, undefined);
    assert.match(host.room.scriptSetupGuides['string-theory'].guide, /^https:\/\/docs\.google\.com\//u);
    assert.equal(guest.room.scriptSetupGuides, undefined);
    const selection = { type: 'script', presetId: 'string-theory', script: ['imp'] };
    await json(get, route + '/action', 403, { method: 'POST', cookie: guest.cookie, body: selection });
    await json(get, route + '/action', 400, { method: 'POST', cookie: host.cookie, body: { ...selection, presetId: 'missing' } });
    const { room: selected } = await json(get, route + '/action', 200, { method: 'POST', cookie: host.cookie, body: selection });
    assert.equal(selected.script.presetId, preset.presetId);
    assert.equal(selected.script.version, preset.version);
    assert.deepEqual(selected.script.roles.map(role => role.id), preset.roles.map(role => role.id));
    const { room: publicRoom } = await json(get, route, 200, { cookie: guest.cookie });
    assert.equal(publicRoom.script.presetId, preset.presetId);
    assert.equal(publicRoom.scriptSetupGuides, undefined);
    const { room: imported } = await json(get, route + '/action', 200, {
      method: 'POST', cookie: host.cookie, body: { type: 'script', script: preset },
    });
    assert.equal(imported.script.presetId, undefined);
    assert.equal(imported.script.teensyville, true);
  });
});

test('HTTP room sessions isolate secrets, survive a restart and serialize competing joins', async (t) => {
  const dataDir = await mkdtemp(join(tmpdir(), 'clocktower-test-'));
  t.after(() => rm(dataDir, { recursive: true, force: true }));
  let host;
  let alice;
  let bob;
  let route;
  await withServer(dataDir, async (get) => {
    host = await json(get, '/api/rooms', 201, {
      method: 'POST',
      body: {
        name: 'West Tower', hostName: 'Narrator',
        script: [{ id: 'night-example', name: 'Night Example', team: 'demon' }],
      },
    });
    route = '/api/rooms/' + host.room.code;
    assert.equal(host.room.you.kind, 'host');
    await json(get, route, 401);
    await json(get, route, 401, { cookie: host.cookie.replace(/=.*/u, '=invalid') });
    await json(get, route + 'A', 404, { cookie: host.cookie });
    await json(get, route + '/join', 400, { method: 'POST', body: { name: '  ' } });
    assert.equal((await get(route + '/join', { method: 'POST', body: '{}' })).status, 415);
    assert.equal((await get(route + '/join', {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{',
    })).status, 400);

    [alice, bob] = await Promise.all(['Alice', 'Bob'].map(name =>
      json(get, route + '/join', 201, { method: 'POST', body: { name } })));
    assert.equal(alice.room.you.kind, 'player');
    assert.equal(bob.room.you.kind, 'player');
    const current = await json(get, route.toLowerCase(), 200, { cookie: host.cookie });
    assert.deepEqual(new Set(current.room.seats), new Set([alice.room.you.id, bob.room.you.id]));
    await json(get, route + '/action', 403, { method: 'POST', cookie: alice.cookie, body: { type: 'reminder' } });
    await json(get, route, 403, { method: 'DELETE', cookie: alice.cookie });
    await json(get, route + '/action', 200, {
      method: 'POST', cookie: host.cookie, body: { type: 'assign', playerId: alice.room.you.id, roleId: 'night-example' },
    });
    const { room: withReminder } = await json(get, route + '/action', 200, {
      method: 'POST', cookie: host.cookie, body: { type: 'reminder', playerId: alice.room.you.id, text: 'Secret host reminder' },
    });
    const edit = { type: 'editReminder', id: withReminder.reminders[0].id, text: 'Edited host reminder' };
    await json(get, route + '/action', 403, { method: 'POST', cookie: alice.cookie, body: edit });
    await json(get, route + '/action', 200, { method: 'POST', cookie: host.cookie, body: edit });
    const afterChat = await json(get, route + '/action', 200, {
      method: 'POST', cookie: alice.cookie, body: { type: 'chat', to: bob.room.you.id, text: 'Secret private chat' },
    });
    assert.equal(afterChat.room.you.roleId, 'night-example');
    assert.equal(afterChat.room.chat.length, 1);
    const conditional = await get(route + '?since=' + afterChat.room.revision, requestOptions({ cookie: alice.cookie }));
    assert.equal(conditional.status, 204);
    assert.equal(await conditional.text(), '');
  });

  const persisted = await readFile(join(dataDir, 'rooms.json'), 'utf8');
  assert.ok(!persisted.includes(host.cookie.split('=')[1]));
  assert.ok(!persisted.includes(alice.cookie.split('=')[1]));
  assert.ok(!persisted.includes(bob.cookie.split('=')[1]));

  await withServer(dataDir, async (get) => {
    const storyteller = await json(get, route, 200, { cookie: host.cookie });
    const player = await json(get, route, 200, { cookie: bob.cookie });
    assert.equal(storyteller.room.members.find(member => member.id === alice.room.you.id).roleId, 'night-example');
    assert.equal(storyteller.room.reminders[0].text, 'Edited host reminder');
    assert.deepEqual(storyteller.room.chat, player.room.chat);
    assert.ok(!('roleId' in player.room.members.find(member => member.id === alice.room.you.id)));
    assert.ok(!('reminders' in player.room));
    assert.ok(!('nightOrder' in player.room));
    assert.equal(player.room.chat[0].text, 'Secret private chat');
    assert.ok(!JSON.stringify(player).includes('tokenHash'));
    const closed = await get(route, requestOptions({ method: 'DELETE', cookie: host.cookie }));
    assert.equal(closed.status, 204);
    await json(get, route, 404, { cookie: host.cookie });
  });
});

test('legacy reveals are cleared while explicit end-game reveals refresh clients and survive restarts', async (t) => {
  const dataDir = await mkdtemp(join(tmpdir(), 'clocktower-test-'));
  t.after(() => rm(dataDir, { recursive: true, force: true }));
  let route;
  let host;
  let alice;
  let bob;
  let spectator;
  let reminderId;
  await withServer(dataDir, async (get) => {
    host = await json(get, '/api/rooms', 201, {
      method: 'POST', body: { hostName: 'Narrator', script: ['chef', 'drunk', 'imp'] },
    });
    route = '/api/rooms/' + host.room.code;
    const joinRoom = (name, spectator = false) => json(get, route + '/join', 201, {
      method: 'POST', body: { name, spectator },
    });
    [alice, bob, spectator] = await Promise.all([joinRoom('Alice'), joinRoom('Bob'), joinRoom('Spectator', true)]);
    const act = (body, status = 200) => json(get, route + '/action', status, {
      method: 'POST', cookie: host.cookie, body,
    });
    await act({
      type: 'assign', playerId: alice.room.you.id, roleId: 'drunk', alignment: 'evil', shownRoleId: 'chef', shownAlignment: 'good',
    });
    await act({ type: 'assign', playerId: bob.room.you.id, roleId: 'imp' });
    const { room: withReminder } = await act({ type: 'reminder', playerId: alice.room.you.id, text: 'Is The Drunk', sourceRoleId: 'drunk' });
    reminderId = withReminder.reminders[0].id;
    await act({ type: 'flipReminder', id: reminderId });
    await act({ type: 'revealRoles' }, 409);
    await act({ type: 'phase', phase: 'ended' });
  });

  const filename = join(dataDir, 'rooms.json');
  const stored = JSON.parse(await readFile(filename, 'utf8'));
  const [legacyRoom] = stored.rooms;
  legacyRoom.revealed = true;
  for (const member of legacyRoom.members) delete member.viewRevision;
  const { revision, updatedAt } = legacyRoom;
  await writeFile(filename, JSON.stringify(stored));

  const member = (state, session) => state.members.find(({ id }) => id === session.room.you.id);
  const revealedReminders = [{ playerId: alice.room.you.id, text: 'Is The Drunk', sourceRoleId: 'drunk', flipped: true }];
  await withServer(dataDir, async (get) => {
    const poll = async ({ cookie }, since = revision) => (await json(get, route + '?since=' + since, 200, { cookie })).room;
    const story = await poll(host);
    assert.equal(story.revision, revision + 1);
    assert.equal(story.phase, 'ended');
    assert.equal(story.rolesRevealed, false);
    assert.ok(!('revealed' in story));
    assert.deepEqual(member(story, alice), {
      id: alice.room.you.id, name: 'Alice', kind: 'player', alive: true, deadVote: false,
      roleId: 'drunk', alignment: 'evil', shownRoleId: 'chef', shownAlignment: 'good',
    });
    assert.deepEqual(story.reminders, [{ id: reminderId, ...revealedReminders[0] }]);

    for (const session of [alice, bob, spectator]) {
      const state = await poll(session);
      assert.equal(state.revision, revision + 1);
      assert.equal(state.rolesRevealed, false);
      for (const field of ['revealed', 'reminders', 'nightOrder']) assert.ok(!(field in state));
      for (const record of [state.you, ...state.members]) {
        for (const field of ['shownRoleId', 'shownAlignment']) assert.ok(!(field in record));
      }
      for (const record of state.members.filter(({ id }) => id !== session.room.you.id)) {
        assert.ok(!('roleId' in record) && !('alignment' in record));
      }
      if (session === alice) {
        assert.equal(state.you.roleId, 'chef');
        assert.equal(state.you.alignment, 'good');
        assert.notEqual(member(state, alice).roleId, 'drunk');
        assert.notEqual(member(state, alice).alignment, 'evil');
      }
      assert.equal((await get(route + '?since=' + state.revision, requestOptions({ cookie: session.cookie }))).status, 204);
    }

    const [migrated] = JSON.parse(await readFile(filename, 'utf8')).rooms;
    assert.equal(migrated.updatedAt, updatedAt);
    assert.equal(migrated.revision, revision + 1);
    assert.ok(!('revealed' in migrated));

    const reveal = { type: 'revealRoles' };
    await json(get, route + '/action', 403, { method: 'POST', cookie: alice.cookie, body: reveal });
    const { room: disclosed } = await json(get, route + '/action', 200, { method: 'POST', cookie: host.cookie, body: reveal });
    assert.equal(disclosed.rolesRevealed, true);
    for (const session of [alice, bob, spectator]) {
      const state = await poll(session, story.revision);
      assert.equal(state.rolesRevealed, true);
      assert.equal(member(state, alice).roleId, 'drunk');
      assert.equal(member(state, alice).alignment, 'evil');
      assert.equal(member(state, alice).shownRoleId, 'chef');
      assert.equal(member(state, bob).roleId, 'imp');
      assert.equal(member(state, bob).shownRoleId, 'imp');
      assert.deepEqual(state.reminders, revealedReminders);
      assert.ok(!('nightOrder' in state));
      for (const record of [state.you, ...state.members]) {
        assert.ok(!('shownAlignment' in record));
      }
      if (session === alice) {
        assert.equal(state.you.roleId, 'drunk');
        assert.equal(state.you.shownRoleId, 'chef');
      }
    }
  });

  await withServer(dataDir, async (get) => {
    const { room } = await json(get, route, 200, { cookie: bob.cookie });
    assert.equal(room.phase, 'ended');
    assert.equal(room.rolesRevealed, true);
    assert.equal(member(room, alice).roleId, 'drunk');
    assert.equal(member(room, alice).shownRoleId, 'chef');
    assert.equal(member(room, bob).shownRoleId, 'imp');
    assert.ok(!('shownAlignment' in member(room, alice)));
    assert.deepEqual(room.reminders, revealedReminders);
  });
});

test('polling advances only when the viewer can see a room change', async (t) => {
  const dataDir = await mkdtemp(join(tmpdir(), 'clocktower-test-'));
  t.after(() => rm(dataDir, { recursive: true, force: true }));
  let route;
  let host;
  let alice;
  let bob;
  let observer;
  let lastObserverView;
  const roomView = async (get, { cookie }) => (await json(get, route, 200, { cookie })).room;
  async function unchanged(get, session, oldView) {
    const response = await get(route + '?since=' + oldView.revision, requestOptions({ cookie: session.cookie }));
    assert.equal(response.status, 204);
    assert.deepEqual(await roomView(get, session), oldView);
  }

  await withServer(dataDir, async (get) => {
    host = await json(get, '/api/rooms', 201, {
      method: 'POST', body: { hostName: 'Storyteller', script: ['chef', 'drunk', 'imp'] },
    });
    route = '/api/rooms/' + host.room.code;
    const joinRoom = (name, spectator = false) => json(get, route + '/join', 201, {
      method: 'POST', body: { name, spectator },
    });
    [alice, bob, observer] = await Promise.all([joinRoom('Alice'), joinRoom('Bob'), joinRoom('Observer')]);
    const act = async ({ cookie }, body) => (await json(get, route + '/action', 200, { method: 'POST', cookie, body })).room;
    const aliceId = alice.room.you.id;
    const bobId = bob.room.you.id;
    await act(host, { type: 'assign', playerId: aliceId, roleId: 'chef' });
    await act(host, { type: 'assign', playerId: bobId, roleId: 'imp' });
    await act(host, { type: 'assign', playerId: observer.room.you.id, roleId: 'chef' });
    for (const name of ['Drew', 'Emil']) {
      const { room } = await joinRoom(name);
      await act(host, { type: 'assign', playerId: room.you.id, roleId: 'chef' });
    }
    const watcher = await joinRoom('Watcher', true);
    await act(alice, { type: 'chat', to: bobId, text: 'Before night' });
    const earlierNotice = (await roomView(get, observer)).chat.at(-1);
    assert.equal(earlierNotice.kind, 'whisper-notice');
    assert.equal(earlierNotice.text, 'Alice whispered to Bob.');
    await act(host, { type: 'phase', phase: 'night' });
    const hostBeforeChat = await act(host, { type: 'chat', text: 'Host cottage message stays in the history' });
    const observerBeforeChat = await roomView(get, observer);
    assert.deepEqual(observerBeforeChat.chat, []);
    const bobBeforeChat = await roomView(get, bob);
    const watcherBeforeChat = await roomView(get, watcher);
    const aliceAfterChat = await act(alice, { type: 'chat', to: host.room.you.id, text: 'Private message' });
    const whisper = aliceAfterChat.chat.at(-1);
    assert.equal(whisper.text, 'Private message');
    await unchanged(get, bob, bobBeforeChat);
    const hostAfterChat = (await json(get, route + '?since=' + hostBeforeChat.revision, 200, { cookie: host.cookie })).room;
    assert.equal(hostAfterChat.revision, hostBeforeChat.revision + 1);
    assert.deepEqual(hostAfterChat.chat.at(-1), whisper);
    for (let i = 0; i < 150; i++) {
      await act(alice, { type: 'chat', to: host.room.you.id, text: 'Private message ' + i });
    }
    await unchanged(get, bob, bobBeforeChat);
    const hostWhispers = (await roomView(get, host)).chat;
    assert.equal(hostWhispers.length, 150);
    assert.equal(hostWhispers[0].text, 'Private message 0');
    await unchanged(get, observer, observerBeforeChat);
    await unchanged(get, watcher, watcherBeforeChat);

    const aliceBeforeRoleChange = await roomView(get, alice);
    const hostAfterRoleChange = await act(host, { type: 'assign', playerId: aliceId, roleId: 'drunk', shownRoleId: 'chef' });
    assert.equal(hostAfterRoleChange.members.find(({ id }) => id === aliceId).roleId, 'drunk');
    await act(host, { type: 'reminder', playerId: aliceId, sourceRoleId: 'drunk', text: 'Is The Drunk' });
    await act(host, { type: 'alive', playerId: aliceId, alive: false });
    await unchanged(get, alice, aliceBeforeRoleChange);
    await unchanged(get, observer, observerBeforeChat);

    const hostBeforePrompt = await roomView(get, host);
    const prompt = { type: 'nightPrompt', playerId: aliceId, text: 'Choose a player', choiceCount: 1 };
    const aliceSeat = hostBeforePrompt.members.find(({ id }) => id === aliceId);
    const nightContext = { expectedGameId: hostBeforePrompt.gameId, expectedDay: hostBeforePrompt.day,
      expectedOccupancyId: aliceSeat.occupancyId ?? aliceSeat.id };
    for (const body of [prompt, { ...prompt, ...nightContext, expectedDay: hostBeforePrompt.day - 1 }]) {
      await json(get, route + '/action', 409, { method: 'POST', cookie: host.cookie, body });
    }
    const afterPrompt = await act(host, { ...prompt, ...nightContext });
    const { id: promptId } = afterPrompt.nightPrompts[0];
    const aliceWithPrompt = await roomView(get, alice);
    assert.equal(aliceWithPrompt.revision, aliceBeforeRoleChange.revision + 1);
    assert.equal(aliceWithPrompt.nightPrompts[0].id, promptId);
    const aliceAnswered = await act(alice, { type: 'answerNightPrompt', promptId, playerIds: [bobId] });
    assert.deepEqual(aliceAnswered.nightPrompts[0].response, [bobId]);
    assert.equal((await roomView(get, host)).revision, afterPrompt.revision + 1);
    await unchanged(get, observer, observerBeforeChat);

    const late = await joinRoom('Late watcher', true);
    assert.equal(late.room.revision, 1);
    assert.equal(late.room.you.kind, 'spectator');
    assert.deepEqual(late.room.chat, []);
    lastObserverView = await roomView(get, observer);
    assert.ok(!lastObserverView.members.some(({ id }) => id === late.room.you.id));
  });

  await withServer(dataDir, async (get) => {
    await unchanged(get, observer, lastObserverView);
    await json(get, route + '/action', 200, { method: 'POST', cookie: host.cookie, body: { type: 'phase', phase: 'day' } });
    const atDawn = (await json(get, route + '?since=' + lastObserverView.revision, 200, { cookie: observer.cookie })).room;
    assert.equal(atDawn.revision, lastObserverView.revision + 1);
    assert.equal(atDawn.members.find(({ id }) => id === alice.room.you.id).alive, false);
    assert.deepEqual(atDawn.chat.filter(message => message.kind === 'whisper-notice').map(({ text }) => text),
      ['Alice whispered to Bob.']);
    assert.ok(!('nightPrompts' in atDawn));
  });
});
