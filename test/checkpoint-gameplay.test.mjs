import assert from 'node:assert/strict';
import test from 'node:test';
import { advanceTimedVote, applyAction, authenticate, createRoom, joinRoom, projectRoom } from '../lib/rooms.mjs';
import { normalizeScript } from '../lib/scripts.mjs';
import { openSeatNotes } from '../public/seat-notes.mjs';

function table(characters = ['chef', 'empath', 'monk', 'spy', 'imp']) {
  const script = normalizeScript([...new Set([...characters, 'poisoner', 'banshee', 'organgrinder'])]);
  const { room, token } = createRoom({ hostName: 'Storyteller', script });
  const host = authenticate(room, token);
  const join = (name, spectator = false) => authenticate(room, joinRoom(room, { name, spectator }).token);
  const players = characters.map((roleId, index) => {
    const player = join(['Ada', 'Bea', 'Cal', 'Dev', 'Eli'][index]);
    applyAction(room, host, { type: 'assign', playerId: player.id, roleId });
    return player;
  });
  const watcher = join('Watcher', true);
  const act = (type, details, actor = host) => applyAction(room, actor, { type, ...details });
  const view = (actor = host) => projectRoom(room, actor);
  const traveller = (name, roleId) => {
    const person = join(name, true);
    act('seatTraveller', { playerId: person.id, roleId, alignment: 'good' });
    return person;
  };
  function nominate(nominator, nominee) {
    act('nominate', { nominatorId: nominator.id, playerId: nominee.id });
    return { nominationId: room.nomination.id };
  }
  function finishVote() { advanceTimedVote(room, room.nomination.clock.startsAt + 60_000); }
  return { room, players, watcher, act, view, traveller, nominate, finishVote };
}

test('staged reveal publishes only selected seats and their reminders, then Clear Grimoire keeps chat and seats', () => {
  const { room, players: [ada, bea], watcher, act, view } = table();
  act('chat', { text: 'Before we start.' }, ada);
  act('reminder', { playerId: ada.id, text: 'Checked Ada' });
  act('reminder', { playerId: bea.id, text: 'Checked Bea' });
  act('phase', { phase: 'day' });
  assert.throws(() => act('revealSeat', { playerId: ada.id }), /End the game/);
  assert.throws(() => act('clearGrimoire'), /before play or after/);
  act('phase', { phase: 'ended', winner: 'evil' });
  assert.equal(view(watcher).members.find(member => member.id === ada.id).roleId, undefined);
  act('revealSeat', { playerId: ada.id });
  assert.deepEqual(view(watcher).revealedSeatIds, [ada.id]);
  assert.equal(view(watcher).rolesRevealed, false);
  const reloaded = JSON.parse(JSON.stringify(room));
  assert.deepEqual(projectRoom(reloaded, reloaded.members.find(member => member.id === watcher.id)).revealedSeatIds, [ada.id]);
  assert.equal(view(watcher).members.find(member => member.id === ada.id).roleId, 'chef');
  assert.equal(view(watcher).members.find(member => member.id === bea.id).roleId, undefined);
  assert.deepEqual(view(watcher).reminders.map(note => note.text), ['Checked Ada']);
  act('revealRoles');
  assert.equal(view(watcher).members.find(member => member.id === bea.id).roleId, 'empath');
  assert.equal(view(watcher).rolesRevealed, true);
  const seats = [...room.seats];
  act('clearGrimoire');
  assert.deepEqual(room.seats, seats);
  assert.equal(room.phase, 'lobby');
  assert.equal(view(ada).you.roleId, null);
  assert.equal(view(watcher).chat[0].text, 'Before we start.');
  assert.equal(view(watcher).revealedSeatIds, undefined);
});

