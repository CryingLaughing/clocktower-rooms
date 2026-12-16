import assert from 'node:assert/strict';
import test from 'node:test';
import { applyAction, authenticate, createRoom, joinRoom, projectRoom, updateViewRevisions, RoomError } from '../lib/rooms.mjs';
import { getScripts, normalizeScript } from '../lib/scripts.mjs';
import { forgetRoomNotes, openSeatNotes, roomsWithSeatNotes } from '../public/seat-notes.mjs';
import { makeNightCard, nightCardTitle } from '../public/night-card-data.mjs';

const standardNightRoles = ['spy', 'imp', 'chef', 'empath', 'slayer', 'librarian', 'washerwoman'];

function nightGame(script = getScripts().find(item => item.name === 'Trouble Brewing'), roles = standardNightRoles, options) {
  const { room, token } = createRoom({ hostName: 'Storyteller', script });
  const host = authenticate(room, token);
  const names = ['Mara', 'Ian', 'Kim', 'Alex', 'Riley', 'Bo', 'Casey'];
  const players = Array.from({ length: roles.length }, (_, index) =>
    authenticate(room, joinRoom(room, { name: names[index] ?? 'Player ' + (index + 1) }).token));
  const spectator = authenticate(room, joinRoom(room, { name: 'Guest', spectator: true }).token);
  const view = (actor = host) => projectRoom(room, actor);
  const act = (type, fields = {}, actor = host) => {
    const previous = structuredClone(room);
    applyAction(room, actor, { type, ...fields }, options);
    updateViewRevisions(previous, room);
  };
  roles.forEach((role, index) => {
    const assignment = typeof role === 'string' ? { roleId: role } : role;
    act('assign', { playerId: players[index].id, ...assignment });
  });
  act('phase', { phase: 'night' });
  const send = (player, config) => act('nightCard', { playerId: player.id, expectedRevision: view().revision, ...config });
  const sendPrompt = config => act('nightPrompt', { expectedRevision: view().revision, ...config });
  const contextFor = player => ({ expectedGameId: view().gameId, expectedDay: view().day,
    expectedOccupancyId: player.occupancyId ?? player.id });
  return { room, host, players, spectator, view, act, send, sendPrompt, contextFor };
}

function fails(status, run) {
  assert.throws(run, error => error instanceof RoomError && error.status === status);
}

function wraithNightGame(wraithRandom = () => 1) {
  const roles = ['wraith', ...standardNightRoles.slice(1)];
  return nightGame(normalizeScript(roles), roles, { wraithRandom });
}

test('Toymaker enables a five and six player briefing and String Theory can show an apparent role', () => {
  const script = getScripts().find(item => item.presetId === 'string-theory');
  assert.ok(script);
  for (const count of [5, 6]) {
    const roles = ['ojo', { roleId: 'marionette', shownRoleId: 'towncrier' }, 'investigator', 'shugenja', 'undertaker',
      { roleId: 'drunk', shownRoleId: 'virgin' }].slice(0, count);
    const game = nightGame(script, roles);
    const { players: [ojo, marionette, bystander], view, act, send } = game;
    const milestones = () => view().nightMilestones.map(({ id }) => id);
    assert.equal(milestones().includes('demoninfo'), false);
    const card = { kind: 'bluffs', roleIds: ['investigator', 'drunk', 'lunatic'] };
    fails(400, () => send(ojo, card));
    act('setNpc', { roleId: 'toymaker', enabled: true });
    assert.equal(view().nightBriefing.standard, true);
    assert.equal(view().nightBriefing.minions.includes(marionette.id), false);
    assert.ok(milestones().includes('demoninfo'));
    assert.ok(milestones().includes('toymaker-attack'));
    act('reminder', { playerId: ojo.id, sourceRoleId: 'toymaker', text: 'Final Night: No Attack' });
    send(ojo, card);
    assert.deepEqual(view(ojo).nightPrompts[0].card, card);
    assert.deepEqual(view(bystander).nightPrompts, []);
    assert.equal(view(ojo).nightBriefing, undefined);
    assert.equal(view().reminders.find(note => note.sourceRoleId === 'toymaker').playerId, ojo.id);
  }
});

test('Poppy Grower keeps team cards behind a confirmed reveal and still allows Demon bluffs', () => {
  const roles = ['spy', 'imp', 'poppygrower', ...standardNightRoles.slice(3)];
  const { players: [spy, imp, poppy, bystander], view, act, send } =
    nightGame(normalizeScript([...roles, 'soldier', 'recluse', 'saint']), roles);
  const visibleSteps = () => view().nightMilestones.map(({ id }) => id);
  assert.ok(visibleSteps().includes('poppy-grower-briefing'));
  assert.ok(!visibleSteps().includes('minioninfo'));
  const teamCard = { kind: 'minion', demonIds: [imp.id], minionIds: [] };
  fails(409, () => send(spy, teamCard));
  send(imp, { kind: 'bluffs', roleIds: ['soldier', 'recluse', 'saint'] });
  assert.deepEqual(view(spy).nightPrompts, []);
  act('phase', { phase: 'day' });
  act('alive', { playerId: poppy.id, alive: false });
  act('phase', { phase: 'night' });
  assert.ok(visibleSteps().includes('poppy-grower-briefing'));
  send(spy, { ...teamCard, confirmTeamReveal: true });
  assert.deepEqual(view(spy).nightPrompts[0].card.demons, [imp.name]);
  assert.deepEqual(view(bystander).nightPrompts, []);
});

test('Legion team cards use explicit recipient groups and keep them private', () => {
  const roles = ['legion', 'legion', 'magician', ...standardNightRoles.slice(3)];
  const { players: [first, second, magician, good], view, send } = nightGame(normalizeScript([...new Set(roles)]), roles);
  const legionStep = view().nightMilestones.find(({ id }) => id === 'legion-briefing');
  assert.deepEqual(legionStep.recipients, [first.id, second.id]);
  fails(400, () => send(good, { kind: 'legion', legionIds: [first.id], goodIds: [] }));
  send(first, { kind: 'legion', legionIds: [], goodIds: [good.id] });
  assert.deepEqual(view(first).nightPrompts[0].card, { kind: 'legion', legion: [], good: [good.name] });
  assert.deepEqual(view(second).nightPrompts, []);
  assert.deepEqual(view(magician).nightPrompts, []);
});

test('Lil’ Monsta jinx uses a private babysitter choice instead of shared pointing', () => {
  for (const [role, jinx] of [['magician', 'magician'], ['poppygrower', 'poppygrower']]) {
    const roles = ['poisoner', 'baron', role, ...standardNightRoles.slice(3)];
    const { players: [minion, other, townsfolk], view, act, contextFor } =
      nightGame(normalizeScript(['lilmonsta', ...roles]), roles);
    assert.equal(view().pointingOptions.lilMonstaJinx, jinx);
    fails(409, () => act('startPointing', { kind: 'lilmonsta' }));
    fails(409, () => act('startLilMonstaVote', { voterIds: [minion.id] }));
    fails(400, () => act('setLilMonstaBabysitter', { playerId: townsfolk.id, expectedBabysitterId: null,
      ...contextFor(townsfolk) }));
    act('setLilMonstaBabysitter', { playerId: minion.id, expectedBabysitterId: null, ...contextFor(minion) });
    assert.equal(view().pointingOptions.lilMonstaBabysitterId, minion.id);
    assert.equal(view(other).pointingOptions, undefined);
    assert.equal(view(other).pointingVote, undefined);
  }
});

