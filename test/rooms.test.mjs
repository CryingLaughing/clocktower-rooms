import assert from 'node:assert/strict';
import test from 'node:test';
import { advanceTimedVote, applyAction, authenticate, createRoom, joinRoom, nextVoteDeadline, projectRoom, RoomError, updateViewRevisions } from '../lib/rooms.mjs';
import { getScripts, normalizeScript } from '../lib/scripts.mjs';

const script = {
  name: 'Test script',
  roles: [
    { id: 'chef', name: 'Chef', team: 'townsfolk', ability: '', firstNight: 3, otherNight: 0, reminders: [] },
    { id: 'imp', name: 'Imp', team: 'demon', ability: '', firstNight: 0, otherNight: 2, reminders: [] },
    { id: 'spy', name: 'Spy', team: 'minion', ability: '', firstNight: 5, otherNight: 5, reminders: [] },
    { id: 'marionette', name: 'Marionette', team: 'minion', ability: '', firstNight: 0, otherNight: 0, reminders: [] },
    { id: 'empath', name: 'Empath', team: 'townsfolk', ability: '', firstNight: 4, otherNight: 6, reminders: [] },
    { id: 'monk', name: 'Monk', team: 'townsfolk', ability: '', firstNight: 0, otherNight: 1, reminders: [] },
  ],
};

function table(names = [], characters = script) {
  const { room, token } = createRoom({ name: 'West Tower', hostName: 'Narrator', script: characters });
  const host = authenticate(room, token);
  const players = names.map((name) => authenticate(room, joinRoom(room, { name }).token));
  const act = (actor, type, fields = {}) => applyAction(room, actor, { type, ...fields });
  const hostAct = (type, fields) => act(host, type, fields);
  const view = (actor = host) => projectRoom(room, actor);
  return { room, token, host, players, act, hostAct, view };
}

function fails(status, action) {
  assert.throws(action, (error) => error instanceof RoomError && error.status === status);
}

function resumeSmallGame(room, phase) {
  // Older saves can already be in progress with fewer than five regular players.
  room.phase = phase;
  room.day = phase === 'day' ? 1 : 0;
}

function castBallot(game, votes) {
  const { id, order, stage } = game.view().nomination;
  assert.deepEqual(order, votes.map(([player]) => player.id));
  if (stage === 'defence') game.hostAct('beginVote', { nominationId: id, secondsPerSeat: 1 });
  for (const [player, yes] of votes) if (yes) game.act(player, 'vote', { nominationId: id, yes });
  const { startsAt, stepMs } = game.room.nomination.clock;
  advanceTimedVote(game.room, startsAt + stepMs * order.length);
}

test('new display names are limited to 16 characters and existing longer names still resume', () => {
  const { room, token } = createRoom({ hostName: '  Professor   Plum Q  ', script });
  const host = authenticate(room, token);
  assert.equal(host.name, 'Professor Plum Q');
  const { token: playerToken } = joinRoom(room, { name: 'WideRiverWatcher' });
  const player = authenticate(room, playerToken);
  assert.equal(player.name, 'WideRiverWatcher');
  fails(400, () => createRoom({ hostName: 'WideRiverWatcherX', script }));
  fails(400, () => joinRoom(room, { name: 'WideRiverWatcherX' }));
  fails(400, () => joinRoom(room, { name: 'WideRiverWatcherX', spectator: true }));

  host.name = 'Original Storyteller';
  player.name = 'Original Player Name';
  const restored = JSON.parse(JSON.stringify(room));
  const resumed = authenticate(restored, playerToken);
  assert.equal(projectRoom(restored, resumed).you.name, player.name);
  assert.equal(projectRoom(restored, resumed).members.find(member => member.id === host.id).name, host.name);
  assert.ok(restored.seats.includes(resumed.id));
});

test('Leviathan execution tracking is private and counts good executions even when the player survives', () => {
  const preset = getScripts().find(({ name }) => name === 'Laissez un Faire');
  const { room, token, players: [demon, lunatic, minion, artist, savant], act, hostAct, view } =
    table(['Demon', 'Lunatic', 'Minion', 'Artist', 'Savant'], preset);
  hostAct('assign', { playerId: demon.id, roleId: 'leviathan' });
  hostAct('assign', { playerId: lunatic.id, roleId: 'lunatic', shownRoleId: 'leviathan' });
  hostAct('assign', { playerId: minion.id, roleId: 'widow' });
  hostAct('assign', { playerId: artist.id, roleId: 'artist' });
  hostAct('assign', { playerId: savant.id, roleId: 'savant' });
  hostAct('phase', { phase: 'day' });
  assert.deepEqual(view().leviathan, { goodExecutions: 0 });
  hostAct('executePlayer', { playerId: artist.id, dies: false });
  assert.deepEqual(view().leviathan, { goodExecutions: 1 });
  assert.equal(view(lunatic).leviathan, undefined);
  assert.deepEqual(view(artist).lastExecution, { playerId: artist.id, day: 1, died: false });

  function nextDay() {
    hostAct('phase', { phase: 'night' });
    hostAct('phase', { phase: 'day' });
  }

  nextDay();
  hostAct('executePlayer', { playerId: minion.id });
  assert.deepEqual(view().leviathan, { goodExecutions: 1 });
  nextDay();
  hostAct('openNominations');
  hostAct('nominate', { nominatorId: artist.id, playerId: savant.id });
  const { id } = view().nomination;
  hostAct('beginVote', { nominationId: id, secondsPerSeat: 1 });
  for (const player of [demon, lunatic, artist]) act(player, 'vote', { nominationId: id, yes: true });
  const { clock, order } = room.nomination;
  advanceTimedVote(room, clock.startsAt + clock.stepMs * order.length);
  hostAct('resolveVote', { execute: true, startNight: true, expectedDay: room.day, expectedBlock: room.block });
  assert.deepEqual(view().leviathan, { goodExecutions: 2 });
  assert.equal(view().dayClosed, true);
  assert.equal(view().phase, 'day');
  assert.equal(view().winner, null);

  const restored = JSON.parse(JSON.stringify(room));
  assert.deepEqual(projectRoom(restored, authenticate(restored, token)).leviathan, { goodExecutions: 2 });
  nextDay();
  hostAct('executePlayer', { playerId: demon.id });
  assert.equal(view().leviathan, undefined);
  assert.equal(view(lunatic).you.roleId, 'leviathan');
  hostAct('reset');
  assert.equal(room.leviathanGoodExecutions, undefined);
});

test('Leviathan Day 5 pauses at a closed day for review even without an execution or a tracked count', () => {
  const preset = getScripts().find(({ name }) => name === 'Laissez un Faire');
  const roles = ['leviathan', 'widow', 'artist', 'savant', 'amnesiac'];
  const { room, players, hostAct, view } = table(roles, preset);
  for (const [index, player] of players.entries()) {
    hostAct('assign', { playerId: player.id, roleId: roles[index] });
  }
  hostAct('phase', { phase: 'day' });
  delete room.leviathanGoodExecutions;
  const closeAndBeginNight = day => hostAct('resolveVote', {
    execute: false, startNight: true, expectedDay: day, expectedBlock: null,
  });

  for (let day = 1; day < 5; day++) {
    closeAndBeginNight(day);
    assert.equal(view().phase, 'night');
    hostAct('phase', { phase: 'day' });
  }

  closeAndBeginNight(5);
  assert.equal(view().dayClosed, true);
  assert.equal(view().phase, 'day');
  assert.equal(view().winner, null);
  assert.deepEqual(view().leviathan, { goodExecutions: null });
  hostAct('phase', { phase: 'ended', winner: 'evil' });
  assert.equal(view().winner, 'evil');
});

