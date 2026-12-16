import assert from 'node:assert/strict';
import test from 'node:test';
import {
  applyAction, authenticate, createRoom, expireSideRoomMembers, joinRoom, projectRoom, RoomError, updateViewRevisions, voiceRoomFor,
} from '../lib/rooms.mjs';
import { mediaScope } from '../lib/voice-gateway.mjs';

const town = 'town-square';
const script = { name: 'Test', roles: [{ id: 'chef', name: 'Chef', team: 'townsfolk' }] };

function table() {
  const { room, token } = createRoom({ name: 'Test town', hostName: 'Storyteller', script });
  const host = authenticate(room, token);
  const [alice, bob, cara, dylan, emil] = ['Alice', 'Bob', 'Cara', 'Dylan', 'Emil']
    .map((name) => authenticate(room, joinRoom(room, { name }).token));
  const spectator = authenticate(room, joinRoom(room, { name: 'Spectator', spectator: true }).token);
  const act = (member, type, payload) => applyAction(room, member, { type, ...payload });
  for (const playerId of room.seats) act(host, 'assign', { playerId, roleId: 'chef' });
  const view = (member) => projectRoom(room, member).voice;
  return { room, token, host, alice, bob, cara, dylan, emil, spectator, act, view };
}

function fails(status, action) {
  assert.throws(action, (error) => error instanceof RoomError && error.status === status);
}

function privateChatDestination(room, member) {
  const { chatChannelId: channelId, chatAudienceKey } = projectRoom(room, member);
  assert.ok(chatAudienceKey, 'A private chat has an audience key.');
  return { channelId, chatAudienceKey };
}

function audienceChanged(action) {
  assert.throws(action, error => error instanceof RoomError && error.status === 409
    && error.message === 'The cottage audience changed. Your message was not sent.');
}

test('fixed side rooms are listed, with approval required only for occupied rooms', () => {
  const { room, host, alice, bob, cara, spectator, act, view } = table();
  const enter = (member, channelId) => act(member, 'voiceEnterRoom', { channelId });
  assert.equal(view(alice).channelId, town);
  assert.equal(view(spectator).channelId, town);
  assert.deepEqual(view(alice).channels.filter(({ kind }) => kind === 'side'), [
    { id: 'dark-alley', name: 'Dark Alley', kind: 'side', memberIds: [], controllerId: null },
    { id: 'library', name: 'Library', kind: 'side', memberIds: [], controllerId: null },
    { id: 'graveyard', name: 'Graveyard', kind: 'side', memberIds: [], controllerId: null },
    { id: 'pie-shop', name: 'Pie Shop', kind: 'side', memberIds: [], controllerId: null },
  ]);
  assert.equal(view(alice).privateOpen, true);
  act(host, 'phase', { phase: 'day' });
  fails(403, () => enter(spectator, 'dark-alley'));
  fails(404, () => enter(alice, 'invented-room'));
  enter(alice, 'dark-alley');
  assert.equal(view(alice).channelId, 'dark-alley');
  enter(bob, 'dark-alley');
  const [request] = view(alice).incoming;
  assert.deepEqual(request, { id: request.id, channelId: 'dark-alley', fromId: bob.id });
  assert.deepEqual(view(bob).outgoing, [request]);
  assert.deepEqual(view(cara).incoming, []);
  assert.deepEqual(view(cara).outgoing, []);
  assert.deepEqual(view(host).incoming, []);
  assert.equal(view(bob).channelId, town);
  fails(404, () => act(cara, 'voiceRespond', { requestId: request.id, accept: true }));
  fails(404, () => act(alice, 'voiceCancel', { requestId: request.id }));
  fails(401, () => voiceRoomFor(room, { ...bob }));
  act(alice, 'voiceRespond', { requestId: request.id, accept: true });
  assert.equal(view(bob).channelId, 'dark-alley');
  assert.equal(view(cara).channelId, town);
  assert.equal(voiceRoomFor(room, bob)?.id, 'dark-alley');
  assert.deepEqual(view(alice).incoming, []);
  assert.deepEqual(view(bob).outgoing, []);
  assert.deepEqual(view(cara).channels.find(({ id }) => id === 'dark-alley').memberIds, [alice.id, bob.id]);
});

test('an occupied room request keeps the player in place and replaces any previous request', () => {
  const { host, alice, bob, cara, dylan, act, view } = table();
  const enter = (member, channelId) => act(member, 'voiceEnterRoom', { channelId });
  act(host, 'phase', { phase: 'day' });
  enter(alice, 'dark-alley');
  enter(bob, 'library');
  enter(cara, 'graveyard');
  enter(dylan, 'pie-shop');
  enter(dylan, 'dark-alley');
  const [first] = view(alice).incoming;
  enter(dylan, 'dark-alley');
  assert.deepEqual(view(alice).incoming, [first]);
  enter(dylan, 'library');
  assert.deepEqual(view(alice).incoming, []);
  assert.equal(view(dylan).outgoing.length, 1);
  assert.equal(view(dylan).channelId, 'pie-shop');
  fails(404, () => act(alice, 'voiceRespond', { requestId: first.id, accept: true }));
  act(bob, 'voiceRespond', { requestId: view(bob).incoming[0].id, accept: false });
  assert.deepEqual(view(dylan).outgoing, []);
  assert.equal(view(dylan).channelId, 'pie-shop');
  enter(dylan, 'graveyard');
  act(dylan, 'voiceCancel', { requestId: view(dylan).outgoing[0].id });
  assert.deepEqual(view(cara).incoming, []);
  enter(dylan, 'graveyard');
  act(cara, 'voiceRespond', { requestId: view(cara).incoming[0].id, accept: true });
  assert.equal(view(dylan).channelId, 'graveyard');
  assert.deepEqual(view(dylan).outgoing, []);
  assert.deepEqual(view(host).channels.find(({ id }) => id === 'pie-shop').memberIds, []);
});

