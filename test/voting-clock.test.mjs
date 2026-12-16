import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import test from 'node:test';
import {
  advanceTimedVote, applyAction, authenticate, createRoom, joinRoom, nextVoteDeadline, projectRoom, RoomError, updateViewRevisions,
} from '../lib/rooms.mjs';
import { getScripts } from '../lib/scripts.mjs';
import { createApp } from '../server.mjs';

function table() {
  const { room, token } = createRoom({ hostName: 'Storyteller', script: getScripts()[0] });
  const host = authenticate(room, token);
  const players = ['Ada', 'Bea', 'Cal', 'Dev'].map(name => authenticate(room, joinRoom(room, { name }).token));
  const act = (actor, type, fields) => applyAction(room, actor, { type, ...fields });
  const hostAct = (type, fields) => act(host, type, fields);
  hostAct('deal', { roleIds: ['chef', 'empath', 'monk', 'imp'] });
  // Resume a four-seat game to keep the ballot order and thresholds under test.
  room.phase = 'day';
  room.day = 1;
  hostAct('openNominations');
  function start(nominator, nominee, secondsPerSeat = 2) {
    hostAct('nominate', { playerId: nominee.id, nominatorId: nominator.id });
    const { id } = room.nomination;
    hostAct('beginVote', { nominationId: id, secondsPerSeat });
    return id;
  }
  return { room, host, hostToken: token, players, act, hostAct, start };
}

function rejects(status, action) {
  assert.throws(action, error => error instanceof RoomError && error.status === status);
}

test('hands raised during defence carry into the countdown with the chosen ballot privacy', () => {
  for (const secret of [false, true]) {
    const { room, host, players: [ada, bea, cal], act, hostAct } = table();
    hostAct('nominate', { playerId: bea.id, nominatorId: ada.id });
    const nominationId = room.nomination.id;
    act(ada, 'vote', { nominationId, yes: true });
    act(cal, 'vote', { nominationId, yes: true });
    act(cal, 'vote', { nominationId, yes: false });
    assert.equal(nextVoteDeadline(room), null);
    assert.equal(projectRoom(room, ada).nomination.handRaised, true);
    assert.equal(projectRoom(room, bea).nomination.handRaised, false);
    assert.equal(projectRoom(room, host).nomination.readyHands, undefined);
    assert.equal(projectRoom(room, bea).nomination.readyHands, undefined);
    hostAct('beginVote', { nominationId, secondsPerSeat: 1, secret });
    assert.deepEqual(projectRoom(room, host).nomination.clock.raisedHands, [ada.id]);
    assert.deepEqual(projectRoom(room, bea).nomination.clock.raisedHands, secret ? undefined : [ada.id]);
    if (secret) assert.equal(projectRoom(room, ada).nomination.handRaised, true);
  }
});

test('the clock counts raised hands clockwise, locks each seat, and automatically passes absent voters', t => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.UTC(2026, 0, 1) });
  const { room, host, players: [ada, bea, cal, dev], act, hostAct, start } = table();
  const spectator = authenticate(room, joinRoom(room, { name: 'Viewer', spectator: true }).token);
  hostAct('alive', { playerId: cal.id, alive: false });
  const nominationId = start(ada, bea);
  const setHand = (player, yes) => act(player, 'vote', { nominationId, yes });
  const initial = projectRoom(room, host).nomination;
  assert.deepEqual(initial.order, [cal.id, dev.id, ada.id, bea.id]);
  assert.equal(initial.clock.startsAt, Date.now() + 3_000);
  assert.equal(initial.clock.stepMs, 2_000);
  rejects(403, () => setHand(spectator, true));
  rejects(400, () => hostAct('advanceVote', { nominationId, voterId: cal.id, yes: true }));
  setHand(cal, true);
  setHand(ada, true);
  setHand(bea, true);
  setHand(ada, false);
  assert.equal(cal.deadVote, true);
  assert.deepEqual(projectRoom(room, spectator).nomination.clock.raisedHands, [cal.id, bea.id]);
  t.mock.timers.tick(4_999);
  assert.equal(advanceTimedVote(room), false);
  t.mock.timers.tick(1);
  rejects(409, () => setHand(cal, false));
  assert.equal(advanceTimedVote(room), true);
  assert.equal(cal.deadVote, false);
  assert.equal(projectRoom(room, bea).nomination.voterId, dev.id);
  assert.deepEqual(projectRoom(room, bea).nomination.ballots, [{ playerId: cal.id, yes: true }]);
  t.mock.timers.tick(6_000);
  assert.equal(advanceTimedVote(room), true);
  assert.equal(nextVoteDeadline(room), null);
  assert.equal(room.nomination, null);
  const view = projectRoom(room, host);
  assert.deepEqual(view.ballotHistory[0].ballots, [
    { playerId: cal.id, yes: true }, { playerId: dev.id, yes: false },
    { playerId: ada.id, yes: false }, { playerId: bea.id, yes: true },
  ]);
  assert.deepEqual(view.block, { playerId: bea.id, votes: 2, tied: false });
  const second = start(bea, dev);
  rejects(403, () => act(cal, 'vote', { nominationId: second, yes: true }));
});