test('room credentials are unique, persist as hashes and enforce membership and host privileges', () => {
  const { room, token, host, players: [a], act, view } = table(['Alice']);
  const second = table();
  assert.match(room.code, /^[A-Z0-9]{10}$/u);
  assert.notEqual(second.room.code, room.code);
  assert.notEqual(host.id, a.id);
  fails(401, () => authenticate(room, a.id));
  fails(401, () => authenticate(second.room, token));
  fails(401, () => view({ ...a }));
  fails(403, () => act(a, 'phase', { phase: 'day' }));
  fails(409, () => joinRoom(room, { name: 'ALICE' }));
  const stored = JSON.stringify(room);
  assert.ok(!stored.includes(token));
  assert.ok(!JSON.stringify(view()).includes('tokenHash'));
  const restored = JSON.parse(stored);
  assert.deepEqual(projectRoom(restored, authenticate(restored, token)), view());
});

test('actual roles and reminders stay private until the Storyteller reveals them after the game', () => {
  const { room, host, players: [a, b], act, hostAct, view } = table(['Alice', 'Bob']);
  const spectator = authenticate(room, joinRoom(room, { name: 'Cara', spectator: true }).token);
  assert.equal(view().rolesRevealed, false);
  assert.equal(view().winner, null);
  fails(409, () => hostAct('revealRoles'));
  hostAct('assign', { playerId: a.id, roleId: 'marionette', shownRoleId: 'chef' });
  hostAct('assign', { playerId: b.id, roleId: 'spy' });
  hostAct('reminder', { playerId: a.id, text: 'False information' });
  const [reminder] = view().reminders;
  hostAct('flipReminder', { id: reminder.id });
  hostAct('reminder', { playerId: b.id, text: 'Cover story' });
  resumeSmallGame(room, 'night');
  hostAct('nightDone', { playerId: a.id, done: true });
  assert.deepEqual(view().nightOrder.map(({ playerId, roleId, done }) => [playerId, roleId, done]), [
    [a.id, 'chef', true], [b.id, 'spy', false],
  ]);
  assert.equal(view().reminders[0].text, 'False information');
  assert.deepEqual(
    view(host).members.find(({ id }) => id === a.id),
    {
      id: a.id, name: a.name, kind: 'player', alive: true, deadVote: false,
      roleId: 'marionette', alignment: 'evil', shownRoleId: 'chef', shownAlignment: 'good',
    },
  );
  assert.equal(view(a).you.roleId, 'chef');
  assert.equal(view(a).you.alignment, 'good');
  assert.ok(!('shownRoleId' in view(a).members.find(({ id }) => id === a.id)));
  assert.ok(!('roleId' in view(a).members.find(({ id }) => id === b.id)));
  assert.ok(!('roleId' in view(spectator).members.find(({ id }) => id === a.id)));
  for (const viewer of [a, b, spectator]) {
    assert.ok(!('nightOrder' in view(viewer)));
    assert.ok(!('reminders' in view(viewer)));
    for (const member of [view(viewer).you, ...view(viewer).members]) {
      assert.ok(!('shownRoleId' in member) && !('shownAlignment' in member));
    }
  }
  fails(409, () => hostAct('revealRoles'));
  room.revealed = true; // A room saved before public revealing was removed.
  hostAct('phase', { phase: 'day' });
  fails(409, () => hostAct('revealRoles'));
  hostAct('phase', { phase: 'night' });
  assert.deepEqual(view().nightOrder.map(({ roleId, done }) => [roleId, done]), [['spy', false]]);
  hostAct('phase', { phase: 'ended', winner: 'good' });
  assert.equal(view().winner, 'good');
  const alice = view(a);
  assert.equal(alice.you.roleId, 'chef');
  assert.equal(alice.you.alignment, 'good');
  assert.ok(!('shownRoleId' in alice.you));
  assert.notEqual(alice.members.find(({ id }) => id === a.id).roleId, 'marionette');
  for (const viewer of [a, b, spectator]) {
    const state = view(viewer);
    assert.equal(state.rolesRevealed, false);
    assert.equal(state.winner, 'good');
    assert.ok(!('revealed' in state));
    assert.ok(!('reminders' in state));
    for (const member of state.members.filter(({ kind, id }) => kind === 'player' && id !== viewer.id)) {
      assert.ok(!('roleId' in member) && !('alignment' in member));
    }
  }
  fails(400, () => hostAct('reveal', { revealed: false }));
  fails(403, () => act(a, 'revealRoles'));
  fails(403, () => act(spectator, 'revealRoles'));
  hostAct('revealRoles');
  hostAct('revealRoles');
  assert.equal(view().rolesRevealed, true);
  assert.equal(view().members.find(({ id }) => id === a.id).shownRoleId, 'chef');
  assert.deepEqual(view().reminders[0], { ...reminder, flipped: true });
  for (const viewer of [a, b, spectator]) {
    const state = view(viewer);
    assert.equal(state.rolesRevealed, true);
    assert.equal(state.winner, 'good');
    assert.deepEqual(state.members.filter(({ kind }) => kind === 'player').map(({ roleId, alignment }) => [roleId, alignment]), [
      ['marionette', 'evil'], ['spy', 'evil'],
    ]);
    assert.deepEqual(state.members.filter(({ kind }) => kind === 'player').map(({ shownRoleId }) => shownRoleId), ['chef', 'spy']);
    for (const member of [state.you, ...state.members]) {
      assert.ok(!('shownAlignment' in member));
    }
    assert.deepEqual(state.reminders, [
      { playerId: a.id, sourceRoleId: null, text: 'False information', flipped: true },
      { playerId: b.id, sourceRoleId: null, text: 'Cover story', flipped: false },
    ]);
    assert.ok(!('nightOrder' in state));
  }
  assert.equal(view(a).you.roleId, 'marionette');
  assert.equal(view(a).you.alignment, 'evil');
  assert.equal(view(a).you.shownRoleId, 'chef');
  hostAct('reset');
  assert.equal(view().phase, 'lobby');
  assert.equal(view(a).winner, null);
  assert.equal(view(a).rolesRevealed, false);
  assert.ok(!('revealed' in view()));
  assert.equal(view(a).you.roleId, null);
  assert.ok(!('shownRoleId' in view(a).you));
  assert.ok(view(a).members.every(member => !('shownRoleId' in member)));
  assert.ok(!('reminders' in view(a)));
  assert.deepEqual(view().reminders, []);
});

test('only the Storyteller can declare a winner when ending the game', () => {
  const { room, token, players: [player], act, hostAct, view } = table(['Alice']);
  fails(403, () => act(player, 'phase', { phase: 'ended', winner: 'evil' }));
  fails(400, () => hostAct('phase', { phase: 'night', winner: 'evil' }));
  fails(400, () => hostAct('phase', { phase: 'ended', winner: 'draw' }));
  assert.equal(view().phase, 'lobby');
  assert.equal(view().winner, null);

  hostAct('phase', { phase: 'ended', winner: 'evil' });
  fails(409, () => hostAct('phase', { phase: 'ended', winner: 'good' }));
  assert.equal(view(player).winner, 'evil');
  assert.deepEqual(view(player).chat.map(({ kind, channelId, text }) => [kind, channelId, text]),
    [['game-result', 'town-square', 'Evil wins.']]);
  const restored = JSON.parse(JSON.stringify(room));
  assert.equal(projectRoom(restored, authenticate(restored, token)).winner, 'evil');

  hostAct('reset');
  hostAct('phase', { phase: 'ended' });
  assert.equal(view(player).phase, 'ended');
  assert.equal(view(player).winner, null);
  delete restored.winner; // A saved game ended before winners were stored.
  assert.equal(projectRoom(restored, authenticate(restored, token)).winner, null);
});

