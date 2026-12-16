import assert from 'node:assert/strict';
import test from 'node:test';
import { applyAction, authenticate, createRoom, joinRoom, projectRoom } from '../lib/rooms.mjs';
import { nominationSpeakers } from '../lib/nomination-audio.mjs';
import { mediaScope, spectatorAudioGrant } from '../lib/voice-gateway.mjs';

test('nomination speech modes keep Baker in the current room and restrict Zookeeper to named speakers', () => {
  const { room, token } = createRoom({ name: 'Town', hostName: 'Storyteller',
    script: { name: 'Test', roles: [{ id: 'chef', name: 'Chef', team: 'townsfolk' }] } });
  const host = authenticate(room, token);
  const [nominator, nominee, listener] = ['Ada', 'Ben', 'Cara', 'Drew', 'Eli']
    .map(name => authenticate(room, joinRoom(room, { name }).token));
  const act = (actor, type, data) => applyAction(room, actor, { type, ...data });
  for (const playerId of room.seats) act(host, 'assign', { playerId, roleId: 'chef' });
  act(host, 'phase', { phase: 'day' });
  act(host, 'openNominations');
  act(host, 'nominate', { nominatorId: nominator.id, playerId: nominee.id });
  const open = mediaScope(room, listener);
  assert.equal(projectRoom(room, listener).voice.canSpeak, undefined);
  assert.throws(() => act(listener, 'nominationAudio', { mode: 'zookeeper' }), error => error.status === 403);
  assert.throws(() => act(host, 'nominationAudio', { mode: 'invalid' }), error => error.status === 400);

  act(host, 'nominationAudio', { mode: 'baker' });
  assert.equal(mediaScope(room, listener), open);
  assert.equal(projectRoom(room, listener).voice.bakerNominee, nominee.id);

  act(host, 'nominationAudio', { mode: 'zookeeper' });
  const restricted = mediaScope(room, listener);
  assert.notEqual(restricted, open);
  assert.equal(mediaScope(room, nominee), restricted);
  assert.deepEqual(nominationSpeakers(room), [host.id, nominator.id, nominee.id].sort());
  assert.equal(projectRoom(room, listener).voice.canSpeak, false);
  assert.equal(projectRoom(room, nominator).voice.canSpeak, true);

  act(host, 'cancelVote', { nominationId: room.nomination.id });
  assert.equal(mediaScope(room, listener), open);
  assert.equal(projectRoom(room, listener).voice.canSpeak, undefined);
});

test('spectator audio requires opt-in and only grants a distinct public daytime scope', () => {
  const { room, token } = createRoom({ name: 'Town', hostName: 'Storyteller',
    script: { name: 'Test', roles: [{ id: 'chef', name: 'Chef', team: 'townsfolk' }] } });
  const host = authenticate(room, token);
  const players = ['Ada', 'Ben', 'Cara', 'Drew', 'Eli'].map(name => authenticate(room, joinRoom(room, { name }).token));
  const listener = authenticate(room, joinRoom(room, { name: 'Spectator', spectator: true }).token);
  const idle = authenticate(room, joinRoom(room, { name: 'Second guest', spectator: true }).token);
  const act = (actor, type, data) => applyAction(room, actor, { type, ...data });
  for (const playerId of room.seats) act(host, 'assign', { playerId, roleId: 'chef' });
  assert.throws(() => act(listener, 'spectatorListening', { listening: true }), error => error.status === 409);
  act(host, 'phase', { phase: 'day' });
  assert.equal(spectatorAudioGrant(room, host), null);
  assert.throws(() => act(players[0], 'spectatorListening', { listening: true }), error => error.status === 403);
  act(listener, 'spectatorListening', { listening: true });
  const first = spectatorAudioGrant(room, listener);
  assert.match(first.scope, /_listen_/);
  assert.equal(first.listen, true);
  assert.notEqual(mediaScope(room, listener), first.scope);
  assert.equal(mediaScope(room, listener), mediaScope(room, idle));
  assert.equal(spectatorAudioGrant(room, idle), null);
  assert.deepEqual(spectatorAudioGrant(room, host), { scope: first.scope, listen: false, audienceSize: 1 });
  assert.notEqual(first.scope, mediaScope(room, host));

  act(players[0], 'voiceEnterRoom', { channelId: 'library' });
  assert.equal(spectatorAudioGrant(room, players[0]), null);
  assert.notEqual(spectatorAudioGrant(room, listener).scope, first.scope);
  act(host, 'phase', { phase: 'night' });
  assert.equal(spectatorAudioGrant(room, listener), null);
  assert.equal(spectatorAudioGrant(room, host), null);
});
