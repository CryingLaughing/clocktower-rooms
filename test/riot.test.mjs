import assert from 'node:assert/strict';
import test from 'node:test';
import { advanceTimedVote, applyAction, authenticate, createRoom, joinRoom, projectRoom } from '../lib/rooms.mjs';
import { getScripts } from '../lib/scripts.mjs';

function game() {
  const script = getScripts().find(preset => preset.name === 'Quick Maths');
  const { room, token } = createRoom({ hostName: 'Storyteller', script });
  const host = authenticate(room, token);
  const join = (name, spectator = false) => authenticate(room, joinRoom(room, { name, spectator }).token);
  const act = (type, fields = {}, actor = host) => applyAction(room, actor, { type, ...fields });
  const names = ['Ada', 'Bea', 'Cal', 'Dev', 'Eli', 'Fran', 'Gia'];
  const players = ['noble', 'dreamer', 'savant', 'alsaahir', 'nightwatchman', 'boffin', 'riot'].map((roleId, index) => {
    const player = join(names[index]);
    act('assign', { playerId: player.id, roleId });
    return player;
  });
  const watcher = join('Watcher', true);
  const view = (actor = host) => projectRoom(room, actor);
  const nominate = (nominator, nominee, fields = {}, actor = host) => act('riotNominate', {
    gameId: room.gameId, turnId: room.riot.turnId, nominatorId: nominator?.id ?? null, playerId: nominee.id, ...fields,
  }, actor);
  const dayThree = () => {
    const [noble, dreamer] = players;
    act('phase', { phase: 'night' });
    act('phase', { phase: 'day' });
    assert.equal(view().canStartRiot, undefined);
    act('openNominations');
    act('nominate', { nominatorId: dreamer.id, playerId: noble.id });
    const nominationId = room.nomination.id;
    for (const player of players.slice(0, 4)) act('vote', { nominationId, yes: true }, player);
    act('beginVote', { nominationId, secondsPerSeat: 1 });
    advanceTimedVote(room, room.nomination.clock.startsAt + 30_000);
    assert.equal(room.block.playerId, noble.id);
    act('resolveVote', { execute: true });
    act('phase', { phase: 'night' });
    act('phase', { phase: 'day' });
    act('resolveVote', { execute: false });
    act('phase', { phase: 'night' });
    act('assign', { playerId: players[5].id, roleId: 'riot' });
    act('phase', { phase: 'day' });
  };
  return { room, players, watcher, act, join, view, dayThree, nominate };
}

test('Day 3 Riot records two immediate deaths and the newly dead nominee gets the next turn', () => {
  const { room, players, watcher, act, view, dayThree, nominate } = game();
  const [noble, dreamer, , , , boffin, riot] = players;
  dayThree();
  const { gameId } = room;
  assert.equal(view().canStartRiot, true);
  assert.equal(view(watcher).canStartRiot, undefined);
  assert.throws(() => act('startRiot', { gameId }, dreamer), { status: 403 });
  assert.throws(() => act('startRiot', { gameId: 'old game' }), { status: 409 });
  act('startRiot', { gameId });
  const oldTurn = room.riot.turnId;
  assert.throws(() => act('nominate', { nominatorId: dreamer.id, playerId: riot.id }), { status: 409 });
  assert.throws(() => act('executePlayer', { playerId: riot.id }), { status: 409 });
  assert.throws(() => nominate(noble, riot), { status: 403 });
  assert.throws(() => nominate(dreamer, boffin, {}, dreamer), { status: 403 });

  nominate(dreamer, boffin);
  assert.equal(view(dreamer).members.find(player => player.id === boffin.id).alive, false);
  assert.equal(view(dreamer).members.find(player => player.id === boffin.id).roleId, undefined);
  assert.equal(view(watcher).riot.nextNominatorId, boffin.id);
  assert.equal(room.nomination, null);
  assert.equal(room.block, null);
  assert.equal(room.dayClosed, false);
  assert.throws(() => nominate(boffin, riot, { turnId: oldTurn }), { status: 409 });
  assert.throws(() => nominate(noble, riot), { status: 403 });
  assert.throws(() => nominate(boffin, noble), { status: 400 });

  nominate(boffin, riot);
  assert.equal(view(watcher).riot.finished, true);
  assert.equal(view(watcher).riot.suggestedWinner, undefined);
  assert.equal(view().riot.suggestedWinner, 'good');
  assert.equal(view().ballotHistory.some(ballot => ballot.day === 3), false);
  assert.throws(() => nominate(riot, dreamer), { status: 409 });
  const finish = { gameId, turnId: room.riot.turnId, winner: 'good' };
  assert.throws(() => act('finishRiot', finish, riot), { status: 403 });
  assert.throws(() => act('finishRiot', { ...finish, winner: 'evil' }), { status: 409 });
  act('finishRiot', finish);
  assert.equal(view(watcher).winner, 'good');
  assert.equal(view(watcher).riot, undefined);
  assert.equal(view(watcher).members.find(player => player.id === riot.id).roleId, undefined);
  act('revealRoles');
  assert.equal(view(watcher).members.find(player => player.id === riot.id).roleId, 'riot');
});