test('the next player takes over pending requests, and emptying the room retires its grants', () => {
  const { room, host, alice, bob, cara, dylan, act, view } = table();
  const enter = (member, channelId) => act(member, 'voiceEnterRoom', { channelId });
  act(host, 'phase', { phase: 'day' });
  enter(alice, 'library');
  const firstScope = mediaScope(room, alice);
  enter(bob, 'library');
  enter(cara, 'library');
  act(alice, 'voiceRespond', { requestId: view(bob).outgoing[0].id, accept: true });
  const [request] = view(alice).incoming;
  assert.deepEqual(view(bob).incoming, []);
  fails(404, () => act(bob, 'voiceRespond', { requestId: request.id, accept: true }));
  enter(alice, town);
  fails(404, () => act(alice, 'voiceRespond', { requestId: request.id, accept: true }));
  assert.deepEqual(view(bob).incoming, [request]);
  act(bob, 'voiceRespond', { requestId: request.id, accept: true });
  assert.equal(view(cara).channelId, 'library');
  enter(bob, town);
  enter(dylan, 'library');
  const [expired] = view(cara).incoming;
  enter(cara, town);
  assert.deepEqual(view(dylan).outgoing, []);
  assert.equal(view(dylan).channelId, town);
  enter(alice, 'library');
  fails(404, () => act(alice, 'voiceRespond', { requestId: expired.id, accept: true }));
  assert.notEqual(mediaScope(room, alice), firstScope);
  const preRecall = mediaScope(room, alice);
  act(host, 'voiceRecall');
  enter(alice, 'library');
  assert.notEqual(mediaScope(room, alice), preRecall);
});

test('side-room requests expire when the last occupant leaves, and delayed requests cannot become joins', async t => {
  const departures = {
    'leaves for Town Square': ({ alice, act }) => act(alice, 'voiceEnterRoom', { channelId: town }),
    'loses presence': ({ room, alice }) => assert.equal(expireSideRoomMembers(room, [alice.id]), true),
    'vacates their seat': ({ room, alice, act }) => act(alice, 'vacateSeat', {
      gameId: room.gameId, expectedOccupancyId: alice.occupancyId ?? alice.id,
    }),
  };
  for (const [departure, leave] of Object.entries(departures)) {
    await t.test(departure, () => {
      const fixture = table();
      const { room, host, alice, bob, cara, act, view } = fixture;
      const enter = (member, channelId, options = {}) => act(member, 'voiceEnterRoom', { channelId, ...options });
      const library = () => view(host).channels.find(({ id }) => id === 'library');
      act(host, 'phase', { phase: 'day' });
      enter(alice, 'library');
      enter(bob, 'pie-shop');
      enter(bob, 'library', { requestOnly: true });
      const [pending] = view(alice).incoming;
      assert.deepEqual(view(bob).outgoing, [pending]);

      leave(fixture);
      assert.deepEqual(library().memberIds, []);
      assert.deepEqual(view(bob).outgoing, []);
      assert.equal(view(bob).channelId, 'pie-shop');
      const revision = room.revision;
      assert.throws(() => enter(cara, 'library', { requestOnly: true }), error => error instanceof RoomError
        && error.status === 409 && error.message === 'This room is now open. Select Join to enter.');
      assert.equal(room.revision, revision);
      assert.equal(view(cara).channelId, town);

      enter(cara, 'library');
      assert.deepEqual(library().memberIds, [cara.id]);
      assert.deepEqual(view(cara).incoming, []);
      fails(404, () => act(cara, 'voiceRespond', { requestId: pending.id, accept: true }));
      assert.equal(view(bob).channelId, 'pie-shop');
    });
  }
});

test('the first player in a Storyteller-only room joins directly and handles approvals', () => {
  const { room, host, alice, bob, cara, dylan, act, view } = table();
  const enter = (member, channelId) => act(member, 'voiceEnterRoom', { channelId });
  const library = () => view(host).channels.find(({ id }) => id === 'library');
  act(host, 'phase', { phase: 'day' });
  enter(host, 'library');
  assert.equal(library().controllerId, null);
  room.voice.requests.push({ id: 'old-request', fromId: bob.id, channelId: 'library' });
  assert.deepEqual(view(bob).outgoing, []);
  fails(404, () => act(host, 'voiceRespond', { requestId: 'old-request', accept: true }));
  enter(alice, 'library');
  assert.equal(library().controllerId, alice.id);
  assert.deepEqual(library().memberIds, [host.id, alice.id]);
  assert.deepEqual(view(alice).incoming, []);

  enter(bob, 'library');
  const [request] = view(alice).incoming;
  assert.deepEqual(view(host).incoming, []);
  fails(404, () => act(host, 'voiceRespond', { requestId: request.id, accept: true }));
  act(alice, 'voiceRespond', { requestId: request.id, accept: true });
  enter(cara, 'library');
  const [pending] = view(alice).incoming;
  enter(alice, town);
  assert.equal(library().controllerId, bob.id);
  assert.deepEqual(view(bob).incoming, [pending]);
  enter(bob, town);
  assert.equal(library().controllerId, null);
  assert.deepEqual(view(cara).outgoing, []);
  enter(dylan, 'library');
  assert.equal(library().controllerId, dylan.id);
});

test('recall returns players to Town Square, while nominations close side rooms', () => {
  const { room, token, host, alice, bob, cara, act, view } = table();
  const enter = (member, channelId) => act(member, 'voiceEnterRoom', { channelId });
  act(host, 'phase', { phase: 'day' });
  enter(alice, 'dark-alley');
  enter(cara, 'dark-alley');
  const restored = JSON.parse(JSON.stringify(room));
  assert.deepEqual(projectRoom(restored, authenticate(restored, token)).voice, view(host));
  fails(403, () => act(alice, 'voiceRecall'));
  act(host, 'voiceRecall');
  assert.equal(view(alice).channelId, town);
  assert.equal(view(host).privateOpen, true);
  assert.deepEqual(view(cara).outgoing, []);
  room.voice = { groups: [{ id: 'legacy-random-room', memberIds: [alice.id, cara.id] }], requests: [
    { id: 'legacy-request', channelId: 'legacy-random-room', fromId: bob.id, toId: alice.id },
  ] };
  assert.equal(view(host).privateOpen, true);
  assert.equal(view(alice).channelId, town);
  assert.deepEqual(view(bob).outgoing, []);
  enter(alice, 'dark-alley');
  assert.equal(view(alice).channelId, 'dark-alley');
  act(host, 'openNominations');
  assert.equal(view(alice).channelId, town);
  act(host, 'nominate', { playerId: bob.id, nominatorId: alice.id });
  assert.equal(view(alice).channelId, town);
  assert.equal(view(alice).privateOpen, false);
  act(host, 'cancelVote', { nominationId: room.nomination.id });
  assert.equal(view(alice).privateOpen, false);
  fails(409, () => enter(alice, 'dark-alley'));
  act(host, 'phase', { phase: 'night' });
  assert.equal(view(host).channelId, 'cottage:' + host.id);
  assert.equal(view(alice).channelId, 'cottage:' + alice.id);
  assert.deepEqual(view(host).channels[0], { id: town, memberIds: [] });
  assert.ok(view(host).channels.filter(({ kind }) => kind === 'side').every(({ memberIds }) => !memberIds.length));
  act(host, 'phase', { phase: 'day' });
  assert.equal(view(alice).privateOpen, true);
  assert.equal(view(alice).channelId, town);
});