test('night history preserves private normal signals and replies through dawn, reload and game end', () => {
  const roles = ['spy', 'imp', 'messenger', ...standardNightRoles.slice(3)];
  const script = normalizeScript(roles.map(id => id === 'messenger' ? {
    id, name: 'Messenger', team: 'townsfolk', ability: 'You receive and send a signal.',
    special: [{ type: 'signal', name: 'card', value: 'The lantern is lit' },
      { type: 'signal', name: 'player', value: 'Lantern received' }],
  } : id));
  const { room, players: [spy, imp, messenger, bystander], spectator, view, act, send, sendPrompt, contextFor } = nightGame(script, roles);
  const ordinary = view(bystander);
  const observer = view(spectator);
  const { gameId } = view();
  const history = (viewer = messenger) => view(viewer).nightHistory;
  const sendText = (text, choiceCount) => sendPrompt({ playerId: messenger.id, text, choiceCount });
  const respond = (index, playerIds) => act('answerNightPrompt', {
    promptId: view(messenger).nightPrompts[index].id, playerIds,
  }, messenger);

  sendText('Choose two players', 2);
  respond(0, [spy.id, imp.id]);
  send(messenger, { kind: 'minion', demonIds: [imp.id], minionIds: [spy.id] });
  respond(1, []);
  const delivery = contextFor(messenger);
  act('configuredNightCard', { ...delivery, playerId: messenger.id, label: 'The lantern is lit' });
  act('configuredNightReply', { ...delivery, label: 'Lantern received' }, messenger);
  sendText('Remove this prompt');
  act('removeNightPrompt', { promptId: view(messenger).nightPrompts.at(-1).id });
  send(messenger, { kind: 'grimoire', playerIds: [bystander.id], includeReminders: false });
  assert.deepEqual(view(bystander), ordinary, 'Unrelated recipient revision and projection do not change.');
  assert.deepEqual(view(spectator), observer);
  assert.equal(history(spectator), undefined);

  const projected = history();
  const [selection, briefing, pending, reply] = projected[0].prompts;
  assert.equal(projected.length, 1);
  assert.equal(projected[0].night, 1);
  assert.equal(projected[0].prompts.length, 4);
  assert.deepEqual(selection, { id: selection.id, playerId: messenger.id, text: 'Choose two players', choiceCount: 2,
    response: [spy.id, imp.id], responseNames: [spy.name, imp.name] });
  assert.deepEqual(briefing.card, { kind: 'minion', demons: [imp.name], minions: [spy.name] });
  assert.deepEqual(briefing.response, []);
  assert.equal(pending.text, 'The lantern is lit');
  assert.equal(pending.response, null);
  assert.equal(reply.text, 'Lantern received');
  assert.equal(reply.reply, true);
  assert.deepEqual(reply.response, []);
  assert.ok(view().nightHistory[0].prompts.every(item => item.recipientName === messenger.name));
  assert.equal(view(messenger).nightPrompts[0].responseNames, undefined, 'Live action DTO stays unchanged.');

  act('removeMember', { playerId: spy.id, gameId, expectedOccupancyId: spy.occupancyId ?? spy.id });
  act('phase', { phase: 'day' });
  assert.deepEqual(history(), projected);
  assert.equal(view(messenger).nightPrompts, undefined);
  assert.equal(history(spectator), undefined);
  assert.deepEqual(room.nightHistory.map(night => night.prompts.length), [4], 'No removed or Grimoire prompt is saved.');
  const saved = JSON.parse(JSON.stringify(room));
  const restoredMessenger = saved.members.find(({ id }) => id === messenger.id);
  assert.deepEqual(projectRoom(saved, restoredMessenger).nightHistory, projected);
  projectRoom(saved, restoredMessenger).nightHistory[0].prompts[0].responseNames.pop();
  assert.deepEqual(projectRoom(saved, restoredMessenger).nightHistory[0].prompts[0].responseNames, [spy.name, imp.name]);

  act('phase', { phase: 'night' });
  send(messenger, { kind: 'answer', value: false });
  act('phase', { phase: 'ended', winner: 'good' });
  assert.deepEqual(history().map(({ night }) => night), [1, 2]);
  assert.deepEqual(history()[1].prompts[0].card, { kind: 'answer', value: false });
  act('revealRoles');
  assert.deepEqual(history(bystander), []);
  assert.equal(history(spectator), undefined);
  act('clearGrimoire');
  assert.deepEqual(room.nightHistory, []);
  assert.equal(view().nightHistory, undefined);
});

test('night history accepts legacy prompts while withholding them from later occupants', () => {
  const { room, players: [spy, imp], spectator, view, act, send } = nightGame();
  delete room.nightHistory;
  send(spy, { kind: 'number', value: 7 });
  delete room.nightPrompts[0].recipientName;
  delete room.nightPrompts[0].recipientOccupancyId;
  assert.equal(view(spy).nightHistory[0].prompts[0].card.value, 7);
  act('phase', { phase: 'day' });
  assert.equal(view(spy).nightHistory[0].prompts[0].card.value, 7);
  assert.deepEqual(view(imp).nightHistory, []);
  const { gameId } = view();
  const vacate = player => act('vacateSeat', { gameId, expectedOccupancyId: player.occupancyId ?? player.id }, player);
  const reclaim = player => act('sit', { seatId: view().seats[0] }, player);
  vacate(spy);
  assert.equal(view(spy).nightHistory, undefined);
  reclaim(spectator);
  assert.deepEqual(view(spectator).nightHistory, []);
  vacate(spectator);
  reclaim(spy);
  assert.deepEqual(view(spy).nightHistory, [], 'Even the same account has a different occupancy after reclaiming.');
  assert.equal(view().nightHistory[0].prompts[0].recipientName, spy.name);
  act('reset');
  assert.deepEqual(room.nightHistory, []);
  assert.equal(view().nightHistory, undefined);
});

test('only Storytellers can review the explicit wake checklist, including wake-only nights', () => {
  const { players: [spy, imp, chef], spectator, view, act } = nightGame();
  const ordinary = view(chef);
  const observer = view(spectator);
  act('nightDone', { playerId: spy.id, done: true, skipped: true });
  act('nightDone', { playerId: imp.id, done: true });
  act('nightDone', { playerId: chef.id, done: true });
  act('nightDone', { playerId: chef.id, done: false });
  assert.deepEqual(view(chef), ordinary);
  assert.deepEqual(view(spectator), observer);
  const expected = [{ night: 1, prompts: [],
    wakes: [{ recipientName: spy.name, status: 'skipped' }, { recipientName: imp.name, status: 'done' }] }];
  assert.deepEqual(view().nightHistory, expected);
  act('vacateSeat', { gameId: view().gameId, expectedOccupancyId: spy.occupancyId ?? spy.id }, spy);
  act('sit', { seatId: view().seats[0] }, spectator);
  assert.deepEqual(view().nightHistory, expected, 'The recorded wake keeps the prior occupant’s name.');
  act('phase', { phase: 'day' });
  assert.deepEqual(view().nightHistory, expected);
  assert.deepEqual(view(imp).nightHistory, []);
  assert.deepEqual(view(spectator).nightHistory, []);
  assert.equal(view(spy).nightHistory, undefined);
});