test('cancelling the sweep restores a counted ghost vote and leaves the nomination available', t => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.UTC(2026, 0, 1) });
  const { room, players: [ada, bea, cal], act, hostAct, start } = table();
  hostAct('alive', { playerId: cal.id, alive: false });
  const nominationId = start(ada, bea, 1);
  act(cal, 'vote', { nominationId, yes: true });
  t.mock.timers.tick(4_000);
  advanceTimedVote(room);
  assert.equal(cal.deadVote, false);
  hostAct('cancelVote', { nominationId });
  assert.equal(cal.deadVote, true);
  assert.equal(room.nomination, null);
  assert.equal(room.ballotHistory.length, 0);
  assert.equal(advanceTimedVote(room, Date.now() + 10_000), false);
  assert.notEqual(start(ada, bea), nominationId);
});

test('resetting a count returns the same nomination to ready and refunds its ghost votes', t => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.UTC(2026, 0, 1) });
  const { room, host, players: [ada, bea, cal, dev], act, hostAct, start } = table();
  hostAct('alive', { playerId: cal.id, alive: false });
  const firstId = start(bea, dev, 1);
  for (const player of [ada, bea]) act(player, 'vote', { nominationId: firstId, yes: true });
  t.mock.timers.tick(7_000);
  advanceTimedVote(room);
  const block = structuredClone(room.block);
  assert.equal(block.playerId, dev.id);

  hostAct('nominate', { playerId: bea.id, nominatorId: ada.id });
  const { id: nominationId, order } = room.nomination;
  const weights = [{ playerId: cal.id, weight: 3 }, { playerId: ada.id, weight: -1 }];
  rejects(409, () => hostAct('restartVote', { nominationId }));
  hostAct('beginVote', { nominationId, secondsPerSeat: 2, secret: true, weights });
  for (const player of [cal, dev]) act(player, 'vote', { nominationId, yes: true });
  t.mock.timers.tick(5_000);
  hostAct('pauseVote', { nominationId, paused: true });
  assert.equal(cal.deadVote, false);
  assert.deepEqual(room.secretGhostVotes, [cal.id]);
  assert.equal(room.nomination.votes, 3);
  rejects(403, () => act(bea, 'restartVote', { nominationId }));
  rejects(409, () => hostAct('restartVote', { nominationId: firstId }));

  hostAct('restartVote', { nominationId });
  const { nomination } = projectRoom(room, host);
  assert.equal(nomination.id, nominationId);
  assert.ok(nomination.countId);
  assert.equal(nomination.nominatorId, ada.id);
  assert.equal(nomination.nomineeId, bea.id);
  assert.deepEqual(nomination.order, order);
  assert.equal(nomination.stage, 'defence');
  assert.equal(nomination.clock, undefined);
  assert.deepEqual(nomination.ballots, []);
  assert.equal(nomination.votes, 0);
  assert.deepEqual(nomination.restartOptions.weights, weights);
  assert.equal(projectRoom(room, dev).nomination.restartOptions, undefined);
  assert.equal(projectRoom(room, dev).nomination.handRaised, false);
  assert.equal(projectRoom(room, cal).nomination.ownBallot, undefined);
  assert.equal(projectRoom(room, dev).blockPrivate, true);
  assert.equal(cal.deadVote, true);
  assert.deepEqual(room.secretGhostVotes, []);
  assert.deepEqual(room.block, block);
  assert.deepEqual(room.ballotHistory.map(ballot => ballot.id), [firstId]);
  assert.deepEqual(room.nominators, [bea.id]);
  assert.deepEqual(room.nominees, [dev.id]);
  assert.equal(advanceTimedVote(room, Date.now() + 20_000), false);

  rejects(409, () => act(cal, 'vote', { nominationId, countId: null, yes: true }));
  rejects(409, () => hostAct('beginVote', { nominationId, countId: null }));
  act(cal, 'vote', { nominationId, countId: nomination.countId, yes: true });
  hostAct('beginVote', { nominationId });
  assert.equal(room.nomination.secret, true);
  assert.equal(room.nomination.clock.stepMs, 2_000);
  assert.deepEqual(room.nomination.clock.raisedHands, [cal.id]);
  rejects(409, () => hostAct('restartVote', { nominationId, countId: null }));
  t.mock.timers.tick(11_000);
  advanceTimedVote(room);
  assert.equal(cal.deadVote, false);
  assert.deepEqual(room.ballotHistory.map(({ id, votes }) => [id, votes]), [[firstId, 2], [nominationId, 3]]);
});