test('the Storyteller can move directly between occupied side rooms', () => {
  const { room, host, alice, cara, act, view } = table();
  const enter = (member, channelId) => act(member, 'voiceEnterRoom', { channelId });
  act(host, 'phase', { phase: 'day' });
  enter(alice, 'dark-alley');
  enter(cara, 'library');
  const firstInitialScope = mediaScope(room, alice);
  const secondInitialScope = mediaScope(room, cara);
  enter(host, 'dark-alley');
  assert.equal(view(host).channelId, 'dark-alley');
  const firstVisitScope = mediaScope(room, host);
  assert.equal(firstVisitScope, mediaScope(room, alice));
  assert.notEqual(firstVisitScope, firstInitialScope);
  assert.equal(secondInitialScope, mediaScope(room, cara));
  enter(host, 'dark-alley');
  assert.equal(firstVisitScope, mediaScope(room, host));
  enter(host, 'library');
  assert.equal(view(host).channelId, 'library');
  assert.equal(view(alice).channelId, 'dark-alley');
  assert.notEqual(mediaScope(room, alice), firstVisitScope);
  assert.notEqual(mediaScope(room, alice), firstInitialScope);
  assert.notEqual(mediaScope(room, cara), secondInitialScope);
  assert.equal(mediaScope(room, host), mediaScope(room, cara));
  act(host, 'openNominations');
  fails(409, () => enter(host, 'dark-alley'));
});

test('chat keeps private history for its original audience and shares Town Square across rooms', () => {
  const { room, host, alice, bob, cara, spectator, act, view } = table();
  const enter = (member, channelId) => act(member, 'voiceEnterRoom', { channelId });
  const chat = member => projectRoom(room, member).chat;
  const texts = member => chat(member).map(({ text }) => text);
  act(host, 'phase', { phase: 'day' });
  act(host, 'chat', { text: 'Meet in Town Square' });
  enter(alice, 'library');
  fails(409, () => act(alice, 'chat', { text: 'Stale destination', channelId: town }));
  const initialLibrary = privateChatDestination(room, alice);
  act(alice, 'chat', { text: 'Library before Bob', ...initialLibrary });
  assert.deepEqual(texts(alice), ['Meet in Town Square', 'Library before Bob']);
  assert.deepEqual(texts(host), ['Meet in Town Square']);
  enter(bob, 'library');
  assert.deepEqual(privateChatDestination(room, alice), initialLibrary, 'A pending request does not change the audience.');
  assert.deepEqual(texts(bob), ['Meet in Town Square']);
  act(alice, 'voiceRespond', { requestId: view(alice).incoming[0].id, accept: true });
  const approvedLibrary = privateChatDestination(room, alice);
  assert.equal(approvedLibrary.channelId, initialLibrary.channelId);
  assert.notEqual(approvedLibrary.chatAudienceKey, initialLibrary.chatAudienceKey);
  assert.deepEqual(privateChatDestination(room, bob), approvedLibrary);
  assert.equal(projectRoom(room, spectator).chatAudienceKey, undefined);
  assert.equal(projectRoom(room, host).chatAudienceKey, undefined);
  assert.throws(() => act(alice, 'chat', { text: 'Draft from before Bob joined', ...initialLibrary }), {
    status: 409, message: 'The private room audience changed. Your message was not sent.',
  });
  fails(409, () => act(alice, 'chat', { text: 'Missing audience key', channelId: 'library' }));
  assert.deepEqual(texts(bob), ['Meet in Town Square']);
  act(host, 'chat', { text: 'While they were away' });
  act(alice, 'chat', { text: 'Public message from the Library', channelId: town, toTownSquare: true });
  const publicHistory = ['Meet in Town Square', 'While they were away', 'Public message from the Library'];
  assert.deepEqual(texts(bob), publicHistory);
  assert.equal(chat(cara).at(-1).channelName, 'Town Square');
  const prior = structuredClone(room);
  const spectatorView = projectRoom(room, spectator);
  act(alice, 'chat', { text: 'Library with Bob', ...approvedLibrary });
  updateViewRevisions(prior, room, mediaScope);
  assert.deepEqual(projectRoom(room, spectator), spectatorView);
  assert.deepEqual(texts(bob), [...publicHistory, 'Library with Bob']);
  assert.equal(chat(bob).at(-1).channelId, 'library');
  assert.equal(chat(bob).at(-1).channelName, 'Library');
  assert.equal(Object.hasOwn(chat(bob).at(-1), 'audienceIds'), false);
  act(bob, 'chat', { text: 'Whisper to Cara', to: cara.id });
  const bobHistory = [...publicHistory, 'Library with Bob', 'Whisper to Cara'];
  const caraHistory = [...publicHistory, 'Whisper to Cara'];
  const aliceHistory = ['Meet in Town Square', 'Library before Bob', ...publicHistory.slice(1), 'Library with Bob', 'Bob whispered to Cara.'];
  assert.deepEqual(texts(bob), bobHistory);
  assert.deepEqual(texts(cara), caraHistory);
  assert.equal(Object.hasOwn(chat(cara).at(-1), 'channelId'), false);
  assert.deepEqual(texts(alice), aliceHistory);
  assert.deepEqual(texts(host), caraHistory);
  act(bob, 'voiceLeave');
  assert.notEqual(privateChatDestination(room, alice).chatAudienceKey, approvedLibrary.chatAudienceKey);
  fails(409, () => act(alice, 'chat', { text: 'Draft from before Bob left', ...approvedLibrary }));
  act(host, 'voiceRecall');
  assert.deepEqual(texts(alice), aliceHistory);
  assert.deepEqual(texts(bob), bobHistory);
  enter(bob, 'library');
  assert.deepEqual(texts(bob), bobHistory);
  enter(cara, 'library');
  act(bob, 'voiceRespond', { requestId: view(bob).incoming[0].id, accept: true });
  assert.deepEqual(texts(cara), caraHistory);
  assert.equal(projectRoom(room, spectator).chatChannelId, 'spectators');
});

test('saved side rooms without a generation still have stable chat audience keys', () => {
  const { room, host, alice, bob, act, view } = table();
  act(host, 'phase', { phase: 'day' });
  act(alice, 'voiceEnterRoom', { channelId: 'library' });
  delete room.voice.sideRooms[0].generation;
  const destination = privateChatDestination(room, alice);
  const restored = structuredClone(room);
  assert.deepEqual(privateChatDestination(restored, restored.members.find(member => member.id === alice.id)), destination);
  act(alice, 'chat', { text: 'Send from an older saved Library', ...destination });
  assert.equal(projectRoom(room, alice).chat.at(-1).text, 'Send from an older saved Library');
  act(bob, 'voiceEnterRoom', { channelId: 'library' });
  act(alice, 'voiceRespond', { requestId: view(alice).incoming[0].id, accept: true });
  fails(409, () => act(alice, 'chat', { text: 'Stale saved Library draft', ...destination }));
  assert.deepEqual(projectRoom(room, bob).chat, []);
});

