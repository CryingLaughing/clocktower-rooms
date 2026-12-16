import assert from 'node:assert/strict';
import test from 'node:test';
import { applyAction, authenticate, createRoom, joinRoom, projectRoom } from '../lib/rooms.mjs';
import { normalizeScript } from '../lib/scripts.mjs';

const messenger = {
  id: 'messenger', name: 'Messenger', team: 'townsfolk', ability: 'Exchange a private signal.',
  firstNight: 40, special: [{ type: 'signal', name: 'player', time: 'firstNight', value: 'The letter is delivered' }],
};
const roleIds = ['messenger', 'chef', 'empath', 'monk', 'lunatic', 'baron', 'zombuul'];

function setup({ grandTor = false } = {}) {
  const script = normalizeScript([
    { id: '_meta', name: 'The Grand Tor' },
    messenger, ...roleIds.slice(1), 'imp', 'tor', 'ogre',
  ]);
  if (grandTor) script.presetId = 'the-grand-tor';
  const { room, token } = createRoom({ hostName: 'Storyteller', script });
  const host = authenticate(room, token);
  const players = roleIds.map((_, index) =>
    authenticate(room, joinRoom(room, { name: 'Player ' + (index + 1) }).token));
  const act = (type, fields, actor = host) => applyAction(room, actor, { type, ...fields });
  const state = (viewer = host) => projectRoom(room, viewer);
  const assign = (player, roleId, fields) => act('assign', { playerId: player.id, roleId, ...fields });
  return { room, players, act, state, assign };
}

test('The Grand Tor hides dealt identities before play and serves neutral prompts', () => {
  const { players, act, state, assign } = setup({ grandTor: true });
  const [recipient, other] = players;
  assert.deepEqual(state().activeNpcs.map(({ id }) => id), ['tor']);
  assert.equal(state().canToggleTor, false);
  assert.throws(() => act('setNpc', { roleId: 'tor', enabled: false }), /requires Tor/);

  for (const [index, roleId] of roleIds.entries()) {
    assign(players[index], roleId, roleId === 'lunatic' ? { shownRoleId: 'imp' } : {});
  }
  for (const player of players) {
    const { you, members } = state(player);
    assert.equal(you.roleId, null);
    assert.equal(you.alignment, null);
    assert.ok(members.every(member => member.roleId === undefined && member.shownRoleId === undefined));
  }
  assert.equal(state().members.find(({ id }) => id === recipient.id).roleId, 'messenger');

  act('phase', { phase: 'night' });
  assert.equal(state().nightBriefing.tor, true);
  assert.equal(state().nightBriefing.standard, false);
  assert.ok(!state().nightMilestones.some(({ id }) => ['minioninfo', 'demoninfo'].includes(id)));
  assert.equal(state(recipient).nightSignalReplies, undefined);
  assert.throws(() => act('configuredNightReply', { label: 'The letter is delivered', expectedRevision: state(recipient).revision },
    recipient), /available/);
  for (const kind of ['minion', 'demon', 'legion', 'bluffs']) {
    assert.throws(() => act('nightCard', { playerId: recipient.id, kind, expectedRevision: state().revision }), /Tor hides/);
  }
  act('nightPrompt', { playerId: recipient.id, text: 'Choose a player.', choiceCount: 1, expectedRevision: state().revision });
  assert.equal(state(recipient).nightPrompts[0].text, 'Choose a player.');
  assert.deepEqual(state(other).nightPrompts, []);
});

test('Tor reveals the true identity to the dying player and preserves it across reconnects', () => {
  const { room, players, act, state, assign } = setup({ grandTor: true });
  for (const [index, roleId] of roleIds.entries()) {
    assign(players[index], roleId, roleId === 'lunatic' ? { shownRoleId: 'imp' } : {});
  }
  const [, other, , , lunatic, , zombuul] = players;
  act('phase', { phase: 'night' });
  act('alive', { playerId: lunatic.id, alive: false });
  assert.equal(state(lunatic).you.roleId, 'lunatic');
  assert.equal(state(lunatic).you.alignment, 'good');
  assert.equal(state(lunatic).you.torIdentityRevealed, true);
  assert.equal(state(other).members.find(({ id }) => id === lunatic.id).alive, true);
  assert.equal(state(other).members.find(({ id }) => id === lunatic.id).roleId, undefined);
  const restored = JSON.parse(JSON.stringify(room));
  assert.equal(projectRoom(restored, restored.members.find(({ id }) => id === lunatic.id)).you.roleId, 'lunatic');

  act('phase', { phase: 'day' });
  act('executePlayer', { playerId: zombuul.id, registerAsDead: true });
  assert.equal(state(zombuul).you.roleId, null);
  assert.equal(state(zombuul).you.alive, false);
  act('alive', { playerId: zombuul.id, alive: false });
  assert.equal(state(zombuul).you.roleId, 'zombuul');
  assert.equal(state(zombuul).you.alignment, 'evil');
  assert.equal(state(other).members.find(({ id }) => id === zombuul.id).roleId, undefined);
  act('reset');
  assert.equal(state(zombuul).you.roleId, null);
});

test('Tor on a custom script is opt-in and is locked once characters are dealt', () => {
  const { players, act, state, assign } = setup();
  const [first] = players;
  assert.equal(state().activeNpcs.length, 0);
  assert.equal(state().canToggleTor, true);
  act('setNpc', { roleId: 'tor', enabled: true });
  act('setNpc', { roleId: 'tor', enabled: false });
  assign(first, 'chef');
  assert.equal(state(first).you.roleId, 'chef');
  assert.throws(() => act('setNpc', { roleId: 'tor', enabled: true }), /before dealing/);

  act('reset');
  act('setNpc', { roleId: 'tor', enabled: true });
  assign(first, 'chef');
  assert.equal(state(first).you.roleId, null);
  assert.throws(() => act('setNpc', { roleId: 'tor', enabled: false }), /before dealing/);
});

test('Ogre alignment stays unknown through a private change and can be revealed explicitly', () => {
  const { players, act, state, assign } = setup();
  const bag = ['ogre', 'chef', 'empath', 'monk', 'imp', 'baron', 'zombuul'];
  act('beginRoleDraft', { roleIds: bag });
  act('sendRoleDraft', { version: state().roleDraft.version });
  const ogre = players.find(player => state(player).you.roleId === 'ogre');
  const chef = players.find(player => state(player).you.roleId === 'chef');
  assert.equal(state(ogre).you.alignment, null);
  assert.equal(state(chef).you.alignment, 'good');
  assert.equal(state().members.find(({ id }) => id === ogre.id).alignment, 'good');
  act('phase', { phase: 'night' });
  assign(ogre, 'ogre', { alignment: 'evil' });
  assert.equal(state().members.find(({ id }) => id === ogre.id).alignment, 'evil');
  assert.equal(state(ogre).you.alignment, null);
  assign(ogre, 'ogre', { alignment: 'evil', shownAlignment: 'evil' });
  assert.equal(state(ogre).you.alignment, 'evil');
});