test('preset reminders use per-character copy limits and are private to the Storyteller', () => {
  const { room, players: [a, b, c], hostAct, act, view } = table(['Alice', 'Bob', 'Cara'], {
    name: 'Reminder script',
    roles: [
      { id: 'chef', name: 'Chef', team: 'townsfolk', reminders: ['Marked', 'Marked'], remindersGlobal: ['Is the Chef'] },
      { id: 'imp', name: 'Imp', team: 'demon', reminders: ['Marked', 'Dead'] },
    ],
  });
  const spectator = authenticate(room, joinRoom(room, { name: 'Spectator', spectator: true }).token);
  const put = (playerId, text, sourceRoleId) => hostAct('reminder', { playerId, text, sourceRoleId });
  const place = { playerId: a.id, text: 'Marked', sourceRoleId: 'chef' };
  fails(403, () => act(a, 'reminder', place));
  fails(400, () => put(a.id, 'Marked', 'absent'));
  fails(400, () => put(a.id, 'Dead', 'chef'));
  fails(400, () => put(spectator.id, 'Marked', 'chef'));

  put(a.id, 'Marked');
  put(a.id, 'Marked', 'chef');
  put(b.id, 'Marked', 'chef');
  put(a.id, 'Marked', 'imp');
  put(b.id, 'Is the Chef', 'chef');
  const [custom, first, second, imp, global] = view().reminders;
  assert.deepEqual(custom, { id: custom.id, playerId: a.id, text: 'Marked' });
  assert.equal(first.sourceRoleId, 'chef');
  assert.equal(imp.sourceRoleId, 'imp');
  assert.equal(global.sourceRoleId, 'chef');
  hostAct('flipReminder', { id: first.id });

  put(c.id, 'Marked', 'chef');
  const relocated = view().reminders.at(-1);
  assert.notEqual(relocated.id, first.id);
  assert.deepEqual(relocated, { id: relocated.id, playerId: c.id, text: 'Marked', sourceRoleId: 'chef' });
  assert.deepEqual(view().reminders.slice(0, -1), [custom, second, imp, global]);
  fails(403, () => act(a, 'moveReminder', { id: relocated.id, playerId: b.id }));
  fails(403, () => act(a, 'flipReminder', { id: relocated.id }));
  fails(403, () => act(a, 'removeReminder', { id: relocated.id }));
  fails(400, () => hostAct('moveReminder', { id: relocated.id, playerId: spectator.id }));
  fails(404, () => hostAct('flipReminder', { id: first.id }));
  fails(404, () => hostAct('moveReminder', { id: 'missing', playerId: b.id }));
  fails(404, () => hostAct('flipReminder', { id: 'missing' }));

  hostAct('moveReminder', { id: custom.id, playerId: b.id });
  hostAct('flipReminder', { id: custom.id });
  hostAct('flipReminder', { id: relocated.id });
  hostAct('removeReminder', { id: second.id });
  put(a.id, 'Marked', 'chef');
  assert.deepEqual(view().reminders.slice(0, 4), [
    { ...custom, playerId: b.id, flipped: true }, imp, global, { ...relocated, flipped: true },
  ]);
  const replacement = view().reminders.at(-1);
  assert.notEqual(replacement.id, second.id);
  assert.equal(replacement.sourceRoleId, 'chef');
  assert.equal(replacement.playerId, a.id);
  const edit = { id: custom.id, text: '  Revised custom note  ' };
  fails(403, () => act(a, 'editReminder', edit));
  fails(403, () => act(spectator, 'editReminder', edit));
  fails(404, () => hostAct('editReminder', { ...edit, id: 'missing' }));
  fails(400, () => hostAct('editReminder', { ...edit, id: relocated.id }));
  for (const text of ['x'.repeat(161), 'Forbidden\u0001control', 7]) {
    fails(400, () => hostAct('editReminder', { ...edit, text }));
  }
  hostAct('editReminder', edit);
  assert.deepEqual(view().reminders[0], { ...custom, playerId: b.id, flipped: true, text: 'Revised custom note' });
  for (const viewer of [a, b, c, spectator]) assert.ok(!('reminders' in view(viewer)));
  hostAct('editReminder', { id: custom.id, text: '   ' });
  assert.ok(view().reminders.every(reminder => reminder.id !== custom.id));
});

test('preset capacity follows displayed character copies and an exhausted token is replaced freshly', () => {
  const { players: [a, b, c], hostAct, view } = table(['Alice', 'Bob', 'Cara'], {
    name: 'Repeated characters',
    roles: [
      { id: 'chef', name: 'Chef', team: 'townsfolk', reminders: ['Marked'], remindersGlobal: ['Is the Chef', 'Marked'] },
      { id: 'imp', name: 'Imp', team: 'demon', reminders: [] },
    ],
  });
  hostAct('assign', { playerId: a.id, roleId: 'imp', shownRoleId: 'chef' });
  hostAct('assign', { playerId: b.id, roleId: 'chef' });
  hostAct('assign', { playerId: c.id, roleId: 'imp' });
  for (const text of ['Marked', 'Is the Chef']) {
    const put = playerId => hostAct('reminder', { playerId, sourceRoleId: 'chef', text });
    put(a.id);
    put(b.id);
    const [first, second] = view().reminders.filter(reminder => reminder.text === text);
    hostAct('flipReminder', { id: first.id });
    put(a.id);
    const copies = view().reminders.filter(reminder => reminder.text === text);
    assert.equal(copies.length, 2);
    assert.deepEqual(copies[0], { ...first, flipped: true });
    assert.notEqual(copies[1].id, second.id);
    assert.deepEqual(copies[1], { id: copies[1].id, playerId: a.id, sourceRoleId: 'chef', text });
  }
});

test('explicit reminder placement guards prevent moving a token from an unreviewed seat', () => {
  const { players: [first, second, third], hostAct, view } = table(['Alice', 'Bob', 'Cara'], {
    name: 'Limited reminders',
    roles: [{ id: 'chef', name: 'Chef', team: 'townsfolk', reminders: ['Marked'] }],
  });
  const preset = { text: 'Marked', sourceRoleId: 'chef' };
  hostAct('reminder', { ...preset, playerId: first.id, expectedReplacementId: null });
  const [token] = view().reminders;
  fails(409, () => hostAct('reminder', { ...preset, playerId: second.id, expectedReplacementId: null }));
  hostAct('flipReminder', { id: token.id });
  hostAct('moveReminder', { id: token.id, playerId: second.id, expectedPlayerId: first.id });
  fails(409, () => hostAct('moveReminder', { id: token.id, playerId: third.id, expectedPlayerId: first.id }));
  assert.deepEqual(view().reminders, [{ ...token, playerId: second.id, flipped: true }]);
});

test('saved reminders and script labels survive while missing global presets are filled in', () => {
  const { room, token, players: [a, b], hostAct } = table(['Alice', 'Bob'], {
    name: 'Legacy script',
    roles: [{ id: 'drunk', name: 'Drunk', team: 'outsider', reminders: ['Drunk'] }],
  });
  hostAct('reminder', { playerId: a.id, text: 'Old custom note' });
  const saved = JSON.parse(JSON.stringify(room));
  const host = authenticate(saved, token);
  const view = () => projectRoom(saved, host);
  const [old] = view().reminders;
  const [role] = view().script.roles;
  assert.deepEqual(role.reminders, ['Drunk']);
  assert.deepEqual(role.remindersGlobal, ['Is The Drunk']);
  assert.ok(!('remindersGlobal' in saved.script.roles[0]));
  applyAction(saved, host, { type: 'moveReminder', id: old.id, playerId: b.id });
  applyAction(saved, host, { type: 'flipReminder', id: old.id });
  applyAction(saved, host, { type: 'editReminder', id: old.id, text: 'Revised legacy note' });
  applyAction(saved, host, { type: 'reminder', playerId: a.id, text: 'Is The Drunk', sourceRoleId: 'drunk' });
  assert.deepEqual(view().reminders[0], { ...old, playerId: b.id, flipped: true, text: 'Revised legacy note' });
  assert.equal(view().reminders[1].sourceRoleId, 'drunk');
});