test('Wraith observes new night activity at the detail permitted when it happened', () => {
  const { players: [wraith, imp, chef, empath, bystander], spectator, view, act, send } = wraithNightGame();
  const eyes = mode => act('setWraithEyes', { mode }, wraith);
  const wraithNight = () => view(wraith).wraithNight;
  const observations = () => wraithNight().observations.map(({ id, ...entry }) => entry);
  const untouchedBystander = view(bystander);
  const untouchedSpectator = view(spectator);
  const closed = view(wraith);
  const wake = player => ({ kind: 'wake', playerId: player.id });

  assert.deepEqual(wraithNight(), { mode: 'closed', enabled: true, observations: [] });
  assert.ok(view().wraithObservers.some(({ playerId }) => playerId === wraith.id));
  assert.equal('wraithObservers' in view(wraith), false);
  for (const state of [untouchedBystander, untouchedSpectator]) {
    assert.equal('wraithNight' in state, false);
    assert.equal('wraithObservers' in state, false);
  }
  send(chef, { kind: 'number', value: 13 });
  assert.deepEqual(view(wraith), closed);

  eyes('peek');
  assert.deepEqual(observations(), []);
  send(chef, { kind: 'number', value: 17 });
  act('nightPrompt', { playerId: empath.id, text: 'Peeking should not reveal this prompt', choiceCount: 1, expectedRevision: view().revision });
  const [peekedPrompt] = view(empath).nightPrompts;
  act('answerNightPrompt', { promptId: peekedPrompt.id, playerIds: [imp.id] }, empath);
  assert.deepEqual(observations(), [wake(chef), wake(empath), wake(empath)]);
  eyes('open');
  assert.deepEqual(observations(), [wake(chef), wake(empath), wake(empath)]);

  send(chef, { kind: 'characters', characterPlayerId: imp.id, roleIds: ['slayer', 'imp'] });
  const text = 'Choose a player for tonight';
  act('nightPrompt', { playerId: empath.id, text, choiceCount: 1, expectedRevision: view().revision });
  const openPrompt = view(empath).nightPrompts.at(-1);
  act('answerNightPrompt', { promptId: openPrompt.id, playerIds: [imp.id] }, empath);
  assert.deepEqual(observations().slice(3), [
    { kind: 'card', playerId: chef.id, card: { kind: 'characters', playerName: imp.name, roleIds: ['slayer', 'imp'] } },
    { kind: 'prompt', playerId: empath.id, text },
    { kind: 'choice', playerId: empath.id, playerIds: [imp.id] },
  ]);
  const cached = wraithNight().observations;
  cached[3].card.roleIds.pop();
  assert.equal(wraithNight().observations[3].card.roleIds.length, 2);

  const beforeSensitiveActivity = observations();
  act('chat', { to: chef.id, text: 'A private whisper unrelated to their wake' });
  assert.deepEqual(observations(), beforeSensitiveActivity);
  send(chef, { kind: 'grimoire', playerIds: [imp.id, bystander.id], includeReminders: true });
  assert.deepEqual(observations(), [...beforeSensitiveActivity, wake(chef)]);
  const snapshot = view(chef).nightPrompts.at(-1);
  assert.equal(snapshot.card.kind, 'grimoire');
  act('answerNightPrompt', { promptId: snapshot.id, playerIds: [] }, chef);
  assert.deepEqual(observations(), [...beforeSensitiveActivity, wake(chef)]);

  eyes('closed');
  const stopped = view(wraith);
  send(imp, { kind: 'answer', value: false });
  assert.deepEqual(view(wraith), stopped);
  assert.deepEqual(view(bystander), untouchedBystander);
  assert.deepEqual(view(spectator), untouchedSpectator);
});

test('Wraith observation is limited to the occupied character and ends at dawn or revocation', () => {
  const { players: [wraith, imp, chef], spectator, view, act, send } = wraithNightGame();
  const access = enabled => act('setWraithAccess', { playerId: wraith.id, enabled });
  const eyes = (mode, actor = wraith) => act('setWraithEyes', { mode }, actor);
  const wraithNight = () => view(wraith).wraithNight;

  fails(403, () => act('setWraithAccess', { playerId: wraith.id, enabled: false }, chef));
  fails(403, () => eyes('open', imp));
  fails(403, () => eyes('open', spectator));
  fails(400, () => eyes('invalid'));
  act('assign', { playerId: imp.id, roleId: 'imp', shownRoleId: 'wraith' });
  assert.equal(view(imp).you.roleId, 'wraith');
  assert.equal(view(imp).wraithNight, undefined);
  fails(403, () => eyes('peek', imp));

  eyes('open');
  send(chef, { kind: 'number', value: 1 });
  const seen = wraithNight().observations;
  assert.equal(seen.length, 1);
  access(false);
  assert.deepEqual(wraithNight(), { mode: 'closed', enabled: false, observations: seen });
  fails(409, () => eyes('open'));
  send(chef, { kind: 'number', value: 2 });
  access(true);
  assert.deepEqual(wraithNight(), { mode: 'closed', enabled: true, observations: seen });
  eyes('open');
  assert.deepEqual(wraithNight().observations, seen);

  act('phase', { phase: 'day' });
  assert.equal(wraithNight(), undefined);
  assert.equal(view().wraithObservers, undefined);
  fails(409, () => eyes('open'));
  act('phase', { phase: 'night' });
  assert.deepEqual(wraithNight(), { mode: 'closed', enabled: true, observations: [] });
  eyes('open');
  send(chef, { kind: 'number', value: 3 });
  act('alive', { playerId: wraith.id, alive: false });
  assert.equal(wraithNight().mode, 'closed');
  assert.equal(wraithNight().enabled, false);
  fails(409, () => eyes('peek'));
  act('assign', { playerId: wraith.id, roleId: 'chef', shownRoleId: 'wraith' });
  assert.equal(wraithNight(), undefined);
  fails(403, () => eyes('open'));
});

test('an active Wraith seat handoff clears the prior player’s observations', () => {
  const { players: [wraith, imp], spectator, view, act, send } = wraithNightGame();
  act('setWraithEyes', { mode: 'open' }, wraith);
  send(imp, { kind: 'number', value: 7 });
  const { gameId, you, wraithNight } = view(wraith);
  assert.equal(wraithNight.observations.length, 1);
  act('vacateSeat', { gameId, expectedOccupancyId: you.occupancyId ?? you.id }, wraith);
  assert.equal(view(wraith).wraithNight, undefined);
  assert.equal(wraith.wraithNight, undefined);

  const seatId = view().seats[0];
  act('sit', { seatId }, spectator);
  assert.equal(view(spectator).you.roleId, 'wraith');
  assert.deepEqual(view(spectator).wraithNight, { mode: 'closed', enabled: true, observations: [] });
  act('setWraithEyes', { mode: 'open' }, spectator);
  assert.deepEqual(view(spectator).wraithNight.observations, []);
});