test('new whispers show text to the Storyteller and metadata only to other current players', () => {
  const { room, host, alice, bob, cara, spectator, act } = table();
  const chat = member => projectRoom(room, member).chat;
  act(alice, 'chat', { text: 'A quiet message', to: bob.id });
  const { id, at } = room.chat[0];
  const whisper = { id, at, from: alice.id, fromName: 'Alice', to: bob.id, toName: 'Bob', text: 'A quiet message' };
  for (const member of [alice, bob, host]) assert.deepEqual(chat(member), [whisper]);
  assert.deepEqual(chat(cara), [{ id, at, kind: 'whisper-notice', text: 'Alice whispered to Bob.' }]);
  assert.deepEqual(chat(spectator), []);
  const late = authenticate(room, joinRoom(room, { name: 'Late player' }).token);
  assert.equal(late.kind, 'player');
  assert.deepEqual(chat(late), []);

  act(alice, 'chat', { text: 'Question for the Storyteller', to: host.id });
  assert.equal(chat(cara).at(-1).text, 'Alice whispered to Storyteller.');
  assert.equal(chat(host).at(-1).text, 'Question for the Storyteller');
  const before = chat(cara);
  act(host, 'chat', { text: 'Private guidance', to: alice.id });
  assert.equal(chat(alice).at(-1).text, 'Private guidance');
  fails(403, () => act(spectator, 'chat', { text: 'Spectator question', to: bob.id }));
  act(spectator, 'chat', { text: 'Spectator question', to: host.id });
  assert.equal(chat(spectator).at(-1).text, 'Spectator question');
  assert.equal(chat(host).at(-1).text, 'Spectator question');
  assert.deepEqual(chat(cara), before);
});

test('saved whispers keep their original participant-only visibility', () => {
  const { room, host, alice, bob, cara } = table();
  const entry = { id: 'original', at: new Date().toISOString(), from: alice.id, fromName: alice.name,
    to: bob.id, toName: bob.name, text: 'Previously sent whisper' };
  room.chat.push(entry);
  for (const member of [alice, bob]) assert.deepEqual(projectRoom(room, member).chat, [entry]);
  for (const member of [host, cara]) assert.deepEqual(projectRoom(room, member).chat, []);
});

test('night chat pauses ordinary public messages and preserves announcements, cottage messages, and dawn history', () => {
  const { room, host, alice, bob, cara, spectator, act } = table();
  const texts = member => projectRoom(room, member).chat.map(({ text }) => text);
  act(bob, 'chat', { text: 'Before night', channelId: town, toTownSquare: true });
  const beforeNight = ['Before night'];
  act(host, 'phase', { phase: 'night' });
  assert.deepEqual(texts(alice), beforeNight);
  assert.equal(projectRoom(room, spectator).chatChannelId, 'spectators');
  assert.equal(projectRoom(room, spectator).chatAudienceKey, undefined);
  fails(403, () => act(spectator, 'chat', { text: 'No Town Square send', toTownSquare: true }));
  act(alice, 'chat', { text: 'Before the Storyteller came' });
  act(host, 'voiceVisitCottage', { playerId: alice.id });
  assert.deepEqual(texts(host), beforeNight);
  act(alice, 'chat', { text: 'In Alice’s cottage with the Storyteller' });
  assert.deepEqual(texts(host), [...beforeNight, 'In Alice’s cottage with the Storyteller']);
  assert.equal(projectRoom(room, host).chat.at(-1).channelName, 'Alice’s cottage');
  assert.deepEqual(texts(bob), beforeNight);
  act(host, 'chat', { text: 'Storyteller cottage message', ...privateChatDestination(room, host) });
  act(host, 'voiceVisitCottage', { playerId: bob.id });
  fails(403, () => act(alice, 'chat', { text: 'Player whisper at night', to: bob.id }));
  act(alice, 'chat', { text: 'Whisper to the Storyteller', to: host.id });
  act(host, 'chat', { text: 'Whisper from the Storyteller', to: alice.id });
  const privateHistory = ['In Alice’s cottage with the Storyteller', 'Storyteller cottage message',
    'Whisper to the Storyteller', 'Whisper from the Storyteller'];
  assert.deepEqual(texts(host), [...beforeNight, ...privateHistory]);
  assert.deepEqual(texts(alice), [...beforeNight, 'Before the Storyteller came', ...privateHistory]);
  assert.deepEqual(texts(bob), beforeNight);
  assert.deepEqual(texts(cara), beforeNight);
  for (const member of [alice, host]) {
    assert.throws(() => act(member, 'chat', { text: 'Public at night', channelId: town, toTownSquare: true }),
      { status: 403, message: 'Public chat reopens at dawn.' });
  }
  fails(403, () => act(alice, 'announce', { text: 'Player announcement' }));
  act(host, 'announce', { text: 'Storyteller announcement' });
  assert.deepEqual(texts(bob), [...beforeNight, 'Storyteller announcement']);
  assert.equal(projectRoom(room, bob).chat.at(-1).kind, 'announcement');
  act(host, 'phase', { phase: 'day' });
  assert.equal(projectRoom(room, host).chatAudienceKey, undefined);
  act(alice, 'chat', { text: 'Public after dawn', channelId: town, toTownSquare: true });
  act(host, 'chat', { text: 'Storyteller public message after dawn', channelId: town, toTownSquare: true });
  const publicHistory = ['Storyteller announcement', 'Nobody died overnight.', 'Public after dawn', 'Storyteller public message after dawn'];
  assert.deepEqual(texts(host), [...beforeNight, ...privateHistory, ...publicHistory]);
  assert.deepEqual(texts(bob), [...beforeNight, ...publicHistory]);
  assert.deepEqual(texts(spectator), [...beforeNight, ...publicHistory]);
  const late = authenticate(room, joinRoom(room, { name: 'Late watcher' }).token);
  assert.deepEqual(texts(late), []);
});