test('the first global Drunk and Philosopher identity reminders determine the final revealed roles', () => {
  const { room, token, players: [a, b, c], hostAct, view } = table(['Alice', 'Bob', 'Cara'], {
    name: 'Identity reminders',
    roles: [
      { id: 'chef', name: 'Chef', team: 'townsfolk', reminders: [] },
      { id: 'drunk', name: 'Drunk', team: 'outsider', reminders: [], remindersGlobal: ['Is The Drunk', 'Other Drunk note'] },
      { id: 'philosopher', name: 'Philosopher', team: 'townsfolk', reminders: [], remindersGlobal: ['Is The Philosopher'] },
      { id: 'imp', name: 'Imp', team: 'demon', reminders: [] },
    ],
  });
  hostAct('assign', { playerId: a.id, roleId: 'chef' });
  hostAct('assign', { playerId: b.id, roleId: 'chef' });
  hostAct('assign', { playerId: c.id, roleId: 'imp' });
  hostAct('reminder', { playerId: a.id, sourceRoleId: 'drunk', text: 'Is The Drunk' });
  hostAct('flipReminder', { id: view().reminders[0].id });
  hostAct('reminder', { playerId: b.id, sourceRoleId: 'philosopher', text: 'Is The Philosopher' });
  hostAct('reminder', { playerId: c.id, sourceRoleId: 'drunk', text: 'Other Drunk note' });
  hostAct('reminder', { playerId: c.id, text: 'Is The Drunk' });
  hostAct('phase', { phase: 'ended' });
  assert.deepEqual(view().members.filter(member => member.kind === 'player').map(member => member.roleId), ['chef', 'chef', 'imp']);
  assert.equal(view(a).you.roleId, 'chef');
  hostAct('revealRoles');
  for (const viewer of [undefined, a, b, c]) {
    const members = view(viewer).members.filter(member => member.kind === 'player');
    assert.deepEqual(members.map(member => member.roleId), ['drunk', 'philosopher', 'imp']);
    assert.deepEqual(members.map(member => member.shownRoleId), ['chef', 'chef', 'imp']);
    assert.deepEqual(members.map(member => member.alignment), ['good', 'good', 'evil']);
  }
  assert.equal(view(a).you.roleId, 'drunk');
  assert.equal(view(b).you.roleId, 'philosopher');
  assert.equal(room.members.find(member => member.id === a.id).roleId, 'drunk');
  assert.equal(room.members.find(member => member.id === b.id).roleId, 'philosopher');
  const drunkMarker = view().reminders.find(reminder => reminder.sourceRoleId === 'drunk' && reminder.text === 'Is The Drunk');
  const philosopherMarker = view().reminders.find(reminder => reminder.sourceRoleId === 'philosopher');
  hostAct('removeReminder', { id: drunkMarker.id });
  hostAct('moveReminder', { id: philosopherMarker.id, playerId: c.id });
  hostAct('revealRoles');
  assert.deepEqual(view().members.filter(member => member.kind === 'player').map(member => member.roleId), ['drunk', 'philosopher', 'imp']);
  const restored = JSON.parse(JSON.stringify(room));
  assert.deepEqual(projectRoom(restored, authenticate(restored, token)), view());
  hostAct('reminder', { playerId: b.id, sourceRoleId: 'philosopher', text: 'Is The Philosopher' });
  hostAct('assign', { playerId: b.id, roleId: 'imp' });
  hostAct('revealRoles');
  assert.equal(view(b).you.roleId, 'imp');
  assert.equal(view(b).you.shownRoleId, 'imp');
  hostAct('reset');
  assert.equal(view().rolesRevealed, false);
  assert.ok(view().members.filter(member => member.kind === 'player').every(member => member.roleId === null));
  assert.deepEqual(view().reminders, []);
  hostAct('assign', { playerId: a.id, roleId: 'chef' });
  hostAct('reminder', { playerId: a.id, sourceRoleId: 'drunk', text: 'Is The Drunk' });
  hostAct('phase', { phase: 'ended' });
  room.rolesRevealed = true; // A saved reveal from before identity replacement was implemented.
  hostAct('revealRoles');
  assert.equal(view(a).you.roleId, 'chef');
});

test('identity reminders preserve explicit assignments and require a compatible character', () => {
  const { players: [a, b, c, d], hostAct, view } = table(['Alice', 'Bob', 'Cara', 'Drew'], {
    ...script,
    roles: [...script.roles,
      { id: 'drunk', name: 'Drunk', team: 'outsider', remindersGlobal: ['Is The Drunk'] },
      { id: 'philosopher', name: 'Philosopher', team: 'townsfolk', remindersGlobal: ['Is The Philosopher'] },
      { id: 'saint', name: 'Saint', team: 'outsider' },
    ],
  });
  hostAct('assign', { playerId: a.id, roleId: 'marionette', shownRoleId: 'chef' });
  hostAct('assign', { playerId: b.id, roleId: 'imp' });
  hostAct('reminder', { playerId: a.id, sourceRoleId: 'philosopher', text: 'Is The Philosopher' });
  hostAct('reminder', { playerId: b.id, sourceRoleId: 'drunk', text: 'Is The Drunk' });
  hostAct('phase', { phase: 'ended' });
  hostAct('revealRoles');
  assert.equal(view(a).you.roleId, 'marionette');
  assert.equal(view(a).you.shownRoleId, 'chef');
  assert.equal(view(b).you.roleId, 'imp');
  assert.equal(view(a).reminders.length, 2);

  hostAct('reset');
  hostAct('assign', { playerId: c.id, roleId: 'saint' });
  hostAct('assign', { playerId: d.id, roleId: 'saint', alignment: 'evil' });
  hostAct('reminder', { playerId: c.id, sourceRoleId: 'drunk', text: 'Is The Drunk' });
  hostAct('reminder', { playerId: d.id, sourceRoleId: 'philosopher', text: 'Is The Philosopher' });
  hostAct('phase', { phase: 'ended' });
  hostAct('revealRoles');
  assert.equal(view(c).you.roleId, 'saint');
  assert.equal(view(d).you.roleId, 'philosopher');
  assert.equal(view(d).you.shownRoleId, 'saint');
  assert.equal(view(d).you.alignment, 'evil');
});

test('lobby seat order, manual bag, locking and late spectators preserve the active table', () => {
  const { room, players: [a, b, d, e], hostAct, act, view } = table(['Alice', 'Bob', 'Drew', 'Emil']);
  const spectatorToken = joinRoom(room, { name: 'Cara', spectator: true }).token;
  const spectator = authenticate(room, spectatorToken);
  act(spectator, 'sit');
  hostAct('order', { ids: [spectator.id, b.id, a.id, d.id, e.id] });
  assert.deepEqual(view().seats, [spectator.id, b.id, a.id, d.id, e.id]);
  fails(400, () => hostAct('order', { ids: [a.id, a.id, b.id] }));
  hostAct('deal', { roleIds: ['imp', 'chef', 'spy', 'empath', 'monk'] });
  assert.deepEqual(view().members.filter(({ kind }) => kind === 'player').map(({ roleId }) => roleId).sort(),
    ['chef', 'empath', 'imp', 'monk', 'spy']);
  fails(400, () => hostAct('deal', { roleIds: ['imp'] }));
  hostAct('lock', { locked: true });
  fails(403, () => joinRoom(room, { name: 'Fran' }));
  hostAct('phase', { phase: 'night' });
  hostAct('lock', { locked: false });
  const lateToken = joinRoom(room, { name: 'Fran' }).token;
  const late = authenticate(room, lateToken);
  assert.equal(view(late).you.kind, 'spectator');
  fails(409, () => act(late, 'sit'));
  fails(409, () => hostAct('removeMember', { playerId: a.id }));
  hostAct('removeMember', { playerId: late.id });
  fails(401, () => authenticate(room, lateToken));
});

test('the role bag rejects ordinary duplicates and unavailable characters before changing assignments', () => {
  const { room, hostAct, view } = table(['Alice', 'Bob', 'Cara']);
  hostAct('deal', { roleIds: ['chef', 'imp', 'spy'] });
  const dealt = room.members.map(member => member.roleId);
  assert.throws(() => hostAct('deal', { roleIds: ['chef', 'chef', 'imp'] }), /Chef can only be selected once/);
  assert.throws(() => hostAct('deal', { roleIds: ['chef', 'marionette', 'imp'] }), /Marionette needs individual setup/);
  assert.deepEqual(room.members.map(member => member.roleId), dealt);
  assert.deepEqual(view().script.roles.find(role => role.id === 'marionette').special[0],
    { type: 'selection', name: 'bag-disabled' });
});

