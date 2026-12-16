import { createHash, randomBytes, randomInt, randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import {
  catalogRoleMetadata, getScriptSetupGuides, globalReminderLabels, LUNATIC_IDENTITY_REMINDER, npcsForScript, travellersForScript,
} from './scripts.mjs';
import { bagRoleRestriction, duplicateBagRoleError, shownCharacterTeams } from '../public/role-bag.mjs';
import { makeNightCard, nightCardTextLimits, nightCardTitles, nightSignalOptions, snapshotReminders } from '../public/night-card-data.mjs';
import { reminderPlacement } from '../public/reminder-presets.mjs';
import officialCharacters from './official-characters.json' with { type: 'json' };
import { nominationAudio, nominationAudioModes, nominationSpeakers } from './nomination-audio.mjs';

const CODE_ALPHABET = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';
const MAX_GUESTS = 40;
const MAX_DISPLAY_NAME = 16;
const MAX_SEATS = 20;
const MAX_MESSAGES = 150;
const MAX_BALLOTS = 100;
const MAX_REMINDERS = 100;
const MAX_NIGHT_PROMPTS = 100;
const MAX_WRAITH_OBSERVATIONS = 100;
const WRAITH_SPOTTING_CHANCE = 0.05;
const RIOT_NOMINATION_MS = 3_000;
const STORYTELLER_NOMINEE_ID = 'storyteller';
const TOWN_VOICE = 'town-square';
const SPECTATOR_VOICE = 'spectators-voice';
const SPECTATOR_CHAT = 'spectators';
const SIDE_VOICE_ROOMS = new Map([
  ['dark-alley', 'Dark Alley'],
  ['library', 'Library'],
  ['graveyard', 'Graveyard'],
  ['pie-shop', 'Pie Shop'],
]);

export class RoomError extends Error {
  constructor(status, message) {
    super(message);
    this.name = 'RoomError';
    this.status = status;
  }
}

function requireCondition(condition, status, message) {
  if (!condition) throw new RoomError(status, message);
}

function readText(value, max, label, singleLine = false) {
  requireCondition(typeof value === 'string', 400, `Enter ${label}.`);
  const text = singleLine ? value.trim().replace(/\s+/gu, ' ') : value.trim();
  requireCondition(text.length > 0 && text.length <= max, 400, `${label} must be 1–${max} characters.`);
  requireCondition(!/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/u.test(text), 400, 'Remove control characters.');
  return text;
}

function requireBoolean(value, label) {
  requireCondition(typeof value === 'boolean', 400, `${label} must be true or false.`);
}

function hashToken(token) {
  return createHash('sha256').update(token).digest('base64url');
}

function newMember(name, kind) {
  const token = randomBytes(32).toString('base64url');
  const member = {
    id: randomUUID(), name, kind, tokenHash: hashToken(token),
    alive: true, deadVote: false, roleId: null, shownRoleId: null,
    alignment: null, shownAlignment: null,
  };
  return { member, token };
}

function touch(room) {
  room.revision++;
  room.updatedAt = new Date().toISOString();
}

function readScript(script) {
  requireCondition(
    script && typeof script.name === 'string' && Array.isArray(script.roles) && script.roles.length > 0,
    400,
    'Choose a valid script.',
  );
  return structuredClone(script);
}

function gameState() {
  return {
    gameId: randomUUID(),
    phase: 'lobby', day: 0, dayClosed: false, dayDeath: false, nominationsOpen: false, rolesRevealed: false, winner: null,
    timerEndsAt: null, nomination: null, ballotHistory: [], block: null,
    lastExecution: null, nominators: [], nominees: [], reminders: [], nightDone: [], nightSkipped: [], nightPrompts: [],
    nightHistory: [], nightWakeNames: {},
    bluffs: [], pointingVote: null, fiddlerResult: null, lilMonstaResult: null,
  };
}

export function createRoom({ name, hostName, script, manualSeating = false } = {}, existingCodes) {
  requireBoolean(manualSeating, 'Manual seating');
  const { member, token } = newMember(readText(hostName, MAX_DISPLAY_NAME, 'Display name', true), 'host');
  const roomName = readText(name === undefined || name === '' ? 'Town Square' : name, 60, 'Room name', true);
  let code;
  do {
    code = Array.from({ length: 10 }, () => CODE_ALPHABET[randomInt(CODE_ALPHABET.length)]).join('');
  } while (existingCodes?.has(code));

  const createdAt = new Date().toISOString();
  const room = {
    ...gameState(),
    code, name: roomName, script: readScript(script), locked: false,
    ownerId: member.id, members: [member], seats: [], ...(manualSeating && { seatSlots: [] }),
    chat: [], revision: 1, createdAt, updatedAt: createdAt,
  };
  return { room, token };
}

export function joinRoom(room, { name, spectator = false } = {}) {
  requireCondition(!room.locked, 403, 'The Storyteller has locked this room.');
  requireCondition(room.members.length <= MAX_GUESTS, 409, 'This room is full.');
  requireBoolean(spectator, 'Spectator setting');
  const displayName = readText(name, MAX_DISPLAY_NAME, 'Display name', true);
  const comparable = displayName.normalize('NFKC').toLowerCase();
  requireCondition(
    room.members.every((member) => member.name.normalize('NFKC').toLowerCase() !== comparable),
    409,
    'That display name is already in use in this room.',
  );

  const canSit = !spectator && room.phase === 'lobby' && !room.seatSlots && room.seats.length < MAX_SEATS;
  const { member, token } = newMember(displayName, canSit ? 'player' : 'spectator');
  room.members.push(member);
  if (canSit) room.seats.push(member.id);
  touch(room);
  return { token };
}

export function authenticate(room, token) {
  const hash = typeof token === 'string' && /^[\w-]{43}$/u.test(token) ? hashToken(token) : null;
  const member = hash && room.members.find((candidate) => candidate.tokenHash === hash);
  requireCondition(member, 401, 'This room session is missing or expired.');
  return member;
}

function requireMember(room, member) {
  requireCondition(room.members.includes(member), 401, 'This room session is missing or expired.');
}

function findMember(room, id) {
  const member = room.members.find((candidate) => candidate.id === id);
  requireCondition(member, 404, 'That member is no longer in the room.');
  return member;
}

function roomOwnerId(room) {
  return room.ownerId ?? room.members.find(member => member.kind === 'host')?.id;
}

export function isRoomOwner(room, member) {
  return member.kind === 'host' && member.id === roomOwnerId(room);
}

function requireRoomOwner(room, member) {
  requireCondition(isRoomOwner(room, member), 403, 'Only the room owner can do that.');
}

function currentGameId(room) {
  return room.gameId ?? room.createdAt ?? room.code;
}

function canTakeSeat(room, member) {
  return member.kind === 'spectator' && member.spoiledGameId !== currentGameId(room);
}

function requireSeatEligibility(room, member) {
  requireCondition(canTakeSeat(room, member), 409, 'You can take a seat in the next game after seeing the Grimoire.');
}

function canSeeRosterMember(viewer, member) {
  return member.kind !== 'spectator' || viewer.kind === 'host' || member === viewer;
}

export function roomUsers(room, viewer, isConnected = () => false) {
  requireMember(room, viewer);
  const slots = room.phase === 'lobby' && room.seatSlots
    ? room.seatSlots : room.seats.map(playerId => ({ id: playerId, playerId }));
  const seatNumbers = new Map(slots.map(({ playerId }, index) => [playerId, index + 1]));
  const visible = room.members.filter(member => canSeeRosterMember(viewer, member));
  const members = visible.map(member => ({
    id: member.id, name: member.name, kind: member.kind, owner: isRoomOwner(room, member),
    connected: Boolean(isConnected(member)), seat: seatNumbers.get(member.id) ?? null,
    ...(isRoomOwner(room, viewer) && {
      invitationPending: Boolean(member.storytellerInvite),
      ...(member.kind === 'player' && { occupancyId: member.occupancyId ?? member.id, traveller: isTraveller(room, member) }),
    }),
  }));
  const memberIds = new Set(members.map(member => member.id));
  return [...members, ...slots.flatMap(({ id, playerId }, index) => memberIds.has(playerId) ? [] : [
    { id, name: 'Empty seat', kind: 'vacant', seat: index + 1 },
  ])];
}

function inviteStoryteller(room, { memberId }) {
  const target = findMember(room, memberId);
  requireCondition(target.kind === 'spectator', 409, 'Choose a spectator to invite as a co-Storyteller.');
  requireCondition(!target.storytellerInvite, 409, 'This spectator already has an invitation.');
  target.storytellerInvite = { id: randomUUID(), fromId: roomOwnerId(room) };
}

function cancelStorytellerInvite(room, { memberId }) {
  const target = findMember(room, memberId);
  requireCondition(target.storytellerInvite, 409, 'This co-Storyteller invitation is no longer pending.');
  delete target.storytellerInvite;
}

function answerStorytellerInvite(room, actor, { inviteId, accept }) {
  requireBoolean(accept, 'Invitation response');
  requireCondition(actor.kind === 'spectator' && typeof inviteId === 'string'
    && actor.storytellerInvite?.id === inviteId && actor.storytellerInvite.fromId === roomOwnerId(room),
  409, 'This co-Storyteller invitation is no longer available.');
  delete actor.storytellerInvite;
  if (!accept) return;
  delete actor.travellerRequest;
  actor.kind = 'host';
  actor.spoiledGameId = currentGameId(room);
}

function revokeStoryteller(room, { memberId }) {
  const target = findMember(room, memberId);
  requireCondition(target.kind === 'host' && !isRoomOwner(room, target), 409, 'Choose a co-Storyteller.');
  removeFromNightChat(room, target.id);
  removeFromVoice(room, target.id);
  target.kind = 'spectator';
  target.spoiledGameId = currentGameId(room);
}

function handOverRoom(room, { memberId }) {
  const target = findMember(room, memberId);
  requireCondition(target.kind === 'host' && !isRoomOwner(room, target), 409, 'Choose a co-Storyteller.');
  if (room.nightVoice) editableNightVoice(room);
  room.ownerId = target.id;
  for (const member of room.members) delete member.storytellerInvite;
}

function findPlayer(room, id) {
  const member = room.members.find(candidate => candidate.id === id)
    ?? room.vacantPlayers?.find(candidate => candidate.id === id);
  requireCondition(member, 404, 'That player is no longer in the room.');
  requireCondition(member.kind === 'player', 400, 'Choose a seated player.');
  return member;
}

function findOccupiedPlayer(room, id) {
  const player = findPlayer(room, id);
  requireCondition(!player.vacant, 409, 'That seat is empty.');
  return player;
}

function seatedPlayers(room) {
  return room.seats.map(id => findPlayer(room, id));
}

function occupiedSeatIds(room) {
  return seatedPlayers(room).filter(player => !player.vacant).map(({ id }) => id);
}

function findRole(room, id) {
  if (id == null) return undefined;
  return room.script.roles.find(role => role.id === id)
    ?? (room.activeNpcIds?.includes(id) ? npcsForScript(room.script).find(role => role.id === id) : undefined)
    ?? travellersForScript(room.script).find(role => role.id === id);
}

function actualRoleId(room, player) {
  // A marker can identify an apparent token, but an explicit alternate role takes precedence.
  if (player.shownRoleId && player.shownRoleId !== player.roleId) return player.roleId;
  const role = findRole(room, player.roleId);
  if (!role || !['townsfolk', 'outsider'].includes(role.team)) return player.roleId;
  const identity = room.reminders.find(reminder => {
    if (reminder.playerId !== player.id || !['drunk', 'philosopher'].includes(reminder.sourceRoleId)) return false;
    if (reminder.sourceRoleId === 'drunk' && role.team !== 'townsfolk') return false;
    const source = findRole(room, reminder.sourceRoleId);
    return source && reminder.text === globalReminderLabels(source)[0];
  });
  return identity?.sourceRoleId ?? player.roleId;
}

function hasLunaticReminder(room, player) {
  if (player.shownRoleId && player.shownRoleId !== player.roleId) return false;
  return findRole(room, player.roleId)?.team === 'demon' && findRole(room, 'lunatic')?.team === 'outsider'
    && room.reminders.some(note => note.playerId === player.id && !note.flipped
      && note.sourceRoleId === 'lunatic' && note.text === LUNATIC_IDENTITY_REMINDER);
}

function playableRole(room, id) {
  const role = findRole(room, id);
  requireCondition(role && !['fabled', 'loric'].includes(role.team) && role.id !== LIL_MONSTA,
    400, 'Choose a player character on this script.');
  return role;
}

function alignmentOf(role) {
  if (role.team === 'demon' || role.team === 'minion') return 'evil';
  return 'good';
}

function readAlignment(value, defaultValue) {
  requireCondition(value === undefined || value === null || ['good', 'evil'].includes(value), 400, 'Choose good or evil alignment.');
  return value ?? defaultValue;
}

function clearRole(member) {
  Object.assign(member, { roleId: null, shownRoleId: null, alignment: null, shownAlignment: null });
  delete member.torIdentity;
  delete member.travellerFirstNightDay;
  delete member.travellerRequest;
  delete member.bansheeActive;
  delete member.bansheeAnnounced;
  delete member.wraithNight;
}

function canRegisterAsDead(room, member) {
  return isActiveGame(room) && member.alive && actualRoleId(room, member) === 'zombuul';
}

function requireRegistration(room, member, registerAsDead, dies) {
  requireBoolean(registerAsDead, 'Apparent death setting');
  if (registerAsDead) {
    requireCondition(dies && member && canRegisterAsDead(room, member), 409,
      'Only a living Zombuul can appear to die while staying alive.');
  }
}

function changeLife(room, member, alive, registerAsDead = false) {
  const wasActuallyAlive = member.alive || member.registersAsDead;
  if (wasActuallyAlive && !alive && !registerAsDead && member.roleId && isActiveGame(room)
      && torEnabled(room) && !isTraveller(room, member)) {
    member.torIdentity = { roleId: hasLunaticReminder(room, member) ? 'lunatic' : actualRoleId(room, member),
      alignment: member.alignment };
  }
  if (alive && member.registersAsDead && room.phase === 'day') {
    room.apparentDeathsToday = room.apparentDeathsToday?.filter(id => id !== member.id);
  }
  if (registerAsDead) member.registersAsDead = true;
  else delete member.registersAsDead;
  // A second death changes only the private state. Keep the existing public ghost vote.
  if (member.alive === alive) return;
  if (room.phase === 'night') {
    // Keep the last public state until dawn, even if the Storyteller changes it twice.
    room.nightLife ??= {};
    room.nightLife[member.id] ??= { alive: member.alive, deadVote: member.deadVote };
  }
  if (room.phase === 'day' && !alive) {
    if (registerAsDead) (room.apparentDeathsToday ??= []).push(member.id);
    else room.dayDeath = true;
  }
  member.alive = alive;
  member.deadVote = !alive;
  if (!alive && member.wraithNight) member.wraithNight.mode = 'closed';
  if (room.secretGhostVotes) room.secretGhostVotes = room.secretGhostVotes.filter(id => id !== member.id);
}

function currentBallot(room, { nominationId, countId }) {
  requireCondition(room.nomination && room.nomination.id === nominationId, 409, 'That vote is no longer active.');
  requireCondition(countId === undefined || countId === (room.nomination.countId ?? null), 409, 'That count was reset.');
  return room.nomination;
}

function requireNoBallot(room) {
  requireCondition(!room.nomination && !room.pointingVote, 409, 'Finish or cancel the current vote first.');
}

const LIL_MONSTA = 'lilmonsta';
const BABYSITTER = 'Is The Demon';
const MINION_IDENTITY_MARKERS = new Set(['alchemist', 'drunk', 'lunatic', 'marionette']);

function babysitterId(room) {
  return room.reminders.find(reminder => reminder.sourceRoleId === LIL_MONSTA
    && reminder.text === BABYSITTER && !reminder.flipped)?.playerId ?? null;
}

function fiddlerEnabled(room) {
  return activeNpcIds(room).includes('fiddler');
}

function requiresTor(room) {
  return room.script.presetId === 'the-grand-tor' && room.script.roles.some(role => role.id === 'tor' && role.team === 'loric');
}

function torEnabled(room) {
  return requiresTor(room) || room.activeNpcIds?.includes('tor') === true;
}

function canToggleTor(room) {
  return !requiresTor(room) && room.phase === 'lobby' && !coreRoleSeats(room).some(player => player.roleId);
}

function activeNpcIds(room) {
  const ids = room.activeNpcIds ?? ((room.fiddlerEnabled
    ?? room.script.roles.some(role => role.id === 'fiddler' && role.team === 'fabled')) ? ['fiddler'] : []);
  return requiresTor(room) && !ids.includes('tor') ? [...ids, 'tor'] : ids;
}

function activeNpcs(room) {
  const ids = new Set(activeNpcIds(room));
  return ids.size ? npcsForScript(room.script).filter(role => ids.has(role.id)) : [];
}

function setNpc(room, { roleId, enabled }) {
  requireBoolean(enabled, 'NPC setting');
  requireCondition(room.phase !== 'ended', 409, 'Reset the game before changing NPCs.');
  requireNoBallot(room);
  const role = npcsForScript(room.script).find(candidate => candidate.id === roleId);
  requireCondition(role, 400, 'Choose a Fabled or Loric character.');
  if (role.id === 'tor') {
    if (torEnabled(room) === enabled) return;
    requireCondition(!requiresTor(room), 409, 'The Grand Tor requires Tor.');
    requireCondition(canToggleTor(room), 409, 'Choose whether to use Tor before dealing characters or starting the game.');
  }
  const next = new Set(activeNpcIds(room));
  if (enabled) next.add(role.id);
  else next.delete(role.id);
  room.activeNpcIds = [...next];
}

function restoreGhostVotes(room, { expectedDay } = {}) {
  requireNoBallot(room);
  requireCondition(activeNpcIds(room).includes('ferryman'), 409, 'Add Ferryman before restoring ghost votes.');
  requireCondition(room.phase === 'day' && !room.dayClosed && (expectedDay === undefined || expectedDay === room.day),
    409, 'Review the current day before restoring ghost votes.');
  requireCondition(room.ferrymanDay === undefined, 409, 'Ferryman already restored ghost votes this game.');
  for (const player of seatedPlayers(room)) {
    if (!player.alive) player.deadVote = true;
  }
  delete room.secretGhostVotes;
  room.ferrymanDay = room.day;
}

function isOfficialLilMonstaVoter(room, player, role) {
  return role?.team === 'minion' && role.id !== 'marionette'
    && findRole(room, player.shownRoleId ?? player.roleId)?.team === 'minion'
    && !room.reminders.some(reminder => reminder.playerId === player.id
      && MINION_IDENTITY_MARKERS.has(reminder.sourceRoleId)
      && reminder.text.toLowerCase() === 'is the ' + reminder.sourceRoleId);
}

function lilMonstaJinx(room) {
  if (!isLilMonstaInPlay(room)) return null;
  const livingRoles = seatedPlayers(room).filter(player => player.alive && !abilitySuppressed(room, player))
    .map(player => actualRoleId(room, player));
  if (livingRoles.includes('magician')) return 'magician';
  return livingRoles.includes('poppygrower') ? 'poppygrower' : null;
}

function pointingOptions(room) {
  const roles = seatedPlayers(room).filter(player => !player.vacant)
    .map(player => ({ player, role: findRole(room, actualRoleId(room, player)) }));
  const babysitter = babysitterId(room);
  const jinx = lilMonstaJinx(room);
  return {
    fiddlerDemonIds: roles.filter(({ player, role }) =>
      player.id === babysitter || role?.team === 'demon' && role.id !== LIL_MONSTA).map(({ player }) => player.id),
    ...(findRole(room, LIL_MONSTA)?.team === 'demon' && {
      lilMonstaVoterIds: roles.filter(({ role }) =>
        role?.team === 'minion' && role.id !== 'marionette').map(({ player }) => player.id),
      officialLilMonstaVoterIds: roles.filter(({ player, role }) =>
        isOfficialLilMonstaVoter(room, player, role)).map(({ player }) => player.id),
      lilMonstaBabysitterId: babysitter,
      ...(jinx && { lilMonstaJinx: jinx }),
    }),
    ...(canUseBoomdandy(room) && {
      boomdandySurvivors: roles.filter(({ player }) => player.alive).map(({ player }) => player.id),
    }),
  };
}

function canUseBoomdandy(room) {
  if (room.phase !== 'day' || room.boomdandyDay === room.day) return false;
  if (room.boomdandyExecutionDay === room.day) return true;
  const execution = room.lastExecution;
  return execution?.day === room.day && room.seats.includes(execution.playerId)
    && actualRoleId(room, findPlayer(room, execution.playerId)) === 'boomdandy';
}

function setFiddler(room, { enabled }) {
  setNpc(room, { roleId: 'fiddler', enabled });
}

function startPointing(room, { kind }) {
  requireNoRiot(room);
  requireNoBallot(room);
  requireCondition(['fiddler', 'lilmonsta', 'boomdandy'].includes(kind), 400, 'Choose a pointing ability.');
  let candidateIds = occupiedSeatIds(room);
  requireCondition(candidateIds.length > 0, 409, 'Seat a player before starting Choose Player.');
  let voterIds = candidateIds;
  if (kind === 'fiddler') {
    requireCondition(fiddlerEnabled(room), 409, 'Add Fiddler before choosing players.');
    requireCondition(room.phase === 'day', 409, 'Fiddler pointing is available during the day.');
  } else if (kind === 'lilmonsta') {
    requireNight(room);
    requireCondition(!lilMonstaJinx(room), 409, 'Use the private Lil’ Monsta jinx controls for this wake.');
    voterIds = pointingOptions(room).officialLilMonstaVoterIds;
    requireCondition(voterIds, 409, 'Lil’ Monsta needs to be on this script.');
    requireCondition(voterIds.length > 0, 409, 'There are no eligible Minions to wake.');
  } else {
    requireCondition(canUseBoomdandy(room), 409, 'Execute the Boomdandy before starting this choice.');
    const survivors = seatedPlayers(room).filter(player => player.alive);
    requireCondition(survivors.length >= 2 && survivors.length <= 4 && survivors.every(player => !player.vacant), 409,
      'Mark the explosion deaths and seat the remaining survivors before starting Choose Player.');
    candidateIds = survivors.map(({ id }) => id);
  }
  room.pointingVote = { id: randomUUID(), kind, official: true, stage: 'vote', candidateIds, voterIds, choices: [] };
}

function startFiddler(room, { demonId }) {
  requireNoRiot(room);
  requireNoBallot(room);
  requireCondition(room.phase === 'day' || room.phase === 'night', 409, 'Start the game before using Fiddler.');
  requireCondition(pointingOptions(room).fiddlerDemonIds.includes(demonId), 400, 'Choose a current Demon.');
  // Candidate visibility cannot identify the other players' secret alignments.
  const candidateIds = occupiedSeatIds(room).filter(id => id !== demonId);
  requireCondition(candidateIds.length, 409, 'Seat another player before using Fiddler.');
  room.pointingVote = { id: randomUUID(), kind: 'fiddler', stage: 'challenge', demonId,
    candidateIds, voterIds: [demonId], choices: [] };
}

function startLilMonstaVote(room, { voterIds }) {
  requireNoBallot(room);
  requireNight(room);
  requireCondition(!lilMonstaJinx(room), 409, 'Use the private Lil’ Monsta jinx controls for this wake.');
  const options = pointingOptions(room).lilMonstaVoterIds;
  requireCondition(options, 409, 'Lil’ Monsta needs to be on this script.');
  const voters = voterIds ?? options;
  requireCondition(Array.isArray(voters) && voters.length <= options.length && new Set(voters).size === voters.length
    && voters.every(id => options.includes(id)), 400, 'Choose eligible Minions.');
  room.pointingVote = { id: randomUUID(), kind: 'lilmonsta', stage: voters.length ? 'vote' : 'locked',
    candidateIds: occupiedSeatIds(room),
    voterIds: [...voters], choices: [] };
}

function setLilMonstaBabysitter(room, config, actor) {
  requireNoBallot(room);
  const player = nightDeliveryTarget(room, actor, config.playerId, config);
  requireCondition(lilMonstaJinx(room), 409, 'This private choice is for a Lil’ Monsta jinx.');
  requireCondition(player.alive && isOfficialLilMonstaVoter(room, player, findRole(room, actualRoleId(room, player))),
    400, 'Choose a living Minion to babysit Lil’ Monsta.');
  const previous = room.reminders.find(reminder => reminder.sourceRoleId === LIL_MONSTA && reminder.text === BABYSITTER);
  requireCondition(config.expectedBabysitterId === babysitterId(room), 409, 'Review the current babysitter before changing it.');
  if (previous) Object.assign(previous, { playerId: player.id, flipped: false });
  else addReminder(room, { playerId: player.id, text: BABYSITTER, sourceRoleId: LIL_MONSTA });
}

function currentPointingVote(room, voteId) {
  const vote = room.pointingVote;
  requireCondition(vote?.id === voteId && vote, 409, 'That pointing vote is no longer active.');
  return vote;
}

function pointAtPlayer(room, actor, { voteId, playerId }) {
  const vote = currentPointingVote(room, voteId);
  requireCondition(vote.voterIds.includes(actor.id), 403, 'This choice is private.');
  requireCondition(vote.stage !== 'locked' && (vote.countdownEndsAt === undefined || Date.now() < vote.countdownEndsAt),
    409, 'Selections are frozen.');
  requireCondition(playerId === null || vote.candidateIds.includes(playerId), 400, 'Choose an eligible player.');
  vote.choices = vote.choices.filter(choice => choice.from !== actor.id);
  if (playerId !== null) vote.choices.push({ from: actor.id, to: playerId });
}

function openFiddlerVote(room, { voteId }) {
  const vote = currentPointingVote(room, voteId);
  requireCondition(vote.kind === 'fiddler' && vote.stage === 'challenge', 409, 'The Fiddler vote is already open.');
  const challengerId = vote.choices[0]?.to;
  requireCondition(challengerId, 409, 'Wait for the Demon to choose an opponent.');
  const challenger = findPlayer(room, challengerId);
  const demon = findPlayer(room, vote.demonId);
  requireCondition(challenger.alignment && demon.alignment && challenger.alignment !== demon.alignment, 409,
    'The challenger must be on the opposing team. Ask the Demon privately to choose again.');
  // Seating order gives both candidates identical treatment in the public payload.
  const candidateIds = room.seats.filter(id => id === vote.demonId || id === challengerId);
  Object.assign(vote, { stage: 'vote', candidateIds, voterIds: occupiedSeatIds(room), choices: [] });
  room.timerEndsAt = null;
  clearVoiceChats(room);
  if (room.phase === 'night') {
    delete room.nightVoice;
    room.voiceEpoch = randomUUID();
  }
}

function fiddleContestIsPublic(room) {
  return room.pointingVote?.kind === 'fiddler' && room.pointingVote.stage !== 'challenge';
}

function legacyPublicFiddler(room) {
  return fiddleContestIsPublic(room) && !room.pointingVote.official;
}

function freezePointingVote(room, { voteId }, timed = false) {
  const vote = currentPointingVote(room, voteId);
  requireCondition(!vote.official || timed === true, 409, 'Use the countdown to freeze selections.');
  requireCondition(vote.stage === 'vote', 409, 'Open the vote before freezing selections.');
  vote.stage = 'locked';
  delete vote.countdownEndsAt;
}

function countdownPointingVote(room, { voteId }) {
  const vote = currentPointingVote(room, voteId);
  requireCondition(vote.stage === 'vote' && vote.countdownEndsAt === undefined, 409, 'A countdown is already running or the vote is closed.');
  vote.countdownEndsAt = Date.now() + (vote.kind === 'boomdandy' ? 10_000 : vote.official ? 3_000 : 5_000);
}

function pointingCounts(vote) {
  const totals = new Map(vote.candidateIds.map(id => [id, 0]));
  for (const { to } of vote.choices) totals.set(to, totals.get(to) + 1);
  return [...totals].map(([playerId, count]) => ({ playerId, count }));
}

function resolvePointingVote(room, { voteId, playerId, tellBabysitter = true }) {
  const vote = currentPointingVote(room, voteId);
  requireCondition(!vote.official, 409, 'Close the pointing vote and apply the result separately.');
  requireCondition(vote.stage === 'locked', 409, 'Freeze selections before confirming a result.');
  if (vote.kind === 'lilmonsta') {
    requireBoolean(tellBabysitter, 'Babysitter notice setting');
    requireCondition(vote.candidateIds.includes(playerId), 400, 'Choose an eligible babysitter.');
    const unanimous = vote.choices.length && vote.choices.length === vote.voterIds.length
      && vote.choices.every(choice => choice.to === vote.choices[0].to);
    requireCondition(!unanimous || vote.choices[0].to === playerId, 409, 'Confirm the Minions’ unanimous choice.');
    const previous = room.reminders.find(reminder => reminder.sourceRoleId === LIL_MONSTA && reminder.text === BABYSITTER);
    if (previous) Object.assign(previous, { playerId, flipped: false });
    else addReminder(room, { playerId, text: BABYSITTER, sourceRoleId: LIL_MONSTA });
    room.lilMonstaResult = { playerId, audienceIds: [...new Set([...vote.voterIds, ...(tellBabysitter ? [playerId] : [])])] };
    room.pointingVote = null;
    return;
  }

  const counts = pointingCounts(vote);
  const tied = counts[0].count === counts[1].count;
  const winnerId = tied ? counts.find(({ playerId }) => findPlayer(room, playerId).alignment === 'evil').playerId
    : counts[0].count > counts[1].count ? counts[0].playerId : counts[1].playerId;
  room.pointingVote = null;
  room.fiddlerResult = { winnerId, tied, counts };
  setPhase(room, { phase: 'ended', winner: findPlayer(room, winnerId).alignment });
}

function cancelPointingVote(room, { voteId }) {
  currentPointingVote(room, voteId);
  if (room.phase === 'night' && legacyPublicFiddler(room)) room.voiceEpoch = randomUUID();
  room.pointingVote = null;
}

function closePointingVote(room, { voteId }) {
  const vote = currentPointingVote(room, voteId);
  requireCondition(vote.official, 409, 'Resolve or cancel the current vote.');
  room.pointingVote = null;
}

function resolveBoomdandyVote(room, { voteId, dies = true }) {
  const vote = currentPointingVote(room, voteId);
  requireCondition(vote.kind === 'boomdandy' && vote.stage === 'locked' && canUseBoomdandy(room), 409,
    'Freeze the Boomdandy choices before resolving them.');
  requireBoolean(dies, 'Death setting');
  const counts = pointingCounts(vote);
  const high = Math.max(0, ...counts.map(entry => entry.count));
  const leaders = high ? counts.filter(entry => entry.count === high) : [];
  if (dies && leaders.length === 1) changeLife(room, findOccupiedPlayer(room, leaders[0].playerId), false);
  room.boomdandyDay = room.day;
  room.pointingVote = null;
}

function projectPointingVote(room, viewer) {
  const vote = room.pointingVote;
  if (!vote) return null;
  const host = viewer.kind === 'host';
  const voter = vote.voterIds.includes(viewer.id);
  const publicContest = fiddleContestIsPublic(room) || vote.kind === 'boomdandy';
  if (!host && !voter && !publicContest) return null;
  const { id, kind, official, stage, candidateIds, countdownEndsAt } = vote;
  const yourChoiceId = vote.choices.find(({ from }) => from === viewer.id)?.to ?? null;
  return { id, kind, stage, candidateIds: [...candidateIds], yourChoiceId, canPoint: voter && stage !== 'locked',
    ...(countdownEndsAt !== undefined && { countdownEndsAt }),
    ...(official && { official: true }),
    ...((host || official) && { choices: vote.choices.map(choice => ({ ...choice })) }),
    ...(host && { voterIds: [...vote.voterIds] }),
    ...((host || official || stage === 'locked' || kind === 'lilmonsta') && { counts: pointingCounts(vote) }) };
}

function requireOpenDay(room) {
  requireCondition(room.phase === 'day' && !room.dayClosed, 409, 'Nominations are closed.');
}

function requireNoRiot(room) {
  requireCondition(!room.riot, 409, 'Finish the Riot nominations first.');
}

function nominationsAreOpen(room) {
  // Older saves already in the nomination stage retain their place.
  return room.phase === 'day' && !room.dayClosed && (room.nominationsOpen ??
    Boolean((room.nomination && room.nomination.kind !== 'exile')
      || room.ballotHistory.some(ballot => ballot.day === room.day && ballot.kind !== 'exile')));
}

function openingNominations(room) {
  requireOpenDay(room);
  requireNoRiot(room);
  requireNoBallot(room);
  room.nominationsOpen = true;
  room.timerEndsAt = null;
  clearVoiceChats(room);
}

function votingThreshold(room) {
  const living = seatedPlayers(room).filter(player => player.alive).length;
  return Math.max(1, Math.ceil(living / 2));
}

function bansheeVote(player) {
  return !player.alive && player.roleId === 'banshee' && player.bansheeActive === true && !player.vacant;
}

function voterEligible(nomination, player) {
  if (player.vacant) return false;
  if (nomination.kind === 'exile') return true;
  if (nomination.voudonId) return !player.alive || player.id === nomination.voudonId;
  return player.alive || player.deadVote || bansheeVote(player);
}

function abilitySuppressed(room, player) {
  return room.reminders.some(note => !note.flipped && note.playerId === player.id && /^(drunk|poisoned|no ability)$/iu.test(note.text));
}

function riotLivingPlayers(room) {
  return seatedPlayers(room).filter(player => (player.alive || player.registersAsDead) && !isTraveller(room, player));
}

function canStartRiot(room) {
  if (room.phase !== 'day' || room.day !== 3 || room.dayClosed || room.riot || room.nomination || room.pointingVote
      || room.block || room.ballotHistory.some(ballot => ballot.day === room.day && ballot.kind !== 'exile')
      || findRole(room, 'riot')?.team !== 'demon') return false;
  const living = riotLivingPlayers(room);
  return living.length > 2 && living.some(player => actualRoleId(room, player) === 'riot' && !abilitySuppressed(room, player));
}

function startRiot(room, { gameId }) {
  requireCondition(gameId === currentGameId(room), 409, 'The game has changed. Review the current day.');
  requireCondition(canStartRiot(room), 409, 'Start Riot nominations on Day 3 with an active Riot before an ordinary ballot.');
  openingNominations(room);
  room.riot = { turnId: randomUUID(), nextNominatorId: null, deadlineAt: null, lastNomination: null, suggestedWinner: null };
  announceTownEvent(room, { kind: 'riot', day: room.day, fromName: 'Riot nominations', text: 'Riot nominations have started.' });
}

function currentRiotTurn(room, { gameId, turnId }) {
  requireOpenDay(room);
  const riot = room.riot;
  requireCondition(gameId === currentGameId(room) && riot && turnId === riot.turnId, 409,
    'The Riot nomination turn has changed. Review the current nomination.');
  return riot;
}

function riotNominate(room, { gameId, turnId, nominatorId, playerId }) {
  const riot = currentRiotTurn(room, { gameId, turnId });
  requireCondition(!riot.suggestedWinner, 409, 'Confirm the Riot result before making another nomination.');
  requireNoBallot(room);
  const nominee = findOccupiedPlayer(room, playerId);
  requireCondition(room.seats.includes(nominee.id) && nominee.alive && !isTraveller(room, nominee), 400,
    'Choose a living player who is not a Traveller.');

  let nominatorName = 'Storyteller';
  if (nominatorId === null) {
    requireCondition(riot.deadlineAt === null || Date.now() >= riot.deadlineAt, 409,
      'Give the newly dead player time to nominate before taking over.');
  } else {
    const nominator = findOccupiedPlayer(room, nominatorId);
    const eligible = riot.nextNominatorId === null ? nominator.alive : !nominator.alive && nominator.id === riot.nextNominatorId;
    requireCondition(room.seats.includes(nominator.id) && eligible, 403,
      riot.nextNominatorId === null ? 'Choose a living opening nominator.' : 'Only the player who just died can nominate next.');
    nominatorName = playerSeatName(room, nominator);
  }

  changeLife(room, nominee, false);
  const nomineeName = playerSeatName(room, nominee);
  announceTownEvent(room, { kind: 'riot', day: room.day, fromName: 'Riot nomination',
    text: `${nominatorName} nominates ${nomineeName}. ${nomineeName} dies.` });

  const living = riotLivingPlayers(room);
  const suggestedWinner = !living.some(player => actualRoleId(room, player) === 'riot') ? 'good'
    : living.length <= 2 ? 'evil' : null;
  room.riot = { turnId: randomUUID(), suggestedWinner,
    nextNominatorId: suggestedWinner ? null : nominee.id, deadlineAt: suggestedWinner ? null : Date.now() + RIOT_NOMINATION_MS,
    lastNomination: { nominatorId, nominatorName, nomineeId: nominee.id, nomineeName } };
}

function finishRiot(room, { gameId, turnId, winner }) {
  const riot = currentRiotTurn(room, { gameId, turnId });
  requireCondition(riot.suggestedWinner && winner === riot.suggestedWinner, 409, 'Confirm the current Riot result.');
  closeDay(room, null);
  setPhase(room, { phase: 'ended', winner });
}

function livingLegion(room) {
  return seatedPlayers(room).filter(player => player.alive && actualRoleId(room, player) === 'legion');
}

function voteSuggestions(room) {
  const players = seatedPlayers(room);
  const effective = player => player.alive && !player.vacant && !abilitySuppressed(room, player);
  const sources = new Map(players.filter(effective).flatMap(player => {
    const role = findRole(room, actualRoleId(room, player));
    return role ? [[role.id, { ...role, ...catalogRoleMetadata(role) }]] : [];
  }));
  const secret = [...sources.values()].some(role => role.special?.some(effect => effect.type === 'vote' && effect.name === 'hidden'));
  const weights = new Map();
  for (const reminder of room.reminders) {
    if (reminder.flipped || !room.seats.includes(reminder.playerId)) continue;
    const role = sources.get(reminder.sourceRoleId);
    const multiplier = role?.special?.find(effect => effect.type === 'vote' && effect.name === 'multiplier')?.value;
    if (!Number.isInteger(multiplier)) continue;
    const current = weights.get(reminder.playerId) ?? 1;
    weights.set(reminder.playerId, current * multiplier);
  }
  const voudonId = players.find(player => effective(player) && player.roleId === 'voudon')?.id;
  return { secret, voudonId, weights: [...weights].filter(([, weight]) => Math.abs(weight) <= MAX_SEATS)
    .map(([playerId, weight]) => ({ playerId, weight })) };
}

function setBanshee(room, { playerId, active }, actor) {
  requireCondition(room.phase === 'day', 409, 'Confirm the Banshee after the death has been announced.');
  requireNoBallot(room);
  requireBoolean(active, 'Banshee setting');
  const player = findOccupiedPlayer(room, playerId);
  requireCondition(actualRoleId(room, player) === 'banshee' && !player.alive, 400, 'Choose the dead Banshee.');
  if (active && !player.bansheeAnnounced) {
    player.bansheeAnnounced = true;
    announce(room, { text: player.name + ' was the Banshee and now has their ability.' }, actor);
  }
  player.bansheeActive = active;
}

function setExecutionHighscore(room, { score }) {
  requireOpenDay(room);
  requireNoRiot(room);
  requireNoBallot(room);
  requireCondition(score === null || Number.isInteger(score) && score >= 0 && score <= 2 * MAX_SEATS ** 2,
    400, 'Enter a valid execution highscore.');
  for (const state of [room, room.legionPublicExecution].filter(Boolean)) {
    if (score === null) delete state.executionHighscore;
    else state.executionHighscore = score;
  }
}

function openButcherNomination(room, { playerId }) {
  requireCondition(room.phase === 'day' && room.dayClosed && room.lastExecution?.day === room.day && !room.butcher,
    409, 'The Butcher can make one extra nomination after today’s ordinary execution.');
  requireNoBallot(room);
  const player = findOccupiedPlayer(room, playerId);
  requireCondition(player.alive && player.roleId === 'butcher', 400, 'Choose the living Butcher.');
  room.butcher = { playerId, used: false };
  room.dayClosed = false;
  room.nominationsOpen = true;
  room.block = null;
  delete room.executionHighscore;
  delete room.legionPublicExecution;
}

function retain(list, item, limit) {
  list.push(item);
  if (list.length > limit) list.shift();
}

function newSeatSlot(playerId = null) {
  return { id: randomUUID(), playerId };
}

function requireLobbySeats(room) {
  requireCondition(room.phase === 'lobby', 409, 'Seats can be changed in the lobby.');
}

function requireFilledSeatsForDeal(room) {
  requireCondition(!room.seatSlots?.some(({ playerId }) => playerId === null), 409,
    'Fill every seat or remove unused seats before sending characters.');
}

function syncSeatOrder(room) {
  room.seats = room.seatSlots.map(({ playerId }) => playerId).filter(id => id !== null);
}

function gatherSeats(room) {
  requireLobbySeats(room);
  room.seatSlots ??= room.seats.map(id => newSeatSlot(id));
}

function addSeat(room) {
  requireLobbySeats(room);
  requireCondition((room.seatSlots?.length ?? room.seats.length) < MAX_SEATS, 409, `This room already has ${MAX_SEATS} seats.`);
  gatherSeats(room);
  room.seatSlots.push(newSeatSlot());
}

function setSeatCount(room, { count }) {
  requireLobbySeats(room);
  requireCondition(Number.isInteger(count) && count >= 0 && count <= MAX_SEATS,
    400, `Choose a whole-number seat count from 0 to ${MAX_SEATS}.`);
  requireCondition(count >= room.seats.length, 409, 'Keep at least one seat for every seated player.');
  gatherSeats(room);
  const slots = room.seatSlots;
  while (slots.length < count) slots.push(newSeatSlot());
  for (let index = slots.length - 1; slots.length > count; index--) {
    if (slots[index].playerId === null) slots.splice(index, 1);
  }
}

function findSeat(room, seatId) {
  const seat = room.seatSlots?.find(({ id }) => id === seatId);
  requireCondition(seat, 409, 'That seat is no longer available.');
  return seat;
}

function checkedSeat(room, seatId, expectedPlayerId) {
  const seat = findSeat(room, seatId);
  requireCondition(seat.playerId === expectedPlayerId, 409, 'That seat has changed. Check the current seating and try again.');
  return seat;
}

function emptySeat(room, { seatId, expectedPlayerId, gameId, expectedOccupancyId }) {
  if (isActiveGame(room)) {
    requireCondition(seatId === expectedPlayerId, 409, 'That seat has changed. Check the current seating and try again.');
    return vacateSeat(room, findOccupiedPlayer(room, seatId), { gameId, expectedOccupancyId });
  }
  requireLobbySeats(room);
  const seat = checkedSeat(room, seatId, expectedPlayerId);
  if (seat.playerId !== null) releaseSeat(room, findPlayer(room, seat.playerId));
}

function removeSeat(room, action) {
  requireLobbySeats(room);
  emptySeat(room, action);
  room.seatSlots = room.seatSlots.filter(({ id }) => id !== action.seatId);
}

function clearSeats(room, { emptyOnly }, offlinePlayerIds) {
  requireLobbySeats(room);
  requireBoolean(emptyOnly, 'Empty seats only');
  gatherSeats(room);
  for (const playerId of room.seats) {
    if (!emptyOnly || offlinePlayerIds?.has(playerId)) releaseSeat(room, findPlayer(room, playerId));
  }
  room.seatSlots = room.seatSlots.filter(({ playerId }) => playerId !== null);
}

function moveSeat(room, { seatId, targetId, mode, expectedPlayerId, expectedTargetPlayerId }) {
  requireLobbySeats(room);
  requireCondition(mode === 'after' || mode === 'swap', 400, 'Choose how to move the seat.');
  const seat = checkedSeat(room, seatId, expectedPlayerId);
  const target = checkedSeat(room, targetId, expectedTargetPlayerId);
  if (seat === target) return;
  const slots = room.seatSlots;
  const from = slots.indexOf(seat);
  if (mode === 'swap') {
    const to = slots.indexOf(target);
    [slots[from], slots[to]] = [slots[to], slots[from]];
  } else {
    slots.splice(from, 1);
    slots.splice(slots.indexOf(target) + 1, 0, seat);
  }
  syncSeatOrder(room);
}

function shuffled(values) {
  const result = [...values];
  for (let i = result.length - 1; i > 0; i--) {
    const j = randomInt(i + 1);
    [result[i], result[j]] = [result[j], result[i]];
  }
  return result;
}

function shuffleSeats(room) {
  requireLobbySeats(room);
  if (room.seatSlots) {
    room.seatSlots = shuffled(room.seatSlots);
    syncSeatOrder(room);
  } else room.seats = shuffled(room.seats);
}

function sit(room, member, { seatId }) {
  if (isActiveGame(room) && seatId !== undefined) return claimActiveSeat(room, member, seatId);
  requireCondition(room.phase === 'lobby', 409, 'Seats can be taken in the lobby.');
  requireCondition(member.kind === 'spectator', 409, 'Only a spectator can take a seat.');
  requireSeatEligibility(room, member);
  requireCondition(room.seats.length < MAX_SEATS, 409, 'All seats are taken.');
  if (room.seatSlots || seatId !== undefined) {
    const seat = findSeat(room, seatId);
    requireCondition(seat.playerId === null, 409, 'That seat is already taken.');
    seat.playerId = member.id;
    syncSeatOrder(room);
  } else room.seats.push(member.id);
  member.kind = 'player';
  delete member.travellerRequest;
  delete member.storytellerInvite;
}

function isActiveGame(room) {
  return room.phase === 'day' || room.phase === 'night';
}

function playerSeatName(room, player) {
  return player.vacant ? 'Seat ' + (room.seats.indexOf(player.id) + 1) : player.name;
}

const seatStateFields = ['roleId', 'shownRoleId', 'alignment', 'shownAlignment', 'alive', 'deadVote',
  'registersAsDead', 'bansheeActive', 'bansheeAnnounced', 'torIdentity'];

function transferSeatState(room, source, target) {
  for (const field of seatStateFields) target[field] = source[field];
  const index = room.seats.indexOf(source.id);
  if (room.nightDone.includes(source.id)) {
    const names = room.nightWakeNames ??= {};
    names[target.id] = names[source.id] ?? playerSeatName(room, source);
    delete names[source.id];
  }
  room.seats[index] = target.id;
  const slot = room.seatSlots?.find(({ playerId }) => playerId === source.id);
  if (slot) slot.playerId = target.id;

  // Current rules follow the seat. Completed ballots and private communications retain their original identities.
  for (const field of ['nominators', 'nominees', 'secretGhostVotes', 'nightDone', 'nightSkipped', 'apparentDeathsToday']) {
    const ids = room[field];
    if (ids) room[field] = ids.map(id => id === source.id ? target.id : id);
  }
  if (room.butcher?.playerId === source.id) room.butcher.playerId = target.id;
  if (room.nightLife?.[source.id]) {
    room.nightLife[target.id] = room.nightLife[source.id];
    delete room.nightLife[source.id];
  }
  for (const record of [...room.reminders, room.block, room.legionPublicExecution?.block, room.lilMonstaResult]) {
    if (record?.playerId === source.id) record.playerId = target.id;
  }
  const { riot } = room;
  if (riot && !riot.suggestedWinner) {
    if (riot.nextNominatorId === source.id) riot.nextNominatorId = target.id;
    // Refresh the turn because its eligible occupants changed.
    riot.turnId = randomUUID();
  }
}

function claimActiveSeat(room, member, seatId) {
  requireNoBallot(room);
  requireCondition(member.kind === 'spectator', 409, 'Only a spectator can take a seat.');
  requireSeatEligibility(room, member);
  const vacancy = room.vacantPlayers?.find(({ id }) => id === seatId);
  requireCondition(vacancy, 409, 'That seat is no longer available.');
  member.kind = 'player';
  member.occupancyId = randomUUID();
  delete member.travellerRequest;
  delete member.storytellerInvite;
  transferSeatState(room, vacancy, member);
  room.vacantPlayers = room.vacantPlayers.filter(candidate => candidate !== vacancy);
}

function vacateSeat(room, member, { gameId, expectedOccupancyId }) {
  requireCondition(member.kind === 'player', 409, 'Only a seated player can leave a seat.');
  if (gameId !== undefined || isActiveGame(room)) {
    requireCondition(gameId === (room.gameId ?? room.createdAt ?? room.code), 409, 'The game has changed. Check the seat again.');
  }
  if (isActiveGame(room)) {
    requireNoBallot(room);
    requireCondition(expectedOccupancyId === (member.occupancyId ?? member.id), 409,
      'That seat has changed. Check the current seating and try again.');
    requireCondition(!isTraveller(room, member), 409, 'Travellers leave play by travelling out.');
    removeFromNightChat(room, member.id);
    removeFromVoice(room, member.id);
    const vacancy = { id: randomUUID(), name: 'Seat ' + (room.seats.indexOf(member.id) + 1), kind: 'player', vacant: true };
    transferSeatState(room, member, vacancy);
    (room.vacantPlayers ??= []).push(vacancy);
    room.nightPrompts = (room.nightPrompts ?? []).filter(prompt => prompt.playerId !== member.id);
    room.bluffs = (room.bluffs ?? []).filter(bluffs => bluffs.playerId !== member.id);
    clearRole(member);
    delete member.wraithContacts;
    delete member.registersAsDead;
    delete member.occupancyId;
    Object.assign(member, { kind: 'spectator', alive: true, deadVote: false });
    return;
  }
  requireLobbySeats(room);
  releaseSeat(room, member);
}

function isTraveller(room, member) {
  return findRole(room, member.roleId)?.team === 'traveller';
}

function chooseTraveller(room, roleId) {
  const role = travellersForScript(room.script).find(candidate => candidate.id === roleId);
  requireCondition(role, 400, 'Choose a Traveller character available in this game.');
  return role;
}

function requireUnusedTraveller(room, roleId, except) {
  requireCondition(!room.members.some(member => member !== except && member.kind === 'player' && member.roleId === roleId),
    409, 'That Traveller character is already in play.');
}

function requestTraveller(room, member, { roleId }) {
  requireCondition(room.phase !== 'ended', 409, 'This game has ended.');
  requireCondition(member.kind === 'spectator', 409, 'Only a spectator can request to travel in.');
  requireSeatEligibility(room, member);
  if (roleId === null) delete member.travellerRequest;
  else {
    const role = chooseTraveller(room, roleId);
    requireUnusedTraveller(room, role.id);
    member.travellerRequest = role.id;
  }
}

function seatTraveller(room, { playerId, roleId, alignment, afterId, expectedRequest }) {
  requireCondition(room.phase !== 'ended', 409, 'This game has ended.');
  requireNoBallot(room);
  const player = findMember(room, playerId);
  requireCondition(player.kind === 'spectator', 409, 'Choose a spectator to travel in.');
  requireSeatEligibility(room, player);
  if (expectedRequest !== undefined) {
    requireCondition(typeof expectedRequest === 'string' && player.travellerRequest === expectedRequest, 409,
      'The Traveller request changed. Review the spectator’s request before seating them.');
  }
  requireCondition(room.seats.length < MAX_SEATS, 409, 'All seats are taken.');
  const role = chooseTraveller(room, roleId);
  requireUnusedTraveller(room, role.id);
  requireCondition(['good', 'evil'].includes(alignment), 400, 'Choose good or evil alignment.');
  const after = afterId == null ? room.seats.length - 1 : room.seats.indexOf(afterId);
  requireCondition(afterId == null || after >= 0, 400, 'Choose a current seat.');
  Object.assign(player, {
    kind: 'player', roleId: role.id, shownRoleId: role.id, alignment, shownAlignment: alignment,
    alive: true, deadVote: false, travellerFirstNightDay: room.day, occupancyId: randomUUID(),
  });
  delete player.travellerRequest;
  delete player.storytellerInvite;
  if (room.seatSlots) {
    const slots = room.seatSlots;
    const previousPlayerId = room.seats[after];
    const index = slots.findIndex(({ playerId }) => playerId === previousPlayerId) + 1;
    const vacancy = slots[index]?.playerId === null ? slots[index] : slots.find(({ playerId }) => playerId === null);
    if (vacancy) slots.splice(slots.indexOf(vacancy), 1);
    const seat = vacancy ?? newSeatSlot();
    seat.playerId = player.id;
    slots.splice(slots.findIndex(({ playerId }) => playerId === previousPlayerId) + 1, 0, seat);
    syncSeatOrder(room);
  } else room.seats.splice(after + 1, 0, player.id);
}

function travelOut(room, player) {
  requireNoBallot(room);
  requireCondition(room.phase !== 'ended', 409, 'This game has ended.');
  requireCondition(player.kind === 'player' && isTraveller(room, player), 400, 'Choose a seated Traveller.');
  releaseSeat(room, player);
}

function clearSeatState(room, playerId) {
  removeFromNightChat(room, playerId);
  removeFromVoice(room, playerId);
  const seat = room.seatSlots?.find(seat => seat.playerId === playerId);
  if (seat) seat.playerId = null;
  room.seats = room.seats.filter(id => id !== playerId);
  room.reminders = room.reminders.filter(reminder => reminder.playerId !== playerId);
  clearNightStep(room, playerId);
  room.nightPrompts = (room.nightPrompts ?? []).filter(prompt => prompt.playerId !== playerId);
  room.bluffs = (room.bluffs ?? []).filter(bluffs => bluffs.playerId !== playerId);
  if (room.nightLife) delete room.nightLife[playerId];
}

function releaseSeat(room, player) {
  clearSeatState(room, player.id);
  clearRole(player);
  delete player.wraithContacts;
  delete player.registersAsDead;
  delete player.occupancyId;
  Object.assign(player, { kind: 'spectator', alive: true, deadVote: false });
}

function setSeatOrder(room, ids) {
  if (room.seatSlots) {
    const occupied = new Map(room.seatSlots.map(seat => [seat.playerId, seat]));
    let index = 0;
    room.seatSlots = room.seatSlots.map(seat => seat.playerId === null ? seat : occupied.get(ids[index++]));
  }
  room.seats = [...ids];
}

function orderSeats(room, { ids }) {
  requireNoBallot(room);
  requireCondition(
    Array.isArray(ids) && ids.length === room.seats.length && new Set(ids).size === ids.length
      && ids.every((id) => room.seats.includes(id)),
    400,
    'Supply every current seat exactly once.',
  );
  setSeatOrder(room, ids);
}

const shownCharacterErrors = {
  drunk: 'Choose the Townsfolk role the Drunk sees.',
  lunatic: 'Choose the Demon role the Lunatic sees.',
};

function roleAssignment(room, player, { roleId, shownRoleId, alignment, shownAlignment }, { draft = false } = {}) {
  const wasTraveller = isTraveller(room, player);
  if (roleId === null) {
    requireCondition(!wasTraveller || room.phase === 'lobby', 409, 'Use Travel out to leave a Traveller seat.');
    return { roleId: null, shownRoleId: null, alignment: null, shownAlignment: null };
  }
  const role = playableRole(room, roleId);
  const shownRole = shownRoleId == null ? role : playableRole(room, shownRoleId);
  const isTravellerRole = role.team === 'traveller';
  requireCondition(room.phase === 'lobby' || wasTraveller === isTravellerRole, 409,
    'Seat a spectator as a Traveller during play.');
  requireCondition(isTravellerRole ? shownRole.id === role.id : shownRole.team !== 'traveller', 400,
    'Travellers show their actual character.');
  if (isTravellerRole) {
    requireUnusedTraveller(room, role.id, player);
  }
  const shownTeams = shownCharacterTeams(role.id);
  const pending = draft && shownTeams && shownRoleId == null;
  if (!pending && shownTeams) {
    requireCondition(shownTeams.includes(shownRole.team), 400, shownCharacterErrors[role.id]);
  }
  const realAlignment = readAlignment(alignment, wasTraveller && isTravellerRole
    ? player.alignment ?? alignmentOf(role) : alignmentOf(role));
  if (pending) return { roleId: role.id, shownRoleId: null, alignment: realAlignment, shownAlignment: null };
  const usualShownAlignment = shownRole.id === role.id ? realAlignment : alignmentOf(shownRole);
  const visibleAlignment = readAlignment(shownAlignment, shownRole.id === 'ogre' ? null : usualShownAlignment);
  return { roleId: role.id, shownRoleId: shownRole.id, alignment: realAlignment,
    shownAlignment: isTravellerRole ? realAlignment : visibleAlignment };
}

function assignRole(room, fields) {
  requireNoRiot(room);
  requireNoBallot(room);
  const player = findPlayer(room, fields.playerId);
  const assignment = roleAssignment(room, player, fields);
  const wasTraveller = isTraveller(room, player);
  const willTravel = findRole(room, assignment.roleId)?.team === 'traveller';
  if (room.phase === 'lobby') {
    requireSetupRoles(room, [assignment.roleId]);
    if (!wasTraveller && (room.roleDraft || activeNpcIds(room).includes('gardener'))) {
      requireCondition(!room.roleDraft && willTravel, 409, 'Edit regular characters in Character setup.');
    }
    if (assignment.roleId !== null && !willTravel && !isDeepStrictEqual(assignment, readCurrentAssignment(player))) {
      requireFilledSeatsForDeal(room);
    }
  }
  if (willTravel) {
    if (!wasTraveller || player.roleId !== assignment.roleId) player.travellerFirstNightDay = room.day;
  } else if (assignment.roleId === null) clearRole(player);
  else delete player.travellerFirstNightDay;
  Object.assign(player, assignment);
  if (!isWraithObserver(room, player)) delete player.wraithNight;
  clearNightStep(room, player.id);
}

function coreRoleSeats(room) {
  return seatedPlayers(room).filter(player => !player.vacant && !isTraveller(room, player));
}

function readRoleBag(room, roleIds, count) {
  requireCondition(Array.isArray(roleIds) && roleIds.length === count && roleIds.length > 0, 400,
    'Choose one role per non-Traveller seat.');
  const roles = roleIds.map(id => {
    const role = playableRole(room, id);
    return { ...role, ...catalogRoleMetadata(role) };
  });
  requireCondition(roles.every(role => role.team !== 'traveller'), 400, 'Assign Travellers separately from the role bag.');
  requireSetupRoles(room, roleIds);
  for (const role of roles) {
    const restriction = bagRoleRestriction(role);
    requireCondition(!restriction, 400, restriction);
  }
  const duplicateError = duplicateBagRoleError(roles, activeNpcs(room));
  requireCondition(!duplicateError, 400, duplicateError);
  return shuffled(roles);
}

function readCurrentAssignment({ roleId, shownRoleId, alignment, shownAlignment }) {
  return { roleId, shownRoleId, alignment, shownAlignment };
}

function draftMatchesSeats(room, draft = room.roleDraft) {
  const seats = coreRoleSeats(room);
  return seats.length === draft.assignments.length
    && seats.every(player => draft.assignments.some(entry => entry.playerId === player.id));
}

function beginRoleDraft(room, { roleIds } = {}) {
  requireCondition(room.phase === 'lobby', 409, 'Prepare characters in the lobby.');
  requireCondition(!room.roleDraft, 409, 'Send or discard the assignments under review first.');
  const players = coreRoleSeats(room);
  requireCondition(players.length, 409, 'Seat a regular player before assigning characters.');
  const bag = roleIds === undefined ? null : readRoleBag(room, roleIds, players.length);
  room.roleDraft = {
    version: randomUUID(),
    ...(bag && { selectedRoleIds: [...roleIds] }),
    assignments: players.map((player, index) => ({
      playerId: player.id,
      ...(bag ? roleAssignment(room, player, { roleId: bag[index].id }) : readCurrentAssignment(player)),
    })),
  };
}

function reviewedDraft(room, version) {
  requireCondition(room.phase === 'lobby' && room.roleDraft?.version === version && room.roleDraft, 409,
    'The assignments changed. Review the latest choices first.');
  return room.roleDraft;
}

function assignDraftRole(room, { version, playerId, ...fields }) {
  const draft = reviewedDraft(room, version);
  requireCondition(draftMatchesSeats(room, draft), 409, 'The seats changed. Return to character selection and start again.');
  const player = findOccupiedPlayer(room, playerId);
  const entry = draft.assignments.find(assignment => assignment.playerId === playerId);
  requireCondition(entry, 400, 'Choose a regular seat in Character setup.');
  if (entry.roleId === 'marionette' && entry.shownRoleId == null && fields.roleId === entry.roleId) {
    requireCondition(fields.shownRoleId != null, 400, 'Choose the character the Marionette sees.');
  }
  const assignment = roleAssignment(room, player, fields, { draft: true });
  requireCondition(findRole(room, assignment.roleId)?.team !== 'traveller', 400, 'Use the Travellers section to assign a Traveller.');
  Object.assign(entry, assignment);
  draft.version = randomUUID();
}

function sendRoleDraft(room, { version }) {
  const draft = reviewedDraft(room, version);
  requireCondition(draftMatchesSeats(room, draft), 409, 'The seats changed. Return to character selection and start again.');
  requireFilledSeatsForDeal(room);
  requireCondition(draft.assignments.every(entry => entry.roleId), 409, 'Assign a character to every seat before sending.');
  requireSetupRoles(room, draft.assignments.map(entry => entry.roleId));
  const assignments = draft.assignments.map(({ playerId, ...entry }) => {
    const player = findOccupiedPlayer(room, playerId);
    requireCondition(entry.shownRoleId != null || (!shownCharacterTeams(entry.roleId) && entry.roleId !== 'marionette'), 409,
      'Choose the character each Drunk, Lunatic or Marionette sees before sending.');
    return [player, roleAssignment(room, player, entry)];
  });
  for (const [player, assignment] of assignments) {
    Object.assign(player, assignment);
    clearNightStep(room, player.id);
  }
  delete room.roleDraft;
}

function discardRoleDraft(room, { version }) {
  reviewedDraft(room, version);
  delete room.roleDraft;
}

function dealRoles(room, { roleIds }) {
  requireCondition(room.phase === 'lobby', 409, 'Deal roles in the lobby.');
  requireCondition(!room.roleDraft && !activeNpcIds(room).includes('gardener'), 409, 'Review and send characters from Character setup.');
  requireFilledSeatsForDeal(room);
  const players = coreRoleSeats(room);
  const bag = readRoleBag(room, roleIds, players.length);
  for (const [index, player] of players.entries()) {
    Object.assign(player, roleAssignment(room, player, { roleId: bag[index].id }));
  }
}

function isLilMonstaSetup(room) {
  const demons = room.script.roles.filter(role => role.team === 'demon');
  return room.setupDemon === LIL_MONSTA || demons.length === 1 && demons[0].id === LIL_MONSTA;
}

function isLilMonstaInPlay(room) {
  return isLilMonstaSetup(room) || Boolean(babysitterId(room));
}

function requireSetupRoles(room, roleIds) {
  if (room.setupDemon !== LIL_MONSTA) return;
  requireCondition(!roleIds.some(id => findRole(room, id)?.team === 'demon'), 409,
    'Lil’ Monsta replaces the Demon token. Remove assigned Demons or select Ordinary Demon setup.');
}

function setSetupDemon(room, { roleId }) {
  requireCondition(room.phase === 'lobby', 409, 'Choose the setup in the lobby.');
  const demons = room.script.roles.filter(role => role.team === 'demon');
  requireCondition(demons.length > 1 && demons.some(role => role.id === LIL_MONSTA)
    && (roleId === null || roleId === LIL_MONSTA), 400, 'Choose the ordinary or Lil’ Monsta setup for this script.');
  if (room.roleDraft && room.setupDemon !== roleId) room.roleDraft.version = randomUUID();
  room.setupDemon = roleId;
}

function setPhase(room, { phase, winner = null, reviewedNightPromptIds }) {
  requireCondition(['day', 'night', 'ended'].includes(phase), 400, 'Choose day, night or ended.');
  requireCondition(winner === null || (phase === 'ended' && ['good', 'evil'].includes(winner)), 400,
    'Choose Good or Evil as the winner when ending the game.');
  requireCondition(room.phase !== 'ended', 409, 'Reset the game to play again.');
  requireNoBallot(room);
  if (phase === room.phase) return;
  if (phase === 'night' && room.phase === 'day' && !room.dayClosed) {
    requireCondition(!room.block?.playerId, 409, 'Resolve the player on the block before beginning night.');
    closeDay(room, null);
  }
  if (room.phase === 'lobby' && phase !== 'ended') {
    requireCondition(!room.roleDraft, 409, 'Send or discard the assignments in Character setup before starting.');
    const seated = room.seats.map(id => findPlayer(room, id));
    requireSetupRoles(room, seated.map(player => player.roleId));
    requireCondition(seated.filter(player => !isTraveller(room, player)).length >= 5, 409,
      'Seat at least 5 players before starting.');
    requireCondition(seated.every(player => player.roleId), 409,
      'Assign a role to every seated player before starting the game.');
    if (findRole(room, 'leviathan')) room.leviathanGoodExecutions = 0;
  }
  const dawn = room.phase === 'night' && phase === 'day';
  if (dawn && reviewedNightPromptIds !== undefined) {
    requireCondition(Array.isArray(reviewedNightPromptIds), 400, 'Invalid night prompt review.');
    requireCondition(!(room.nightPrompts ?? []).some(prompt =>
      prompt.response === null && !reviewedNightPromptIds.includes(prompt.id)), 409,
    'Another night prompt is awaiting a reply. Review the night prompts before beginning day.');
  }
  if (room.phase === 'lobby' || phase === 'night' || room.phase === 'night') room.voiceEpoch = randomUUID();
  if (room.phase === 'night') {
    const prompts = currentNightHistoryPrompts(room);
    const wakes = currentNightHistoryWakes(room);
    if (prompts.length || wakes.length) (room.nightHistory ??= []).push({ night: room.day + 1, prompts, wakes });
  }
  if (dawn) announceDawn(room);
  room.phase = phase;
  delete room.riot;
  if (phase === 'ended') {
    room.winner = winner;
    announceTownEvent(room, { kind: 'game-result', day: room.day, fromName: 'Game result',
      text: winner === 'good' ? 'Good wins.' : winner === 'evil' ? 'Evil wins.' : 'The game ended without a declared winner.' });
  }
  room.timerEndsAt = null;
  room.nightLife = {};
  room.nightPrompts = [];
  room.nightWakeNames = {};
  for (const member of room.members) {
    delete member.wraithNight;
    delete member.wraithContacts;
  }
  room.lilMonstaResult = null;
  delete room.voice;
  delete room.nightVoice;
  if (phase === 'night') {
    room.nightDone = [];
    room.nightSkipped = [];
  }
  if (phase === 'day') {
    room.day++;
    room.dayDeath = false;
    delete room.apparentDeathsToday;
    delete room.butcher;
    delete room.executionHighscore;
    delete room.legionPublicExecution;
    Object.assign(room, { dayClosed: false, nominationsOpen: false, block: null, nominators: [], nominees: [] });
  }
  if (phase === 'day' || phase === 'ended') delete room.secretGhostVotes;
  if (phase === 'day') delete room.secretVoteDay;
}

function resetGame(room) {
  if (room.vacantPlayers?.length) {
    const vacancies = new Set(room.vacantPlayers.map(({ id }) => id));
    room.seats = room.seats.filter(id => !vacancies.has(id));
    for (const slot of room.seatSlots ?? []) {
      if (vacancies.has(slot.playerId)) slot.playerId = null;
    }
  }
  delete room.vacantPlayers;
  delete room.revealedSeatIds;
  delete room.butcher;
  delete room.executionHighscore;
  delete room.legionPublicExecution;
  delete room.riot;
  Object.assign(room, gameState());
  delete room.apparentDeathsToday;
  delete room.fiddlerEnabled;
  delete room.activeNpcIds;
  delete room.ferrymanDay;
  delete room.roleDraft;
  delete room.setupDemon;
  delete room.boomdandyDay;
  delete room.boomdandyExecutionDay;
  delete room.leviathanGoodExecutions;
  room.nightLife = {};
  room.chat = [];
  delete room.voice;
  delete room.nightVoice;
  delete room.secretGhostVotes;
  delete room.secretVoteDay;
  room.voiceEpoch = randomUUID();
  for (const member of room.members) {
    clearRole(member);
    delete member.wraithContacts;
    delete member.occupancyId;
    delete member.bansheeActive;
    delete member.bansheeAnnounced;
    delete member.registersAsDead;
    member.alive = true;
    member.deadVote = false;
  }
}

function clearGrimoire(room) {
  requireCondition(room.phase === 'lobby' || room.phase === 'ended', 409,
    'Clear the Grimoire before play or after the game has ended.');
  const chat = room.chat;
  resetGame(room);
  room.chat = chat;
}

function revealCharacter(room, player) {
  const roleId = actualRoleId(room, player);
  if (roleId === player.roleId) return;
  player.shownRoleId ??= player.roleId;
  player.roleId = roleId;
}

function revealSeat(room, { playerId }) {
  requireCondition(room.phase === 'ended', 409, 'End the game before revealing roles.');
  const player = findPlayer(room, playerId);
  requireCondition(player.roleId, 400, 'This seat has no character to reveal.');
  if (room.rolesRevealed || room.revealedSeatIds?.includes(playerId)) return;
  revealCharacter(room, player);
  (room.revealedSeatIds ??= []).push(playerId);
  if (seatedPlayers(room).every(seat => !seat.roleId || room.revealedSeatIds.includes(seat.id))) {
    room.rolesRevealed = true;
    delete room.revealedSeatIds;
  }
}

function exileTargets(room) {
  return room.ballotHistory
    .filter(ballot => ballot.kind === 'exile' && ballot.day === room.day)
    .map(ballot => ballot.nomineeId);
}

function clockwiseSeats(room, playerId, includePlayer = false) {
  const start = room.seats.indexOf(playerId) + (includePlayer ? 0 : 1);
  return [...room.seats.slice(start), ...room.seats.slice(0, start)];
}

function startExile(room, actor, { playerId, nominatorId }) {
  requireCondition(room.phase === 'day', 409, 'Call for an exile during the day.');
  requireNoRiot(room);
  requireNoBallot(room);
  const requester = actor.kind === 'host' ? findOccupiedPlayer(room, nominatorId) : actor;
  requireCondition(requester.kind === 'player' && room.seats.includes(requester.id), 403,
    'Only seated players can call for an exile.');
  const traveller = findPlayer(room, playerId);
  requireCondition(traveller.alive && isTraveller(room, traveller), 400, 'Choose a living Traveller.');
  requireCondition(!exileTargets(room).includes(traveller.id), 409, 'That Traveller has already faced exile today.');
  room.nomination = {
    id: randomUUID(), kind: 'exile', day: room.day, nominatorId: requester.id, nomineeId: traveller.id,
    stage: 'defence', threshold: Math.ceil(room.seats.length / 2), order: clockwiseSeats(room, traveller.id), ballots: [], votes: 0,
  };
  clearVoiceChats(room);
}

function finishExile(room, nomination, outcome) {
  nomination.exileOutcome = outcome;
  retain(room.ballotHistory, nomination, MAX_BALLOTS);
  room.nomination = null;
}

function finishExileBallot(room, nomination) {
  if (nomination.votes < nomination.threshold) finishExile(room, nomination, 'failed');
  else nomination.stage = 'exile-result';
}

function resolveExile(room, action) {
  const nomination = currentBallot(room, action);
  const { survives = false } = action;
  requireCondition(nomination.kind === 'exile' && nomination.stage === 'exile-result', 409,
    'Count the support for exile first.');
  requireBoolean(survives, 'Exile outcome');
  if (!survives) changeLife(room, findPlayer(room, nomination.nomineeId), false);
  finishExile(room, nomination, survives ? 'survived' : 'died');
}

function startNomination(room, { playerId, nominatorId }) {
  requireOpenDay(room);
  requireNoRiot(room);
  requireCondition(nominationsAreOpen(room), 409, 'The Storyteller has not opened nominations yet.');
  requireNoBallot(room);
  const storyteller = playerId === STORYTELLER_NOMINEE_ID;
  requireCondition(!storyteller || room.script.roles.some(role => role.id === 'atheist'), 400,
    'Atheist must be on the script to nominate the Storyteller.');
  const nominator = findOccupiedPlayer(room, nominatorId);
  requireCondition(storyteller ? nominator.alive && room.seats.includes(nominator.id)
    : nominator.alive || bansheeVote(nominator), 403, 'Choose a player who can nominate.');
  if (room.butcher) requireCondition(nominator.id === room.butcher.playerId && !room.butcher.used, 409,
    'Only the Butcher can make the extra nomination.');
  const nominee = storyteller ? null : findPlayer(room, playerId);
  requireCondition(findRole(room, nominee?.roleId)?.team !== 'traveller', 400, 'Travellers are exiled separately by the Storyteller.');
  requireCondition(room.butcher || room.nominators.filter(id => id === nominator.id).length < (bansheeVote(nominator) ? 2 : 1),
    409, bansheeVote(nominator) ? 'The Banshee has used both nominations today.' : 'That player has already nominated today.');
  requireCondition(!room.nominees.includes(playerId), 409,
    storyteller ? 'The Storyteller has already been nominated today.' : 'That player has already been nominated today.');
  const nomineeName = storyteller ? 'Storyteller' : nominee.vacant ? playerSeatName(room, nominee) : undefined;

  room.nomination = {
    id: randomUUID(), day: room.day, nominatorId: nominator.id, nomineeId: playerId,
    ...(nomineeName && { nomineeName }),
    stage: 'defence', threshold: votingThreshold(room),
    order: storyteller ? clockwiseSeats(room, nominator.id, true) : clockwiseSeats(room, playerId), ballots: [], votes: 0,
  };
}

function beginVote(room, action) {
  const nomination = currentBallot(room, action);
  requireCondition(nomination.stage === 'defence', 409, 'Voting has already started.');
  const { restartOptions } = nomination;
  const { secondsPerSeat = restartOptions?.secondsPerSeat, secret = restartOptions?.secret ?? false,
    weights = restartOptions?.weights ?? [], voudon = restartOptions?.voudon ?? false,
    legionVote = restartOptions?.legionVote ?? 'automatic', concealLegion = restartOptions?.concealLegion ?? false } = action;
  requireCondition(Number.isInteger(secondsPerSeat) && secondsPerSeat >= 1 && secondsPerSeat <= 10, 400,
    'Enter 1 to 10 seconds per seat.');
  requireBoolean(secret, 'Secret ballot');
  requireBoolean(voudon, 'Voudon vote');
  requireBoolean(concealLegion, 'Conceal Legion result');
  requireCondition(['automatic', 'count', 'zero'].includes(legionVote), 400, 'Choose how to count the Legion vote.');
  requireCondition((legionVote === 'automatic' && !concealLegion)
    || (nomination.kind !== 'exile' && livingLegion(room).length), 400,
    'Legion voting options require a living Legion and an execution vote.');
  requireCondition(Array.isArray(weights) && weights.length <= room.seats.length, 400, 'Choose at most one vote weight for each seat.');
  requireCondition(nomination.kind !== 'exile' || (!secret && !weights.length && !voudon), 400,
    'Exile support is public and counts once per player.');
  const adjustments = new Map();
  for (const entry of weights) {
    requireCondition(entry && room.seats.includes(entry.playerId) && !adjustments.has(entry.playerId)
      && Number.isInteger(entry.weight) && Math.abs(entry.weight) <= MAX_SEATS, 400, 'Choose one whole-number weight per seated player.');
    adjustments.set(entry.playerId, entry.weight);
  }
  const voudonId = voudon && seatedPlayers(room).find(player => player.alive && !player.vacant && player.roleId === 'voudon')?.id;
  requireCondition(!voudon || voudonId, 409, 'The Voudon is no longer seated and alive.');
  if (voudonId) nomination.voudonId = voudonId;
  else delete nomination.voudonId;
  nomination.clock = { startsAt: Date.now() + 3_000, stepMs: secondsPerSeat * 1_000,
    raisedHands: (nomination.readyHands ?? []).filter(id => voterEligible(nomination, findPlayer(room, id))) };
  delete nomination.readyHands;
  delete nomination.restartOptions;
  if (secret) nomination.secret = true;
  else delete nomination.secret;
  if (legionVote !== 'automatic') nomination.legionVote = legionVote;
  if (concealLegion) nomination.concealLegion = true;
  if (adjustments.size) nomination.weights = Object.fromEntries(adjustments);
  nomination.stage = 'voting';
  if (nomination.kind !== 'exile') nomination.threshold = voudonId ? 1 : votingThreshold(room);
}

function updateBlock(room, ballot) {
  const highscore = room.executionHighscore ?? room.block?.votes ?? 0;
  if (ballot.votes < ballot.threshold || ballot.votes < highscore) return;
  if (ballot.votes === highscore && (room.block || room.executionHighscore !== undefined)) {
    room.block = { playerId: null, votes: ballot.votes, tied: true };
  } else {
    room.block = { playerId: ballot.nomineeId, votes: ballot.votes, tied: false };
  }
  delete room.executionHighscore;
}

function updateExecutionBlock(room, ballot) {
  const { legionVote, concealLegion } = ballot;
  delete ballot.legionVote;
  delete ballot.concealLegion;
  if (concealLegion && !room.legionPublicExecution) {
    room.legionPublicExecution = { block: room.block && { ...room.block }, executionHighscore: room.executionHighscore };
  }
  if (room.legionPublicExecution) updateBlock(room.legionPublicExecution, ballot);
  const highscore = room.executionHighscore ?? room.block?.votes ?? 0;
  if (ballot.votes < ballot.threshold || ballot.votes < highscore) return;
  const activeLegion = legionVote !== 'count' && livingLegion(room).some(player => !abilitySuppressed(room, player));
  if (legionVote === 'zero' || (activeLegion && !ballot.ballots.some(({ yes, weight, playerId }) =>
    yes && weight !== 0 && findPlayer(room, playerId).alignment !== 'evil'))) {
    ballot.countedVotes = 0;
    if (!room.legionPublicExecution) ballot.publicVotes = 0;
    return;
  }
  updateBlock(room, ballot);
}

function recordVote(room, nomination, voterId, yes) {
  const voter = findPlayer(room, voterId);
  requireCondition(!yes || !voter.vacant, 409, 'An empty seat cannot vote.');
  const execution = nomination.kind !== 'exile';
  requireCondition(!yes || voterEligible(nomination, voter), 403, 'That player cannot vote.');
  const usedDeadVote = yes && execution && !voter.alive && !nomination.voudonId && !bansheeVote(voter);
  if (usedDeadVote) {
    voter.deadVote = false;
    if (nomination.secret) (room.secretGhostVotes ??= []).push(voter.id);
  }
  const doubled = yes && execution && bansheeVote(voter) && nomination.doubleHands?.includes(voterId);
  const weight = yes ? (nomination.weights?.[voterId] ?? 1) * (doubled ? 2 : 1) : 0;
  nomination.ballots.push({ playerId: voter.id, yes, usedDeadVote,
    ...(voter.vacant && { playerName: playerSeatName(room, voter) }), ...(yes && weight !== 1 && { weight }) });
  nomination.votes += weight;
  if (nomination.ballots.length === nomination.order.length) {
    delete nomination.clock;
    delete nomination.weights;
    delete nomination.doubleHands;
    if (!execution) return finishExileBallot(room, nomination);
    if (nomination.secret) room.secretVoteDay = room.day;
    retain(room.ballotHistory, nomination, MAX_BALLOTS);
    room.nominators.push(nomination.nominatorId);
    room.nominees.push(nomination.nomineeId);
    if (room.butcher) room.butcher.used = true;
    updateExecutionBlock(room, nomination);
    room.nomination = null;
  }
}

function voteDeadline(clock, index) {
  return clock.startsAt + (index + 1) * clock.stepMs;
}

export function nextVoteDeadline(room) {
  if (room.pointingVote?.countdownEndsAt !== undefined) return room.pointingVote.countdownEndsAt;
  const nomination = room.nomination;
  return nomination?.stage === 'voting' && nomination.clock && nomination.clock.pausedAt === undefined
    ? voteDeadline(nomination.clock, nomination.ballots.length) : null;
}

export function advanceTimedVote(room, now = Date.now()) {
  const nomination = room.nomination;
  const deadline = nextVoteDeadline(room);
  if (deadline === null || now < deadline) return false;
  if (room.pointingVote?.countdownEndsAt !== undefined) {
    freezePointingVote(room, { voteId: room.pointingVote.id }, true);
    touch(room);
    return true;
  }
  const clock = nomination.clock;
  for (let index = nomination.ballots.length; index < nomination.order.length && now >= voteDeadline(clock, index); index++) {
    const voterId = nomination.order[index];
    const hand = clock.raisedHands.indexOf(voterId);
    if (hand !== -1) clock.raisedHands.splice(hand, 1);
    recordVote(room, nomination, voterId, hand !== -1);
  }
  touch(room);
  return true;
}

function setVoteHand(room, nomination, actor, yes, double = false) {
  const ready = nomination.stage === 'defence';
  requireCondition(ready || nomination.stage === 'voting', 409, 'The ballot is not taking votes.');
  requireBoolean(yes, 'Raised hand');
  requireBoolean(double, 'Second Banshee vote');
  const index = nomination.order.indexOf(actor.id);
  requireCondition(index !== -1, 403, 'Only seated players can raise a hand.');
  if (!ready) {
    const now = nomination.clock.pausedAt ?? Date.now();
    requireCondition(index >= nomination.ballots.length && now < voteDeadline(nomination.clock, index), 409,
      'The clock has already passed your seat.');
  }
  requireCondition(!yes || voterEligible(nomination, actor), 403,
    nomination.voudonId ? 'Only the Voudon and dead players can vote.' : 'You have used your ghost vote.');
  requireCondition(!double || yes && nomination.kind !== 'exile' && bansheeVote(actor), 403,
    'Only the active Banshee can raise a second hand.');
  const hands = ready ? (nomination.readyHands ??= []) : nomination.clock.raisedHands;
  const hand = hands.indexOf(actor.id);
  if (yes && hand === -1) hands.push(actor.id);
  if (!yes && hand !== -1) hands.splice(hand, 1);
  if (double) {
    if (!(nomination.doubleHands ??= []).includes(actor.id)) nomination.doubleHands.push(actor.id);
  }
  else if (nomination.doubleHands) nomination.doubleHands = nomination.doubleHands.filter(id => id !== actor.id);
}

function pauseVote(room, action) {
  const { paused } = action;
  requireBoolean(paused, 'Pause setting');
  const nomination = currentBallot(room, action);
  const { clock } = nomination;
  requireCondition(nomination.stage === 'voting' && clock, 409, 'Start the timed vote first.');
  const now = Date.now();
  if (paused && clock.pausedAt === undefined) {
    // Count deadlines already reached before freezing the clock.
    advanceTimedVote(room, now);
    if (room.nomination?.clock === clock) clock.pausedAt = now;
  } else if (!paused && clock.pausedAt !== undefined) {
    clock.startsAt += Math.max(0, now - clock.pausedAt);
    delete clock.pausedAt;
  }
}

function refundGhostVotes(room, nomination) {
  for (const { playerId, usedDeadVote } of nomination.ballots) {
    if (usedDeadVote) {
      findPlayer(room, playerId).deadVote = true;
      if (nomination.secret && room.secretGhostVotes) room.secretGhostVotes = room.secretGhostVotes.filter(id => id !== playerId);
    }
  }
}

function restartVote(room, action) {
  const nomination = currentBallot(room, action);
  const { clock } = nomination;
  requireCondition(nomination.stage === 'voting' && clock, 409, 'Start the timed vote first.');
  refundGhostVotes(room, nomination);
  nomination.countId = randomUUID();
  nomination.restartOptions = {
    secondsPerSeat: clock.stepMs / 1_000, secret: Boolean(nomination.secret),
    ...(nomination.voudonId && { voudon: true }),
    ...(nomination.legionVote && { legionVote: nomination.legionVote }),
    ...(nomination.concealLegion && { concealLegion: true }),
    weights: Object.entries(nomination.weights ?? {}).map(([playerId, weight]) => ({ playerId, weight })),
  };
  nomination.stage = 'defence';
  nomination.ballots = [];
  nomination.votes = 0;
  if (nomination.kind !== 'exile') nomination.threshold = votingThreshold(room);
  delete nomination.clock;
  delete nomination.doubleHands;
  delete nomination.voudonId;
  delete nomination.weights;
  delete nomination.readyHands;
  delete nomination.legionVote;
  delete nomination.concealLegion;
}

function cancelVote(room, action) {
  refundGhostVotes(room, currentBallot(room, action));
  room.nomination = null;
}

export function cancelUnfinishedManualBallot(room) {
  const nomination = room.nomination;
  if (!nomination || nomination.clock || (nomination.stage ?? 'voting') !== 'voting') return false;
  cancelVote(room, { nominationId: nomination.id });
  return true;
}

function hasLivingLeviathan(room) {
  return seatedPlayers(room).some(player => player.alive && actualRoleId(room, player) === 'leviathan');
}

function closeDay(room, candidate, dies, registerAsDead = false) {
  if (candidate) {
    const wasAlive = candidate.alive;
    const died = dies && wasAlive;
    if (actualRoleId(room, candidate) === 'boomdandy') room.boomdandyExecutionDay = room.day;
    if (dies) changeLife(room, candidate, false, registerAsDead);
    room.lastExecution = { playerId: candidate.id, day: room.day, died,
      ...(candidate.vacant && { playerName: playerSeatName(room, candidate) }) };
    if (room.leviathanGoodExecutions !== undefined && candidate.alignment === 'good') {
      room.leviathanGoodExecutions++;
    }
    const outcome = died ? ' and died.' : wasAlive ? ' and survived.' : '. They were already dead.';
    announceTownEvent(room, { kind: 'execution', day: room.day, fromName: 'Execution · Day ' + room.day,
      text: playerSeatName(room, candidate) + ' was executed' + outcome });
  }
  room.dayClosed = true;
  room.nominationsOpen = false;
  room.timerEndsAt = null;
  delete room.secretGhostVotes;
  clearVoiceChats(room);
}

function executionTarget(room, candidate, substituteId) {
  if (substituteId === undefined) return candidate;
  const substitute = findPlayer(room, substituteId);
  requireCondition(substitute.alive && substitute.id !== candidate.id
    && substitute.roleId === 'scapegoat' && isTraveller(room, substitute), 400, 'Choose a living Scapegoat to substitute.');
  // Alignment can depend on registration. The Storyteller confirms it before submitting.
  return substitute;
}

function resolveVote(room, {
  execute, dies: requestedDeath, registerAsDead = false, startNight = false, expectedDay, expectedBlock, substituteId, winner,
}) {
  const dies = requestedDeath === undefined ? true : requestedDeath;
  requireCondition(!room.pointingVote, 409, 'Finish or cancel the current vote before resolving the day.');
  requireBoolean(execute, 'Execution setting');
  requireBoolean(dies, 'Death setting');
  requireBoolean(startNight, 'Start night setting');
  requireOpenDay(room);
  requireNoRiot(room);
  requireNoBallot(room);
  const storyteller = execute && room.block?.playerId === STORYTELLER_NOMINEE_ID;
  if (storyteller || startNight || expectedDay !== undefined || expectedBlock !== undefined) {
    requireCondition(expectedDay === room.day && isDeepStrictEqual(expectedBlock, room.block), 409,
      'The day or player on the block changed. Review the current result before continuing.');
  }
  if (execute) requireCondition(room.block?.playerId, 409, 'There is no unique candidate on the block.');
  if (storyteller) {
    requireCondition(!room.block.tied, 409, 'There is no unique candidate on the block.');
    requireCondition(['good', 'evil'].includes(winner), 400, 'Choose Good or Evil as the winner.');
    requireCondition(requestedDeath !== true && registerAsDead === false && !startNight && substituteId === undefined, 400,
      'The Storyteller execution ends the game without changing a player’s life status.');
    room.lastExecution = { playerId: STORYTELLER_NOMINEE_ID, playerName: 'Storyteller', day: room.day, died: false };
    announceTownEvent(room, { kind: 'execution', day: room.day, fromName: 'Execution · Day ' + room.day,
      text: 'The Storyteller was executed.' });
    closeDay(room, null);
    setPhase(room, { phase: 'ended', winner });
    return;
  }
  requireCondition(winner === undefined, 400, 'Choose a winner here only when executing the Storyteller.');
  requireCondition(execute || substituteId === undefined, 400, 'Choose an execution before substituting a Scapegoat.');
  const candidate = execute ? executionTarget(room, findPlayer(room, room.block.playerId), substituteId) : null;
  requireRegistration(room, candidate, registerAsDead, dies);
  closeDay(room, candidate, dies, registerAsDead);
  if (!startNight || canUseBoomdandy(room)) return;
  const reviewLeviathan = (room.day >= 5 || (room.leviathanGoodExecutions ?? 0) >= 2) && hasLivingLeviathan(room);
  if (!reviewLeviathan) setPhase(room, { phase: 'night' });
}

function executePlayer(room, { playerId, dies = true, registerAsDead = false, substituteId, expectedDay }) {
  requireOpenDay(room);
  requireNoRiot(room);
  requireCondition(!room.pointingVote, 409, 'Finish or cancel the current vote before executing a player.');
  requireCondition(room.nomination?.kind !== 'exile', 409, 'Finish or cancel the exile first.');
  requireCondition(!room.nomination || room.nomination.stage === 'defence', 409, 'Finish or cancel voting before executing a player.');
  requireBoolean(dies, 'Death setting');
  requireCondition(expectedDay === undefined || expectedDay === room.day, 409, 'The day changed. Review the current result before continuing.');
  const player = findPlayer(room, playerId);
  requireCondition(findRole(room, player.roleId)?.team !== 'traveller', 400, 'Travellers are exiled separately.');
  const target = executionTarget(room, player, substituteId);
  requireRegistration(room, target, registerAsDead, dies);
  room.nomination = null;
  room.block = null;
  delete room.legionPublicExecution;
  closeDay(room, target, dies, registerAsDead);
}

function announceDawn(room) {
  const deaths = seatedPlayers(room).filter(player =>
    room.nightLife?.[player.id]?.alive && !player.alive).map(player => playerSeatName(room, player));
  const day = room.day + 1;
  const text = deaths.length
    ? new Intl.ListFormat('en').format(deaths) + ' died overnight.'
    : 'Nobody died overnight.';
  announceTownEvent(room, { kind: 'dawn', day, fromName: 'Dawn · Day ' + day, text });
}

function announceTownEvent(room, event) {
  appendChat(room, { ...event, from: null, to: null, toName: null, channelId: TOWN_VOICE,
    audienceIds: room.members.map(({ id }) => id) });
}

export function scopeLegacyChat(room) {
  const audienceIds = room.members.map(({ id }) => id);
  let changed = false;
  for (const message of room.chat) {
    if (message.to !== null || message.audienceIds || (message.channelId && message.channelId !== TOWN_VOICE)) continue;
    message.channelId = TOWN_VOICE;
    message.audienceIds = audienceIds;
    changed = true;
  }
  return changed;
}

function appendChat(room, entry) {
  room.chat.push({ id: randomUUID(), at: new Date().toISOString(), ...entry });
  if (room.chat.length <= MAX_MESSAGES) return;

  // Retain each member's recent room messages, whispers and whisper notices.
  // Traffic a viewer cannot see must never evict a message they can see.
  const members = new Set(room.members.map(({ id }) => id));
  const players = new Set(room.seats);
  const countsByChannel = new Map();
  room.chat = room.chat.toReversed().filter(({ from, to, channelId, audienceIds, noticeIds }) => {
    const channel = to === null ? channelId ?? TOWN_VOICE : null;
    if (!countsByChannel.has(channel)) countsByChannel.set(channel, new Map());
    const counts = countsByChannel.get(channel);
    let keep = false;
    const defaultAudience = channel === TOWN_VOICE ? members : [];
    const audience = audienceIds ?? (to === null ? defaultAudience : [from, to]);
    const viewers = noticeIds ? [...audience, ...noticeIds.filter(id => players.has(id))] : audience;
    for (const id of viewers) {
      if (!members.has(id)) continue;
      const count = (counts.get(id) ?? 0) + 1;
      counts.set(id, count);
      if (count <= MAX_MESSAGES) keep = true;
    }
    return keep;
  }).reverse();
}

function announce(room, { text }, actor) {
  appendChat(room, { kind: 'announcement', from: actor.id, fromName: actor.name, to: null,
    text: readText(text, 1000, 'Announcement'), channelId: TOWN_VOICE, channelName: 'Town Square',
    audienceIds: room.members.map(({ id }) => id) });
}

function chatChannelFor(room, member) {
  if (member.kind === 'spectator') return { id: SPECTATOR_CHAT };
  return voiceRoomFor(room, member);
}

function chatAudienceKeyFor(room, channel) {
  if (channel.kind === 'cottage') return channel.generation;
  if (!SIDE_VOICE_ROOMS.has(channel.id)) return undefined;
  // Older saves may have a side room without a generation. The next audience change sets one.
  return channel.generation ?? createHash('sha256').update(JSON.stringify([
    currentGameId(room), room.day, channel.id, channel.memberIds.toSorted(),
  ])).digest('hex');
}

function chatChannelName(room, channelId) {
  if (channelId === TOWN_VOICE) return 'Town Square';
  if (channelId === SPECTATOR_CHAT) return 'Spectators';
  if (channelId.startsWith('cottage:')) {
    const ownerId = channelId.slice('cottage:'.length);
    if (nightCalls(room).some(call => call.playerId === ownerId && call.guestIds?.length)) return 'Private night chat';
    const owner = room.members.find(({ id }) => id === ownerId);
    return owner ? owner.name + '’s cottage' : 'Night cottage';
  }
  return SIDE_VOICE_ROOMS.get(channelId) ?? 'Private room';
}

function sendChat(room, sender, { text, to, channelId, chatAudienceKey, toTownSquare }) {
  const message = readText(text, 1000, 'Message');
  const recipient = to == null ? null : findMember(room, to);
  requireCondition(recipient !== sender, 400, 'Choose a different recipient.');
  const entry = { from: sender.id, fromName: sender.name,
    to: recipient?.id ?? null, toName: recipient?.name ?? null, text: message };
  if (recipient) {
    const storytellerWhisper = sender.kind === 'host' || recipient.kind === 'host';
    if (room.phase === 'night' && !storytellerWhisper) {
      const canInitiate = wraithEyesAreActive(room, sender);
      requireCondition(room.pointingVote?.kind !== 'fiddler' && isSeatedMember(room, sender)
        && isSeatedMember(room, recipient) && (canInitiate || canReplyToWraith(sender, recipient)), 403,
        'At night, you can only whisper to the Storyteller.');
      if (canInitiate) {
        const contacts = recipient.wraithContacts ??= {};
        // A contact can reply without learning whether the Wraith's eyes close later this night.
        (contacts.replyTo ??= {})[sender.id] = sender.occupancyId ?? sender.id;
      }
    }
    requireCondition(storytellerWhisper || (sender.kind === 'player' && recipient.kind === 'player'), 403,
      'Spectators can use Spectators chat or whisper a Storyteller.');
    const audienceIds = [sender.id, recipient.id];
    if (!storytellerWhisper) audienceIds.push(roomOwnerId(room));
    const noticeIds = room.phase !== 'night' && sender.kind === 'player'
      ? room.seats.filter(id => !audienceIds.includes(id)) : [];
    return appendChat(room, { ...entry, audienceIds, ...(noticeIds.length && { noticeIds }) });
  }

  requireCondition(sender.kind !== 'spectator' || toTownSquare !== true, 403,
    'Spectators can use Spectators chat or whisper a Storyteller.');
  const channel = toTownSquare === true ? { id: TOWN_VOICE } : chatChannelFor(room, sender);
  requireCondition(room.phase !== 'night' || channel.id !== TOWN_VOICE, 403, 'Public chat reopens at dawn.');
  requireCondition(channelId === undefined || channelId === channel.id, 409,
    'Your room changed. Check the destination before sending.');
  // An implicit send targets the audience present when the request is processed.
  // Explicit private-room sends must include the audience that the sender selected.
  requireCondition((channelId === undefined && chatAudienceKey === undefined) || chatAudienceKey === chatAudienceKeyFor(room, channel), 409,
    channel.kind === 'cottage' ? 'The cottage audience changed. Your message was not sent.'
      : 'The private room audience changed. Your message was not sent.');
  const audience = channel.id === TOWN_VOICE ? room.members
    : room.members.filter(member => chatChannelFor(room, member).id === channel.id);
  appendChat(room, { ...entry, channelId: channel.id, channelName: chatChannelName(room, channel.id),
    audienceIds: audience.map(({ id }) => id) });
}

function addReminder(room, { playerId, text, sourceRoleId, expectedReplacementId }) {
  const player = findPlayer(room, playerId);
  const label = readText(text, 160, 'Reminder');
  let replaced;
  if (sourceRoleId !== undefined) {
    const source = findRole(room, sourceRoleId);
    requireCondition(source, 400, 'Choose a character on this script for the reminder.');
    const { limit, displaced } = reminderPlacement(source, label, seatedPlayers(room), room.reminders, player.id,
      globalReminderLabels(source));
    requireCondition(limit > 0, 400, 'Choose a reminder from the selected character.');
    replaced = displaced;
    requireCondition(expectedReplacementId === undefined || expectedReplacementId === (replaced?.id ?? null), 409,
      'This reminder is now placed elsewhere. Review its current seat before moving it.');
  }
  requireCondition(room.reminders.length - Number(Boolean(replaced)) < MAX_REMINDERS, 409, 'Remove a reminder before adding another.');
  const reminder = { id: randomUUID(), playerId: player.id, text: label };
  if (sourceRoleId !== undefined) reminder.sourceRoleId = sourceRoleId;
  if (replaced) room.reminders = room.reminders.filter(candidate => candidate !== replaced);
  room.reminders.push(reminder);
}

function findReminder(room, id) {
  const reminder = room.reminders.find(item => item.id === id);
  requireCondition(reminder, 404, 'This reminder is no longer available.');
  return reminder;
}

function moveReminder(room, { id, playerId, expectedPlayerId }) {
  const reminder = findReminder(room, id);
  requireCondition(expectedPlayerId === undefined || expectedPlayerId === reminder.playerId, 409,
    'The reminder moved. Review its current seat before moving it.');
  reminder.playerId = findPlayer(room, playerId).id;
}

function removeMember(room, { playerId, gameId, expectedOccupancyId }) {
  const target = findMember(room, playerId);
  requireCondition(target.kind !== 'host', 403, 'Revoke a co-Storyteller before removing them.');
  if (target.kind === 'player' && room.phase !== 'lobby') {
    requireCondition(isActiveGame(room) && gameId === currentGameId(room)
      && expectedOccupancyId === (target.occupancyId ?? target.id), 409, 'Review the current seat before removing this player.');
    if (isTraveller(room, target)) travelOut(room, target);
    else vacateSeat(room, target, { gameId, expectedOccupancyId });
  }
  clearSeatState(room, target.id);
  room.members = room.members.filter((member) => member !== target);
}

function clearNightStep(room, playerId) {
  room.nightDone = room.nightDone.filter(id => id !== playerId);
  room.nightSkipped = (room.nightSkipped ?? []).filter(id => id !== playerId);
  if (room.nightWakeNames) delete room.nightWakeNames[playerId];
}

function setNightDone(room, { playerId, done, skipped = false }, actor) {
  requireCondition(room.phase === 'night', 409, 'The night checklist is active during the night.');
  requireBoolean(done, 'Checklist setting');
  requireBoolean(skipped, 'Skip setting');
  requireCondition(!skipped || done, 400, 'A skipped wake must be marked done.');
  const player = findOccupiedPlayer(room, playerId);
  clearNightStep(room, player.id);
  if (done) {
    room.nightDone.push(player.id);
    (room.nightWakeNames ??= {})[player.id] = player.name;
    if (skipped) room.nightSkipped.push(player.id);
    room.nightPrompts = (room.nightPrompts ?? []).filter(prompt => prompt.playerId !== player.id || prompt.card?.kind !== 'grimoire');
    if (nightCalls(room).some(call => call.playerId === player.id && call.hostId === actor.id)) {
      visitCottage(room, { playerId: null }, actor.id);
    }
  }
}

function requireNight(room) {
  requireCondition(room.phase === 'night' && room.pointingVote?.kind !== 'fiddler', 409, 'Night actions are available during private night play.');
}

function isSeatedMember(room, player) {
  return player.kind === 'player' && !player.vacant && room.seats.includes(player.id);
}

function isWraithObserver(room, player) {
  return isSeatedMember(room, player) && player.shownRoleId === 'wraith' && actualRoleId(room, player) === 'wraith';
}

function wraithEyes(player) {
  const enabled = player.alive && player.wraithNight?.enabled !== false;
  return { enabled, mode: enabled ? player.wraithNight?.mode ?? 'closed' : 'closed' };
}

function wraithEyesAreActive(room, player) {
  return wraithEyes(player).mode !== 'closed' && isWraithObserver(room, player);
}

function canReplyToWraith(sender, recipient) {
  return sender.wraithContacts?.replyTo?.[recipient.id] === (recipient.occupancyId ?? recipient.id);
}

function wraithState(player) {
  return player.wraithNight ??= { enabled: true, mode: 'closed', observations: [] };
}

function setWraithEyes(room, player, { mode }) {
  requireNight(room);
  requireCondition(isWraithObserver(room, player), 403, 'Only a seated Wraith can observe the night.');
  requireCondition(['closed', 'peek', 'open'].includes(mode), 400, 'Choose closed eyes, peek or open eyes.');
  requireCondition(mode === 'closed' || wraithEyes(player).enabled, 409, 'The Wraith cannot observe the night right now.');
  wraithState(player).mode = mode;
}

function setWraithAccess(room, { playerId, enabled }) {
  requireNight(room);
  requireBoolean(enabled, 'Wraith observation access');
  const player = findOccupiedPlayer(room, playerId);
  requireCondition(isWraithObserver(room, player), 400, 'Choose a seated Wraith who knows their character.');
  const state = wraithState(player);
  state.enabled = enabled;
  if (!enabled) state.mode = 'closed';
}

function recordWraithObservation(room, observation, { recipient, wraithRandom } = {}) {
  if (room.pointingVote?.kind === 'fiddler') return;
  for (const player of room.members) {
    const mode = player.wraithNight?.mode;
    if (!wraithEyesAreActive(room, player) || player.id === observation.playerId) continue;
    const visible = mode === 'peek' ? { kind: 'wake', playerId: observation.playerId } : structuredClone(observation);
    retain(player.wraithNight.observations, { id: randomUUID(), ...visible }, MAX_WRAITH_OBSERVATIONS);
    if (recipient && mode === 'open' && wraithRandom() < WRAITH_SPOTTING_CHANCE) {
      const contacts = recipient.wraithContacts ??= {};
      retain(contacts.sightings ??= [], { id: randomUUID(), name: player.name }, MAX_WRAITH_OBSERVATIONS);
    }
  }
}

function isCurrentRoomRevision(room, actor, expectedRevision) {
  return Number.isSafeInteger(expectedRevision) && expectedRevision === (actor.viewRevision ?? room.revision);
}

function nightDeliveryTarget(room, actor, playerId, config, staleMessage = 'The night changed. Review the current night before sending.') {
  requireNight(room);
  const player = findOccupiedPlayer(room, playerId);
  const { expectedGameId, expectedDay, expectedOccupancyId, expectedRevision } = config;
  if (expectedGameId === undefined && expectedDay === undefined && expectedOccupancyId === undefined) {
    requireCondition(isCurrentRoomRevision(room, actor, expectedRevision), 409, staleMessage);
  } else {
    requireCondition(expectedGameId === currentGameId(room) && expectedDay === room.day, 409, staleMessage);
    requireCondition(expectedOccupancyId === (player.occupancyId ?? player.id), 409,
      'The seat changed. Review the current night before sending.');
  }
  return player;
}

function nightChoiceLimit(room, excludeSelf) {
  return room.seats.length - Number(Boolean(excludeSelf));
}

function nightChoicesUnavailable(room, prompt) {
  return prompt.response === null && prompt.choiceCount > nightChoiceLimit(room, prompt.excludeSelf);
}

function sendNightPrompt(room, config, actor, wraithRandom) {
  const { playerId, text, choiceCount = 0, excludeSelf = false } = config;
  const player = nightDeliveryTarget(room, actor, playerId, config);
  const message = readText(text, 500, 'Night prompt');
  requireBoolean(excludeSelf, 'Exclude the recipient’s own seat');
  requireCondition(Number.isInteger(choiceCount) && choiceCount >= Number(excludeSelf) && choiceCount <= nightChoiceLimit(room, excludeSelf),
    400, excludeSelf ? 'Choose a response size from one to the number of other seated players.'
      : 'Choose a response size from zero to the number of seated players.');
  appendNightPrompt(room, player, { text: message, choiceCount, ...(excludeSelf && { excludeSelf }) }, wraithRandom);
}

function appendNightPrompt(room, recipient, prompt, wraithRandom) {
  const prompts = room.nightPrompts ?? [];
  requireCondition(prompts.length < MAX_NIGHT_PROMPTS, 409, 'Remove a night prompt before sending another.');
  const { id: playerId, name: recipientName, occupancyId = playerId } = recipient;
  prompts.push({ id: randomUUID(), playerId, recipientName, recipientOccupancyId: occupancyId, response: null, ...prompt });
  room.nightPrompts = prompts;
  if (prompt.reply) return;
  const signal = { recipient, wraithRandom };
  const { card, text } = prompt;
  if (!card) recordWraithObservation(room, { kind: 'prompt', playerId, text }, signal);
  else if (card.kind === 'grimoire') recordWraithObservation(room, { kind: 'wake', playerId });
  else recordWraithObservation(room, { kind: 'card', playerId, card }, signal);
}

function availableNightSignals(room, player, kind) {
  if (kind === 'player' && torEnabled(room) && !isTraveller(room, player) && !player.torIdentity) return [];
  const role = findRole(room, player.shownRoleId ?? player.roleId);
  return nightSignalOptions(role && { ...role, ...catalogRoleMetadata(role) }, kind, room.day);
}

function checkNightSignal(room, player, kind, label) {
  requireCondition(availableNightSignals(room, player, kind).includes(label), 400,
    'Choose a signal available to this character tonight.');
}

function sendConfiguredNightCard(room, config, actor, wraithRandom) {
  const player = nightDeliveryTarget(room, actor, config.playerId, config);
  checkNightSignal(room, player, 'card', config.label);
  appendNightPrompt(room, player, { text: config.label, choiceCount: 0 }, wraithRandom);
}

function sendConfiguredNightReply(room, actor, config) {
  const player = nightDeliveryTarget(room, actor, actor.id, config);
  checkNightSignal(room, player, 'player', config.label);
  appendNightPrompt(room, player, { text: config.label, choiceCount: 0, reply: true, response: [] });
}

function nightBriefing(room) {
  if (torEnabled(room)) return { demons: [], minions: [], bluffs: [], standard: false, tor: true };
  const roles = new Set();
  const demons = [];
  const minions = [];
  const marionettes = [];
  const lunaticIds = [];
  let core = 0;
  for (const id of room.seats) {
    const player = findPlayer(room, id);
    const roleId = hasLunaticReminder(room, player) ? 'lunatic' : actualRoleId(room, player);
    roles.add(roleId);
    const team = findRole(room, roleId)?.team;
    if (team !== 'traveller') core++;
    if (team === 'demon') demons.push(id);
    if (team === 'minion' && roleId !== 'marionette') minions.push(id);
    if (roleId === 'marionette' || (['townsfolk', 'outsider'].includes(team)
      && room.reminders.some(note => note.playerId === id && !note.flipped && note.sourceRoleId === 'marionette'
        && note.text.toLowerCase() === 'is the marionette'))) marionettes.push(id);
    if (roleId === 'lunatic') lunaticIds.push(id);
  }
  const npcs = activeNpcs(room);
  const toymaker = npcs.some(role => role.id === 'toymaker');
  const duplicateBluffs = npcs.some(role => role.special?.some(effect =>
    effect.type === 'selection' && effect.name === 'good-duplicate'));
  const goodRoleIds = room.script.roles.filter(role => ['townsfolk', 'outsider'].includes(role.team)).map(role => role.id);
  const bluffs = duplicateBluffs ? goodRoleIds : goodRoleIds.filter(id => !roles.has(id));
  const fullBriefing = core >= 7 || (toymaker && core >= 5);
  const poppyGrower = roles.has('poppygrower');
  const magician = roles.has('magician');
  const lilMonsta = isLilMonstaInPlay(room);
  const legion = demons.filter(id => actualRoleId(room, findPlayer(room, id)) === 'legion');
  const customBluffs = toymaker && room.script.presetId === 'string-theory' ? goodRoleIds : null;
  const standard = room.day === 0 && fullBriefing && !lilMonsta && !poppyGrower && !magician && !legion.length;
  return { demons, minions, bluffs, standard, ...(duplicateBluffs && { duplicateBluffs: true }),
    ...(fullBriefing && { fullBriefing: true }), ...(toymaker && { toymaker: true }),
    ...(poppyGrower && { poppyGrower: true }), ...(magician && { magician: true }),
    ...(lilMonsta && { lilMonsta: true }), ...(legion.length && { legion }),
    ...(marionettes.length && { marionettes }),
    ...(customBluffs && { customBluffs }),
    ...(lunaticIds.length && { lunaticIds, lunaticBluffs: goodRoleIds }) };
}

function validateNightSeats(room, ids, minimum = 0) {
  requireCondition(Array.isArray(ids) && ids.length >= minimum && ids.length <= room.seats.length
    && new Set(ids).size === ids.length && ids.every(id => room.seats.includes(id)), 400, 'Choose different seated players.');
}

function sendNightCard(room, config, actor, wraithRandom) {
  const previewError = 'The game changed. Preview the night card again before sending.';
  const player = nightDeliveryTarget(room, actor, config.playerId, config, previewError);
  requireCondition(config.expectedCard !== undefined || isCurrentRoomRevision(room, actor, config.expectedRevision), 409, previewError);
  requireCondition(Object.hasOwn(nightCardTitles, config.kind), 400, 'Choose a night card.');
  requireCondition(!torEnabled(room) || !['minion', 'demon', 'legion', 'bluffs'].includes(config.kind), 409,
    'Tor hides characters and alignments. Send a neutral prompt instead.');
  if (['minion', 'demon', 'legion'].includes(config.kind)) {
    requireCondition(!nightBriefing(room).poppyGrower || config.confirmTeamReveal === true,
      409, 'Review the Poppy Grower’s team reveal before sending team information.');
  }
  switch (config.kind) {
    case 'legion': {
      const briefing = nightBriefing(room);
      requireCondition(briefing.legion?.includes(player.id), 400, 'Choose a Legion player.');
      validateNightSeats(room, config.legionIds);
      validateNightSeats(room, config.goodIds);
      const ids = [player.id, ...config.legionIds, ...config.goodIds];
      requireCondition(ids.length > 1 && new Set(ids).size === ids.length, 400,
        'Choose different players to show to this Legion.');
      break;
    }
    case 'minion':
    case 'demon':
      validateNightSeats(room, config.demonIds);
      validateNightSeats(room, config.minionIds);
      requireCondition(config.kind === 'minion' || !config.demonIds.length, 400, 'Demon info can show Minion seats.');
      requireCondition(config.kind === 'demon' || config.demonIds.length || config.minionIds.length, 400,
        'Choose a Demon or Minion seat to show.');
      break;
    case 'characters':
    case 'bluffs': {
      const bluff = config.kind === 'bluffs';
      if (!bluff) validateNightSeats(room, [config.characterPlayerId], 1);
      const briefing = bluff ? nightBriefing(room) : null;
      const lunatic = briefing?.lunaticIds?.includes(player.id);
      const customBluffs = briefing?.demons.includes(player.id) && briefing.customBluffs;
      const eligibleBluffs = lunatic ? briefing.lunaticBluffs : customBluffs || briefing?.bluffs;
      const allowed = bluff ? eligibleBluffs
        : [...room.script.roles, ...travellersForScript(room.script), ...activeNpcs(room)].map(role => role.id);
      const ids = config.roleIds;
      const bluffError = briefing?.duplicateBluffs ? 'Choose three good characters.'
        : lunatic || customBluffs ? 'Choose three different good characters.' : 'Choose three different out-of-play good characters.';
      requireCondition(Array.isArray(ids) && ids.length >= (bluff ? 3 : 1) && ids.length <= (bluff ? 3 : 2)
        && (briefing?.duplicateBluffs || new Set(ids).size === ids.length) && ids.every(id => allowed.includes(id)), 400,
      bluff ? bluffError : 'Choose one or two different characters.');
      break;
    }
    case 'number':
      requireCondition(Number.isInteger(config.value) && config.value >= 0 && config.value <= MAX_SEATS, 400,
        'Choose a whole number from 0 to 20.');
      break;
    case 'answer':
      requireBoolean(config.value, 'Answer');
      break;
    case 'grimoire': {
      validateNightSeats(room, config.playerIds, 1);
      requireBoolean(config.includeReminders, 'Include reminders');
      if (config.reminderIds !== undefined) {
        const ids = config.reminderIds;
        requireCondition(Array.isArray(ids) && ids.length <= MAX_REMINDERS && new Set(ids).size === ids.length
          && ids.every(id => typeof id === 'string') && (config.includeReminders || !ids.length), 400,
        'Choose different reminders from the included seats.');
        const available = new Set(snapshotReminders(room.reminders)
          .filter(note => config.playerIds.includes(note.playerId)).map(note => note.id));
        requireCondition(ids.every(id => available.has(id)), 409, previewError);
      }
      requireCondition(!(room.nightPrompts ?? []).some(prompt => prompt.playerId === player.id && prompt.card?.kind === 'grimoire'), 409,
        'Remove the previous Grimoire snapshot before sending another.');
      break;
    }
  }
  if (config.kind === 'number' || config.kind === 'answer') {
    for (const [key, label] of [['title', 'Card title'], ['context', 'Context']]) {
      const value = config[key];
      if (value === undefined || (typeof value === 'string' && !value.trim())) continue;
      readText(value, nightCardTextLimits[key], label, true);
    }
  }
  const card = makeNightCard(room, config);
  requireCondition(config.expectedCard === undefined || isDeepStrictEqual(config.expectedCard, card), 409, previewError);
  if (card.kind === 'bluffs') {
    room.nightPrompts = (room.nightPrompts ?? []).filter(prompt =>
      prompt.playerId !== player.id || prompt.card?.kind !== 'bluffs');
  }
  appendNightPrompt(room, player, { choiceCount: 0, card }, wraithRandom);
  if (card.kind === 'bluffs') {
    const otherRecipients = (room.bluffs ?? []).filter(bluffs => bluffs.playerId !== player.id);
    room.bluffs = [...otherRecipients, { playerId: player.id, roleIds: [...card.roleIds] }];
  }
}

function removeNightPrompt(room, { promptId }) {
  requireNight(room);
  room.nightPrompts = (room.nightPrompts ?? []).filter(({ id }) => id !== promptId);
}

function answerNightPrompt(room, player, { promptId, playerIds }) {
  requireNight(room);
  const prompt = (room.nightPrompts ?? []).find(prompt => prompt.id === promptId && nightPromptIsFor(prompt, player));
  requireCondition(prompt, 404, 'This night prompt is no longer available.');
  requireCondition(prompt.response === null, 409, 'This night prompt has already been answered.');
  requireCondition(!nightChoicesUnavailable(room, prompt), 409, 'There are too few eligible seats. Wait for the Storyteller to send a new prompt.');
  requireCondition(Array.isArray(playerIds) && playerIds.length === prompt.choiceCount
    && new Set(playerIds).size === playerIds.length && playerIds.every(id => room.seats.includes(id)),
  400, 'Select the requested number of different seated players.');
  requireCondition(!prompt.excludeSelf || !playerIds.includes(player.id), 400, 'You can’t choose yourself for this prompt.');
  prompt.response = [...playerIds];
  if (playerIds.length) {
    prompt.responseNames = playerIds.map(id => playerSeatName(room, findPlayer(room, id)));
    recordWraithObservation(room, { kind: 'choice', playerId: player.id, playerIds });
  }
}

function nightPromptIsFor({ playerId, recipientOccupancyId }, player) {
  return playerId === player.id && (recipientOccupancyId === undefined || recipientOccupancyId === (player.occupancyId ?? player.id));
}

function setTimer(room, { seconds }) {
  requireCondition(seconds === null || (Number.isInteger(seconds) && seconds >= 1 && seconds <= 3600), 400, 'Set a timer between 1 and 3600 seconds.');
  room.timerEndsAt = seconds === null ? null : new Date(Date.now() + seconds * 1000).toISOString();
}

function setNominationAudio(room, { mode }) {
  requireCondition(nominationAudioModes.has(mode), 400, 'Choose a nomination audio mode.');
  if (mode === 'open') delete room.nominationAudioMode;
  else room.nominationAudioMode = mode;
}

function privateVoiceOpen(room) {
  return room.phase === 'lobby' || (room.phase === 'day' && !room.dayClosed && !nominationsAreOpen(room)
    && room.nomination?.kind !== 'exile' && !legacyPublicFiddler(room));
}

function privateVoiceGroup(room, playerId) {
  return privateVoiceOpen(room) ? room.voice?.sideRooms?.find(({ memberIds }) => memberIds.includes(playerId)) : undefined;
}

function privateVoiceController(room, group) {
  if (room.phase === 'lobby') return null;
  return group?.memberIds.find(id => room.members.some(member => member.id === id && member.kind === 'player' && !member.vacant)) ?? null;
}

function nightCalls(room) {
  const night = room.nightVoice;
  if (night?.calls) return night.calls;
  if (!night?.playerId) return [];
  // Legacy saves held one visit. Keep its host, chat ID and audience generation.
  const { playerId, guestIds, invites } = night;
  const hostId = night.hostId ?? roomOwnerId(room);
  const chatId = night.chatId ?? [room.voiceEpoch ?? room.gameId ?? room.createdAt, playerId,
    night.versions?.[playerId] ?? 0].join(':');
  return [{ playerId, hostId, chatId, guestIds, invites }];
}

function editableNightVoice(room) {
  if (!room.nightVoice?.calls) {
    room.nightVoice = { versions: room.nightVoice?.versions ?? {}, calls: nightCalls(room) };
  }
  return room.nightVoice;
}

function nightCallFor(calls, memberId) {
  return calls.find(({ playerId, hostId, guestIds }) =>
    playerId === memberId || hostId === memberId || guestIds?.includes(memberId));
}

function cottageGeneration(room, playerId) {
  return `${room.voiceEpoch ?? `legacy-${room.day}`}:${room.nightVoice?.versions?.[playerId] ?? 0}`;
}

function nightCottage(room, playerId, calls) {
  const call = nightCallFor(calls, playerId);
  const memberIds = !call ? [playerId]
    : call.playerId === playerId ? [playerId, call.hostId, ...(call.guestIds ?? [])] : [];
  return {
    id: 'cottage:' + playerId, kind: 'cottage', playerId, memberIds,
    generation: cottageGeneration(room, playerId),
  };
}

export function voiceRoomFor(room, member) {
  requireMember(room, member);
  if (member.kind === 'spectator' && room.phase !== 'lobby') {
    return { id: SPECTATOR_VOICE, kind: 'spectator', name: 'Spectator voice', generation: currentGameId(room) };
  }
  if (room.phase === 'night' && !legacyPublicFiddler(room)) {
    const calls = nightCalls(room);
    const call = nightCallFor(calls, member.id);
    return nightCottage(room, call?.playerId ?? member.id, calls);
  }
  return privateVoiceGroup(room, member.id) ?? { id: TOWN_VOICE, generation: room.voiceEpoch };
}

function setSpectatorListening(room, member, { listening }) {
  requireBoolean(listening, 'Spectator listening setting');
  requireCondition(member.kind === 'spectator', 403, 'Only spectators can use this listening option.');
  requireCondition(!listening || room.phase === 'day', 409, 'Spectators can listen during the day.');
  if (listening) member.spectatorListening = true;
  else delete member.spectatorListening;
}

function requireCottages(room) {
  requireCondition(room.phase === 'night' && !legacyPublicFiddler(room), 409, 'Cottages are open during private night play.');
}

function rotateCottages(night, playerIds) {
  for (const id of playerIds) night.versions[id] = (night.versions[id] ?? 0) + 1;
}

function discardNightInvitations(calls, playerId) {
  for (const call of calls) {
    if (call.invites) call.invites = call.invites.filter(invite => invite.playerId !== playerId);
  }
}

function visitCottage(room, { playerId }, hostId) {
  requireCottages(room);
  if (playerId !== null) findOccupiedPlayer(room, playerId);
  const calls = nightCalls(room);
  const previous = calls.find(call => call.hostId === hostId);
  if (playerId === (previous?.playerId ?? null)) return;
  const targetCall = playerId === null ? undefined : nightCallFor(calls, playerId);
  requireCondition(!targetCall || targetCall === previous, 409, 'That player is already in another private night chat.');

  const night = editableNightVoice(room);
  rotateCottages(night, new Set([previous?.playerId ?? hostId, playerId ?? hostId, ...(previous?.guestIds ?? [])]));
  night.calls = night.calls.filter(call => call.hostId !== hostId);
  if (playerId !== null) {
    discardNightInvitations(night.calls, playerId);
    night.calls.push({ hostId, playerId, chatId: randomUUID() });
    recordWraithObservation(room, { kind: 'wake', playerId });
  }
}

function activeNightChat(room, chatId) {
  requireCottages(room);
  const call = nightCalls(room).find(call => call.chatId === chatId);
  requireCondition(call, 409, 'The private night chat has changed. Check the current call.');
  return call;
}

function editableNightCall(room, chatId) {
  return editableNightVoice(room).calls.find(call => call.chatId === chatId);
}

function inviteToNightChat(room, { chatId, playerIds }, actor) {
  const call = activeNightChat(room, chatId);
  requireCondition(actor.id === call.hostId, 403, 'Only the Storyteller in this call can send invitations.');
  const occupiedIds = occupiedSeatIds(room);
  requireCondition(Array.isArray(playerIds) && playerIds.length && playerIds.length <= room.seats.length
    && new Set(playerIds).size === playerIds.length && playerIds.every(id => occupiedIds.includes(id)), 409,
    'Choose seated players for this private night chat.');
  const calls = nightCalls(room);
  for (const id of playerIds) {
    const name = findOccupiedPlayer(room, id).name;
    requireCondition(!nightCallFor(calls, id), 409, name + ' is already in a private night chat.');
    requireCondition(!calls.some(candidate => candidate.invites?.some(invite => invite.playerId === id)), 409,
      name + ' is unavailable for a night invitation.');
  }
  const editable = editableNightCall(room, chatId);
  editable.invites ??= [];
  editable.invites.push(...playerIds.map(playerId => ({ id: randomUUID(), playerId })));
}

function nightCallWithInvite(room, inviteId, playerId) {
  requireCottages(room);
  const call = nightCalls(room).find(candidate => candidate.invites?.some(invite => invite.id === inviteId
    && (playerId === undefined || invite.playerId === playerId)));
  requireCondition(call, 404, 'This private night invitation is no longer available.');
  return call;
}

function answerNightInvite(room, player, { inviteId, accept }) {
  requireCondition(player.kind === 'player', 403, 'Take a seat to join a private night chat.');
  requireBoolean(accept, 'Invitation response');
  const { chatId } = nightCallWithInvite(room, inviteId, player.id);
  if (accept) requireCondition(!nightCallFor(nightCalls(room), player.id), 409, 'You are already in a private night chat.');
  const call = editableNightCall(room, chatId);
  call.invites = call.invites.filter(invite => invite.id !== inviteId);
  if (!accept) return;
  call.guestIds ??= [];
  call.guestIds.push(player.id);
  rotateCottages(room.nightVoice, [call.playerId, player.id]);
}

function cancelNightInvite(room, { inviteId }, actor) {
  const { hostId, chatId } = nightCallWithInvite(room, inviteId);
  requireCondition(actor.id === hostId, 403, 'Only the Storyteller in this call can cancel invitations.');
  const call = editableNightCall(room, chatId);
  call.invites = call.invites.filter(invite => invite.id !== inviteId);
}

function removeFromNightChat(room, playerId) {
  const calls = nightCalls(room);
  const current = nightCallFor(calls, playerId);
  if (current && (current.playerId === playerId || current.hostId === playerId)) {
    visitCottage(room, { playerId: null }, current.hostId);
    return;
  }
  if (!current && !calls.some(call => call.invites?.some(invite => invite.playerId === playerId))) return;
  const night = editableNightVoice(room);
  discardNightInvitations(night.calls, playerId);
  if (!current) return;
  const call = nightCallFor(night.calls, playerId);
  call.guestIds = call.guestIds.filter(id => id !== playerId);
  rotateCottages(night, [call.playerId, playerId]);
}

function leaveNightChat(room, player, { chatId }) {
  const call = activeNightChat(room, chatId);
  requireCondition(call.guestIds?.includes(player.id), 403, 'Only invited guests can return to their cottage.');
  removeFromNightChat(room, player.id);
}

function removeNightGuest(room, { chatId, playerId }, actor) {
  const call = activeNightChat(room, chatId);
  requireCondition(actor.id === call.hostId, 403, 'Only the Storyteller in this call can remove guests.');
  requireCondition(call.guestIds?.includes(playerId), 409, 'That guest is no longer in this private night chat.');
  removeFromNightChat(room, playerId);
}

function clearVoiceChats(room) {
  delete room.voice;
}

function removeFromVoice(room, playerId) {
  if (!room.voice?.sideRooms) return;
  const group = privateVoiceGroup(room, playerId);
  if (group) {
    group.memberIds = group.memberIds.filter((id) => id !== playerId);
    group.generation = randomUUID();
    if (!group.memberIds.length) room.voice.sideRooms = room.voice.sideRooms.filter(({ id }) => id !== group.id);
  }
  const roomWithoutController = group && !privateVoiceController(room, group) ? group.id : null;
  room.voice.requests = room.voice.requests.filter(({ fromId, channelId }) =>
    fromId !== playerId && channelId !== roomWithoutController);
}

export function expireSideRoomMembers(room, playerIds) {
  let changed = false;
  for (const playerId of playerIds) {
    if (privateVoiceGroup(room, playerId)) {
      removeFromVoice(room, playerId);
      changed = true;
    }
  }
  if (changed) room.revision++;
  return changed;
}

function moveToVoiceGroup(room, group, playerId) {
  removeFromVoice(room, playerId);
  group.memberIds.push(playerId);
  group.generation = randomUUID();
}

function enterVoiceRoom(room, actor, { channelId, requestOnly = false }) {
  requireCondition(actor.kind !== 'spectator' || room.phase === 'lobby', 403,
    'Spectators use their own voice room after the game starts.');
  requireBoolean(requestOnly, 'Voice request setting');
  if (channelId === TOWN_VOICE) {
    requireCondition(!requestOnly, 400, 'Join Town Square directly.');
    requireCondition(room.phase !== 'night' || legacyPublicFiddler(room), 409, 'Town Square is closed during private night play.');
    if (privateVoiceGroup(room, actor.id)) removeFromVoice(room, actor.id);
    return;
  }
  requireCondition(SIDE_VOICE_ROOMS.has(channelId), 404, 'Choose a voice room.');
  requireCondition(privateVoiceOpen(room), 409, 'Side rooms are open in the lobby and during daytime discussion.');
  let group = room.voice?.sideRooms?.find(({ id }) => id === channelId);
  if (group?.memberIds.includes(actor.id)) return;
  const controllerId = privateVoiceController(room, group);
  const needsApproval = controllerId && actor.kind !== 'host';
  requireCondition(!requestOnly || needsApproval, 409, 'This room is now open. Select Join to enter.');
  if (!room.voice?.sideRooms) room.voice = { sideRooms: [], requests: [] };
  if (!group) {
    group = { id: channelId, memberIds: [] };
    room.voice.sideRooms.push(group);
  }
  if (!needsApproval) {
    if (!controllerId) room.voice.requests = room.voice.requests.filter(request => request.channelId !== channelId);
    moveToVoiceGroup(room, group, actor.id);
    return;
  }
  const requests = room.voice.requests;
  if (requests.some(request => request.fromId === actor.id && request.channelId === channelId)) return;
  room.voice.requests = requests.filter(({ fromId }) => fromId !== actor.id);
  room.voice.requests.push({ id: randomUUID(), fromId: actor.id, channelId });
}

function respondToVoiceRequest(room, actor, { requestId, accept }, roomPresent) {
  requireCondition(actor.kind !== 'spectator', 403, 'Take a seat to use voice chat.');
  requireCondition(privateVoiceOpen(room), 409, 'Side rooms are open during daytime discussion.');
  requireBoolean(accept, 'Voice request response');
  const group = privateVoiceGroup(room, actor.id);
  const request = privateVoiceController(room, group) === actor.id
    && room.voice.requests.find(({ id, channelId }) => id === requestId && channelId === group.id);
  requireCondition(request, 404, 'This voice request is no longer available.');
  requireCondition(roomPresent, 409, 'Reconnect to the room before responding to a join request.');
  if (accept) moveToVoiceGroup(room, group, request.fromId);
  else room.voice.requests = room.voice.requests.filter(({ id }) => id !== request.id);
}

function cancelVoiceRequest(room, sender, { requestId }) {
  const request = room.voice?.sideRooms && room.voice.requests.find(({ id, fromId }) => id === requestId && fromId === sender.id);
  requireCondition(request, 404, 'This voice request is no longer available.');
  room.voice.requests = room.voice.requests.filter(({ id }) => id !== request.id);
}

const hostActions = new Map([
  ['order', orderSeats],
  ['gatherSeats', gatherSeats],
  ['addSeat', addSeat],
  ['setSeatCount', setSeatCount],
  ['emptySeat', emptySeat],
  ['removeSeat', removeSeat],
  ['clearSeats', clearSeats],
  ['shuffleSeats', shuffleSeats],
  ['moveSeat', moveSeat],
  ['script', (room, { script }) => {
    requireCondition(room.phase === 'lobby', 409, 'Choose scripts in the lobby.');
    room.script = readScript(script);
    delete room.fiddlerEnabled;
    delete room.activeNpcIds;
    delete room.roleDraft;
    delete room.setupDemon;
    room.members.forEach(clearRole);
    room.reminders = [];
    room.nightDone = [];
    room.nightSkipped = [];
  }],
  ['assign', assignRole],
  ['deal', dealRoles],
  ['beginRoleDraft', beginRoleDraft],
  ['assignDraftRole', assignDraftRole],
  ['sendRoleDraft', sendRoleDraft],
  ['discardRoleDraft', discardRoleDraft],
  ['setSetupDemon', setSetupDemon],
  ['seatTraveller', seatTraveller],
  ['phase', setPhase],
  ['reset', resetGame],
  ['clearGrimoire', clearGrimoire],
  ['executionHighscore', setExecutionHighscore],
  ['openButcherNomination', openButcherNomination],
  ['alive', (room, { playerId, alive, registerAsDead = false }) => {
    requireNoRiot(room);
    requireCondition(!room.pointingVote, 409, 'Finish or cancel the current vote before changing a player’s life.');
    requireCondition(!room.nomination || room.nomination.stage === 'defence', 409, 'Finish or cancel voting before changing a player’s life.');
    requireCondition(room.nomination?.kind !== 'exile' || room.nomination.nomineeId !== playerId, 409,
      'Finish or cancel the exile before changing that Traveller’s life.');
    requireBoolean(alive, 'Life setting');
    const player = findPlayer(room, playerId);
    requireRegistration(room, player, registerAsDead, !alive);
    changeLife(room, player, alive, registerAsDead);
  }],
  ['openNominations', openingNominations],
  ['startRiot', startRiot],
  ['riotNominate', riotNominate],
  ['finishRiot', finishRiot],
  ['nominate', startNomination],
  ['beginVote', beginVote],
  ['pauseVote', pauseVote],
  ['restartVote', restartVote],
  ['cancelVote', cancelVote],
  ['resolveExile', resolveExile],
  ['resolveVote', resolveVote],
  ['executePlayer', executePlayer],
  ['setFiddler', setFiddler],
  ['setNpc', setNpc],
  ['restoreGhostVotes', restoreGhostVotes],
  ['startPointing', startPointing],
  ['closePointingVote', closePointingVote],
  ['resolveBoomdandyVote', resolveBoomdandyVote],
  ['startFiddler', startFiddler],
  ['openFiddlerVote', openFiddlerVote],
  ['startLilMonstaVote', startLilMonstaVote],
  ['setLilMonstaBabysitter', setLilMonstaBabysitter],
  ['countdownPointingVote', countdownPointingVote],
  ['freezePointingVote', freezePointingVote],
  ['resolvePointingVote', resolvePointingVote],
  ['cancelPointingVote', cancelPointingVote],
  ['reminder', addReminder],
  ['moveReminder', moveReminder],
  ['editReminder', (room, { id, text }) => {
    const reminder = findReminder(room, id);
    requireCondition(reminder.sourceRoleId === undefined, 400, 'Character reminder text cannot be changed.');
    requireCondition(typeof text === 'string', 400, 'Enter Reminder.');
    if (!text.trim()) {
      room.reminders = room.reminders.filter(candidate => candidate !== reminder);
      return;
    }
    reminder.text = readText(text, 160, 'Reminder');
  }],
  ['flipReminder', (room, { id }) => {
    const reminder = findReminder(room, id);
    reminder.flipped = !reminder.flipped;
  }],
  ['removeReminder', (room, { id }) => {
    room.reminders = room.reminders.filter((reminder) => reminder.id !== id);
  }],
  ['revealSeat', revealSeat],
  ['revealRoles', (room) => {
    requireCondition(room.phase === 'ended', 409, 'End the game before revealing roles.');
    if (room.rolesRevealed) return;
    for (const player of seatedPlayers(room)) revealCharacter(room, player);
    room.rolesRevealed = true;
    delete room.revealedSeatIds;
  }],
  ['lock', (room, { locked }) => {
    requireBoolean(locked, 'Lock setting');
    room.locked = locked;
  }],
  ['setWraithAccess', setWraithAccess],
  ['removeNightPrompt', removeNightPrompt],
  ['timer', setTimer],
  ['nominationAudio', setNominationAudio],
  ['voiceRecall', clearVoiceChats],
]);

const ownerActions = new Map([
  ['removeMember', removeMember],
  ['inviteStoryteller', inviteStoryteller],
  ['cancelStorytellerInvite', cancelStorytellerInvite],
  ['revokeStoryteller', revokeStoryteller],
  ['handOverRoom', handOverRoom],
]);

const storytellerActions = new Map([
  ['announce', announce],
  ['setBanshee', setBanshee],
  ['nightDone', setNightDone],
  ['nightPrompt', sendNightPrompt],
  ['nightCard', sendNightCard],
  ['configuredNightCard', sendConfiguredNightCard],
  ['voiceVisitCottage', (room, { playerId, chatId }, actor) => {
    if (playerId === null) {
      const call = activeNightChat(room, chatId);
      requireCondition(actor.id === call.hostId, 403, 'Only the Storyteller in this call can end it.');
    }
    visitCottage(room, { playerId }, actor.id);
  }],
  ['voiceInviteNight', inviteToNightChat],
  ['voiceCancelNightInvite', cancelNightInvite],
  ['voiceRemoveNightGuest', removeNightGuest],
]);

export function applyAction(room, actor, action, { roomPresent = true, offlinePlayerIds, wraithRandom = Math.random } = {}) {
  requireMember(room, actor);
  requireCondition(action && typeof action.type === 'string', 400, 'Choose a room action.');
  switch (action.type) {
    case 'sit':
      sit(room, actor, action);
      break;
    case 'vacateSeat':
      vacateSeat(room, actor, action);
      break;
    case 'requestTraveller':
      requestTraveller(room, actor, action);
      break;
    case 'answerStorytellerInvite':
      answerStorytellerInvite(room, actor, action);
      break;
    case 'travelOut':
      travelOut(room, actor.kind === 'host' ? findPlayer(room, action.playerId) : actor);
      break;
    case 'callExile':
      startExile(room, actor, action);
      break;
    case 'vote':
      setVoteHand(room, currentBallot(room, action), actor, action.yes, action.double);
      break;
    case 'pointAtPlayer':
      pointAtPlayer(room, actor, action);
      break;
    case 'chat':
      sendChat(room, actor, action);
      break;
    case 'answerNightPrompt':
      answerNightPrompt(room, actor, action);
      break;
    case 'configuredNightReply':
      sendConfiguredNightReply(room, actor, action);
      break;
    case 'setWraithEyes':
      setWraithEyes(room, actor, action);
      break;
    case 'voiceEnterRoom':
      enterVoiceRoom(room, actor, action);
      break;
    case 'spectatorListening':
      setSpectatorListening(room, actor, action);
      break;
    case 'voiceLeave':
      removeFromVoice(room, actor.id);
      break;
    case 'voiceRespond':
      respondToVoiceRequest(room, actor, action, roomPresent);
      break;
    case 'voiceCancel':
      cancelVoiceRequest(room, actor, action);
      break;
    case 'voiceAnswerNightInvite':
      answerNightInvite(room, actor, action);
      break;
    case 'voiceLeaveNightChat':
      leaveNightChat(room, actor, action);
      break;
    default: {
      const ownerAction = ownerActions.get(action.type);
      const storytellerAction = storytellerActions.get(action.type);
      const handler = ownerAction ?? storytellerAction ?? hostActions.get(action.type);
      requireCondition(handler, 400, 'Unknown room action.');
      requireCondition(actor.kind === 'host', 403, 'Only the Storyteller can do that.');
      if (ownerAction) requireRoomOwner(room, actor);
      if (action.type === 'clearSeats') handler(room, action, offlinePlayerIds);
      else if (storytellerAction) handler(room, action, actor, wraithRandom);
      else handler(room, action);
    }
  }
  touch(room);
}

function visibleMember(room, subject, viewer, rolesRevealed) {
  const visible = { id: subject.id, name: playerSeatName(room, subject), kind: subject.kind };
  if (subject.vacant) visible.vacant = true;
  if (subject.travellerRequest && (subject === viewer || viewer.kind === 'host')) {
    visible.travellerRequest = subject.travellerRequest;
  }
  if (subject.kind === 'spectator' && !canTakeSeat(room, subject) && (subject === viewer || viewer.kind === 'host')) {
    visible.seatEligible = false;
  }
  if (subject.kind !== 'player') return visible;
  if (subject.occupancyId && isActiveGame(room) && (subject === viewer || viewer.kind === 'host')) {
    visible.occupancyId = subject.occupancyId;
  }
  const publicLife = room.phase === 'night' && viewer.kind !== 'host' ? room.nightLife?.[subject.id] : undefined;
  const { alive, deadVote } = publicLife ?? subject;
  const hiddenSpend = viewer.kind !== 'host' && viewer !== subject && room.secretGhostVotes?.includes(subject.id);
  Object.assign(visible, { alive, deadVote: hiddenSpend || deadVote });
  if (!alive && bansheeVote(subject)) visible.bansheeActive = true;
  const traveller = isTraveller(room, subject);
  if (traveller) Object.assign(visible, { traveller: true, roleId: subject.roleId });
  if (viewer.kind === 'host') {
    Object.assign(visible, {
      roleId: subject.roleId, alignment: subject.alignment,
      shownRoleId: subject.shownRoleId, shownAlignment: subject.shownAlignment,
    });
    if (subject.registersAsDead === true) visible.registersAsDead = true;
    if (canRegisterAsDead(room, subject)) visible.canRegisterAsDead = true;
  } else if (rolesRevealed) {
    Object.assign(visible, { roleId: subject.roleId, alignment: subject.alignment, shownRoleId: subject.shownRoleId });
  } else if (subject === viewer) {
    if (!traveller && torEnabled(room)) {
      if (subject.torIdentity) Object.assign(visible, subject.torIdentity, { torIdentityRevealed: true });
    } else Object.assign(visible, {
      roleId: traveller ? subject.roleId : subject.shownRoleId,
      alignment: traveller ? subject.alignment : subject.shownAlignment,
    });
  }
  return visible;
}

function visibleBallot({ id, day, nominatorId, nomineeId, nomineeName, threshold, ballots, votes, kind, exileOutcome, secret,
  countedVotes, publicVotes }, viewer,
  { includeBallots = true } = {}) {
  const identification = { id, day, nominatorId, nomineeId, ...(nomineeName && { nomineeName }), ...(secret && { secret: true }) };
  const host = viewer.kind === 'host';
  if (secret && !host) return identification;
  return {
    ...identification, threshold, votes: host ? votes : publicVotes ?? votes,
    ...(host && countedVotes !== undefined && { countedVotes }),
    ...(kind && { kind }),
    ...(exileOutcome && { exileOutcome }),
    ...(includeBallots && { ballots: ballots.map(({ playerId, playerName, yes, weight }) => ({
      playerId, yes, ...(playerName && { playerName }), ...(weight !== undefined && { weight }),
    })) }),
  };
}

function visibleNomination(room, viewer) {
  const { nomination } = room;
  const { clock, order, ballots, stage, countId } = nomination;
  const ballot = { ...visibleBallot(nomination, viewer), order: [...order], stage, countId: countId ?? null };
  if (stage === 'defence' && nomination.kind !== 'exile' && ballot.threshold !== undefined) {
    ballot.threshold = votingThreshold(room);
  }
  if (nomination.voudonId) {
    ballot.voudonId = nomination.voudonId;
    if (viewer.kind === 'player') ballot.canRaiseHand = voterEligible(nomination, viewer);
  }
  if (nomination.doubleHands?.includes(viewer.id)) ballot.ownDouble = true;
  const own = ballots.find(({ playerId }) => playerId === viewer.id);
  if (own?.usedDeadVote) ballot.ownGhostVote = true;
  if (viewer.kind === 'host' && nomination.restartOptions) ballot.restartOptions = structuredClone(nomination.restartOptions);
  // The Storyteller may still make this ballot secret before starting the count.
  if (stage === 'defence' && viewer.kind === 'player') ballot.handRaised = nomination.readyHands?.includes(viewer.id) ?? false;
  if (nomination.secret && viewer.kind !== 'host') {
    if (clock) {
      const { startsAt, stepMs, pausedAt, raisedHands } = clock;
      ballot.clock = { startsAt, stepMs, ...(pausedAt !== undefined && { pausedAt }) };
      if (viewer.kind === 'player') ballot.handRaised = raisedHands.includes(viewer.id);
    }
    if (own) ballot.ownBallot = own.yes;
    return ballot;
  }
  ballot.voterId = stage === 'voting' ? order[ballots.length] : null;
  if (clock) ballot.clock = { ...clock, raisedHands: [...clock.raisedHands] };
  return ballot;
}

function nightOrder(room) {
  const period = room.day === 0 ? 'firstNight' : 'otherNight';
  const inherited = new Map();
  if (period === 'otherNight') {
    const markers = new Map([['cannibal', 'lunch'], ['pixie', 'has ability']]);
    for (const note of room.reminders) {
      if (note.flipped || markers.get(note.sourceRoleId) !== note.text.toLowerCase()
          || inherited.has(note.sourceRoleId) || !room.seats.includes(note.playerId)) continue;
      const source = findPlayer(room, note.playerId);
      const role = findRole(room, source.shownRoleId ?? source.roleId);
      if (role?.otherNight > 0) inherited.set(note.sourceRoleId, role);
    }
  }
  return room.seats.flatMap((playerId) => {
    const player = findPlayer(room, playerId);
    const lunatic = player.roleId === 'lunatic' || hasLunaticReminder(room, player);
    const nightRoleId = lunatic ? 'lunatic' : player.shownRoleId ?? player.roleId;
    const role = findRole(room, nightRoleId);
    const firstNight = role?.id === 'apprentice' && player.travellerFirstNightDay === room.day;
    const abilityRole = inherited.get(role?.id);
    const order = abilityRole?.otherNight ?? role?.[firstNight ? 'firstNight' : period];
    if (!(order > 0)) return [];
    return [{
      playerId, roleId: role.id, order, alive: player.alive || player.registersAsDead === true,
      ...(firstNight ? { firstNight: true } : {}),
      ...(abilityRole && { abilityRoleId: abilityRole.id }),
      done: room.nightDone.includes(playerId),
      skipped: room.nightSkipped?.includes(playerId) ?? false,
    }];
  }).sort((a, b) => a.order - b.order);
}

function nightMilestones(room, briefing) {
  const period = room.day === 0 ? 'firstNight' : 'otherNight';
  const explicit = room.script[period];
  const position = (id, fallback) => {
    const index = explicit?.indexOf(id) ?? -1;
    return index < 0 ? fallback : index + 1;
  };
  const steps = [
    { id: 'dusk', order: position('dusk', 0) },
    { id: 'dawn', order: position('dawn', 10001) },
  ];
  const lilMonstaInPlay = isLilMonstaInPlay(room);
  const opening = period === 'firstNight';
  if (opening && briefing.tor) {
    steps.push({ id: 'tor-opening', order: position('demoninfo', 3) });
  } else if (briefing.poppyGrower && (!opening || briefing.fullBriefing || lilMonstaInPlay)) {
    steps.push({ id: 'poppy-grower-briefing', order: position('demoninfo', 3) });
  } else if (opening && briefing.fullBriefing && !lilMonstaInPlay) {
    const summonerSetup = !briefing.demons.length && briefing.minions.some(id => actualRoleId(room, findPlayer(room, id)) === 'summoner');
    const ordinaryDemons = briefing.demons.filter(id => !briefing.legion?.includes(id));
    for (const [id, kind, recipients] of [['minioninfo', 'minion', briefing.minions], ['demoninfo', 'demon', ordinaryDemons]]) {
      const noSummonerTeamInfo = summonerSetup && (kind === 'demon' || recipients.length < 2);
      if (!noSummonerTeamInfo && (!(briefing.legion || briefing.marionettes && kind === 'minion') || recipients.length)
        && (!explicit || explicit.includes(id))) {
        steps.push({ id, kind, recipients, order: position(id, officialCharacters.firstNight.indexOf(id) + 1) });
      }
    }
    if (briefing.legion) steps.push({ id: 'legion-briefing', kind: 'legion', recipients: briefing.legion,
      order: position('demoninfo', 3) });
  }
  if (briefing.toymaker) steps.push({ id: 'toymaker-attack', order: position('demoninfo', 3) + 0.1 });
  const demons = room.script.roles.filter(role => role.team === 'demon');
  const lilMonsta = demons.find(role => role.id === LIL_MONSTA);
  if (lilMonsta?.[period] > 0 && lilMonstaInPlay) {
    steps.push({ id: LIL_MONSTA, roleId: LIL_MONSTA, order: lilMonsta[period] });
  }
  const fiddler = room.script.roles.find(role => role.id === 'fiddler' && role.team === 'fabled');
  if (fiddler?.[period] > 0 && fiddlerEnabled(room)) {
    steps.push({ id: 'fiddler', roleId: 'fiddler', order: fiddler[period] });
  }
  return steps;
}

function projectNightCard(card) {
  const copy = structuredClone(card);
  if (copy.kind === 'grimoire') {
    for (const player of copy.players) player.reminders = snapshotReminders(player.reminders);
  }
  return copy;
}

function projectNightPrompt({ recipientName, recipientOccupancyId, responseNames, ...prompt }) {
  return { ...prompt, ...(prompt.card && { card: projectNightCard(prompt.card) }),
    response: prompt.response && [...prompt.response] };
}

function nightHistoryPlayerName(room, id) {
  const player = room.members.find(member => member.id === id) ?? room.vacantPlayers?.find(seat => seat.id === id);
  return player ? playerSeatName(room, player) : 'Former player';
}

function currentNightHistoryPrompts(room) {
  return (room.nightPrompts ?? []).filter(prompt => prompt.card?.kind !== 'grimoire').map(prompt => {
    if (prompt.recipientOccupancyId !== undefined && (!prompt.response?.length || prompt.responseNames)) return prompt;
    // A saved in-progress night may predate the name and occupancy snapshots.
    const recipient = room.members.find(({ id }) => id === prompt.playerId);
    const responseNames = prompt.responseNames ?? prompt.response?.map(id => nightHistoryPlayerName(room, id));
    return { ...prompt,
      recipientName: prompt.recipientName ?? recipient?.name ?? 'Former player',
      recipientOccupancyId: prompt.recipientOccupancyId ?? recipient?.occupancyId ?? prompt.playerId,
      ...(responseNames?.length && { responseNames }) };
  });
}

function currentNightHistoryWakes(room) {
  const skipped = new Set(room.nightSkipped);
  return room.nightDone.map(id => ({
    recipientName: room.nightWakeNames?.[id] ?? nightHistoryPlayerName(room, id),
    status: skipped.has(id) ? 'skipped' : 'done',
  }));
}

function projectNightHistory(room, viewer) {
  const host = viewer.kind === 'host';
  const occupancyId = viewer.occupancyId ?? viewer.id;
  const nights = [...(room.nightHistory ?? [])];
  if (room.phase === 'night') {
    nights.push({ night: room.day + 1, prompts: currentNightHistoryPrompts(room),
      ...(host && { wakes: currentNightHistoryWakes(room) }) });
  }
  return nights.flatMap(({ night, prompts, wakes }) => {
    const visible = prompts.filter(prompt => host || (prompt.playerId === viewer.id
      && prompt.recipientOccupancyId === occupancyId)).map(prompt => ({
      ...projectNightPrompt(prompt),
      ...(host && { recipientName: prompt.recipientName }),
      ...(prompt.responseNames?.length && { responseNames: [...prompt.responseNames] }),
    }));
    const visibleWakes = host && wakes?.length ? { wakes: structuredClone(wakes) } : {};
    return visible.length || visibleWakes.wakes ? [{ night, prompts: visible, ...visibleWakes }] : [];
  });
}

function projectVoice(room, viewer) {
  const channel = voiceRoomFor(room, viewer);
  if (channel.id === SPECTATOR_VOICE) {
    const memberIds = room.members.filter(member => member.kind === 'spectator').map(member => member.id);
    return { channelId: channel.id, channels: [{ id: channel.id, kind: channel.kind, name: channel.name, memberIds }],
      privateOpen: false, spectatorListening: viewer.spectatorListening === true, incoming: [], outgoing: [] };
  }
  const privateOpen = privateVoiceOpen(room);
  const groups = privateOpen ? room.voice?.sideRooms ?? [] : [];
  const cottagePhase = room.phase === 'night' && !legacyPublicFiddler(room);
  const town = {
    id: TOWN_VOICE,
    memberIds: cottagePhase ? [] : room.members
      .filter(({ id, kind }) => (room.phase === 'lobby' || kind !== 'spectator') && !privateVoiceGroup(room, id))
      .map(({ id }) => id),
  };
  const mode = channel?.id === TOWN_VOICE ? nominationAudio(room) : undefined;
  const speakers = mode === 'zookeeper' ? nominationSpeakers(room) : undefined;
  const sideRooms = Array.from(SIDE_VOICE_ROOMS, ([id, name]) => {
    const group = groups.find(candidate => candidate.id === id);
    return { id, name, kind: 'side', memberIds: [...(group?.memberIds ?? [])], controllerId: privateVoiceController(room, group) };
  });
  const controlledRoomIds = new Set(sideRooms.filter(({ controllerId }) => controllerId).map(({ id }) => id));
  const requests = (room.voice?.requests ?? []).filter(({ channelId }) => controlledRoomIds.has(channelId));
  const controlsRoom = sideRooms.some(({ id, controllerId }) => id === channel?.id && controllerId === viewer.id);
  const calls = cottagePhase ? nightCalls(room) : [];
  const currentCall = nightCallFor(calls, viewer.id);
  const busySeats = viewer.kind === 'host' ? new Set(calls.filter(call => call !== currentCall)
    .flatMap(call => [call.playerId, ...(call.guestIds ?? [])])) : null;
  const nightBusyPlayerIds = busySeats?.size ? occupiedSeatIds(room).filter(id => busySeats.has(id)) : [];
  let cottages = [];
  if (cottagePhase && channel) {
    cottages = viewer.kind === 'host'
      ? [viewer.id, ...occupiedSeatIds(room)].map(id => {
        const cottage = nightCottage(room, id, calls);
        return busySeats.has(id) ? { ...cottage, memberIds: [] } : cottage;
      })
      : [channel];
  }
  const invitingCall = viewer.kind === 'player' && !currentCall
    ? calls.find(call => call.invites?.some(invite => invite.playerId === viewer.id)) : undefined;
  const invite = invitingCall?.invites.find(({ playerId }) => playerId === viewer.id);
  const nightChat = currentCall && channel ? {
    id: currentCall.chatId,
    ownerId: currentCall.playerId,
    memberIds: channel.memberIds,
    canLeave: currentCall.guestIds?.includes(viewer.id) ?? false,
    ...(currentCall.hostId === viewer.id && { invites: (currentCall.invites ?? []).map(({ id, playerId }) => ({ id, playerId })) }),
  } : null;
  return {
    channelId: channel?.id ?? null,
    channels: [town, ...sideRooms,
      ...cottages.map(({ id, kind, playerId, memberIds }) => ({ id, kind, playerId, memberIds }))],
    privateOpen,
    ...(viewer.kind === 'spectator' && { spectatorListening: viewer.spectatorListening === true }),
    ...(viewer.kind === 'host' && room.nominationAudioMode && { nominationAudio: room.nominationAudioMode }),
    ...(mode === 'baker' && { bakerNominee: room.nomination.nomineeId === STORYTELLER_NOMINEE_ID
      ? roomOwnerId(room) : room.nomination.nomineeId }),
    ...(speakers && { zookeeperActive: true, canSpeak: speakers.includes(viewer.id) }),
    incoming: controlsRoom
      ? requests.filter(({ channelId }) => channelId === channel.id).map(({ id, fromId, channelId }) => ({ id, fromId, channelId })) : [],
    outgoing: requests.filter(({ fromId }) => fromId === viewer.id).map(({ id, fromId, channelId }) => ({ id, fromId, channelId })),
    ...(nightChat && { nightChat }),
    ...(invite && { nightInvite: { id: invite.id, fromId: invitingCall.hostId } }),
    ...(nightBusyPlayerIds.length > 0 && { nightBusyPlayerIds }),
  };
}

function projectChat(room, viewer) {
  const { chat } = room;
  const visible = [];
  for (let index = chat.length - 1; index >= 0 && visible.length < MAX_MESSAGES; index--) {
    const { audienceIds, noticeIds, ...message } = chat[index];
    if (message.to === null) {
      const channelId = message.channelId ?? TOWN_VOICE;
      if (audienceIds?.includes(viewer.id) ?? channelId === TOWN_VOICE) {
        visible.push({ ...message, channelId, channelName: message.channelName ?? chatChannelName(room, channelId) });
      }
    } else if (audienceIds?.includes(viewer.id) ?? (message.from === viewer.id || message.to === viewer.id)) {
      visible.push(message);
    } else if (room.phase !== 'night' && viewer.kind === 'player' && noticeIds?.includes(viewer.id)) {
      const { id, at, fromName, toName } = message;
      visible.push({ id, at, kind: 'whisper-notice', text: `${fromName} whispered to ${toName}.` });
    }
  }
  return visible.reverse();
}

export function projectRoom(room, viewer, { includeScript = true, includeChat = true } = {}) {
  requireMember(room, viewer);
  const {
    code, name, phase, day, locked, timerEndsAt, dayClosed,
    members, seats, script, nomination, ballotHistory, block, lastExecution,
  } = room;
  const rolesRevealed = phase === 'ended' && room.rolesRevealed === true;
  const revealed = new Set(phase === 'ended' ? room.revealedSeatIds ?? [] : []);
  const publicCharacter = member => rolesRevealed || revealed.has(member.id);
  const host = viewer.kind === 'host';
  const displayedBlock = host || !room.legionPublicExecution ? block : room.legionPublicExecution.block;
  const latestBallot = phase === 'day' && ballotHistory.findLast(ballot => ballot.day === day);
  const ownBallot = viewer.kind === 'player' && latestBallot && latestBallot.ballots.find(({ playerId }) => playerId === viewer.id);
  const blockPrivate = viewer.kind !== 'host' && (nomination?.secret || room.secretVoteDay === day);
  const chatChannel = chatChannelFor(room, viewer);
  const chatAudienceKey = chatAudienceKeyFor(room, chatChannel);
  const voice = projectVoice(room, viewer);
  // The shared lobby needs display names only for participants in the same call.
  const lobbyVoicePeers = phase === 'lobby'
    ? new Set(voice.channels.find(channel => channel.id === voice.channelId)?.memberIds) : null;
  const result = {
    code, name, phase, day, revision: viewer.viewRevision ?? room.revision,
    ownerId: roomOwnerId(room),
    gameId: room.gameId ?? room.createdAt ?? code,
    locked, timerEndsAt, dayClosed, rolesRevealed, nominationsOpen: nominationsAreOpen(room),
    fiddlerEnabled: fiddlerEnabled(room),
    activeNpcs: structuredClone(activeNpcs(room)),
    winner: phase === 'ended' ? room.winner ?? null : null,
    ...(revealed.size > 0 && { revealedSeatIds: [...revealed] }),
    you: { roleId: null, alignment: null, ...visibleMember(room, viewer, viewer, publicCharacter(viewer)),
      ...(isRoomOwner(room, viewer) && { owner: true }) },
    ...(viewer.storytellerInvite && { storytellerInvite: { ...viewer.storytellerInvite } }),
    members: [...members.filter(member => canSeeRosterMember(viewer, member) || lobbyVoicePeers?.has(member.id)),
      ...(room.vacantPlayers ?? [])]
      .map(member => visibleMember(room, member, viewer, publicCharacter(member))),
    seats: [...seats],
    ...(phase === 'lobby' && room.seatSlots && {
      seatSlots: room.seatSlots.map(({ id, playerId }) => ({ id, playerId })),
    }),
    nomination: nomination && visibleNomination(room, viewer),
    ballotHistory: host ? ballotHistory.map(ballot => visibleBallot(ballot, viewer)) : [],
    ...(latestBallot && { latestBallot: { ...visibleBallot(latestBallot, viewer, { includeBallots: host }),
      ...(ownBallot && { ownBallot: ownBallot.yes, ...(ownBallot.usedDeadVote && { ownGhostVote: true }) }) } }),
    exileTargets: exileTargets(room),
    block: blockPrivate ? null : displayedBlock && { ...displayedBlock },
    ...(blockPrivate && { blockPrivate: true }),
    lastExecution: lastExecution && { ...lastExecution },
    voice,
    chatChannelId: chatChannel.id,
    ...(chatAudienceKey !== undefined && { chatAudienceKey }),
  };
  const pointingVote = projectPointingVote(room, viewer);
  if (pointingVote) result.pointingVote = pointingVote;
  if (host && canStartRiot(room)) result.canStartRiot = true;
  if (phase === 'day' && room.riot) {
    const { turnId, nextNominatorId, deadlineAt, lastNomination, suggestedWinner } = room.riot;
    result.riot = { turnId, nextNominatorId, deadlineAt, lastNomination: lastNomination && { ...lastNomination },
      finished: Boolean(suggestedWinner), ...(host && { suggestedWinner }) };
  }
  if (room.fiddlerResult) result.fiddlerResult = structuredClone(room.fiddlerResult);
  if (room.lilMonstaResult && (viewer.kind === 'host' || room.lilMonstaResult.audienceIds.includes(viewer.id))) {
    result.lilMonstaResult = { playerId: room.lilMonstaResult.playerId };
  }
  if (includeChat) result.chat = projectChat(room, viewer);
  if (includeScript) {
    result.script = structuredClone(script);
    for (const role of result.script.roles) {
      role.remindersGlobal = [...globalReminderLabels(role)];
      Object.assign(role, structuredClone(catalogRoleMetadata(role)));
    }
    result.travellerRoles = structuredClone(travellersForScript(script));
  }
  if (viewer.kind === 'host') {
    if (includeScript) {
      result.npcRoles = structuredClone(npcsForScript(script));
      result.scriptSetupGuides = getScriptSetupGuides();
    }
    result.canToggleTor = canToggleTor(room);
    if (phase === 'lobby') {
      result.setupDemon = isLilMonstaSetup(room) ? LIL_MONSTA : null;
      if (room.roleDraft) result.roleDraft = { ...structuredClone(room.roleDraft), stale: !draftMatchesSeats(room) };
    }
    if (room.ferrymanDay !== undefined) result.ferrymanDay = room.ferrymanDay;
    if (room.apparentDeathsToday?.length) result.dayDeath = true;
    else if (room.dayDeath !== undefined) result.dayDeath = room.dayDeath;
    else if (lastExecution?.day === day && lastExecution.died) result.dayDeath = true;
    result.reminders = room.reminders.map((reminder) => ({ ...reminder }));
    result.nightOrder = nightOrder(room);
    if (phase === 'day') {
      result.voteSuggestions = voteSuggestions(room);
      result.executionHighscore = room.executionHighscore ?? null;
      const legionAvailable = livingLegion(room).length > 0;
      if (legionAvailable || room.legionPublicExecution) {
        result.legionVoting = { available: legionAvailable, concealed: Boolean(room.legionPublicExecution) };
      }
      result.butcher = room.butcher ?? null;
      if (hasLivingLeviathan(room)) {
        result.leviathan = { goodExecutions: room.leviathanGoodExecutions ?? null };
      }
    }
    if (phase === 'day' || phase === 'night') result.pointingOptions = pointingOptions(room);
    if (phase === 'night') {
      result.nightBriefing = nightBriefing(room);
      result.nightMilestones = nightMilestones(room, result.nightBriefing);
    }
  } else if (rolesRevealed || revealed.size > 0) {
    result.reminders = room.reminders.filter(note => rolesRevealed || revealed.has(note.playerId))
      .map(({ playerId, text, sourceRoleId, flipped }) => ({
        playerId, text, sourceRoleId: sourceRoleId ?? null, flipped: Boolean(flipped),
      }));
  }
  if (phase === 'night' && viewer.kind !== 'spectator') {
    result.nightPrompts = (room.nightPrompts ?? [])
      .filter(prompt => host || nightPromptIsFor(prompt, viewer))
      .map(prompt => ({ ...projectNightPrompt(prompt), ...(nightChoicesUnavailable(room, prompt) && { choicesUnavailable: true }) }));
    if (viewer.kind === 'player') {
      const replies = availableNightSignals(room, viewer, 'player');
      if (replies.length) result.nightSignalReplies = replies;
    }
  }
  if (phase !== 'lobby' && (host || isSeatedMember(room, viewer))) result.nightHistory = projectNightHistory(room, viewer);
  if (phase === 'night' && room.pointingVote?.kind !== 'fiddler') {
    if (host) {
      result.wraithObservers = members.filter(member => isWraithObserver(room, member))
        .map(member => ({ playerId: member.id, ...wraithEyes(member) }));
    } else if (isSeatedMember(room, viewer)) {
      if (isWraithObserver(room, viewer)) {
        result.wraithNight = { ...wraithEyes(viewer), observations: structuredClone(viewer.wraithNight?.observations ?? []) };
      }
      if (viewer.wraithContacts?.sightings?.length) result.wraithSightings = structuredClone(viewer.wraithContacts.sightings);
      const canInitiate = wraithEyesAreActive(room, viewer);
      if (canInitiate || viewer.wraithContacts?.replyTo) {
        const playerIds = members.filter(member => member !== viewer && isSeatedMember(room, member)
          && (canInitiate || canReplyToWraith(viewer, member))).map(({ id }) => id);
        if (playerIds.length) result.wraithWhisperPlayerIds = playerIds;
      }
    }
  }
  const bluffs = (room.bluffs ?? []).filter(({ playerId }) =>
    viewer.kind === 'host' || (viewer.kind === 'player' && playerId === viewer.id));
  if (bluffs.length) {
    result.bluffs = bluffs.map(({ playerId, roleIds }) => ({ playerId, roleIds: [...roleIds] }));
  }
  return result;
}

export function updateViewRevisions(previous, room, mediaScope) {
  const previousMembers = new Map(previous.members.map(member => [member.id, member]));
  const sameScript = isDeepStrictEqual(previous.script, room.script);
  const options = { includeScript: false, includeChat: !isDeepStrictEqual(previous.chat, room.chat) };
  for (const member of room.members) {
    const prior = previousMembers.get(member.id);
    if (!prior) {
      member.viewRevision = 1;
      continue;
    }
    // A shared sequence would tell other players when hidden actions occur.
    member.viewRevision = prior.viewRevision ?? previous.revision;
    if (!sameScript || mediaScope?.(previous, prior) !== mediaScope?.(room, member)
      || !isDeepStrictEqual(projectRoom(previous, prior, options), projectRoom(room, member, options))) {
      member.viewRevision++;
    }
  }
}