test('side-room traffic preserves each attendee’s history and cannot evict another player’s Town Square chat', () => {
  const { room, host, alice, bob, act } = table();
  const chat = member => projectRoom(room, member).chat;
  act(host, 'phase', { phase: 'day' });
  act(host, 'chat', { text: 'Town Square history' });
  act(alice, 'voiceEnterRoom', { channelId: 'library' });
  const before = projectRoom(room, bob);
  for (let i = 0; i < 151; i++) {
    const previous = structuredClone(room);
    act(alice, 'chat', { text: 'Library ' + i });
    updateViewRevisions(previous, room, mediaScope);
  }
  assert.deepEqual(projectRoom(room, bob), before);
  assert.equal(chat(alice).length, 150);
  assert.equal(chat(alice)[0].text, 'Library 1');
  const libraryHistory = chat(alice);
  act(alice, 'voiceEnterRoom', { channelId: town });
  assert.deepEqual(chat(alice), libraryHistory);
});

test('night cottages are only visible to their owner and the Storyteller', () => {
  const { room, token, host, alice, bob, cara, dylan, emil, spectator, act, view } = table();
  const cottages = member => view(member).channels.filter(channel => channel.kind === 'cottage');
  fails(409, () => act(host, 'voiceVisitCottage', { playerId: alice.id }));
  act(host, 'phase', { phase: 'night' });
  assert.deepEqual(cottages(host).map(({ playerId }) => playerId), [host.id, alice.id, bob.id, cara.id, dylan.id, emil.id]);
  assert.deepEqual(cottages(alice).map(({ playerId, memberIds }) => [playerId, memberIds]), [[alice.id, [alice.id]]]);
  assert.equal(view(spectator).channelId, 'spectators-voice');
  assert.deepEqual(cottages(spectator), []);
  assert.notEqual(mediaScope(room, spectator), mediaScope(room, alice));
  fails(403, () => act(alice, 'voiceVisitCottage', { playerId: bob.id }));
  fails(400, () => act(host, 'voiceVisitCottage', { playerId: spectator.id }));
  fails(409, () => act(alice, 'voiceEnterRoom', { channelId: 'dark-alley' }));
  fails(409, () => act(alice, 'voiceEnterRoom', { channelId: town }));
  act(host, 'voiceVisitCottage', { playerId: alice.id });
  assert.equal(view(host).channelId, view(alice).channelId);
  assert.deepEqual(cottages(alice)[0].memberIds, [alice.id, host.id]);
  assert.deepEqual(cottages(bob)[0].memberIds, [bob.id]);
  const restored = JSON.parse(JSON.stringify(room));
  assert.deepEqual(projectRoom(restored, authenticate(restored, token)).voice, view(host));
  act(host, 'voiceVisitCottage', { playerId: bob.id });
  assert.deepEqual(cottages(alice)[0].memberIds, [alice.id]);
  assert.deepEqual(cottages(bob)[0].memberIds, [bob.id, host.id]);
  act(host, 'voiceVisitCottage', { playerId: null, chatId: view(host).nightChat.id });
  assert.equal(view(host).channelId, 'cottage:' + host.id);
  assert.deepEqual(cottages(bob)[0].memberIds, [bob.id]);
  act(host, 'phase', { phase: 'day' });
  for (const member of [host, alice, bob, cara, dylan, emil]) {
    assert.equal(view(member).channelId, town);
    assert.deepEqual(cottages(member), []);
  }
});

test('cottage visits advance only the revisions of people whose view changes', () => {
  const { room, host, alice, bob, cara, spectator, act } = table();
  act(host, 'phase', { phase: 'night' });
  const watchers = [host, alice, bob, cara, spectator];
  const revisions = () => watchers.map(member => projectRoom(room, member).revision);
  function visit(playerId) {
    const previous = structuredClone(room);
    act(host, 'voiceVisitCottage', { playerId });
    updateViewRevisions(previous, room, mediaScope);
  }
  const initial = revisions();
  visit(alice.id);
  assert.deepEqual(revisions(), initial.map((revision, index) => revision + Number(index < 2)));
  visit(bob.id);
  assert.deepEqual(revisions(), initial.map((revision, index) => revision + (index < 2 ? 2 : index === 2 ? 1 : 0)));
  visit(bob.id);
  assert.deepEqual(revisions(), initial.map((revision, index) => revision + (index < 2 ? 2 : index === 2 ? 1 : 0)));
});

test('night media scopes rotate for changed cottage audiences and at every night boundary', () => {
  const { room, host, alice, bob, act } = table();
  const scope = member => mediaScope(room, member);
  const preNightTown = scope(alice);
  act(host, 'phase', { phase: 'night' });
  const aliceAlone = scope(alice);
  const bobAlone = scope(bob);
  const hostAlone = scope(host);
  assert.equal(new Set([preNightTown, aliceAlone, bobAlone, hostAlone]).size, 4);
  act(host, 'voiceVisitCottage', { playerId: alice.id });
  const firstVisit = scope(host);
  assert.equal(firstVisit, scope(alice));
  assert.notEqual(firstVisit, aliceAlone);
  assert.equal(scope(bob), bobAlone);
  act(host, 'voiceVisitCottage', { playerId: bob.id });
  assert.equal(scope(host), scope(bob));
  assert.notEqual(scope(alice), aliceAlone);
  assert.notEqual(scope(alice), firstVisit);
  act(host, 'voiceVisitCottage', { playerId: alice.id });
  const finalVisit = scope(host);
  assert.notEqual(finalVisit, firstVisit);
  act(host, 'nightDone', { playerId: bob.id, done: true });
  assert.equal(scope(host), finalVisit);
  act(host, 'nightDone', { playerId: alice.id, done: true });
  assert.ok(room.nightDone.includes(alice.id));
  assert.notEqual(scope(alice), finalVisit);
  assert.notEqual(scope(host), scope(alice));
  assert.notEqual(scope(host), hostAlone);
  const endingCottage = scope(alice);
  act(host, 'phase', { phase: 'day' });
  const dawnTown = scope(alice);
  assert.equal(dawnTown, scope(host));
  assert.notEqual(dawnTown, preNightTown);
  act(host, 'phase', { phase: 'night' });
  const secondNight = scope(alice);
  assert.notEqual(secondNight, endingCottage);
  act(host, 'reset');
  assert.notEqual(scope(alice), dawnTown);
  for (const playerId of room.seats) act(host, 'assign', { playerId, roleId: 'chef' });
  act(host, 'phase', { phase: 'night' });
  assert.notEqual(scope(alice), secondNight);
  assert.notEqual(scope(alice), aliceAlone);
});

test('a saved night created before cottages can still start a private visit', () => {
  const { room, host, alice, act, view } = table();
  act(host, 'phase', { phase: 'night' });
  delete room.voiceEpoch;
  const initial = mediaScope(room, alice);
  assert.ok(initial);
  act(host, 'voiceVisitCottage', { playerId: alice.id });
  assert.equal(view(host).channelId, view(alice).channelId);
  assert.notEqual(mediaScope(room, alice), initial);
});