test('role bag duplicate permissions apply to the named character or its enabled side', () => {
  const characters = normalizeScript(['chef', 'imp', 'lilmonsta', 'villageidiot', 'atheist',
    { id: 'table-rule', name: 'Table Rule', team: 'townsfolk', special: [{ type: 'selection', name: 'good-duplicate' }] }]);
  const { hostAct, room } = table(['Alice', 'Bob', 'Cara', 'Drew', 'Emil'], characters);
  const deal = roleIds => {
    hostAct('deal', { roleIds });
    assert.deepEqual(room.members.filter(member => member.kind === 'player').map(member => member.roleId).sort(),
      roleIds.toSorted());
  };
  deal(['villageidiot', 'villageidiot', 'chef', 'imp', 'table-rule']);
  deal(['table-rule', 'chef', 'chef', 'villageidiot', 'imp']);
  assert.throws(() => deal(['table-rule', 'chef', 'chef', 'imp', 'imp']), /Imp can only be selected once/);
  deal(['atheist', 'chef', 'chef', 'imp', 'imp']);
  assert.throws(() => deal(['atheist', 'chef', 'chef', 'imp', 'lilmonsta']), /Choose a player character/);
});

test('starting day or night requires five non-Traveller players and a role for every occupied seat', () => {
  for (const phase of ['day', 'night']) {
    const { room, hostAct, view } = table(['Alice', 'Bob', 'Cara', 'Dylan']);
    const start = () => hostAct('phase', { phase });
    const tooSmall = { name: 'RoomError', status: 409, message: 'Seat at least 5 players before starting.' };
    const unassigned = { name: 'RoomError', status: 409, message: 'Assign a role to every seated player before starting the game.' };
    const { token } = joinRoom(room, { name: 'Traveller', spectator: true });
    const traveller = authenticate(room, token);
    hostAct('deal', { roleIds: ['empath', 'monk', 'spy', 'imp'] });
    assert.throws(start, tooSmall);
    hostAct('seatTraveller', { playerId: traveller.id, roleId: 'thief', alignment: 'good' });
    assert.equal(view().seats.length, 5);
    assert.throws(start, tooSmall);
    const fifth = authenticate(room, joinRoom(room, { name: 'Emil' }).token);
    assert.throws(start, unassigned);
    assert.equal(view().phase, 'lobby');

    hostAct('removeMember', { playerId: traveller.id });
    hostAct('assign', { playerId: fifth.id, roleId: 'chef' });
    assert.equal(view().seats.length, 5);
    start();
    assert.equal(view().phase, phase);
    hostAct('assign', { playerId: fifth.id, roleId: null });
    const nextPhase = phase === 'day' ? 'night' : 'day';
    hostAct('phase', { phase: nextPhase });
    assert.equal(view().phase, nextPhase);
  }
});

test('a saved game with fewer than five players can continue through its day and night phases', () => {
  const { room, hostAct, view } = table(['Alice', 'Bob']);
  hostAct('deal', { roleIds: ['chef', 'imp'] });
  resumeSmallGame(room, 'day');
  hostAct('phase', { phase: 'night' });
  assert.equal(view().phase, 'night');
  hostAct('phase', { phase: 'day' });
  assert.equal(view().day, 2);
});

test('night prompts and acknowledgements are private to the addressed player and Storyteller', () => {
  const { room, players: [a, b], host, hostAct, act, view } = table(['Alice', 'Bob']);
  const spectator = authenticate(room, joinRoom(room, { name: 'Spectator', spectator: true }).token);
  const card = { playerId: a.id, text: 'A secret to remember' };
  const send = config => hostAct('nightPrompt', { ...config, expectedRevision: view().revision });
  fails(409, () => hostAct('nightPrompt', card));
  hostAct('deal', { roleIds: ['chef', 'imp'] });
  resumeSmallGame(room, 'night');
  delete room.nightPrompts; // A room saved before night prompts were introduced.
  assert.deepEqual(view().nightPrompts, []);
  fails(403, () => act(a, 'nightPrompt', card));
  fails(400, () => hostAct('nightPrompt', { ...card, playerId: spectator.id }));
  fails(400, () => send({ ...card, choiceCount: 3 }));
  send(card);
  send({ playerId: b.id, text: 'Choose two players', choiceCount: 2 });
  const [info, selection] = view().nightPrompts;
  assert.deepEqual(view(a).nightPrompts, [info]);
  assert.deepEqual(view(b).nightPrompts, [selection]);
  assert.ok(!('nightPrompts' in view(spectator)));
  assert.ok(!JSON.stringify(view(b)).includes(card.text));
  fails(404, () => act(b, 'answerNightPrompt', { promptId: info.id, playerIds: [] }));
  fails(404, () => act(host, 'answerNightPrompt', { promptId: selection.id, playerIds: [a.id, b.id] }));
  fails(400, () => act(b, 'answerNightPrompt', { promptId: selection.id, playerIds: [a.id, a.id] }));
  fails(400, () => act(b, 'answerNightPrompt', { promptId: selection.id, playerIds: [a.id, spectator.id] }));
  act(a, 'answerNightPrompt', { promptId: info.id, playerIds: [] });
  act(b, 'answerNightPrompt', { promptId: selection.id, playerIds: [a.id, b.id] });
  assert.deepEqual(view().nightPrompts.map(prompt => prompt.response), [[], [a.id, b.id]]);
  assert.deepEqual(view(a).nightPrompts.map(prompt => prompt.response), [[]]);
  fails(409, () => act(b, 'answerNightPrompt', { promptId: selection.id, playerIds: [a.id, b.id] }));
  fails(403, () => act(a, 'removeNightPrompt', { promptId: info.id }));
  hostAct('removeNightPrompt', { promptId: info.id });
  assert.deepEqual(view(a).nightPrompts, []);
  send(card);
  const [pending] = view(a).nightPrompts;
  fails(409, () => hostAct('phase', { phase: 'day', reviewedNightPromptIds: [] }));
  assert.equal(view().phase, 'night');
  assert.deepEqual(view(a).nightPrompts, [pending]);
  hostAct('phase', { phase: 'day', reviewedNightPromptIds: [pending.id] });
  assert.ok(!('nightPrompts' in view(b)));
  hostAct('phase', { phase: 'night' });
  assert.deepEqual(view().nightPrompts, []);
  fails(404, () => act(b, 'answerNightPrompt', { promptId: selection.id, playerIds: [a.id, b.id] }));
  send(card);
  hostAct('reset');
  assert.ok(!('nightPrompts' in view(a)));
  assert.deepEqual(room.nightPrompts, []);
});

