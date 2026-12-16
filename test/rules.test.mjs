import assert from 'node:assert/strict';
import test from 'node:test';
import { applyAction, authenticate, createRoom, joinRoom, projectRoom } from '../lib/rooms.mjs';
import { normalizeScript } from '../lib/scripts.mjs';

const script = {
  name: 'Rules test',
  roles: [
    { id: 'chef', name: 'Chef', team: 'townsfolk' },
    { id: 'bureaucrat', name: 'Bureaucrat', team: 'traveller' },
  ],
};

function act(room, token, type, fields) {
  applyAction(room, authenticate(room, token), { type, ...fields });
}

function view(room, token) {
  return projectRoom(room, authenticate(room, token));
}

function life(member) {
  return { alive: member.alive, deadVote: member.deadVote };
}

test('dawn publishes net overnight deaths and keeps life changes private until then', () => {
  const { room, token: host } = createRoom({ hostName: 'Storyteller', script });
  const alice = joinRoom(room, { name: 'Alice' }).token;
  const bob = joinRoom(room, { name: 'Bob' }).token;
  const cara = joinRoom(room, { name: 'Cara' }).token;
  const dylan = joinRoom(room, { name: 'Dylan' }).token;
  joinRoom(room, { name: 'Emil' });
  const spectator = joinRoom(room, { name: 'Spectator', spectator: true }).token;
  const { id: aliceId } = authenticate(room, alice);
  const { id: bobId } = authenticate(room, bob);
  const { id: caraId } = authenticate(room, cara);
  const { id: dylanId } = authenticate(room, dylan);
  const living = { alive: true, deadVote: false };
  const dead = { alive: false, deadVote: true };
  const lifeOf = (source, viewer, subjectId) => life(view(source, viewer).members.find(({ id }) => id === subjectId));

  for (const playerId of room.seats) act(room, host, 'assign', { playerId, roleId: 'chef' });
  act(room, host, 'phase', { phase: 'day' });
  assert.deepEqual(view(room, spectator).chat, []);
  act(room, host, 'alive', { playerId: bobId, alive: false });
  assert.deepEqual(lifeOf(room, alice, bobId), dead);

  act(room, host, 'phase', { phase: 'night' });
  // Older saves can already be at night without a snapshot field.
  delete room.nightLife;
  act(room, host, 'alive', { playerId: aliceId, alive: false });
  act(room, host, 'alive', { playerId: aliceId, alive: true });
  act(room, host, 'alive', { playerId: aliceId, alive: false });
  act(room, host, 'alive', { playerId: bobId, alive: true });
  act(room, host, 'alive', { playerId: caraId, alive: false });
  act(room, host, 'alive', { playerId: dylanId, alive: false });
  act(room, host, 'alive', { playerId: dylanId, alive: true });
  const restored = JSON.parse(JSON.stringify(room));

  assert.deepEqual(lifeOf(restored, host, aliceId), dead);
  assert.deepEqual(lifeOf(restored, host, bobId), living);
  for (const observer of [alice, bob, cara, dylan, spectator]) {
    assert.deepEqual(lifeOf(restored, observer, aliceId), living);
    assert.deepEqual(lifeOf(restored, observer, bobId), dead);
    assert.deepEqual(lifeOf(restored, observer, caraId), living);
    assert.deepEqual(view(restored, observer).chat, []);
  }
  assert.deepEqual(life(view(restored, alice).you), living);
  assert.deepEqual(life(view(restored, bob).you), dead);

  act(restored, host, 'phase', { phase: 'day' });
  act(restored, host, 'phase', { phase: 'day' });
  assert.deepEqual(life(view(restored, alice).you), dead);
  assert.deepEqual(lifeOf(restored, spectator, bobId), living);
  const savedAtDawn = JSON.parse(JSON.stringify(restored));
  for (const observer of [host, alice, bob, cara, dylan, spectator]) {
    assert.deepEqual(view(savedAtDawn, observer).chat.map(({ kind, day, from, fromName, to, text }) =>
      ({ kind, day, from, fromName, to, text })), [
      { kind: 'dawn', day: 2, from: null, fromName: 'Dawn · Day 2', to: null, text: 'Alice and Cara died overnight.' },
    ]);
  }
  act(restored, host, 'phase', { phase: 'night' });
  assert.deepEqual(life(view(restored, alice).you), dead);
  act(restored, host, 'phase', { phase: 'day' });
  assert.deepEqual(view(restored, spectator).chat.map(({ text }) => text), ['Alice and Cara died overnight.', 'Nobody died overnight.']);
  act(restored, host, 'reset');
  assert.deepEqual(view(restored, spectator).chat, []);
});

test('living Travellers count toward the ordinary execution threshold', () => {
  const { room, token: host } = createRoom({ hostName: 'Storyteller', script });
  const alice = joinRoom(room, { name: 'Alice' }).token;
  const bob = joinRoom(room, { name: 'Bob' }).token;
  const traveller = joinRoom(room, { name: 'Traveller' }).token;
  const { id: aliceId } = authenticate(room, alice);
  const { id: bobId } = authenticate(room, bob);
  const { id: travellerId } = authenticate(room, traveller);
  for (const playerId of room.seats) act(room, host, 'assign', { playerId, roleId: 'chef' });
  act(room, host, 'assign', { playerId: travellerId, roleId: 'bureaucrat' });
  // Resume an older small game to keep the execution thresholds under test.
  room.phase = 'day';
  room.day = 1;
  act(room, host, 'openNominations');
  act(room, host, 'nominate', { playerId: bobId, nominatorId: aliceId });
  const { id: nominationId, threshold } = view(room, host).nomination;
  assert.equal(threshold, 2);
  act(room, host, 'cancelVote', { nominationId });
  act(room, host, 'alive', { playerId: travellerId, alive: false });
  act(room, host, 'nominate', { playerId: bobId, nominatorId: aliceId });
  assert.equal(view(room, host).nomination.threshold, 1);
});

test('the Drunk and Lunatic see apparent roles and get the appropriate night steps', () => {
  const custom = normalizeScript(['drunk', 'lunatic', 'chef', 'pukka']);
  const { room, token: host } = createRoom({ hostName: 'Storyteller', script: custom });
  const alice = joinRoom(room, { name: 'Alice' }).token;
  const bob = joinRoom(room, { name: 'Bob' }).token;
  const { id: aliceId } = authenticate(room, alice);
  const { id: bobId } = authenticate(room, bob);
  assert.throws(() => act(room, host, 'deal', { roleIds: ['drunk', 'pukka'] }), /Drunk needs individual setup/);
  assert.throws(() => act(room, host, 'assign', { playerId: aliceId, roleId: 'drunk' }), /Townsfolk role/);
  assert.throws(() => act(room, host, 'assign', { playerId: bobId, roleId: 'lunatic' }), /Demon role/);
  act(room, host, 'assign', { playerId: aliceId, roleId: 'drunk', shownRoleId: 'chef' });
  act(room, host, 'assign', { playerId: bobId, roleId: 'lunatic', shownRoleId: 'pukka' });
  assert.equal(view(room, alice).you.roleId, 'chef');
  assert.equal(view(room, bob).you.roleId, 'pukka');
  // The two-role night order belongs to an already-started fixture.
  room.phase = 'night';
  assert.deepEqual(view(room, host).nightOrder.map(step => step.roleId), ['lunatic', 'chef']);
  assert.equal(view(room, bob).nightOrder, undefined);
});