test('the pending Riot nomination follows its seat through a handoff', t => {
  const { room, players, watcher, act, join, view, dayThree, nominate } = game();
  const [, dreamer, , , , boffin, riot] = players;
  const replacement = join('Replacement', true);
  dayThree();
  const { gameId } = room;
  t.mock.method(Date, 'now', () => 100_000);
  act('startRiot', { gameId });
  nominate(dreamer, boffin);
  const original = view(watcher).riot;
  const vacate = player => act('vacateSeat', { gameId, expectedOccupancyId: player.occupancyId ?? player.id }, player);

  vacate(boffin);
  const vacant = view(watcher).riot;
  assert.equal(vacant.nextNominatorId, room.seats[5]);
  assert.equal(view(watcher).members.find(member => member.id === vacant.nextNominatorId).vacant, true);
  assert.notEqual(vacant.turnId, original.turnId);
  assert.equal(vacant.deadlineAt, original.deadlineAt);
  assert.deepEqual(vacant.lastNomination, original.lastNomination);
  assert.throws(() => nominate(boffin, riot, { turnId: original.turnId }), { status: 409 });
  assert.throws(() => nominate(null, riot), { status: 409 });

  act('sit', { seatId: vacant.nextNominatorId }, replacement);
  const claimed = view(replacement).riot;
  assert.equal(claimed.nextNominatorId, replacement.id);
  assert.notEqual(claimed.turnId, vacant.turnId);
  assert.equal(claimed.deadlineAt, original.deadlineAt);
  assert.deepEqual(claimed.lastNomination, original.lastNomination);
  assert.equal(view(replacement).you.alive, false);
  assert.equal(view(replacement).you.roleId, 'riot');
  assert.equal(view(boffin).you.roleId, null);
  assert.equal(view(watcher).members.find(member => member.id === replacement.id).roleId, undefined);
  assert.throws(() => nominate(replacement, riot, { turnId: vacant.turnId }), { status: 409 });

  // Reclaiming the target seat under the same player ID must not revalidate an old form.
  vacate(riot);
  act('sit', { seatId: room.seats[6] }, riot);
  assert.equal(view().riot.nextNominatorId, replacement.id);
  assert.equal(view().riot.deadlineAt, original.deadlineAt);
  assert.throws(() => nominate(replacement, riot, { turnId: claimed.turnId }), { status: 409 });
  assert.throws(() => nominate(replacement, riot, {}, replacement), { status: 403 });
  nominate(replacement, riot);
  assert.equal(view().riot.lastNomination.nominatorId, replacement.id);
  assert.equal(view().riot.suggestedWinner, 'good');
  assert.equal(view(watcher).riot.suggestedWinner, undefined);
  act('finishRiot', { gameId, turnId: view().riot.turnId, winner: 'good' });
  assert.equal(view(watcher).winner, 'good');
});

test('Storyteller may open the chain or take over after three seconds, and Travellers do not keep it running', t => {
  const { room, players, act, join, view, dayThree, nominate } = game();
  const [, dreamer, savant, alsaahir, nightwatchman] = players;
  dayThree();
  const traveller = join('Traveller', true);
  act('seatTraveller', { playerId: traveller.id, roleId: 'beggar', alignment: 'good' });
  const { gameId } = room;
  let time = Date.now();
  t.mock.method(Date, 'now', () => time);
  act('startRiot', { gameId });
  assert.throws(() => nominate(null, traveller), { status: 400 });
  nominate(null, dreamer);
  assert.equal(view().riot.lastNomination.nominatorName, 'Storyteller');
  assert.equal(view().riot.deadlineAt, time + 3_000);
  assert.throws(() => nominate(null, savant), { status: 409 });
  time += 3_000;
  nominate(null, savant);
  nominate(savant, alsaahir);
  nominate(alsaahir, nightwatchman);
  assert.equal(view().riot.suggestedWinner, 'evil');
  assert.equal(view().members.find(player => player.id === traveller.id).alive, true);
  act('finishRiot', { gameId, turnId: room.riot.turnId, winner: 'evil' });
  assert.equal(view(traveller).winner, 'evil');
});

test('the last Riot dying wins Good even with two survivors, and reset invalidates the old chain', () => {
  const { room, players, act, view, dayThree, nominate } = game();
  const [, dreamer, savant, alsaahir, , boffin, riot] = players;
  assert.throws(() => act('startRiot', { gameId: room.gameId }), { status: 409 });
  dayThree();
  act('reminder', { playerId: riot.id, text: 'Poisoned' });
  act('reminder', { playerId: boffin.id, text: 'Drunk' });
  assert.equal(view().canStartRiot, undefined);
  assert.throws(() => act('startRiot', { gameId: room.gameId }), { status: 409 });
  for (const { id } of [...room.reminders]) act('removeReminder', { id });
  act('startRiot', { gameId: room.gameId });
  nominate(dreamer, savant);
  nominate(savant, alsaahir);
  nominate(alsaahir, boffin);
  nominate(boffin, riot);
  assert.equal(view().riot.suggestedWinner, 'good');
  const stale = { gameId: room.gameId, turnId: room.riot.turnId, winner: 'good' };
  act('reset');
  assert.equal(view().riot, undefined);
  assert.throws(() => act('finishRiot', stale), { status: 409 });
});