test('clockwise voting applies the living threshold, ties, execution and one nomination per day', () => {
  const game = table(['Alice', 'Bob', 'Cara', 'Drew']);
  const { players: [a, b, c, d], hostAct, act, view } = game;
  hostAct('deal', { roleIds: ['chef', 'imp', 'spy', 'monk'] });
  resumeSmallGame(game.room, 'day');
  fails(409, () => hostAct('nominate', { playerId: b.id, nominatorId: a.id }));
  fails(403, () => act(a, 'openNominations'));
  hostAct('openNominations');
  fails(403, () => act(a, 'nominate', { playerId: b.id, nominatorId: a.id }));
  hostAct('nominate', { playerId: b.id, nominatorId: a.id });
  const { id, threshold, order, stage, voterId } = view().nomination;
  assert.equal(threshold, 2);
  assert.deepEqual(order, [c.id, d.id, a.id, b.id]);
  assert.equal(stage, 'defence');
  assert.equal(voterId, null);
  assert.equal(nextVoteDeadline(game.room), null);
  assert.equal(advanceTimedVote(game.room, Date.now() + 60_000), false);
  act(c, 'vote', { nominationId: id, yes: true });
  assert.equal(view(c).nomination.handRaised, true);
  assert.equal(view(a).nomination.handRaised, false);
  fails(403, () => act(c, 'beginVote', { nominationId: id, secondsPerSeat: 1 }));
  hostAct('beginVote', { nominationId: id, secondsPerSeat: 1 });
  assert.deepEqual(view().nomination.clock.raisedHands, [c.id]);
  fails(409, () => hostAct('alive', { playerId: b.id, alive: false }));
  castBallot(game, [[c, true], [d, false], [a, true], [b, false]]);
  assert.deepEqual(view().block, { playerId: b.id, votes: 2, tied: false });
  fails(409, () => hostAct('nominate', { playerId: d.id, nominatorId: a.id }));
  fails(409, () => hostAct('nominate', { playerId: b.id, nominatorId: b.id }));
  hostAct('nominate', { playerId: a.id, nominatorId: b.id });
  castBallot(game, [[b, true], [c, false], [d, true], [a, false]]);
  assert.deepEqual(view().block, { playerId: null, votes: 2, tied: true });
  fails(409, () => hostAct('resolveVote', { execute: true }));
  hostAct('nominate', { playerId: d.id, nominatorId: c.id });
  castBallot(game, [[a, true], [b, true], [c, true], [d, false]]);
  assert.deepEqual(view().block, { playerId: d.id, votes: 3, tied: false });
  assert.equal(view().ballotHistory.length, 3);
  hostAct('resolveVote', { execute: true });
  assert.deepEqual(view().lastExecution, { playerId: d.id, day: 1, died: true });
  assert.equal(view(d).you.alive, false);
  assert.equal(view(d).you.deadVote, true);
  fails(409, () => hostAct('nominate', { playerId: a.id, nominatorId: b.id }));
  hostAct('phase', { phase: 'night' });
  hostAct('phase', { phase: 'day' });
  assert.equal(view().block, null);
  assert.equal(view().day, 2);
  assert.equal(view().dayClosed, false);
  assert.equal(view().nominationsOpen, false);
});

test('dead votes are single use across ballots and a canceled vote refunds the token', () => {
  const game = table(['Alice', 'Bob', 'Cara']);
  const { players: [a, b, c], hostAct, act, view } = game;
  hostAct('deal', { roleIds: ['chef', 'imp', 'spy'] });
  resumeSmallGame(game.room, 'day');
  hostAct('openNominations');
  hostAct('alive', { playerId: c.id, alive: false });
  fails(403, () => hostAct('nominate', { playerId: b.id, nominatorId: c.id }));
  hostAct('nominate', { playerId: b.id, nominatorId: a.id });
  const first = view().nomination.id;
  hostAct('beginVote', { nominationId: first, secondsPerSeat: 1 });
  act(c, 'vote', { nominationId: first, yes: true });
  advanceTimedVote(game.room, nextVoteDeadline(game.room));
  assert.equal(view(c).you.deadVote, false);
  hostAct('cancelVote', { nominationId: first });
  assert.equal(view(c).you.deadVote, true);
  assert.equal(view().ballotHistory.length, 0);
  hostAct('nominate', { playerId: b.id, nominatorId: a.id });
  const next = view().nomination.id;
  fails(409, () => act(c, 'vote', { nominationId: first, yes: true }));
  castBallot(game, [[c, true], [a, false], [b, false]]);
  assert.equal(view(c).you.deadVote, false);
  assert.ok(!('usedDeadVote' in view().ballotHistory[0].ballots[0]));
  hostAct('nominate', { playerId: a.id, nominatorId: b.id });
  hostAct('beginVote', { nominationId: view().nomination.id, secondsPerSeat: 1 });
  fails(403, () => act(c, 'vote', { nominationId: view().nomination.id, yes: true }));
  castBallot(game, [[b, false], [c, false], [a, false]]);
  assert.equal(view().block.playerId, b.id);
  hostAct('resolveVote', { execute: true, dies: false });
  assert.equal(view(b).you.alive, true);
  assert.equal(view().lastExecution.died, false);
  assert.equal(view(a).chat.at(-1).text, 'Bob was executed and survived.');
  assert.notEqual(first, next);
});

function atheistTable({ onScript = true, inPlay = false } = {}) {
  const roles = ['chef', 'empath', 'monk', 'slayer', 'imp'];
  const characters = normalizeScript(onScript ? [...roles, 'atheist'] : roles);
  const game = table(['Alice', 'Bob', 'Cara', 'Drew', 'Emil'], characters);
  const assignments = inPlay ? [...roles.slice(0, -1), 'atheist'] : roles;
  game.players.forEach(({ id: playerId }, index) => game.hostAct('assign', { playerId, roleId: assignments[index] }));
  game.hostAct('phase', { phase: 'day' });
  return game;
}

test('a Storyteller execution uses the same timed ballot whether Atheist is in play or a bluff', () => {
  for (const inPlay of [true, false]) {
    const game = atheistTable({ inPlay });
    const { room, host, players: [alice, bob, cara, drew, emil], act, hostAct, view } = game;
    const spectator = authenticate(room, joinRoom(room, { name: 'Guest', spectator: true }).token);
    const nominate = { playerId: 'storyteller', nominatorId: alice.id };
    hostAct('alive', { playerId: bob.id, alive: false });
    hostAct('openNominations');
    fails(403, () => act(alice, 'nominate', nominate));
    fails(403, () => hostAct('nominate', { ...nominate, nominatorId: bob.id }));
    hostAct('nominate', nominate);
    for (const observer of [host, alice, spectator]) {
      const state = view(observer);
      assert.equal(state.nomination.nomineeId, 'storyteller');
      assert.equal(state.nomination.nomineeName, 'Storyteller');
      assert.equal(state.nomination.stage, 'defence');
      assert.equal(state.nomination.threshold, 2);
      assert.deepEqual(state.nomination.order, [alice.id, bob.id, cara.id, drew.id, emil.id]);
      assert.equal(state.seats.includes('storyteller'), false);
    }
    hostAct('nominationAudio', { mode: 'baker' });
    assert.equal(view(cara).voice.bakerNominee, host.id);
    hostAct('nominationAudio', { mode: 'zookeeper' });
    assert.equal(view(host).voice.canSpeak, true);
    assert.equal(view(alice).voice.canSpeak, true);
    assert.equal(view(cara).voice.canSpeak, false);
    castBallot(game, [[alice, false], [bob, true], [cara, false], [drew, true], [emil, false]]);
    const expectedBlock = { playerId: 'storyteller', votes: 2, tied: false };
    assert.deepEqual(view(spectator).block, expectedBlock);
    assert.equal(view(bob).you.deadVote, false);
    assert.equal(view(spectator).latestBallot.nomineeId, 'storyteller');
    assert.equal(view(spectator).latestBallot.nomineeName, 'Storyteller');
    assert.equal(view(spectator).latestBallot.votes, 2);
    assert.equal(view().ballotHistory[0].ballots.length, 5);

    const winner = inPlay ? 'good' : 'evil';
    const fields = { execute: true, winner, expectedDay: room.day, expectedBlock };
    fails(403, () => act(alice, 'resolveVote', fields));
    fails(409, () => hostAct('resolveVote', { ...fields, expectedBlock: null }));
    fails(409, () => hostAct('resolveVote', { ...fields, expectedDay: room.day + 1 }));
    fails(400, () => hostAct('resolveVote', { ...fields, winner: undefined }));
    fails(400, () => hostAct('resolveVote', { ...fields, startNight: true }));
    fails(400, () => hostAct('resolveVote', { ...fields, registerAsDead: true }));
    assert.equal(view().phase, 'day');
    assert.equal(view().lastExecution, null);
    const lives = () => view().members.filter(member => member.kind === 'player')
      .map(({ id, alive, deadVote }) => ({ id, alive, deadVote }));
    const before = lives();
    hostAct('resolveVote', fields);
    assert.deepEqual(lives(), before);
    for (const observer of [host, alice, spectator]) {
      const state = view(observer);
      assert.equal(state.phase, 'ended');
      assert.equal(state.winner, winner);
      assert.equal(state.rolesRevealed, false);
      assert.equal(state.dayClosed, true);
      assert.equal(state.nominationsOpen, false);
      assert.deepEqual(state.lastExecution, {
        playerId: 'storyteller', playerName: 'Storyteller', day: room.day, died: false,
      });
      assert.deepEqual(state.chat.slice(-2).map(({ kind, text }) => [kind, text]), [
        ['execution', 'The Storyteller was executed.'],
        ['game-result', inPlay ? 'Good wins.' : 'Evil wins.'],
      ]);
    }
    fails(409, () => hostAct('resolveVote', fields));
  }
});