test('only a new night signal seen with open eyes can spot a Wraith, privately for its recipient', () => {
  const rolls = [0.049, 0.05, 0];
  let draws = 0;
  const { room, players: [wraith, imp, chef, empath, bystander], spectator, view, act, send } =
    wraithNightGame(() => rolls[draws++]);
  const eyes = mode => act('setWraithEyes', { mode }, wraith);
  const unchangedBystander = view(bystander);
  const unchangedSpectator = view(spectator);
  function sendPrompt(player) {
    act('nightPrompt', { playerId: player.id, text: 'Choose a seat', choiceCount: 1, expectedRevision: view().revision });
    return view(player).nightPrompts.at(-1);
  }

  sendPrompt(imp);
  eyes('peek');
  sendPrompt(imp);
  assert.equal(draws, 0);
  assert.equal(view(imp).wraithSightings, undefined);
  assert.deepEqual(view(wraith).wraithNight.observations.map(({ id, ...entry }) => entry), [
    { kind: 'wake', playerId: imp.id },
  ]);

  eyes('open');
  act('voiceVisitCottage', { playerId: imp.id });
  send(wraith, { kind: 'number', value: 4 });
  send(imp, { kind: 'grimoire', playerIds: [chef.id], includeReminders: false });
  assert.equal(draws, 0);
  const choice = sendPrompt(imp);
  send(chef, { kind: 'number', value: 7 });
  assert.equal(draws, 2);
  assert.equal(view(chef).wraithSightings, undefined);
  const [sighting] = view(imp).wraithSightings;
  assert.deepEqual(sighting, { id: sighting.id, name: wraith.name });
  assert.ok(sighting.id);
  assert.equal(view().wraithSightings, undefined);
  assert.equal(view(wraith).wraithSightings, undefined);
  assert.equal(view(wraith).wraithNight.mode, 'open');
  assert.equal(view(wraith).you.alive, true);
  assert.equal(view(wraith).you.roleId, 'wraith');

  act('answerNightPrompt', { promptId: choice.id, playerIds: [chef.id] }, imp);
  fails(409, () => act('answerNightPrompt', { promptId: choice.id, playerIds: [chef.id] }, imp));
  fails(409, () => send(chef, { expectedRevision: -1, kind: 'number', value: 2 }));
  const restored = structuredClone(room);
  const restoredImp = restored.members.find(member => member.id === imp.id);
  assert.deepEqual(projectRoom(restored, restoredImp).wraithSightings, [sighting]);
  assert.equal(draws, 2);

  send(empath, { kind: 'answer', value: false });
  assert.deepEqual(view(empath).wraithSightings.map(({ name }) => name), [wraith.name]);
  assert.deepEqual(view(imp).wraithSightings, [sighting]);
  assert.equal(draws, 3);
  assert.deepEqual(view(bystander), unchangedBystander);
  assert.deepEqual(view(spectator), unchangedSpectator);
  act('phase', { phase: 'day' });
  act('phase', { phase: 'night' });
  assert.equal(view(imp).wraithSightings, undefined);
  assert.equal(view(empath).wraithSightings, undefined);
});

test('active Wraiths can privately whisper to seated players who can reply only after contact', () => {
  const { host, players, spectator, view, act } = wraithNightGame();
  const [wraith, imp, chef] = players;
  const eyes = mode => act('setWraithEyes', { mode }, wraith);
  const targets = player => view(player).wraithWhisperPlayerIds;
  const whisper = (sender, to, text = 'Private night text') => act('chat', { to: to.id, text }, sender);

  assert.equal(targets(wraith), undefined);
  assert.equal(targets(imp), undefined);
  fails(403, () => whisper(wraith, imp));
  fails(403, () => whisper(imp, wraith));
  eyes('peek');
  assert.deepEqual(targets(wraith), players.slice(1).map(({ id }) => id));
  assert.equal(targets(imp), undefined);
  fails(403, () => whisper(wraith, spectator));
  fails(403, () => whisper(spectator, wraith));
  fails(403, () => whisper(imp, wraith));
  const unchangedChef = view(chef);
  const unchangedSpectator = view(spectator);
  whisper(wraith, imp, 'First private message');
  assert.deepEqual(targets(imp), [wraith.id]);
  whisper(imp, wraith, 'Reply while peeking');
  eyes('open');
  whisper(wraith, imp, 'Second private message');
  assert.deepEqual(targets(imp), [wraith.id]);
  eyes('closed');
  assert.equal(targets(wraith), undefined);
  assert.deepEqual(targets(imp), [wraith.id]);
  whisper(imp, wraith, 'Reply after contact');
  fails(403, () => whisper(chef, wraith));
  for (const viewer of [wraith, imp, host]) {
    assert.deepEqual(view(viewer).chat.map(({ text }) => text), [
      'First private message', 'Reply while peeking', 'Second private message', 'Reply after contact',
    ]);
  }
  assert.deepEqual(view(chef), unchangedChef);
  assert.deepEqual(view(spectator), unchangedSpectator);
  act('phase', { phase: 'day' });
  assert.equal(targets(imp), undefined);
  assert.equal(view(chef).chat.some(({ kind }) => kind === 'whisper-notice'), false);
  act('phase', { phase: 'night' });
  eyes('open');
  fails(403, () => whisper(imp, wraith));
  whisper(wraith, imp);
  const { gameId, you } = view(wraith);
  act('vacateSeat', { gameId, expectedOccupancyId: you.occupancyId ?? you.id }, wraith);
  const seatId = view().seats[0];
  act('sit', { seatId }, wraith);
  assert.equal(targets(imp), undefined);
  fails(403, () => whisper(imp, wraith));
});

test('the first-night briefing suggests assigned evil characters and rejects in-play or duplicate bluffs', () => {
  const { players: [spy, imp, chef], spectator, view, act, send } = nightGame();
  const options = view().nightBriefing;
  assert.deepEqual(options.demons, [imp.id]);
  assert.deepEqual(options.minions, [spy.id]);
  assert.equal(options.standard, true);
  assert.ok(!options.bluffs.includes('chef'));
  assert.ok(!options.bluffs.includes('spy'));
  assert.ok(!('nightBriefing' in view(imp)));
  assert.ok(!('nightBriefing' in view(spectator)));
  const [first, second, third] = options.bluffs;
  fails(400, () => send(imp, { kind: 'bluffs', roleIds: ['chef', second, third] }));
  fails(400, () => send(imp, { kind: 'bluffs', roleIds: [first, first, third] }));
  fails(403, () => act('nightCard', { playerId: imp.id, kind: 'number', value: 1 }, chef));
  fails(400, () => send(spectator, { kind: 'number', value: 1 }));
  const untouched = view(chef);
  send(spy, { kind: 'minion', demonIds: [imp.id], minionIds: [] });
  send(imp, { kind: 'demon', demonIds: [], minionIds: [spy.id] });
  send(imp, { kind: 'bluffs', roleIds: [first, second, third] });
  assert.deepEqual(view(spy).nightPrompts.map(prompt => prompt.card), [{ kind: 'minion', demons: ['Ian'], minions: [] }]);
  assert.deepEqual(view(imp).nightPrompts.map(prompt => prompt.card), [
    { kind: 'demon', demons: [], minions: ['Mara'] }, { kind: 'bluffs', roleIds: [first, second, third] },
  ]);
  assert.deepEqual(view(chef), untouched);
});

test('a Lunatic may receive in-play good characters as bluffs without changing ordinary Demon choices or privacy', () => {
  const script = getScripts().find(({ name }) => name === 'Bad Moon Rising');
  const roles = [{ roleId: 'lunatic', shownRoleId: 'zombuul' }, 'zombuul', 'godfather',
    'grandmother', 'innkeeper', 'pacifist', 'chambermaid'];
  const { players: [lunatic, demon, , bystander], spectator, view, send } = nightGame(script, roles);
  assert.equal(view(lunatic).you.roleId, 'zombuul');
  const briefing = view().nightBriefing;
  const roleIds = ['grandmother', 'innkeeper', 'pacifist'];
  assert.deepEqual(briefing.lunaticIds, [lunatic.id]);
  for (const roleId of roleIds) {
    assert.ok(briefing.lunaticBluffs.includes(roleId));
    assert.ok(!briefing.bluffs.includes(roleId));
  }
  fails(400, () => send(demon, { kind: 'bluffs', roleIds }));
  fails(400, () => send(lunatic, { kind: 'bluffs', roleIds: ['zombuul', ...roleIds.slice(1)] }));
  fails(400, () => send(lunatic, { kind: 'bluffs', roleIds: [roleIds[0], ...roleIds.slice(0, 2)] }));
  const otherViews = [demon, bystander, spectator].map(view);
  send(lunatic, { kind: 'bluffs', roleIds });
  assert.deepEqual(view(lunatic).nightPrompts.map(({ card }) => card), [{ kind: 'bluffs', roleIds }]);
  assert.deepEqual(view(lunatic).bluffs, [{ playerId: lunatic.id, roleIds }]);
  assert.equal(view(lunatic).nightBriefing, undefined);
  assert.equal(view(lunatic).you.roleId, 'zombuul');
  assert.deepEqual([demon, bystander, spectator].map(view), otherViews);
});