test('only the Storyteller sees vote history while the public current result keeps its tally', t => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.UTC(2026, 0, 1) });
  const { room, host, players: [ada, bea, cal], act, start } = table();
  const spectator = authenticate(room, joinRoom(room, { name: 'Viewer', spectator: true }).token);
  const first = start(ada, bea, 1);
  for (const player of [ada, bea]) act(player, 'vote', { nominationId: first, yes: true });
  t.mock.timers.tick(7_000);
  advanceTimedVote(room);
  const second = start(bea, cal, 1);
  for (const player of [ada, bea, cal]) act(player, 'vote', { nominationId: second, yes: true });
  t.mock.timers.tick(7_000);
  advanceTimedVote(room);
  assert.deepEqual(projectRoom(room, host).ballotHistory.map(ballot => ballot.id), [first, second]);
  for (const viewer of [ada, spectator]) {
    const view = projectRoom(room, viewer);
    assert.deepEqual(view.ballotHistory, []);
    assert.deepEqual(view.latestBallot, { id: second, day: 1, nominatorId: bea.id, nomineeId: cal.id, threshold: 2, votes: 3,
      ...(viewer === ada && { ownBallot: true }) });
    assert.deepEqual(view.block, { playerId: cal.id, votes: 3, tied: false });
  }
  room.day = 2;
  assert.equal(projectRoom(room, ada).latestBallot, undefined);
  assert.equal(projectRoom(room, host).ballotHistory.length, 2);
});

test('a timed exile lets dead players with spent ghost votes support it and preserves the execution block', t => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.UTC(2026, 0, 1) });
  const { room, players: [ada, bea, cal], act, hostAct, start } = table();
  hostAct('alive', { playerId: cal.id, alive: false });
  const firstId = start(ada, bea, 1);
  act(cal, 'vote', { nominationId: firstId, yes: true });
  act(bea, 'vote', { nominationId: firstId, yes: true });
  t.mock.timers.tick(7_000);
  advanceTimedVote(room);
  const block = structuredClone(room.block);
  assert.ok(block);
  assert.equal(cal.deadVote, false);
  const traveller = authenticate(room, joinRoom(room, { name: 'Traveller', spectator: true }).token);
  hostAct('seatTraveller', { playerId: traveller.id, roleId: 'thief', alignment: 'good' });
  act(cal, 'callExile', { playerId: traveller.id });
  const nominationId = room.nomination.id;
  hostAct('beginVote', { nominationId, secondsPerSeat: 1 });
  assert.equal(room.nomination.threshold, 3);
  for (const voter of [cal, ada, bea]) act(voter, 'vote', { nominationId, yes: true });
  t.mock.timers.tick(8_000);
  advanceTimedVote(room);
  assert.equal(room.nomination.stage, 'exile-result');
  assert.equal(room.nomination.votes, 3);
  assert.equal(room.nomination.clock, undefined);
  assert.equal(cal.deadVote, false);
  assert.deepEqual(room.block, block);
  hostAct('resolveExile', { nominationId });
  assert.equal(traveller.alive, false);
  assert.deepEqual(room.block, block);
});