test('night group invitations and chat stay private to the intended audiences', () => {
  const { room, host, alice, bob, cara, dylan, emil, spectator, act, view } = table();
  const update = (...args) => {
    const previous = structuredClone(room);
    act(...args);
    updateViewRevisions(previous, room, mediaScope);
  };
  const state = member => projectRoom(room, member);
  const scope = member => mediaScope(room, member);
  const history = member => state(member).chat.map(({ text }) => text);
  const answer = (member, accept) => update(member, 'voiceAnswerNightInvite', {
    inviteId: view(member).nightInvite.id, accept,
  });

  update(host, 'phase', { phase: 'night' });
  update(host, 'voiceVisitCottage', { playerId: alice.id });
  update(alice, 'chat', { text: 'Original private discussion' });
  const { id: chatId } = view(host).nightChat;
  const soloBob = scope(bob);
  const soloCara = scope(cara);
  const originalCall = scope(host);
  const aliceBeforeInvites = state(alice);
  const untouched = [dylan, emil, spectator].map(state);
  const invitation = { chatId, playerIds: [bob.id, cara.id] };

  fails(403, () => act(alice, 'voiceInviteNight', invitation));
  fails(409, () => act(host, 'voiceInviteNight', { chatId, playerIds: [bob.id, spectator.id] }));
  assert.deepEqual(view(host).nightChat.invites, []);
  update(host, 'voiceInviteNight', invitation);
  assert.deepEqual(view(host).nightChat.invites.map(({ playerId }) => playerId), [bob.id, cara.id]);
  const { id: inviteId } = view(bob).nightInvite;
  assert.deepEqual(view(bob).nightInvite, { id: inviteId, fromId: host.id });
  assert.equal(view(bob).nightChat, undefined);
  assert.equal(scope(bob), soloBob);
  assert.deepEqual(state(alice), aliceBeforeInvites);
  assert.deepEqual([dylan, emil, spectator].map(state), untouched);
  fails(404, () => act(dylan, 'voiceAnswerNightInvite', { inviteId, accept: true }));

  answer(bob, true);
  fails(404, () => act(bob, 'voiceAnswerNightInvite', { inviteId, accept: true }));
  const firstGroup = scope(bob);
  assert.equal(scope(host), firstGroup);
  assert.equal(scope(alice), firstGroup);
  assert.notEqual(firstGroup, originalCall);
  assert.notEqual(firstGroup, soloBob);
  assert.equal(scope(cara), soloCara);
  assert.deepEqual(view(bob).nightChat, { id: chatId, ownerId: alice.id,
    memberIds: [alice.id, host.id, bob.id], canLeave: true });
  assert.equal(view(alice).nightChat.canLeave, false);
  assert.deepEqual(view(alice).nightChat.memberIds, view(bob).nightChat.memberIds);
  assert.equal(view(bob).nightInvite, undefined);
  assert.deepEqual(history(bob), []);

  const groupDestination = privateChatDestination(room, bob);
  assert.deepEqual(privateChatDestination(room, alice), groupDestination);
  assert.equal(groupDestination.channelId, aliceBeforeInvites.chatChannelId);
  assert.notEqual(groupDestination.chatAudienceKey, aliceBeforeInvites.chatAudienceKey);
  audienceChanged(() => act(alice, 'chat', { text: 'Draft from before Bob joined',
    channelId: aliceBeforeInvites.chatChannelId, chatAudienceKey: aliceBeforeInvites.chatAudienceKey }));
  assert.deepEqual(history(bob), []);
  assert.deepEqual(history(host), ['Original private discussion']);
  update(bob, 'chat', { text: 'First group message', ...groupDestination });
  assert.equal(state(alice).chat.at(-1).channelName, 'Private night chat');
  assert.deepEqual(history(host), ['Original private discussion', 'First group message']);
  assert.deepEqual(history(cara), []);
  assert.deepEqual([dylan, emil, spectator].map(state), untouched);
  fails(403, () => act(bob, 'chat', { text: 'Still private to the Storyteller', to: alice.id }));

  answer(cara, true);
  assert.deepEqual(history(cara), []);
  assert.equal(scope(cara), scope(bob));
  assert.notEqual(scope(bob), firstGroup);
  update(cara, 'chat', { text: 'Message after joining' });
  assert.deepEqual(history(bob), ['First group message', 'Message after joining']);
  assert.deepEqual(history(cara), ['Message after joining']);

  const fullGroup = scope(host);
  update(host, 'voiceInviteNight', { chatId, playerIds: [dylan.id, emil.id] });
  answer(dylan, false);
  const emilInvite = view(emil).nightInvite.id;
  update(host, 'voiceCancelNightInvite', { inviteId: emilInvite });
  assert.equal(view(dylan).nightInvite, undefined);
  assert.equal(view(emil).nightInvite, undefined);
  assert.equal(scope(host), fullGroup);
  fails(404, () => act(emil, 'voiceAnswerNightInvite', { inviteId: emilInvite, accept: true }));
  fails(403, () => act(alice, 'voiceLeaveNightChat', { chatId }));

  update(bob, 'voiceLeaveNightChat', { chatId });
  assert.equal(view(bob).channelId, 'cottage:' + bob.id);
  assert.equal(view(bob).nightChat, undefined);
  assert.notEqual(scope(bob), soloBob);
  assert.notEqual(scope(host), fullGroup);
  assert.deepEqual(view(cara).nightChat.memberIds, [alice.id, host.id, cara.id]);
  update(alice, 'chat', { text: 'After Bob left' });
  assert.deepEqual(history(bob), ['First group message', 'Message after joining']);
  assert.deepEqual(history(cara), ['Message after joining', 'After Bob left']);
});