test('the private Lunatic reminder moves an apparent Demon from team introductions to the Lunatic wake', () => {
  const script = getScripts().find(({ name }) => name === 'Bad Moon Rising');
  script.roles.find(({ id }) => id === 'lunatic').remindersGlobal = [];
  const roles = ['zombuul', 'zombuul', 'godfather', 'grandmother', 'innkeeper', 'pacifist', 'chambermaid'];
  const { room, host, players: [apparent, demon, minion, bystander], spectator, view, act, send } = nightGame(script, roles);
  const text = 'Is The Lunatic';
  assert.deepEqual(view().script.roles.find(({ id }) => id === 'lunatic').remindersGlobal, [text]);
  assert.equal(view().nightBriefing.standard, true);
  assert.deepEqual(view().nightBriefing.demons, [apparent.id, demon.id]);

  act('reminder', { playerId: apparent.id, text });
  assert.deepEqual(view().nightBriefing.demons, [apparent.id, demon.id], 'Free-text notes do not change identities.');
  const guests = [apparent, demon, minion, bystander, spectator];
  const previous = guests.map(view);
  fails(403, () => act('reminder', { playerId: apparent.id, text, sourceRoleId: 'lunatic' }, apparent));
  act('reminder', { playerId: apparent.id, text, sourceRoleId: 'lunatic' });
  assert.deepEqual(guests.map(view), previous, 'Placing the preset does not change any non-Storyteller view.');

  const state = view();
  assert.deepEqual(state.nightBriefing.demons, [demon.id]);
  assert.deepEqual(state.nightBriefing.minions, [minion.id]);
  assert.deepEqual(state.nightBriefing.lunaticIds, [apparent.id]);
  assert.deepEqual(state.nightMilestones.find(({ id }) => id === 'demoninfo').recipients, [demon.id]);
  const wake = state.nightOrder.find(({ playerId }) => playerId === apparent.id);
  assert.equal(wake.roleId, 'lunatic');
  assert.equal(wake.order, state.script.roles.find(({ id }) => id === 'lunatic').firstNight);
  const restored = JSON.parse(JSON.stringify(room));
  const restoredView = projectRoom(restored, restored.members.find(({ id }) => id === host.id));
  assert.deepEqual(restoredView.nightBriefing, state.nightBriefing);
  assert.deepEqual(restoredView.nightOrder, state.nightOrder);
  assert.deepEqual(restoredView.script.roles.find(({ id }) => id === 'lunatic').remindersGlobal, [text]);

  const roleIds = ['grandmother', 'innkeeper', 'pacifist'];
  fails(400, () => send(demon, { kind: 'bluffs', roleIds }));
  send(apparent, { kind: 'bluffs', roleIds });
  assert.deepEqual(view(apparent).nightPrompts.map(({ card }) => card), [{ kind: 'bluffs', roleIds }]);
  assert.equal(view(apparent).you.roleId, 'zombuul');
  assert.deepEqual(guests.slice(1).map(view), previous.slice(1), 'Only the chosen recipient receives the bluffs.');

  act('flipReminder', { id: state.reminders.find(note => note.sourceRoleId === 'lunatic').id });
  assert.deepEqual(view().nightBriefing.demons, [apparent.id, demon.id]);
  assert.equal(view().nightBriefing.lunaticIds, undefined);
  fails(400, () => send(apparent, { kind: 'bluffs', roleIds }));
});

test('the first-night checklist skips team info for Lil’ Monsta while keeping ordinary Demon setups on mixed scripts', () => {
  const scripts = getScripts();
  const baby = nightGame(scripts.find(({ name }) => name === 'Deadly Penance Day'),
    ['witch', 'spy', 'chef', 'sailor', 'preacher', 'soldier', 'mayor']);
  assert.equal(baby.view().nightBriefing.standard, false);
  assert.deepEqual(baby.view().nightMilestones.map(step => step.id), ['dusk', 'dawn', 'lilmonsta']);

  const ordinary = nightGame(scripts.find(({ name }) => name === 'Whose Cult Is It Anyway?'),
    ['witch', 'nodashii', 'noble', 'pixie', 'king', 'oracle', 'savant']);
  assert.equal(ordinary.view().nightBriefing.standard, true);
  assert.deepEqual(ordinary.view().nightMilestones.map(step => step.id), ['dusk', 'dawn', 'minioninfo', 'demoninfo']);
});

test('on a Summoner script the first-night checklist shows only team info that can be given', () => {
  const script = getScripts().find(({ name }) => name === 'A Grimm Chorus');
  const townsfolk = ['general', 'towncrier', 'innkeeper', 'gambler', 'exorcist', 'soldier'];
  const alone = nightGame(script, ['summoner', ...townsfolk]);
  const [summoner] = alone.players;
  assert.deepEqual(alone.view().nightMilestones.map(step => step.id), ['dusk', 'dawn']);
  assert.ok(alone.view().nightOrder.some(step => step.playerId === summoner.id && step.roleId === 'summoner'));
  const roleIds = alone.view().nightBriefing.bluffs.slice(0, 3);
  fails(400, () => alone.send(summoner, { kind: 'bluffs', roleIds: [townsfolk[0], ...roleIds.slice(1)] }));
  alone.send(summoner, { kind: 'bluffs', roleIds });
  assert.deepEqual(alone.view(summoner).bluffs, [{ playerId: summoner.id, roleIds }]);

  const allied = nightGame(script, ['summoner', 'assassin', ...townsfolk, 'slayer', 'fisherman']);
  const [alliedSummoner, assassin] = allied.players;
  assert.deepEqual(allied.view().nightMilestones.map(step => step.id), ['dusk', 'dawn', 'minioninfo']);
  const minionInfo = allied.view().nightMilestones.find(step => step.id === 'minioninfo');
  assert.deepEqual(minionInfo.recipients, [alliedSummoner.id, assassin.id]);
  allied.send(alliedSummoner, { kind: 'minion', demonIds: [], minionIds: [assassin.id] });
  assert.deepEqual(allied.view(alliedSummoner).nightPrompts[0].card, { kind: 'minion', demons: [], minions: [assassin.name] });

  const ordinary = nightGame(script, ['pukka', 'assassin', ...townsfolk.slice(0, 5)]);
  assert.deepEqual(ordinary.view().nightMilestones.map(step => step.id), ['dusk', 'dawn', 'minioninfo', 'demoninfo']);
});

test('the Storyteller night checklist combines scripted boundaries, briefing and player wakes', () => {
  const firstNight = ['dusk', 'minioninfo', 'chef', 'demoninfo', 'spy', 'dawn'];
  const script = normalizeScript([{ id: '_meta', firstNight },
    'spy', 'imp', 'chef', 'empath', 'slayer', 'librarian', 'washerwoman']);
  const { players: [spy, imp], spectator, view, act } = nightGame(script);
  const steps = state => [...state.nightMilestones, ...state.nightOrder].sort((a, b) => a.order - b.order);
  assert.deepEqual(steps(view()).map(step => step.id ?? step.roleId), firstNight);
  assert.deepEqual(view().nightMilestones.find(step => step.id === 'minioninfo').recipients, [spy.id]);
  assert.deepEqual(view().nightMilestones.find(step => step.id === 'demoninfo').recipients, [imp.id]);
  assert.ok(!('nightMilestones' in view(imp)));
  assert.ok(!('nightMilestones' in view(spectator)));
  act('phase', { phase: 'day' });
  act('phase', { phase: 'night' });
  assert.deepEqual(view().nightMilestones.map(step => step.id), ['dusk', 'dawn']);
});