test('Storyteller announcements are public at send time without exposing the private room history', () => {
  const { players: [ada, bea], watcher, act, view } = table();
  act('phase', { phase: 'day' });
  act('voiceEnterRoom', { channelId: 'library' }, ada);
  act('chat', { text: 'Only in the library.' }, ada);
  assert.throws(() => act('announce', { text: 'Spoofed.' }, bea), /Storyteller/);
  act('announce', { text: 'Please return to Town Square.' });
  assert.equal(view(watcher).chat.at(-1).kind, 'announcement');
  assert.equal(view(ada).chat.at(-1).channelId, 'town-square');
  assert.ok(view(ada).chat.some(entry => entry.text === 'Only in the library.'));
  assert.ok(!view(watcher).chat.some(entry => entry.text === 'Only in the library.'));
});

test('Banshee doubles a vote and makes two nominations without consuming a ghost vote', () => {
  const { room, players: [ada, banshee, cal, dev, eli], watcher, act, view, nominate, finishVote } =
    table(['chef', 'banshee', 'monk', 'spy', 'imp']);
  act('phase', { phase: 'day' });
  act('openNominations');
  act('alive', { playerId: banshee.id, alive: false });
  assert.throws(() => nominate(banshee, cal), /can nominate/);
  act('setBanshee', { playerId: banshee.id, active: true });
  assert.match(view(watcher).chat.at(-1).text, /Bea was the Banshee/);
  for (const nominee of [cal, dev]) {
    const fields = nominate(banshee, nominee);
    act('beginVote', { ...fields, secondsPerSeat: 1 });
    assert.throws(() => act('vote', { ...fields, yes: true, double: true }, ada), /active Banshee/);
    act('vote', { ...fields, yes: true, double: true }, banshee);
    assert.equal(view(banshee).nomination.ownDouble, true);
    assert.equal(view(ada).nomination.ownDouble, undefined);
    finishVote();
    assert.equal(room.ballotHistory.at(-1).votes, 2);
    assert.equal(view(banshee).you.deadVote, true);
  }
  assert.throws(() => nominate(banshee, eli), /both nominations/);
});

test('vote suggestions are private and Voudon changes execution voting without changing exile or ghost tokens', () => {
  const { room, players: [ada, bea, cal, dev], watcher, act, view, traveller, nominate, finishVote } =
    table(['chef', 'empath', 'monk', 'organgrinder', 'imp']);
  const bureaucrat = traveller('Bureaucrat', 'bureaucrat');
  const voudon = traveller('Voudon', 'voudon');
  act('phase', { phase: 'day' });
  const triple = normalizeScript(['bureaucrat']).roles[0].reminders[0];
  act('reminder', { playerId: ada.id, sourceRoleId: 'bureaucrat', text: triple });
  assert.deepEqual(view().voteSuggestions.weights, [{ playerId: ada.id, weight: 3 }]);
  assert.equal(view().voteSuggestions.secret, true);
  assert.equal(view().voteSuggestions.voudonId, voudon.id);
  assert.equal(view(watcher).voteSuggestions, undefined);
  act('alive', { playerId: bureaucrat.id, alive: false });
  act('alive', { playerId: dev.id, alive: false });
  assert.deepEqual(view().voteSuggestions.weights, []);
  assert.equal(view().voteSuggestions.secret, false);
  act('alive', { playerId: bea.id, alive: false });
  act('openNominations');
  const fields = nominate(ada, cal);
  act('vote', { ...fields, yes: true }, ada);
  act('beginVote', { ...fields, secondsPerSeat: 1, voudon: true });
  assert.equal(view(ada).nomination.canRaiseHand, false);
  assert.equal(view().nomination.threshold, 1);
  assert.throws(() => act('vote', { ...fields, yes: true }, ada), /Only the Voudon/);
  act('vote', { ...fields, yes: true }, bea);
  finishVote();
  assert.equal(view(bea).you.deadVote, true);
  assert.deepEqual(room.block, { playerId: cal.id, votes: 1, tied: false });
  act('callExile', { playerId: voudon.id }, ada);
  const exile = { nominationId: room.nomination.id };
  assert.throws(() => act('beginVote', { ...exile, secondsPerSeat: 1, voudon: true }), /Exile support/);
  act('beginVote', { ...exile, secondsPerSeat: 1 });
  act('vote', { ...exile, yes: true }, ada);
  finishVote();
  assert.equal(room.block.playerId, cal.id);
});