test('replacing the Storyteller in the same cottage rejects stale sends without changing chat history', () => {
  const { room, host, alice, bob, cara, act, view } = table();
  const helper = authenticate(room, joinRoom(room, { name: 'Lily', spectator: true }).token);
  act(host, 'inviteStoryteller', { memberId: helper.id });
  act(helper, 'answerStorytellerInvite', { inviteId: projectRoom(room, helper).storytellerInvite.id, accept: true });
  act(host, 'phase', { phase: 'night' });
  act(host, 'voiceVisitCottage', { playerId: alice.id });
  act(helper, 'voiceVisitCottage', { playerId: bob.id });
  const first = privateChatDestination(room, alice);
  assert.deepEqual(privateChatDestination(room, host), first);
  const other = privateChatDestination(room, cara);
  assert.notDeepEqual(privateChatDestination(room, helper), first);
  act(alice, 'chat', { text: 'Already sent to the first host', ...first });

  act(host, 'voiceVisitCottage', { playerId: null, chatId: view(host).nightChat.id });
  act(helper, 'voiceVisitCottage', { playerId: alice.id });
  const replacement = privateChatDestination(room, alice);
  assert.equal(replacement.channelId, first.channelId);
  assert.notEqual(replacement.chatAudienceKey, first.chatAudienceKey);
  assert.deepEqual(privateChatDestination(room, helper), replacement);
  assert.deepEqual(privateChatDestination(room, cara), other);
  audienceChanged(() => act(alice, 'chat', { text: 'Stale draft for the first host', ...first }));
  audienceChanged(() => act(alice, 'chat', { text: 'Old client send', channelId: first.channelId }));
  assert.deepEqual(projectRoom(room, helper).chat, []);

  act(alice, 'chat', { text: 'Reviewed with the new host', ...replacement });
  act(helper, 'chat', { text: 'Intentional current-audience send' });
  const texts = member => projectRoom(room, member).chat.map(({ text }) => text);
  assert.deepEqual(texts(host), ['Already sent to the first host']);
  assert.deepEqual(texts(helper), ['Reviewed with the new host', 'Intentional current-audience send']);
  assert.deepEqual(texts(alice), [...texts(host), ...texts(helper)]);
  assert.deepEqual(texts(bob), []);
  assert.deepEqual(texts(cara), []);
  assert.ok(projectRoom(room, alice).chat.every(entry => !Object.hasOwn(entry, 'chatAudienceKey')));
});

test('the Storyteller can return one joined night guest to their cottage', () => {
  const { room, host, alice, bob, cara, dylan, emil, act, view } = table();
  act(host, 'phase', { phase: 'night' });
  const bobCottage = mediaScope(room, bob);
  act(host, 'voiceVisitCottage', { playerId: alice.id });
  const { id: chatId } = view(host).nightChat;
  act(host, 'voiceInviteNight', { chatId, playerIds: [bob.id, cara.id, dylan.id] });
  for (const guest of [bob, cara]) {
    act(guest, 'voiceAnswerNightInvite', { inviteId: view(guest).nightInvite.id, accept: true });
  }

  const removal = { chatId, playerId: bob.id };
  const oldScope = mediaScope(room, host);
  const pending = view(dylan).nightInvite;
  const outsider = projectRoom(room, emil);
  fails(403, () => act(alice, 'voiceRemoveNightGuest', removal));
  fails(409, () => act(host, 'voiceRemoveNightGuest', { ...removal, chatId: 'expired' }));
  for (const player of [alice, host, dylan, emil]) {
    fails(409, () => act(host, 'voiceRemoveNightGuest', { chatId, playerId: player.id }));
  }
  assert.equal(mediaScope(room, host), oldScope);

  const previous = structuredClone(room);
  act(host, 'voiceRemoveNightGuest', removal);
  updateViewRevisions(previous, room, mediaScope);
  assert.equal(view(bob).channelId, 'cottage:' + bob.id);
  assert.equal(view(bob).nightChat, undefined);
  assert.notEqual(mediaScope(room, bob), bobCottage);
  assert.notEqual(mediaScope(room, bob), oldScope);
  const newScope = mediaScope(room, host);
  assert.notEqual(newScope, oldScope);
  for (const member of [host, alice, cara]) {
    assert.equal(view(member).nightChat.id, chatId);
    assert.deepEqual(view(member).nightChat.memberIds, [alice.id, host.id, cara.id]);
    assert.equal(mediaScope(room, member), newScope);
  }
  assert.deepEqual(view(dylan).nightInvite, pending);
  assert.deepEqual(projectRoom(room, emil), outsider);
  fails(409, () => act(host, 'voiceRemoveNightGuest', removal));
  act(cara, 'chat', { text: 'Continuing the call' });
  assert.equal(projectRoom(room, alice).chat.at(-1).text, 'Continuing the call');
  assert.deepEqual(projectRoom(room, bob).chat, []);
});

test('closing or changing night contacts retires saved group chats and their invitations', () => {
  const { room, token, host, alice, bob, cara, dylan, act } = table();
  act(host, 'phase', { phase: 'night' });

  // A previous version could save an active cottage without a group-chat ID.
  room.nightVoice = { playerId: alice.id, versions: { [alice.id]: 3, [host.id]: 1 } };
  const restored = JSON.parse(JSON.stringify(room));
  const member = player => restored.members.find(({ id }) => id === player.id);
  const savedHost = authenticate(restored, token);
  const view = player => projectRoom(restored, member(player)).voice;
  const send = (player, type, payload) => applyAction(restored, member(player), { type, ...payload });
  const { id: chatId } = view(savedHost).nightChat;
  send(savedHost, 'voiceInviteNight', { chatId, playerIds: [bob.id, cara.id] });
  send(bob, 'voiceAnswerNightInvite', { inviteId: view(bob).nightInvite.id, accept: true });
  assert.equal(view(bob).nightChat.id, chatId);
  const firstInvite = view(cara).nightInvite.id;
  const groupScope = mediaScope(restored, member(bob));

  send(savedHost, 'voiceVisitCottage', { playerId: dylan.id });
  assert.equal(view(alice).nightChat, undefined);
  assert.equal(view(bob).nightChat, undefined);
  assert.equal(view(cara).nightInvite, undefined);
  assert.notEqual(mediaScope(restored, member(bob)), groupScope);
  fails(404, () => send(cara, 'voiceAnswerNightInvite', { inviteId: firstInvite, accept: true }));
  fails(409, () => send(savedHost, 'voiceInviteNight', { chatId, playerIds: [cara.id] }));

  const secondChat = view(savedHost).nightChat.id;
  send(savedHost, 'voiceInviteNight', { chatId: secondChat, playerIds: [cara.id] });
  const secondInvite = view(cara).nightInvite.id;
  fails(409, () => send(savedHost, 'voiceVisitCottage', { playerId: null, chatId }));
  fails(409, () => send(savedHost, 'voiceVisitCottage', { playerId: null }));
  assert.equal(view(savedHost).nightChat.id, secondChat);
  assert.equal(view(cara).nightInvite.id, secondInvite);
  send(savedHost, 'voiceVisitCottage', { playerId: null, chatId: secondChat });
  assert.equal(view(savedHost).channelId, 'cottage:' + savedHost.id);
  assert.equal(view(cara).nightInvite, undefined);
  fails(404, () => send(cara, 'voiceAnswerNightInvite', { inviteId: secondInvite, accept: true }));

  send(savedHost, 'voiceVisitCottage', { playerId: alice.id });
  const lastChat = view(savedHost).nightChat.id;
  assert.notEqual(lastChat, chatId);
  fails(409, () => send(savedHost, 'voiceVisitCottage', { playerId: null, chatId }));
  send(savedHost, 'voiceInviteNight', { chatId: lastChat, playerIds: [bob.id, cara.id] });
  send(bob, 'voiceAnswerNightInvite', { inviteId: view(bob).nightInvite.id, accept: true });
  const lastInvite = view(cara).nightInvite.id;
  send(savedHost, 'phase', { phase: 'day' });
  for (const player of [savedHost, alice, bob, cara, dylan]) {
    assert.equal(view(player).nightChat, undefined);
    assert.equal(view(player).nightInvite, undefined);
    assert.equal(view(player).channelId, town);
  }
  assert.equal(restored.nightVoice, undefined);
  fails(409, () => send(cara, 'voiceAnswerNightInvite', { inviteId: lastInvite, accept: true }));
});