test('Cannibal and Pixie wake at the later-night positions of their marked abilities', () => {
  const ids = ['cannibal', 'pixie', 'empath', 'butler', 'imp'];
  const { room, token } = createRoom({ hostName: 'Storyteller', script: normalizeScript(ids) });
  const host = authenticate(room, token);
  const [cannibal, pixie, empath, butler] = ids.map(roleId => {
    const player = authenticate(room, joinRoom(room, { name: roleId }).token);
    applyAction(room, host, { type: 'assign', playerId: player.id, roleId });
    return player;
  });
  applyAction(room, host, { type: 'phase', phase: 'day' });
  applyAction(room, host, { type: 'phase', phase: 'night' });
  applyAction(room, host, { type: 'reminder', playerId: empath.id, text: 'Lunch', sourceRoleId: 'cannibal' });
  applyAction(room, host, { type: 'reminder', playerId: butler.id, text: 'Has Ability', sourceRoleId: 'pixie' });
  const wakes = new Map(projectRoom(room, host).nightOrder.map(step => [step.playerId, step]));
  assert.equal(wakes.get(cannibal.id).abilityRoleId, 'empath');
  assert.equal(wakes.get(cannibal.id).order, wakes.get(empath.id).order);
  assert.equal(wakes.get(pixie.id).abilityRoleId, 'butler');
  assert.equal(wakes.get(pixie.id).order, wakes.get(butler.id).order);
});

test('only the recipient and Storyteller keep the last sent bluffs through dawn, reload and reveal', () => {
  const { room, players: [spy, imp, chef], spectator, view, act, send } = nightGame();
  const [first, second, third, fourth, fifth, sixth] = view().nightBriefing.bluffs;
  const original = { playerId: imp.id, roleIds: [first, second, third] };
  const replacement = { playerId: imp.id, roleIds: [fourth, third, second] };
  const other = { playerId: spy.id, roleIds: [fifth, first, sixth] };
  const chefBefore = view(chef);
  const spectatorBefore = view(spectator);
  send(imp, { kind: 'bluffs', roleIds: original.roleIds });
  assert.deepEqual(view(imp).bluffs, [original]);
  act('removeNightPrompt', { promptId: view(imp).nightPrompts[0].id });
  assert.deepEqual(view(imp).bluffs, [original]);
  send(spy, { kind: 'bluffs', roleIds: other.roleIds });
  send(imp, { kind: 'bluffs', roleIds: original.roleIds });
  send(imp, { kind: 'bluffs', roleIds: replacement.roleIds });
  assert.deepEqual(view(imp).nightPrompts.map(prompt => prompt.card.roleIds), [replacement.roleIds]);
  assert.deepEqual(view().bluffs, [other, replacement]);
  assert.deepEqual(view(spy).bluffs, [other]);
  assert.deepEqual(view(chef), chefBefore);
  assert.deepEqual(view(spectator), spectatorBefore);

  act('phase', { phase: 'day' });
  assert.ok(!('nightPrompts' in view(imp)));
  const saved = JSON.parse(JSON.stringify(room));
  const reloaded = projectRoom(saved, saved.members.find(({ id }) => id === imp.id));
  assert.deepEqual(reloaded.bluffs, [replacement]);
  reloaded.bluffs[0].roleIds.reverse();
  assert.deepEqual(projectRoom(saved, saved.members.find(({ id }) => id === imp.id)).bluffs, [replacement]);

  act('phase', { phase: 'ended', winner: 'evil' });
  act('revealRoles');
  assert.deepEqual(view().bluffs, [other, replacement]);
  assert.deepEqual(view(imp).bluffs, [replacement]);
  assert.deepEqual(view(spy).bluffs, [other]);
  assert.ok(!('bluffs' in view(chef)));
  assert.ok(!('bluffs' in view(spectator)));
  act('reset');
  assert.ok(!('bluffs' in view()));
  assert.ok(!('bluffs' in view(imp)));
  assert.ok(!('bluffs' in view(spy)));
});

test('a Traveller who travels out loses their saved bluffs even if they take a seat again', () => {
  const { room, players: [, imp], view, act, send } = nightGame();
  const traveller = authenticate(room, joinRoom(room, { name: 'Traveller' }).token);
  const seat = { playerId: traveller.id, roleId: 'thief', alignment: 'evil' };
  const roleIds = view().nightBriefing.bluffs.slice(0, 3);
  act('seatTraveller', seat);
  send(imp, { kind: 'bluffs', roleIds });
  send(traveller, { kind: 'bluffs', roleIds });
  assert.deepEqual(view(traveller).bluffs, [{ playerId: traveller.id, roleIds }]);
  act('travelOut', {}, traveller);
  assert.deepEqual(view().bluffs, [{ playerId: imp.id, roleIds }]);
  assert.ok(!('bluffs' in view(traveller)));
  act('seatTraveller', seat);
  assert.ok(!('bluffs' in view(traveller)));
});

test('a Grimoire snapshot is private, redacted, immutable and can be removed', () => {
  const { players: [spy, imp, chef], spectator, view, act, send, contextFor } = nightGame();
  act('reminder', { playerId: imp.id, text: 'Secret reminder' });
  const ordinary = view(chef);
  const observer = view(spectator);
  const stale = view().revision;
  const card = { kind: 'grimoire', playerIds: [spy.id, chef.id], includeReminders: true };
  const context = contextFor(spy);
  const previousCard = makeNightCard(view(), card);
  act('reminder', { playerId: chef.id, text: 'Check tomorrow' });
  act('reminder', { playerId: chef.id, text: 'Poisoned', sourceRoleId: 'poisoner' });
  act('reminder', { playerId: chef.id, text: 'Red Herring', sourceRoleId: 'fortuneteller' });
  fails(409, () => send(spy, { ...card, expectedRevision: stale }));
  fails(409, () => send(spy, { ...card, ...context, expectedCard: previousCard }));
  const notes = view().reminders;
  const selection = { ...card, reminderIds: [notes.find(note => note.text === 'Poisoned').id] };
  fails(409, () => send(spy, { ...card, reminderIds: [notes.find(note => note.text === 'Check tomorrow').id] }));
  const expectedCard = makeNightCard(view(), selection);
  act('chat', { text: 'Storyteller cottage chat' });
  send(spy, { ...selection, ...context, expectedCard });
  assert.deepEqual(view(chef), ordinary);
  assert.deepEqual(view(spectator), observer);
  assert.deepEqual(view(imp).nightPrompts, []);
  const [snapshot] = view(spy).nightPrompts;
  assert.deepEqual(snapshot.card.players.map(player => player.name), ['Mara', 'Kim']);
  assert.equal(snapshot.card.players[1].roleId, 'chef');
  assert.deepEqual(snapshot.card.players[1].reminders.map(note => note.text), ['Poisoned']);
  assert.ok(!JSON.stringify(snapshot).includes('Secret reminder'));
  assert.ok(!JSON.stringify(snapshot).includes('Check tomorrow'));
  fails(404, () => act('answerNightPrompt', { promptId: snapshot.id, playerIds: [] }, chef));
  act('answerNightPrompt', { promptId: snapshot.id, playerIds: [] }, spy);
  act('alive', { playerId: chef.id, alive: false });
  assert.equal(view(spy).nightPrompts[0].card.players[1].alive, true);
  snapshot.card.players[1].reminders[0].text = 'Modified outside room';
  assert.equal(view(spy).nightPrompts[0].card.players[1].reminders[0].text, 'Poisoned');
  fails(409, () => send(spy, card));
  act('nightDone', { playerId: chef.id, done: true });
  assert.equal(view(spy).nightPrompts.length, 1);
  act('nightDone', { playerId: spy.id, done: true });
  assert.deepEqual(view(spy).nightPrompts, []);
  send(spy, { ...card, includeReminders: false });
  assert.deepEqual(view(spy).nightPrompts[0].card.players[1].reminders, []);
  act('removeNightPrompt', { promptId: view(spy).nightPrompts[0].id });
  assert.deepEqual(view(spy).nightPrompts, []);
  send(spy, card);
  act('phase', { phase: 'day' });
  assert.ok(!('nightPrompts' in view(spy)));
});