test('the server resumes a persisted clock and finishes overdue ballots without a request', async t => {
  const { room, players: [ada, bea, cal], act, start } = table();
  const nominationId = start(ada, bea, 1);
  act(cal, 'vote', { nominationId, yes: true });
  room.nomination.clock.startsAt = Date.now() - 4_100;
  const dataDir = await mkdtemp(join(tmpdir(), 'clocktower-vote-'));
  t.after(() => rm(dataDir, { recursive: true, force: true }));
  const filename = join(dataDir, 'rooms.json');
  await writeFile(filename, JSON.stringify({ version: 1, rooms: [room] }));
  const server = createApp({ dataDir });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  try {
    // Give the automatic write time to finish before opening the file on Windows.
    await delay(150);
    let saved = JSON.parse(await readFile(filename, 'utf8')).rooms[0];
    if (saved.nomination) {
      await delay(1_100);
      saved = JSON.parse(await readFile(filename, 'utf8')).rooms[0];
    }
    assert.equal(saved.nomination, null);
    assert.deepEqual(saved.ballotHistory[0].ballots.map(({ yes }) => yes), [true, false, false, false]);
    assert.equal(saved.ballotHistory[0].id, nominationId);
  } finally {
    await new Promise(resolve => server.close(resolve));
  }
});

test('startup cancels unfinished manual ballots and refunds ghost votes without extending the room lifetime', async t => {
  const { room, players: [ada, bea, cal], act, hostAct, start } = table();
  const completedId = start(ada, cal, 1);
  advanceTimedVote(room, nextVoteDeadline(room) + 3_000);
  hostAct('alive', { playerId: cal.id, alive: false });
  const unfinishedId = start(bea, ada, 1);
  act(cal, 'vote', { nominationId: unfinishedId, yes: true });
  advanceTimedVote(room, nextVoteDeadline(room) + 1_000);
  assert.equal(cal.deadVote, false);
  delete room.nomination.clock;
  delete room.nomination.stage;
  bea.viewRevision = 5;
  const { revision, updatedAt } = room;
  const dataDir = await mkdtemp(join(tmpdir(), 'clocktower-manual-vote-'));
  t.after(() => rm(dataDir, { recursive: true, force: true }));
  const filename = join(dataDir, 'rooms.json');
  await writeFile(filename, JSON.stringify({ version: 1, rooms: [room] }));
  const server = createApp({ dataDir });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  try {
    const { rooms: [saved] } = JSON.parse(await readFile(filename, 'utf8'));
    assert.equal(saved.nomination, null);
    assert.equal(saved.members.find(member => member.id === cal.id).deadVote, true);
    assert.deepEqual(saved.ballotHistory.map(ballot => ballot.id), [completedId]);
    assert.equal(saved.revision, revision + 1);
    assert.equal(saved.members.find(member => member.id === bea.id).viewRevision, 6);
    assert.equal(saved.updatedAt, updatedAt);
  } finally {
    await new Promise(resolve => server.close(resolve));
  }
});