test('resetting a Voudon vote shows the standard defence threshold and applies the selected restart options at the count', () => {
  for (const keepVoudon of [false, true]) {
    const { room, players: [ada, bea, cal], act, view, traveller, nominate } = table();
    const voudon = traveller('Voudon', 'voudon');
    act('phase', { phase: 'day' });
    act('alive', { playerId: bea.id, alive: false });
    bea.deadVote = false;
    act('openNominations');
    const fields = nominate(ada, cal);
    const weights = [{ playerId: voudon.id, weight: 3 }];
    act('beginVote', { ...fields, secondsPerSeat: 2, voudon: true, secret: true, weights });
    assert.equal(view().nomination.threshold, 1);
    assert.equal(view(ada).nomination.canRaiseHand, false);
    assert.equal(view(bea).nomination.canRaiseHand, true);

    act('restartVote', fields);
    const { stage, threshold, countId, restartOptions } = view().nomination;
    assert.equal(stage, 'defence');
    assert.equal(threshold, 3);
    assert.equal(room.nomination.threshold, 3);
    room.nomination.threshold = 1;
    assert.equal(view().nomination.threshold, 3, 'A previously saved defence may still contain the old threshold');
    assert.deepEqual(restartOptions, { secondsPerSeat: 2, secret: true, voudon: true, weights });
    assert.equal(view(ada).nomination.threshold, undefined);
    assert.equal(view(ada).nomination.voudonId, undefined);

    const reset = { ...fields, countId };
    act('vote', { ...reset, yes: true }, ada);
    assert.throws(() => act('vote', { ...reset, yes: true }, bea), /used your ghost vote/);
    act('beginVote', { ...reset, ...(!keepVoudon && { voudon: false, secret: false, weights: [] }) });
    assert.equal(view().nomination.threshold, keepVoudon ? 1 : 3);
    assert.deepEqual(view().nomination.clock.raisedHands, keepVoudon ? [] : [ada.id]);
    assert.equal(view(ada).nomination.canRaiseHand, keepVoudon ? false : undefined);
    assert.equal(view(ada).nomination.secret, keepVoudon ? true : undefined);
    assert.equal(view(ada).nomination.threshold, keepVoudon ? undefined : 3);
  }
});

test('highscore override changes only the effective count and Butcher opens one extra nomination', () => {
  const { room, players: [ada, bea, cal, dev], act, view, traveller, nominate, finishVote } = table();
  const butcher = traveller('Butcher', 'butcher');
  act('phase', { phase: 'day' });
  act('openNominations');
  act('executionHighscore', { score: 4 });
  const fields = nominate(ada, bea);
  act('beginVote', { ...fields, secondsPerSeat: 1 });
  for (const voter of [ada, bea, cal]) act('vote', { ...fields, yes: true }, voter);
  finishVote();
  assert.equal(room.block, null);
  assert.equal(room.ballotHistory[0].votes, 3);
  assert.equal(view().executionHighscore, 4);
  act('executePlayer', { playerId: bea.id });
  act('openButcherNomination', { playerId: butcher.id });
  assert.equal(view().executionHighscore, null);
  assert.throws(() => nominate(cal, dev), /Only the Butcher/);
  const extra = nominate(butcher, dev);
  act('beginVote', { ...extra, secondsPerSeat: 1 });
  finishVote();
  assert.throws(() => nominate(butcher, cal), /Only the Butcher/);
  assert.equal(room.ballotHistory[0].votes, 3);
  assert.equal(room.lastExecution.playerId, bea.id);
});

test('private reminder presets can duplicate only with the player preference', () => {
  const notes = openSeatNotes(null, { code: 'LOCAL', memberId: 'me', gameId: 'test' });
  const fields = { playerId: 'seat', text: 'Poisoned', sourceRoleId: 'poisoner' };
  assert.equal(notes.changeReminder('reminder', fields), true);
  assert.equal(notes.changeReminder('reminder', fields), false);
  assert.equal(notes.changeReminder('reminder', fields, { allowDuplicates: true }), true);
  assert.equal(notes.reminders('seat').length, 2);
});