test('a skipped wake persists separately, ends the private visit and can be reopened', () => {
  const { room, host, players: [spy, , chef], spectator, view, act, send } = nightGame();
  const wake = (state = view()) => state.nightOrder.find(({ playerId }) => playerId === spy.id);
  const skip = { playerId: spy.id, done: true, skipped: true };
  const card = { kind: 'grimoire', playerIds: [spy.id, chef.id], includeReminders: false };
  delete room.nightSkipped;
  assert.equal(wake().skipped, false);
  fails(403, () => act('nightDone', skip, chef));
  fails(400, () => act('nightDone', { ...skip, skipped: 'true' }));
  fails(400, () => act('nightDone', { ...skip, done: false }));
  const ordinary = view(chef);
  const observer = view(spectator);
  act('voiceVisitCottage', { playerId: spy.id });
  send(spy, card);
  act('nightDone', skip);
  assert.equal(wake().done, true);
  assert.equal(wake().skipped, true);
  assert.equal(view().voice.channelId, 'cottage:' + host.id);
  assert.deepEqual(view(spy).nightPrompts, []);
  assert.deepEqual(view(chef), ordinary);
  assert.deepEqual(view(spectator), observer);
  const saved = JSON.parse(JSON.stringify(room));
  assert.deepEqual(wake(projectRoom(saved, saved.members.find(({ id }) => id === host.id))), wake());
  act('nightDone', { playerId: spy.id, done: false });
  assert.equal(wake().done, false);
  assert.equal(wake().skipped, false);
  send(spy, card);
  act('nightDone', { playerId: spy.id, done: true });
  assert.equal(wake().done, true);
  assert.equal(wake().skipped, false);
  act('nightDone', skip);
  act('assign', { playerId: spy.id, roleId: 'spy' });
  assert.equal(wake().done, false);
  assert.equal(wake().skipped, false);
  act('nightDone', skip);
  act('phase', { phase: 'day' });
  act('phase', { phase: 'night' });
  assert.equal(wake().done, false);
  assert.equal(wake().skipped, false);
});

test('structured character, number and yes/no cards use the existing private acknowledgement', () => {
  const { players: [spy, imp, chef], spectator, view, act, send } = nightGame();
  const characters = { kind: 'characters', characterPlayerId: imp.id };
  fails(400, () => send(spy, { kind: 'number', value: -1 }));
  fails(400, () => send(spy, { kind: 'answer', value: 'false' }));
  fails(400, () => send(spy, { kind: 'characters', roleIds: ['chef'] }));
  fails(400, () => send(spy, { ...characters, characterPlayerId: spectator.id, roleIds: ['chef'] }));
  fails(400, () => send(spy, { ...characters, roleIds: ['unknown'] }));
  fails(400, () => send(spy, { ...characters, roleIds: ['chef', 'chef'] }));
  fails(400, () => send(spy, { ...characters, roleIds: ['chef', 'imp', 'spy'] }));
  send(spy, { kind: 'number', value: 0 });
  send(spy, { kind: 'answer', value: false });
  send(spy, { ...characters, roleIds: ['chef'] });
  send(spy, { ...characters, roleIds: ['chef', 'empath'] });
  const prompts = view(spy).nightPrompts;
  assert.deepEqual(prompts.map(prompt => prompt.card), [
    { kind: 'number', value: 0 }, { kind: 'answer', value: false },
    { kind: 'characters', playerName: imp.name, roleIds: ['chef'] },
    { kind: 'characters', playerName: imp.name, roleIds: ['chef', 'empath'] },
  ]);
  assert.deepEqual(view(imp).nightPrompts, []);
  assert.deepEqual(view(chef).nightPrompts, []);
  act('answerNightPrompt', { promptId: prompts[1].id, playerIds: [] }, spy);
  assert.deepEqual(view().nightPrompts[1].response, []);
});

test('the Storyteller can exclude a prompt recipient from their own player choices', () => {
  const { players: [spy, imp, chef], view, act, sendPrompt } = nightGame();
  const prompt = { playerId: spy.id, text: 'Choose two other seats', choiceCount: 2, excludeSelf: true };
  fails(400, () => sendPrompt({ ...prompt, choiceCount: view().seats.length }));
  fails(400, () => sendPrompt({ ...prompt, choiceCount: 0 }));
  fails(400, () => sendPrompt({ ...prompt, excludeSelf: 'true' }));
  sendPrompt(prompt);
  const [restricted] = view(spy).nightPrompts;
  assert.equal(restricted.excludeSelf, true);
  assert.deepEqual(view(imp).nightPrompts, []);
  const answer = playerIds => act('answerNightPrompt', { promptId: restricted.id, playerIds }, spy);
  fails(400, () => answer([spy.id, imp.id]));
  fails(400, () => answer([imp.id]));
  assert.equal(view(spy).nightPrompts[0].response, null);
  answer([imp.id, chef.id]);

  sendPrompt({ playerId: spy.id, text: 'Choose a seat', choiceCount: 1 });
  const unrestricted = view(spy).nightPrompts.at(-1);
  assert.equal(unrestricted.excludeSelf, undefined);
  act('answerNightPrompt', { promptId: unrestricted.id, playerIds: [spy.id] }, spy);
  assert.deepEqual(view(spy).nightPrompts.map(({ response }) => response), [[imp.id, chef.id], [spy.id]]);
});

test('number and yes/no card labels match the preview and stay private in history', () => {
  const { players: [spy, imp], spectator, view, send, act, contextFor } = nightGame();
  const number = { kind: 'number', value: 0, title: ' Chef   count ', context: ' How many adjacent evil pairs? ' };
  const answer = { kind: 'answer', value: false, title: '  ', context: ' Did either player register as a Demon? ' };
  fails(400, () => send(spy, { ...number, title: 'A'.repeat(61) }));
  fails(400, () => send(spy, { ...answer, context: 'A'.repeat(121) }));
  fails(400, () => send(spy, { ...answer, title: false }));

  const expectedCard = makeNightCard(view(), number);
  assert.deepEqual(expectedCard, {
    kind: 'number', value: 0, title: 'Chef count', context: 'How many adjacent evil pairs?',
  });
  const fromPreview = { ...number, expectedCard, ...contextFor(spy) };
  fails(409, () => send(spy, { ...fromPreview, context: 'A different question' }));
  send(spy, fromPreview);
  send(spy, answer);

  const cards = view(spy).nightPrompts.map(({ card }) => card);
  assert.deepEqual(cards, [expectedCard, { kind: 'answer', value: false, context: 'Did either player register as a Demon?' }]);
  assert.deepEqual(cards.map(nightCardTitle), ['Chef count', 'Yes or no']);
  act('phase', { phase: 'day' });
  assert.deepEqual(view(spy).nightHistory[0].prompts.map(({ card }) => card), cards);
  assert.deepEqual(view(imp).nightHistory, []);
  assert.equal(view(spectator).nightHistory, undefined);
});