test('day resolution rejects a stale choice and records the Scapegoat before starting night', t => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.UTC(2026, 0, 1) });
  const { room, host, players: [ada, bea, cal], act, hostAct, start } = table();
  const traveller = authenticate(room, joinRoom(room, { name: 'Traveller', spectator: true }).token);
  hostAct('seatTraveller', { playerId: traveller.id, roleId: 'scapegoat', alignment: 'good' });
  // The Storyteller can rule that the evil Spy registers good for the substitution.
  hostAct('assign', { playerId: bea.id, roleId: 'spy', alignment: 'evil' });
  const nominationId = start(ada, bea, 1);
  for (const player of [ada, bea, cal]) act(player, 'vote', { nominationId, yes: true });
  rejects(409, () => hostAct('phase', { phase: 'night' }));
  t.mock.timers.tick(8_000);
  advanceTimedVote(room);
  assert.equal(room.block.playerId, bea.id);
  rejects(409, () => hostAct('phase', { phase: 'night' }));
  const fields = { execute: true, startNight: true, expectedDay: room.day, expectedBlock: structuredClone(room.block) };
  rejects(409, () => hostAct('resolveVote', { ...fields, expectedDay: room.day + 1 }));
  rejects(409, () => hostAct('resolveVote', { ...fields, expectedBlock: null }));
  rejects(403, () => act(ada, 'resolveVote', fields));
  rejects(400, () => hostAct('resolveVote', { ...fields, substituteId: cal.id }));
  rejects(400, () => hostAct('executePlayer', { playerId: traveller.id }));
  assert.equal(room.lastExecution, null);
  assert.equal(room.phase, 'day');
  hostAct('resolveVote', { ...fields, substituteId: traveller.id });
  assert.equal(room.phase, 'night');
  assert.equal(bea.alive, true);
  assert.equal(traveller.alive, false);
  assert.deepEqual(projectRoom(room, host).lastExecution, { playerId: traveller.id, day: 1, died: true });
  assert.equal(projectRoom(room, ada).members.find(member => member.id === traveller.id).alignment, undefined);
  assert.equal(room.ballotHistory[0].nomineeId, bea.id);
  rejects(409, () => hostAct('resolveVote', fields));
});

test('a paused clock preserves counted seats and accepts pending hands until their deadlines resume', t => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.UTC(2026, 0, 1) });
  const { room, host, players: [ada, bea, cal, dev], act, hostAct, start } = table();
  const nominationId = start(ada, bea, 1);
  act(cal, 'vote', { nominationId, yes: true });
  t.mock.timers.tick(4_250);
  rejects(403, () => act(ada, 'pauseVote', { nominationId, paused: true }));
  hostAct('pauseVote', { nominationId, paused: true });
  const pausedAt = Date.now();
  assert.deepEqual(room.nomination.ballots.map(({ yes }) => yes), [true]);
  assert.equal(projectRoom(room, bea).nomination.clock.pausedAt, pausedAt);
  assert.equal(nextVoteDeadline(room), null);
  t.mock.timers.tick(120_000);
  assert.equal(advanceTimedVote(room), false);
  rejects(409, () => act(cal, 'vote', { nominationId, yes: false }));
  act(dev, 'vote', { nominationId, yes: true });
  hostAct('pauseVote', { nominationId, paused: true });
  assert.equal(room.nomination.clock.pausedAt, pausedAt);
  hostAct('pauseVote', { nominationId, paused: false });
  assert.equal(projectRoom(room, host).nomination.clock.pausedAt, undefined);
  assert.equal(nextVoteDeadline(room), Date.now() + 750);
  t.mock.timers.tick(749);
  assert.equal(advanceTimedVote(room), false);
  t.mock.timers.tick(1);
  assert.equal(advanceTimedVote(room), true);
  assert.deepEqual(room.nomination.ballots.map(({ yes }) => yes), [true, true]);
  hostAct('cancelVote', { nominationId });
  rejects(409, () => hostAct('pauseVote', { nominationId, paused: false }));
});