test('a Storyteller nomination requires Atheist on the script and a qualifying result', () => {
  const withoutAtheist = atheistTable({ onScript: false });
  withoutAtheist.hostAct('openNominations');
  fails(400, () => withoutAtheist.hostAct('nominate', {
    playerId: 'storyteller', nominatorId: withoutAtheist.players[0].id,
  }));
  assert.equal(withoutAtheist.view().nomination, null);

  const game = atheistTable();
  const { room, players: [alice, bob, cara, drew, emil], hostAct, view } = game;
  hostAct('openNominations');
  hostAct('nominate', { playerId: 'storyteller', nominatorId: cara.id });
  assert.equal(view().nomination.threshold, 3);
  castBallot(game, [[cara, true], [drew, true], [emil, false], [alice, false], [bob, false]]);
  assert.equal(view().block, null);
  fails(409, () => hostAct('resolveVote', { execute: true, winner: 'good', expectedDay: room.day, expectedBlock: null }));
  assert.equal(view().lastExecution, null);
  hostAct('nominate', { playerId: bob.id, nominatorId: alice.id });
  castBallot(game, [[cara, true], [drew, true], [emil, false], [alice, true], [bob, false]]);
  const fields = { execute: true, expectedDay: room.day, expectedBlock: view().block };
  fails(400, () => hostAct('resolveVote', { ...fields, winner: 'good' }));
  hostAct('resolveVote', fields);
  assert.equal(view().phase, 'day');
  assert.equal(view().winner, null);
  assert.deepEqual(view().lastExecution, { playerId: bob.id, day: room.day, died: true });
});

function zombuulTable() {
  const roleIds = ['sailor', 'zombuul', 'innkeeper', 'minstrel', 'fool'];
  const game = table(['Alice', 'Bob', 'Cara', 'Drew', 'Emil'], normalizeScript(roleIds));
  game.players.forEach(({ id: playerId }, index) => game.hostAct('assign', { playerId, roleId: roleIds[index] }));
  game.hostAct('phase', { phase: 'day' });
  return game;
}

test('the Zombuul can register as dead during execution and keeps their spent ghost vote after a second execution', () => {
  const game = zombuulTable();
  const { room, players: [sailor, zombuul, innkeeper, minstrel, fool], act, hostAct, view } = game;
  const spectator = authenticate(room, joinRoom(room, { name: 'Guest', spectator: true }).token);
  const zombuulIn = (state) => state.members.find(({ id }) => id === zombuul.id);
  const resolve = { execute: true, registerAsDead: true };
  assert.equal(zombuulIn(view()).canRegisterAsDead, true);
  assert.equal('canRegisterAsDead' in zombuulIn(view(sailor)), false);
  fails(409, () => hostAct('executePlayer', { playerId: fool.id, registerAsDead: true }));
  fails(409, () => hostAct('alive', { playerId: zombuul.id, alive: true, registerAsDead: true }));
  hostAct('openNominations');
  hostAct('nominate', { playerId: zombuul.id, nominatorId: sailor.id });
  assert.equal(view().nomination.threshold, 3);
  castBallot(game, [[innkeeper, true], [minstrel, true], [fool, false], [sailor, true], [zombuul, false]]);
  fails(403, () => act(sailor, 'resolveVote', resolve));
  fails(400, () => hostAct('resolveVote', { ...resolve, registerAsDead: 'true' }));
  fails(409, () => hostAct('resolveVote', { ...resolve, dies: false }));
  hostAct('resolveVote', resolve);

  assert.equal(zombuulIn(view()).registersAsDead, true);
  assert.equal('canRegisterAsDead' in zombuulIn(view()), false);
  assert.equal(view().dayDeath, true);
  for (const observer of [sailor, zombuul, spectator]) {
    const state = view(observer);
    const player = zombuulIn(state);
    assert.equal(player.alive, false);
    assert.equal(player.deadVote, true);
    assert.equal('registersAsDead' in player, false);
    assert.equal('registersAsDead' in state.you, false);
    assert.equal('dayDeath' in state, false);
    assert.deepEqual(state.lastExecution, { playerId: zombuul.id, day: 1, died: true });
    assert.equal(state.chat.at(-1).text, 'Bob was executed and died.');
  }

  hostAct('phase', { phase: 'night' });
  assert.equal(view().dayDeath, true);
  let nightStep = view().nightOrder.find(({ playerId }) => playerId === zombuul.id);
  assert.equal(nightStep.alive, true);
  hostAct('nightDone', { playerId: zombuul.id, done: true, skipped: true });
  assert.equal(view().nightOrder.find(({ playerId }) => playerId === zombuul.id).skipped, true);
  hostAct('phase', { phase: 'day' });
  assert.notEqual(view().dayDeath, true);
  hostAct('openNominations');
  fails(403, () => hostAct('nominate', { playerId: fool.id, nominatorId: zombuul.id }));
  hostAct('nominate', { playerId: fool.id, nominatorId: sailor.id });
  assert.equal(view().nomination.threshold, 2);
  castBallot(game, [[sailor, false], [zombuul, true], [innkeeper, false], [minstrel, false], [fool, false]]);
  assert.equal(view(zombuul).you.deadVote, false);
  assert.equal(view().block, null);

  hostAct('phase', { phase: 'night' });
  assert.notEqual(view().dayDeath, true);
  nightStep = view().nightOrder.find(({ playerId }) => playerId === zombuul.id);
  assert.equal(nightStep.alive, true);
  assert.equal(nightStep.skipped, false);
  const prompt = { playerId: zombuul.id, text: 'Choose a player', choiceCount: 1 };
  hostAct('nightPrompt', { ...prompt, expectedRevision: view().revision });
  const [wake] = view(zombuul).nightPrompts;
  assert.equal(wake.text, prompt.text);
  assert.deepEqual(view(sailor).nightPrompts, []);
  act(zombuul, 'answerNightPrompt', { promptId: wake.id, playerIds: [fool.id] });
  hostAct('phase', { phase: 'day' });

  hostAct('executePlayer', { playerId: zombuul.id });
  assert.equal('registersAsDead' in zombuulIn(view()), false);
  assert.equal(view().nightOrder.find(({ playerId }) => playerId === zombuul.id).alive, false);
  assert.equal(view(zombuul).you.deadVote, false);
  assert.equal(view(spectator).lastExecution.died, false);
  assert.equal(view(spectator).chat.at(-1).text, 'Bob was executed. They were already dead.');
});