test('night delivery rejects old recipient previews, late prompts and missing context', () => {
  const { room, players: [spy, imp], view, act, contextFor } = nightGame();
  const oldContext = contextFor(spy);
  const oldRevision = view().revision;
  const prompt = { playerId: spy.id, text: 'Choose a seat', choiceCount: 1, excludeSelf: true };
  const card = { playerId: spy.id, kind: 'number', value: 2, title: 'Spacing', context: 'An earlier seat’s count' };
  const preview = { ...card, expectedCard: makeNightCard(view(), card) };
  fails(409, () => act('nightPrompt', prompt));
  fails(409, () => act('nightPrompt', { ...prompt, expectedGameId: oldContext.expectedGameId, expectedDay: oldContext.expectedDay }));
  fails(409, () => act('nightCard', { ...card, ...oldContext }));

  const vacate = player => act('vacateSeat', {
    gameId: oldContext.expectedGameId, expectedOccupancyId: player.occupancyId ?? player.id,
  }, player);
  vacate(imp);
  const vacancy = room.vacantPlayers[0];
  vacate(spy);
  act('sit', { seatId: vacancy.id }, spy);
  assert.equal(spy.roleId, 'imp');
  fails(409, () => act('nightCard', { ...preview, ...oldContext }));
  fails(409, () => act('nightPrompt', { ...prompt, ...oldContext }));
  fails(409, () => act('nightPrompt', { ...prompt, expectedRevision: oldRevision }));
  assert.deepEqual(view(spy).nightPrompts, []);

  const newContext = contextFor(spy);
  act('nightPrompt', { ...prompt, ...newContext });
  act('phase', { phase: 'day' });
  act('phase', { phase: 'night' });
  fails(409, () => act('nightPrompt', { ...prompt, ...newContext }));
  act('nightCard', { ...preview, ...contextFor(spy) });
  assert.deepEqual(view(spy).nightPrompts[0].card, preview.expectedCard);
});

test('a re-entering Traveller does not regain their earlier seat’s night history', () => {
  const { spectator: traveller, view, act, send } = nightGame();
  const admit = roleId => act('seatTraveller', { playerId: traveller.id, roleId, alignment: 'good' });
  admit('thief');
  const priorOccupancyId = view(traveller).you.occupancyId;
  assert.equal(typeof priorOccupancyId, 'string');
  send(traveller, { kind: 'number', value: 4, title: 'Earlier Thief card' });
  act('phase', { phase: 'day' });
  assert.equal(view(traveller).nightHistory[0].prompts[0].card.title, 'Earlier Thief card');

  act('travelOut', {}, traveller);
  assert.equal(view(traveller).nightHistory, undefined);
  admit('bureaucrat');
  assert.notEqual(view(traveller).you.occupancyId, priorOccupancyId);
  assert.deepEqual(view(traveller).nightHistory, []);
  assert.equal(view().nightHistory[0].prompts[0].card.title, 'Earlier Thief card');
  act('phase', { phase: 'night' });
  send(traveller, { kind: 'number', value: 3, title: 'New Bureaucrat card' });
  assert.deepEqual(view(traveller).nightHistory.map(({ night }) => night), [2]);
  assert.equal(view(traveller).nightHistory[0].prompts[0].card.title, 'New Bureaucrat card');
});

test('a pending selection is marked unavailable when Travelling out leaves too few choices', () => {
  const { players: [spy, imp], spectator: traveller, view, act, sendPrompt } = nightGame();
  const admit = () => act('seatTraveller', { playerId: traveller.id, roleId: 'thief', alignment: 'good' });
  admit();
  const playerIds = view().seats.filter(id => id !== spy.id);
  sendPrompt({ playerId: spy.id, text: 'Choose all other seats', choiceCount: playerIds.length, excludeSelf: true });
  const pending = () => view(spy).nightPrompts[0];
  const answer = () => act('answerNightPrompt', { promptId: pending().id, playerIds }, spy);
  assert.equal(pending().choicesUnavailable, undefined);

  act('travelOut', {}, traveller);
  assert.equal(pending().choicesUnavailable, true);
  assert.equal(view().nightPrompts[0].choicesUnavailable, true);
  assert.deepEqual(view(imp).nightPrompts, []);
  fails(409, answer);
  assert.equal(pending().response, null);

  admit();
  assert.equal(pending().choicesUnavailable, undefined);
  answer();
  assert.deepEqual(pending().response, playerIds);
});

test('browser notes survive refresh, stay seat-private and expire on room reset', () => {
  const { players: [spy, imp], view, act } = nightGame();
  const values = new Map();
  const storage = { getItem: key => values.get(key), setItem: (key, value) => values.set(key, value), removeItem: key => values.delete(key) };
  const context = actor => {
    const { code, gameId, you } = view(actor);
    return { code, gameId, memberId: you.id };
  };
  const original = context(spy);
  const notes = openSeatNotes(storage, original);
  const entry = { claim: 'empath', suspect: 'imp', text: 'Ask again tomorrow.' };
  notes.save(imp.id, entry);
  assert.equal(notes.changeReminder('reminder', { playerId: imp.id, text: 'Ask who they picked', sourceRoleId: 'empath' }), true);
  const [reminder] = notes.reminders(imp.id);
  assert.equal(notes.changeReminder('flipReminder', { id: reminder.id }), true);
  assert.deepEqual(openSeatNotes(storage, context(spy)).get(imp.id), entry);
  assert.deepEqual(openSeatNotes(storage, context(spy)).reminders(imp.id), [{ ...reminder, flipped: true }]);
  assert.equal(openSeatNotes(storage, context(imp)).get(imp.id), undefined);
  assert.deepEqual(openSeatNotes(storage, context(imp)).reminders(imp.id), []);
  assert.ok(!JSON.stringify(view()).includes(entry.text));
  act('reset');
  assert.notEqual(context(spy).gameId, original.gameId);
  assert.equal(context(spy).memberId, original.memberId);
  assert.equal(context(spy).code, original.code);
  assert.equal(openSeatNotes(storage, context(spy)).get(imp.id), undefined);
  assert.deepEqual(openSeatNotes(storage, context(spy)).reminders(imp.id), []);
  assert.equal(values.size, 0);
});

test('closing a room removes all its note keys and preserves notes for other rooms', t => {
  const values = new Map([
    ['clocktower.notes.ABCDEF.first', '{}'],
    ['clocktower.notes.ABCDEF.second', '{}'],
    ['clocktower.notes.ABCDEF12.first', '{}'],
    ['clocktower.display', '{}'],
  ]);
  const original = Object.getOwnPropertyDescriptor(globalThis, 'localStorage');
  Object.defineProperty(globalThis, 'localStorage', { configurable: true, value: {
    get length() { return values.size; },
    key(index) { return [...values.keys()][index]; },
    removeItem(key) { values.delete(key); },
  } });
  t.after(() => {
    if (original) Object.defineProperty(globalThis, 'localStorage', original);
    else delete globalThis.localStorage;
  });

  assert.deepEqual(roomsWithSeatNotes(), ['ABCDEF', 'ABCDEF12']);
  forgetRoomNotes('ABCDEF');
  assert.deepEqual(roomsWithSeatNotes(), ['ABCDEF12']);
  assert.deepEqual([...values.keys()], ['clocktower.notes.ABCDEF12.first', 'clocktower.display']);
});