test('the server restores a paused vote and still expires an empty paused room', async t => {
  const { room, hostToken, players: [ada, bea, cal], act, hostAct, start } = table();
  const nominationId = start(ada, bea, 1);
  act(cal, 'vote', { nominationId, yes: true });
  hostAct('pauseVote', { nominationId, paused: true });
  room.nomination.clock.startsAt = Date.now() - 10_000;
  room.nomination.clock.pausedAt = room.nomination.clock.startsAt - 1_000;
  const dataDir = await mkdtemp(join(tmpdir(), 'clocktower-paused-vote-'));
  t.after(() => rm(dataDir, { recursive: true, force: true }));
  await writeFile(join(dataDir, 'rooms.json'), JSON.stringify({ version: 1, rooms: [room] }));
  const server = createApp({ dataDir, emptyRoomGraceMs: 30 });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const url = `http://127.0.0.1:${server.address().port}/api/rooms/${room.code}`;
  const headers = {
    Cookie: `clocktower_room_${room.code}=${hostToken}`,
    Origin: new URL(url).origin,
    'Content-Type': 'application/json',
  };
  try {
    const paused = await fetch(url, { headers }).then(response => response.json());
    assert.deepEqual(paused.room.nomination.ballots, []);
    assert.equal(paused.room.nomination.clock.pausedAt, room.nomination.clock.pausedAt);
    const resumed = await fetch(url + '/action', {
      method: 'POST', headers, body: JSON.stringify({ type: 'pauseVote', nominationId, paused: false }),
    });
    assert.equal(resumed.status, 200);
    const { room: result } = await resumed.json();
    assert.equal(result.nomination.clock.pausedAt, undefined);
    assert.deepEqual(result.nomination.clock.raisedHands, [cal.id]);
    assert.ok(result.nomination.clock.startsAt + 1_000 > result.serverTime);
    const pausedAgain = await fetch(url + '/action', {
      method: 'POST', headers, body: JSON.stringify({ type: 'pauseVote', nominationId, paused: true }),
    });
    assert.equal(pausedAgain.status, 200);
    await pausedAgain.body.cancel();
    const controller = new AbortController();
    try {
      const presence = await fetch(url + '/presence', { headers, signal: controller.signal });
      assert.equal(presence.status, 200);
    } finally {
      controller.abort();
    }
    let status;
    for (let attempt = 0; attempt < 20; attempt++) {
      await delay(30);
      const response = await fetch(url, { headers });
      status = response.status;
      await response.text();
      if (status === 404) break;
    }
    assert.equal(status, 404);
  } finally {
    await new Promise(resolve => {
      server.close(resolve);
      server.closeAllConnections();
    });
  }
});

test('cancelling a secret ballot releases the reserved ghost vote', t => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.UTC(2026, 0, 1) });
  const { room, players: [ada, bea, cal], act, hostAct, start } = table();
  hostAct('alive', { playerId: cal.id, alive: false });
  hostAct('nominate', { playerId: bea.id, nominatorId: ada.id });
  const nominationId = room.nomination.id;
  hostAct('beginVote', { nominationId, secondsPerSeat: 1, secret: true });
  act(cal, 'vote', { nominationId, yes: true });
  t.mock.timers.tick(4_000);
  advanceTimedVote(room);
  assert.equal(cal.deadVote, false);
  hostAct('cancelVote', { nominationId });
  assert.equal(cal.deadVote, true);
  assert.equal(projectRoom(room, bea).blockPrivate, undefined);
  const openVote = start(ada, bea, 1);
  act(cal, 'vote', { nominationId: openVote, yes: true });
  t.mock.timers.tick(4_000);
  advanceTimedVote(room);
  assert.equal(projectRoom(room, bea).members.find(({ id }) => id === cal.id).deadVote, false);
});