test('the Zombuul’s apparent overnight death stays private until dawn and the actual death stays private after a reload', () => {
  const { room, token, players: [sailor, zombuul], hostAct, view } = zombuulTable();
  const guestToken = joinRoom(room, { name: 'Guest', spectator: true }).token;
  const guest = authenticate(room, guestToken);
  const zombuulIn = (state) => state.members.find(({ id }) => id === zombuul.id);
  hostAct('phase', { phase: 'night' });
  const previous = structuredClone(room);
  const guestBefore = view(guest);
  const playerBefore = view(sailor);
  const registration = { playerId: zombuul.id, alive: false, registerAsDead: true };
  hostAct('alive', registration);
  updateViewRevisions(previous, room);
  fails(409, () => hostAct('alive', registration));
  assert.equal(zombuulIn(view()).registersAsDead, true);
  assert.equal(view(zombuul).you.alive, true);
  assert.deepEqual(view(guest), guestBefore);
  assert.deepEqual(view(sailor), playerBefore);
  hostAct('phase', { phase: 'day' });
  assert.equal(zombuulIn(view(guest)).alive, false);
  assert.equal(zombuulIn(view(guest)).deadVote, true);
  assert.equal(view(guest).chat.at(-1).text, 'Bob died overnight.');

  hostAct('phase', { phase: 'night' });
  const saved = JSON.parse(JSON.stringify(room));
  const savedHost = authenticate(saved, token);
  const savedGuest = authenticate(saved, guestToken);
  const savedZombuul = saved.members.find(({ id }) => id === zombuul.id);
  const restoredView = (observer) => projectRoom(saved, observer);
  assert.equal(zombuulIn(restoredView(savedHost)).registersAsDead, true);
  const beforeActualDeath = structuredClone(saved);
  const publicBeforeActualDeath = restoredView(savedGuest);
  const privateBeforeActualDeath = restoredView(savedZombuul);
  applyAction(saved, savedHost, { type: 'alive', playerId: zombuul.id, alive: false });
  updateViewRevisions(beforeActualDeath, saved);
  assert.equal('registersAsDead' in zombuulIn(restoredView(savedHost)), false);
  assert.deepEqual(restoredView(savedGuest), publicBeforeActualDeath);
  assert.deepEqual(restoredView(savedZombuul), privateBeforeActualDeath);
  applyAction(saved, savedHost, { type: 'phase', phase: 'day' });
  assert.equal(zombuulIn(restoredView(savedGuest)).deadVote, true);
  assert.equal(restoredView(savedGuest).chat.at(-1).text, 'Nobody died overnight.');
  assert.equal(restoredView(savedGuest).chat.filter(({ text }) => text === 'Bob died overnight.').length, 1);
});

test('apparent death follows the seat through handoff and clears on restoration or reset', () => {
  const { room, players: [observer, zombuul], act, hostAct, view } = zombuulTable();
  const replacement = authenticate(room, joinRoom(room, { name: 'Substitute', spectator: true }).token);
  const seat = (id, viewer) => view(viewer).members.find(member => member.id === id);
  const register = (playerId) => hostAct('alive', { playerId, alive: false, registerAsDead: true });
  register(zombuul.id);
  assert.equal(view().dayDeath, true);
  act(zombuul, 'vacateSeat', {
    gameId: room.gameId, expectedOccupancyId: view(zombuul).you.occupancyId ?? zombuul.id,
  });
  const seatId = view().seats[1];
  assert.equal(seat(seatId).vacant, true);
  assert.equal(seat(seatId).registersAsDead, true);
  assert.equal('registersAsDead' in seat(seatId, observer), false);
  act(replacement, 'sit', { seatId });
  assert.equal(seat(replacement.id).registersAsDead, true);
  assert.equal(view(replacement).you.alive, false);
  assert.equal(view(replacement).you.deadVote, true);
  assert.equal(view(zombuul).you.kind, 'spectator');
  assert.equal(zombuul.registersAsDead, undefined);

  hostAct('alive', { playerId: replacement.id, alive: true });
  assert.equal(seat(replacement.id).registersAsDead, undefined);
  assert.equal(seat(replacement.id).canRegisterAsDead, true);
  assert.equal(view(replacement).you.alive, true);
  assert.equal(view(replacement).you.deadVote, false);
  assert.equal(view().dayDeath, false);
  hostAct('alive', { playerId: observer.id, alive: false });
  hostAct('alive', { playerId: observer.id, alive: true });
  assert.equal(view().dayDeath, true);
  register(replacement.id);
  assert.equal(seat(replacement.id).registersAsDead, true);
  hostAct('reset');
  assert.equal(seat(replacement.id).registersAsDead, undefined);
  assert.equal(view(replacement).you.alive, true);
  assert.equal(view(replacement).you.deadVote, false);
  assert.notEqual(view().dayDeath, true);
});

test('a Storyteller may rule an execution during defence', () => {
  const game = table(['Alice', 'Bob', 'Cara']);
  const { players: [a, b, c], hostAct, act, view } = game;
  hostAct('deal', { roleIds: ['chef', 'imp', 'spy'] });
  resumeSmallGame(game.room, 'day');
  hostAct('openNominations');
  hostAct('nominate', { playerId: b.id, nominatorId: a.id });
  castBallot(game, [[c, true], [a, true], [b, false]]);
  hostAct('nominate', { playerId: a.id, nominatorId: b.id });
  fails(403, () => act(a, 'executePlayer', { playerId: b.id }));
  hostAct('executePlayer', { playerId: b.id });
  assert.equal(view().dayClosed, true);
  assert.equal(view().nomination, null);
  assert.equal(view().block, null);
  assert.deepEqual(view().lastExecution, { playerId: b.id, day: 1, died: true });
  assert.equal(view(b).you.deadVote, true);
});

test('chat is scoped to its audience, and timers are shared', () => {
  const { players: [a, b], act, hostAct, view } = table(['Alice', 'Bob', 'Cara', 'Drew', 'Emil']);
  hostAct('deal', { roleIds: ['chef', 'imp', 'spy', 'empath', 'monk'] });
  act(a, 'chat', { text: 'Hello everyone' });
  act(a, 'chat', { text: 'Hello Bob', to: b.id });
  assert.deepEqual(view().chat.map(({ text }) => text), ['Hello everyone', 'Hello Bob']);
  assert.deepEqual(view(b).chat.map(({ text }) => text), ['Hello everyone', 'Hello Bob']);
  assert.deepEqual(view(a).chat.map(({ toName }) => toName), [null, 'Bob']);
  fails(403, () => act(a, 'timer', { seconds: 30 }));
  fails(400, () => hostAct('timer', { seconds: 3601 }));
  hostAct('timer', { seconds: 30 });
  const end = Date.parse(view(a).timerEndsAt);
  assert.ok(end > Date.now());
  assert.equal(view(a).timerEndsAt, view().timerEndsAt);
  hostAct('phase', { phase: 'night' });
  assert.equal(view(b).timerEndsAt, null);
});

test('night whispers require the Storyteller as sender or recipient', () => {
  const { room, host, players: [a, b], act, hostAct, view } = table(['Alice', 'Bob', 'Cara', 'Drew', 'Emil']);
  const spectator = authenticate(room, joinRoom(room, { name: 'Spectator', spectator: true }).token);
  hostAct('deal', { roleIds: ['chef', 'imp', 'spy', 'empath', 'monk'] });
  hostAct('phase', { phase: 'night' });

  assert.throws(() => act(a, 'chat', { text: 'Player whisper', to: b.id }), {
    status: 403, message: 'At night, you can only whisper to the Storyteller.',
  });
  fails(403, () => act(a, 'chat', { text: 'Whisper to spectator', to: spectator.id }));
  fails(403, () => act(spectator, 'chat', { text: 'Whisper from spectator', to: b.id }));
  assert.equal(room.chat.length, 0);

  act(a, 'chat', { text: 'Question for the Storyteller', to: host.id });
  hostAct('chat', { text: 'Answer for Alice', to: a.id });
  const conversation = ['Question for the Storyteller', 'Answer for Alice'];
  assert.deepEqual(view().chat.map(({ text }) => text), conversation);
  assert.deepEqual(view(a).chat.map(({ text }) => text), conversation);
  assert.deepEqual(view(b).chat, []);
  assert.deepEqual(view(spectator).chat, []);
  assert.ok(room.chat.every(message => !Object.hasOwn(message, 'noticeIds')));

  hostAct('phase', { phase: 'day' });
  act(a, 'chat', { text: 'Whisper after dawn', to: b.id });
  assert.equal(view(b).chat.at(-1).text, 'Whisper after dawn');
});

test('capacity and chat retention are bounded', () => {
  const { room, hostAct, view } = table();
  for (let i = 1; i <= 40; i++) joinRoom(room, { name: `Guest ${i}` });
  assert.equal(view().seats.length, 20);
  assert.equal(view().members.filter(({ kind }) => kind === 'spectator').length, 20);
  fails(409, () => joinRoom(room, { name: 'Guest 41' }));
  for (let i = 1; i <= 155; i++) hostAct('chat', { text: `Message ${i}` });
  assert.equal(view().chat.length, 150);
  assert.equal(view().chat[0].text, 'Message 6');
});
