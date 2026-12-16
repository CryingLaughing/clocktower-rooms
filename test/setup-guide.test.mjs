import assert from 'node:assert/strict';
import test from 'node:test';
import { getScripts, normalizeScript } from '../lib/scripts.mjs';
import { expectedSetupCounts, plannedBagTeams, setupWarnings } from '../public/setup-guide.mjs';

const presets = getScripts();
const [troubleBrewing, badMoonRising, sectsAndViolets] = presets;

function lobby(script, roleIds) {
  const members = roleIds.map((roleId, i) => ({ id: `player-${i + 1}`, roleId, shownRoleId: roleId }));
  return { script: structuredClone(script), phase: 'lobby', you: { kind: 'host' }, members,
    seats: members.map(member => member.id), reminders: [] };
}

test('planned token types reflect seat count and selected Demon setup', () => {
  const room = lobby(troubleBrewing, []);
  room.seatSlots = Array.from({ length: 6 }, () => ({ playerId: null }));
  assert.deepEqual(plannedBagTeams(room),
    ['townsfolk', 'townsfolk', 'townsfolk', 'outsider', 'minion', 'demon']);
  room.script = normalizeScript([{ id: '_meta', name: 'Mixed Demon setup' }, 'imp', 'lilmonsta']);
  room.setupDemon = 'lilmonsta';
  assert.deepEqual(plannedBagTeams(room),
    ['townsfolk', 'townsfolk', 'townsfolk', 'outsider', 'minion', 'minion']);
  room.seatSlots = room.seatSlots.slice(0, 4);
  assert.deepEqual(plannedBagTeams(room), []);
});

test('warns the Storyteller about suspicious base-edition assignments before starting', () => {
  const room = lobby(troubleBrewing, Array(8).fill('chef'));
  const warnings = setupWarnings(room, presets).join('\n');
  assert.match(warnings, /Chef is assigned to 8 players/);
  assert.match(warnings, /No Demon is assigned/);
  assert.match(warnings, /expect 5 Townsfolk, 1 Outsider, 1 Minion, 1 Demon/);

  for (const [key, value] of [['phase', 'night'], ['you', { kind: 'player' }]]) {
    assert.deepEqual(setupWarnings({ ...room, [key]: value }, presets), []);
  }
  const practice = lobby(troubleBrewing, ['chef', 'chef']);
  assert.deepEqual(setupWarnings(practice, presets), []);
  room.script.roles.find(role => role.id === 'chef').ability = 'Use a custom setup.';
  assert.deepEqual(setupWarnings(room, presets), []);
});

test('counts the Baron and the Drunk’s actual or reminder-assigned character', () => {
  const roles = ['washerwoman', 'empath', 'monk', 'butler', 'recluse', 'drunk', 'baron', 'imp'];
  const room = lobby(troubleBrewing, roles);
  room.members[5].shownRoleId = 'librarian';
  assert.deepEqual(setupWarnings(room, presets), []);

  room.members[5].roleId = 'librarian';
  assert.match(setupWarnings(room, presets).join('\n'), /8 players with Baron/);
  room.reminders.push({ playerId: room.members[5].id, sourceRoleId: 'drunk', text: 'Is The Drunk' });
  assert.deepEqual(setupWarnings(room, presets), []);
});

test('No Greater Joy limits the Baron to the two Outsiders on that script', () => {
  const noGreaterJoy = presets.find(({ name }) => name === 'No Greater Joy');
  assert.deepEqual(expectedSetupCounts(5, ['baron'], false, noGreaterJoy), [[1, 2, 1, 1]]);
  assert.deepEqual(expectedSetupCounts(6, ['baron'], false, noGreaterJoy), [[2, 2, 1, 1]]);
  assert.deepEqual(expectedSetupCounts(6, [], false, noGreaterJoy), [[3, 1, 1, 1]]);
  assert.deepEqual(expectedSetupCounts(6, ['baron'], false, troubleBrewing), [[1, 3, 1, 1]]);
  assert.deepEqual(expectedSetupCounts(6, ['baron'], false, { ...noGreaterJoy, name: 'Other Teensyville' }), [[1, 3, 1, 1]]);
  const imported = normalizeScript([
    { id: '_meta', name: noGreaterJoy.name, author: noGreaterJoy.author, type: 'teensy' },
    ...noGreaterJoy.roles.map(({ id }) => id),
  ]);
  assert.deepEqual(expectedSetupCounts(6, ['baron'], false, imported), [[2, 2, 1, 1]]);
  const room = lobby(noGreaterJoy, ['investigator', 'chambermaid', 'drunk', 'klutz', 'baron', 'imp']);
  assert.deepEqual(setupWarnings(room, presets), []);
  room.members[3].roleId = 'sage';
  assert.match(setupWarnings(room, presets).join('\n'), /expect 2 Townsfolk, 2 Outsiders, 1 Minion, 1 Demon/);
});

test('offers both Outsider counts when dealing a Balloonist in Teensyville', () => {
  assert.deepEqual(expectedSetupCounts(5, ['balloonist']), [[3, 0, 1, 1], [2, 1, 1, 1]]);
  assert.deepEqual(expectedSetupCounts(6, ['balloonist']), [[3, 1, 1, 1], [2, 2, 1, 1]]);
});

test('allows both Godfather counts and applies Fang Gu and Vigormortis changes', () => {
  const bmrCore = ['grandmother', 'sailor', 'chambermaid', 'godfather', 'pukka'];
  assert.deepEqual(setupWarnings(lobby(badMoonRising, [...bmrCore, 'goon', 'tinker', 'exorcist']), presets), []);
  assert.deepEqual(setupWarnings(lobby(badMoonRising, [...bmrCore, 'exorcist', 'innkeeper', 'gambler']), presets), []);
  assert.match(setupWarnings(lobby(badMoonRising, [...bmrCore, 'goon', 'exorcist', 'innkeeper']), presets).join('\n'),
    /expect 6 Townsfolk, 0 Outsiders, 1 Minion, 1 Demon or 4 Townsfolk, 2 Outsiders, 1 Minion, 1 Demon/);

  const snvCore = ['clockmaker', 'dreamer', 'snakecharmer', 'witch'];
  assert.deepEqual(setupWarnings(lobby(sectsAndViolets, [...snvCore, 'mathematician', 'mutant', 'barber', 'fanggu']), presets), []);
  assert.deepEqual(setupWarnings(lobby(sectsAndViolets, [...snvCore, 'mathematician', 'flowergirl', 'towncrier', 'vigormortis']), presets), []);
  assert.deepEqual(setupWarnings(lobby(sectsAndViolets, [...snvCore, 'mathematician', 'flowergirl', 'vigormortis']), presets), []);
});

test('exchanges the starting Demon for a Townsfolk when the Summoner is in the bag', () => {
  assert.deepEqual(expectedSetupCounts(7, []), [[5, 0, 1, 1]]);
  assert.deepEqual(expectedSetupCounts(7, ['summoner']), [[6, 0, 1, 0]]);
  assert.deepEqual(expectedSetupCounts(10, ['summoner', 'godfather']), [[7, 1, 2, 0]]);
  assert.deepEqual(expectedSetupCounts(11, ['summoner', 'godfather']), [[9, 0, 2, 0], [7, 2, 2, 0]]);
  assert.deepEqual(expectedSetupCounts(7, ['summoner'], true), [[5, 0, 2, 0]]);
});