test('secret weighted ballots expose only a player’s own vote and hide spent ghost votes until the day closes', t => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.UTC(2026, 0, 1) });
  const { room, host, players: [ada, bea, cal], act, hostAct } = table();
  const spectator = authenticate(room, joinRoom(room, { name: 'Viewer', spectator: true }).token);
  hostAct('alive', { playerId: cal.id, alive: false });
  hostAct('nominate', { playerId: bea.id, nominatorId: ada.id });
  const nominationId = room.nomination.id;
  hostAct('beginVote', { nominationId, secondsPerSeat: 1, secret: true, weights: [
    { playerId: cal.id, weight: 3 }, { playerId: ada.id, weight: -1 },
  ] });
  const get = viewer => projectRoom(room, viewer);
  const ghostAvailable = viewer => get(viewer).members.find(({ id }) => id === cal.id).deadVote;
  const prior = structuredClone(room);
  const beaRevision = get(bea).revision;
  const spectatorRevision = get(spectator).revision;
  act(cal, 'vote', { nominationId, yes: true });
  updateViewRevisions(prior, room);
  assert.equal(get(bea).revision, beaRevision);
  assert.equal(get(spectator).revision, spectatorRevision);
  assert.equal(get(cal).nomination.handRaised, true);
  const visible = get(bea).nomination;
  assert.equal(visible.handRaised, false);
  for (const key of ['votes', 'weights', 'threshold', 'voterId', 'ballots', 'ownBallot']) assert.ok(!(key in visible));
  assert.ok(!('raisedHands' in visible.clock));
  assert.ok(!('handRaised' in get(spectator).nomination));
  t.mock.timers.tick(4_000);
  const beforeCount = structuredClone(room);
  assert.equal(advanceTimedVote(room), true);
  updateViewRevisions(beforeCount, room);
  assert.equal(get(bea).revision, beaRevision);
  assert.equal(get(spectator).revision, spectatorRevision);
  assert.equal(get(cal).nomination.ownBallot, true);
  assert.equal(get(cal).nomination.ownGhostVote, true);
  assert.equal(get(bea).nomination.ownGhostVote, undefined);
  assert.equal(get(host).nomination.votes, 3);
  assert.equal(ghostAvailable(bea), true);
  assert.equal(ghostAvailable(cal), false);
  assert.equal(ghostAvailable(host), false);
  act(ada, 'vote', { nominationId, yes: true });
  t.mock.timers.tick(3_000);
  advanceTimedVote(room);
  assert.equal(get(host).ballotHistory[0].votes, 2);
  assert.deepEqual(get(host).ballotHistory[0].ballots.filter(({ yes }) => yes).map(({ weight }) => weight), [3, -1]);
  for (const viewer of [bea, cal, spectator]) {
    const view = get(viewer);
    assert.equal(view.block, null);
    assert.equal(view.blockPrivate, true);
    assert.deepEqual(view.ballotHistory, []);
    assert.deepEqual(view.latestBallot, { id: nominationId, day: 1, nominatorId: ada.id, nomineeId: bea.id, secret: true,
      ...(viewer === bea && { ownBallot: false }),
      ...(viewer === cal && { ownBallot: true, ownGhostVote: true }) });
  }
  assert.equal(ghostAvailable(bea), true);
  hostAct('resolveVote', { execute: true });
  assert.equal(ghostAvailable(bea), false);
  assert.equal(get(bea).block, null);
  assert.deepEqual(get(bea).lastExecution, { playerId: bea.id, day: 1, died: true });
  assert.deepEqual(get(spectator).chat.map(({ kind, channelId, text }) => [kind, channelId, text]),
    [['execution', 'town-square', 'Bea was executed and died.']]);
  assert.equal(get(spectator).members.find(member => member.id === bea.id).roleId, undefined);
});

test('only counted public votes disclose their weight and exiles reject special ballot options', t => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.UTC(2026, 0, 1) });
  const { room, players: [ada, bea, cal], act, hostAct } = table();
  const traveller = authenticate(room, joinRoom(room, { name: 'Traveller', spectator: true }).token);
  hostAct('seatTraveller', { playerId: traveller.id, roleId: 'thief', alignment: 'good' });
  hostAct('nominate', { playerId: bea.id, nominatorId: ada.id });
  const nominationId = room.nomination.id;
  const weights = [{ playerId: cal.id, weight: -1 }];
  rejects(400, () => hostAct('beginVote', { nominationId, weights }));
  rejects(400, () => hostAct('beginVote', { nominationId, secondsPerSeat: 1, weights: [...weights, ...weights] }));
  hostAct('beginVote', { nominationId, secondsPerSeat: 1, weights });
  act(cal, 'vote', { nominationId, yes: true });
  assert.ok(!('weights' in projectRoom(room, bea).nomination));
  assert.deepEqual(projectRoom(room, bea).nomination.ballots, []);
  t.mock.timers.tick(4_000);
  advanceTimedVote(room);
  assert.deepEqual(projectRoom(room, bea).nomination.ballots, [{ playerId: cal.id, yes: true, weight: -1 }]);
  assert.equal(projectRoom(room, bea).nomination.votes, -1);
  hostAct('cancelVote', { nominationId });
  act(ada, 'callExile', { playerId: traveller.id });
  const exileId = room.nomination.id;
  rejects(400, () => hostAct('beginVote', { nominationId: exileId, secondsPerSeat: 1, weights }));
  rejects(400, () => hostAct('beginVote', { nominationId: exileId, secondsPerSeat: 1, secret: true }));
  hostAct('beginVote', { nominationId: exileId, secondsPerSeat: 1 });
  assert.equal(room.nomination.secret, undefined);
  assert.equal(room.nomination.weights, undefined);
});
