import assert from 'node:assert/strict';
import test from 'node:test';
import { advanceTimedVote, applyAction, authenticate, createRoom, joinRoom, projectRoom } from '../lib/rooms.mjs';
import { normalizeScript } from '../lib/scripts.mjs';

function legionGame(t, roleIds = ['chef', 'empath', 'legion', 'legion', 'legion', 'legion']) {
  t.mock.timers.enable({ apis: ['Date'], now: Date.UTC(2026, 0, 1) });
  const script = normalizeScript([
    { id: '_meta', name: 'Legion test' }, 'chef', 'empath', 'monk', 'virgin', 'poisoner', 'imp', 'legion',
  ]);
  const { room, token } = createRoom({ hostName: 'Storyteller', script });
  const host = authenticate(room, token);
  const players = ['Ada', 'Bea', 'Cal', 'Dev', 'Eli', 'Finn'].map(name =>
    authenticate(room, joinRoom(room, { name }).token));
  const spectator = authenticate(room, joinRoom(room, { name: 'Spectator', spectator: true }).token);
  const act = (type, fields) => applyAction(room, host, { type, ...fields });
  players.forEach((player, index) => act('assign', { playerId: player.id, roleId: roleIds[index] }));
  act('phase', { phase: 'day' });
  act('openNominations');
  function ballot(nominator, nominee, yes, fields = {}) {
    act('nominate', { playerId: nominee.id, nominatorId: nominator.id });
    const nominationId = room.nomination.id;
    act('beginVote', { nominationId, secondsPerSeat: 1, ...fields });
    for (const player of yes) applyAction(room, player, { type: 'vote', nominationId, yes: true });
    t.mock.timers.tick(3_000 + players.length * 1_000);
    advanceTimedVote(room);
    assert.equal(room.nomination, null);
  }
  return { room, host, spectator, players, act, ballot, view: viewer => projectRoom(room, viewer) };
}

test('an evil-only Legion ballot preserves the earlier valid block and mixed votes can tie', t => {
  const { host, spectator, players: [ada, bea, cal, dev, eli, finn], ballot, view } = legionGame(t);
  ballot(ada, bea, [ada, cal, dev]);
  ballot(bea, cal, [cal, dev, eli, finn]);

  assert.deepEqual(view(host).block, { playerId: bea.id, votes: 3, tied: false });
  assert.deepEqual(view(ada).block, view(host).block);
  assert.equal(view(host).latestBallot.votes, 4);
  assert.equal(view(host).latestBallot.countedVotes, 0);
  assert.equal(view(ada).latestBallot.votes, 0);
  assert.equal(view(spectator).latestBallot.countedVotes, undefined);
  assert.equal(view(spectator).legionVoting, undefined);

  ballot(cal, dev, [bea, dev, eli]);
  assert.deepEqual(view(host).block, { playerId: null, votes: 3, tied: true });
  assert.deepEqual(view(spectator).block, view(host).block);
});

test('concealed Legion voting displays the ordinary block while executing the valid nominee after a reload', t => {
  const { room, host, spectator, players: [ada, bea, cal, dev, eli, finn], ballot, view } = legionGame(t);
  ballot(ada, bea, [ada, cal, dev]);
  ballot(bea, cal, [cal, dev, eli, finn], { concealLegion: true });

  assert.deepEqual(view(host).legionVoting, { available: true, concealed: true });
  assert.deepEqual(view(host).block, { playerId: bea.id, votes: 3, tied: false });
  assert.deepEqual(view(spectator).block, { playerId: cal.id, votes: 4, tied: false });
  assert.equal(view(spectator).latestBallot.votes, 4);

  const recovered = JSON.parse(JSON.stringify(room));
  const storyteller = recovered.members.find(member => member.id === host.id);
  const { block, day } = projectRoom(recovered, storyteller);
  applyAction(recovered, storyteller, { type: 'resolveVote', execute: true, expectedBlock: block, expectedDay: day });
  assert.equal(recovered.lastExecution.playerId, bea.id);

  applyAction(recovered, storyteller, { type: 'phase', phase: 'night' });
  applyAction(recovered, storyteller, { type: 'phase', phase: 'day' });
  assert.equal(projectRoom(recovered, storyteller).block, null);
  assert.equal(projectRoom(recovered, storyteller).legionVoting.concealed, false);
});

test('the Storyteller can override Legion and a secret tally continues to hide its block', t => {
  const { host, players: [ada, bea, cal, dev, eli, finn], ballot, view } = legionGame(t);
  ballot(ada, bea, [cal, dev, eli], { legionVote: 'count' });
  assert.deepEqual(view(host).block, { playerId: bea.id, votes: 3, tied: false });

  ballot(bea, cal, [ada, dev, eli, finn], { legionVote: 'zero', secret: true, concealLegion: true });
  assert.deepEqual(view(host).block, { playerId: bea.id, votes: 3, tied: false });
  assert.equal(view(host).latestBallot.countedVotes, 0);
  assert.equal(view(ada).block, null);
  assert.equal(view(ada).blockPrivate, true);
  assert.equal(view(ada).latestBallot.votes, undefined);
  assert.equal(view(ada).latestBallot.ownBallot, true);
});

test('having Legion on the script leaves other Demons’ voting unchanged', t => {
  const roleIds = ['chef', 'empath', 'monk', 'virgin', 'poisoner', 'imp'];
  const { host, players: [ada, bea, , , eli, finn], ballot, view } = legionGame(t, roleIds);
  ballot(ada, bea, [eli, finn], { weights: [{ playerId: eli.id, weight: 2 }] });
  assert.deepEqual(view(host).block, { playerId: bea.id, votes: 3, tied: false });
  assert.equal(view(host).legionVoting, undefined);
  assert.equal(view(ada).latestBallot.votes, 3);
});