test('legacy cottage scope and invite IDs survive handover and first parallel call', () => {
  const { room, host, alice, bob, cara, dylan, emil, act, view } = table();
  const helper = authenticate(room, joinRoom(room, { name: 'Lily', spectator: true }).token);
  act(host, 'inviteStoryteller', { memberId: helper.id });
  act(helper, 'answerStorytellerInvite', { inviteId: projectRoom(room, helper).storytellerInvite.id, accept: true });
  act(host, 'phase', { phase: 'night' });
  room.nightVoice = {
    playerId: alice.id,
    versions: { [alice.id]: 3, [bob.id]: 1, [host.id]: 1 },
    guestIds: [bob.id], invites: [{ id: 'legacy-invite', playerId: cara.id }],
  };
  const legacyChat = view(host).nightChat;
  const legacyScope = mediaScope(room, bob);
  assert.deepEqual(legacyChat.memberIds, [alice.id, host.id, bob.id]);
  assert.deepEqual(view(cara).nightInvite, { id: 'legacy-invite', fromId: host.id });
  act(host, 'handOverRoom', { memberId: helper.id });
  assert.equal(projectRoom(room, helper).you.owner, true);
  assert.equal(view(helper).nightChat, undefined);
  assert.deepEqual(view(host).nightChat, legacyChat);
  assert.equal(mediaScope(room, host), legacyScope);

  act(helper, 'voiceVisitCottage', { playerId: dylan.id });
  const newChat = view(helper).nightChat;
  assert.notEqual(newChat.id, legacyChat.id);
  assert.deepEqual(view(host).nightChat, legacyChat);
  assert.deepEqual(view(cara).nightInvite, { id: 'legacy-invite', fromId: host.id });
  assert.equal(mediaScope(room, alice), legacyScope);
  assert.equal(mediaScope(room, bob), legacyScope);
  const newScope = mediaScope(room, helper);
  act(cara, 'voiceAnswerNightInvite', { inviteId: 'legacy-invite', accept: true });
  assert.equal(view(cara).nightChat.id, legacyChat.id);
  assert.notEqual(mediaScope(room, alice), legacyScope);
  assert.equal(mediaScope(room, helper), newScope);

  act(helper, 'voiceInviteNight', { chatId: newChat.id, playerIds: [emil.id] });
  const { id: inviteId } = view(emil).nightInvite;
  act(host, 'voiceVisitCottage', { playerId: emil.id });
  assert.equal(view(emil).nightInvite, undefined);
  assert.equal(view(emil).nightChat.id, view(host).nightChat.id);
  assert.deepEqual(view(helper).nightChat.invites, []);
  assert.equal(mediaScope(room, helper), newScope);
  fails(404, () => act(emil, 'voiceAnswerNightInvite', { inviteId, accept: true }));
  fails(404, () => act(helper, 'voiceCancelNightInvite', { inviteId }));
  fails(409, () => act(host, 'voiceVisitCottage', { playerId: null, chatId: legacyChat.id }));

  act(helper, 'nightDone', { playerId: emil.id, done: true });
  assert.equal(view(host).nightChat.ownerId, emil.id);
  assert.equal(view(helper).nightChat.id, newChat.id);
  act(helper, 'nightDone', { playerId: dylan.id, done: true });
  assert.equal(view(helper).nightChat, undefined);
  assert.equal(view(host).nightChat.ownerId, emil.id);
  act(host, 'phase', { phase: 'day' });
  assert.equal(room.nightVoice, undefined);
  for (const member of [host, helper, alice, bob, cara, dylan, emil]) {
    assert.equal(view(member).channelId, town);
    assert.equal(view(member).nightChat, undefined);
    assert.equal(view(member).nightBusyPlayerIds, undefined);
  }
});

test('a Traveller leaving their seat cannot retain a night chat or pending invitation', () => {
  const { room, host, alice, bob, spectator, act, view } = table();
  const seat = () => act(host, 'seatTraveller', { playerId: spectator.id, roleId: 'thief', alignment: 'good' });
  const inviteTraveller = () => {
    act(host, 'voiceInviteNight', { chatId: view(host).nightChat.id, playerIds: [spectator.id] });
    return view(spectator).nightInvite.id;
  };
  act(host, 'phase', { phase: 'night' });
  seat();
  act(host, 'voiceVisitCottage', { playerId: alice.id });
  const retiredInvite = inviteTraveller();
  act(spectator, 'travelOut');
  assert.equal(view(spectator).nightInvite, undefined);
  assert.deepEqual(view(host).nightChat.invites, []);
  seat();
  fails(404, () => act(spectator, 'voiceAnswerNightInvite', { inviteId: retiredInvite, accept: true }));

  act(spectator, 'voiceAnswerNightInvite', { inviteId: inviteTraveller(), accept: true });
  const groupScope = mediaScope(room, host);
  act(spectator, 'travelOut');
  assert.equal(view(spectator).nightChat, undefined);
  assert.equal(view(spectator).channelId, 'spectators-voice');
  assert.notEqual(mediaScope(room, spectator), groupScope);
  assert.notEqual(mediaScope(room, host), groupScope);
  assert.deepEqual(view(host).nightChat.memberIds, [alice.id, host.id]);

  seat();
  act(host, 'voiceVisitCottage', { playerId: spectator.id });
  act(host, 'voiceInviteNight', { chatId: view(host).nightChat.id, playerIds: [bob.id] });
  act(bob, 'voiceAnswerNightInvite', { inviteId: view(bob).nightInvite.id, accept: true });
  act(spectator, 'travelOut');
  assert.equal(view(host).nightChat, undefined);
  assert.equal(view(host).channelId, 'cottage:' + host.id);
  assert.equal(view(bob).nightChat, undefined);
  assert.equal(view(bob).channelId, 'cottage:' + bob.id);
});
