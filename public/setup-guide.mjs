import { h, scriptRules } from './ui.mjs';
import { duplicateBagRoleError } from './role-bag.mjs';

// Base counts on the publisher's Traveller sheet, before setup modifiers.
const roleCounts = {
  5: [3, 0, 1, 1],
  6: [3, 1, 1, 1],
  7: [5, 0, 1, 1],
  8: [5, 1, 1, 1],
  9: [5, 2, 1, 1],
  10: [7, 0, 2, 1],
  11: [7, 1, 2, 1],
  12: [7, 2, 2, 1],
  13: [9, 0, 3, 1],
  14: [9, 1, 3, 1],
  15: [9, 2, 3, 1],
};
const teams = ['Townsfolk', 'Outsiders', 'Minions', 'Demons'];
const baseEditions = new Set(['Trouble Brewing', 'Bad Moon Rising', 'Sects & Violets']);
const outsiderModifiers = new Map([
  ['baron', [2]],
  ['godfather', [-1, 1]],
  ['fanggu', [1]],
  ['balloonist', [0, 1]],
]);

function countLabel(count, team) {
  return count + ' ' + (count === 1 && team !== 'Townsfolk' ? team.slice(0, -1) : team);
}

export function bagRoleChangesOutsiders(id) {
  return outsiderModifiers.has(id) || id === 'vigormortis';
}

function hasBaronCap(script, size) {
  return (size === 5 || size === 6) && script?.teensyville === true && script.name === 'No Greater Joy';
}

export function expectedSetupCounts(size, roleIds, lilMonsta = false, script) {
  const base = roleCounts[size];
  if (!base) return [];
  const [townsfolk, outsiders, minions, demons] = base;
  const summoner = !lilMonsta && roleIds.includes('summoner');
  const startingTownsfolk = townsfolk + Number(summoner);
  const startingDemons = lilMonsta || summoner ? 0 : demons;
  let changes = [0];
  for (const id of roleIds) {
    const modifier = id === 'baron' && hasBaronCap(script, size) ? [2 - outsiders] : outsiderModifiers.get(id);
    if (modifier) changes = [...new Set(changes.flatMap(change => modifier.map(delta => change + delta)))];
  }
  const vigormortis = roleIds.filter(id => id === 'vigormortis').length;
  changes = [...new Set(changes.map(change => change - Math.min(vigormortis, Math.max(0, outsiders + change))))];
  return changes.filter(change => outsiders + change >= 0 && startingTownsfolk - change >= 0)
    .map(change => [startingTownsfolk - change, outsiders + change, minions + Number(lilMonsta), startingDemons]);
}

function usesLilMonsta(room) {
  const demons = room.script.roles.filter(role => role.team === 'demon');
  return room.setupDemon === 'lilmonsta' || demons.length === 1 && demons[0].id === 'lilmonsta';
}

export function setupWarnings(room, presets = []) {
  if (room.you.kind !== 'host' || room.phase !== 'lobby' || room.seats.length < 5) return [];
  const { name, roles } = room.script;
  const preset = presets.find(script => script.name === name
    && (baseEditions.has(name) || room.script.teensyville === true && script.teensyville === true));
  const byId = new Map(roles.map(role => [role.id, role]));
  const verifiedPreset = preset && roles.length === preset.roles.length && preset.roles.every(role => {
    const local = byId.get(role.id);
    return local?.team === role.team && local.ability === role.ability;
  });
  const lilMonsta = usesLilMonsta(room);
  if (!verifiedPreset && !lilMonsta) return [];

  const members = new Map(room.members.map(member => [member.id, member]));
  for (const assignment of room.roleDraft?.assignments ?? []) {
    members.set(assignment.playerId, { ...members.get(assignment.playerId), ...assignment });
  }
  const assignments = room.seats.map(id => members.get(id)).filter(player => !player?.traveller).map(player => {
    const id = player?.id;
    const actual = byId.get(player?.roleId);
    const drunk = byId.get('drunk');
    // The identity reminder can stand in for a separately assigned Drunk.
    if (actual?.team === 'townsfolk' && (player.shownRoleId ?? actual.id) === actual.id
        && drunk?.remindersGlobal?.[0] && room.reminders?.some(note =>
          !note.flipped && note.playerId === id && note.sourceRoleId === drunk.id && note.text === drunk.remindersGlobal[0])) return drunk;
    return actual;
  });
  if (assignments.some(role => !role)) return [];
  const core = assignments.filter(role => role.team !== 'traveller');
  if (core.length < 5) return [];

  const warnings = [];
  const copies = new Map();
  for (const role of core) copies.set(role.id, (copies.get(role.id) ?? 0) + 1);
  for (const [id, count] of copies) {
    if (count > 1 && duplicateBagRoleError([byId.get(id), byId.get(id)], [...core, ...(room.activeNpcs ?? [])])) {
      warnings.push(`${byId.get(id).name} is assigned to ${count} players.`);
    }
  }
  const teamCounts = ['townsfolk', 'outsider', 'minion', 'demon'].map(team => core.filter(role => role.team === team).length);
  if (lilMonsta && teamCounts[3] > 0) warnings.push('Lil’ Monsta replaces the Demon token with a Minion.');
  if (!lilMonsta && teamCounts[3] === 0) warnings.push('No Demon is assigned.');
  if (!lilMonsta && teamCounts[3] > 1) warnings.push(`${teamCounts[3]} Demons are assigned. A standard setup starts with one.`);

  const counts = roleCounts[core.length];
  if (!counts) {
    warnings.push('A standard setup has at most 15 non-Traveller players.');
    return warnings;
  }
  const expected = expectedSetupCounts(core.length, core.map(role => role.id), lilMonsta, room.script);
  const modifiers = [...copies.keys()].filter(bagRoleChangesOutsiders).map(id => byId.get(id).name);
  if (lilMonsta) modifiers.unshift('Lil’ Monsta');
  if (!expected.length) warnings.push('Review the combined setup modifiers with the script and its jinxes.');
  else if (!expected.some(counts => counts.every((count, index) => count === teamCounts[index]))) {
    const describe = totals => totals.map((count, index) => countLabel(count, teams[index])).join(', ');
    const setup = modifiers.length ? `${core.length} players with ${modifiers.join(' and ')}` : `${core.length} players`;
    warnings.push(`Assigned ${describe(teamCounts)}. For ${setup}, expect ${expected.map(describe).join(' or ')}.`);
  }
  return warnings;
}

function setupSize(room) {
  const travellerRoles = new Set(room.script.roles.filter(role => role.team === 'traveller').map(role => role.id));
  const travellers = room.members.filter(member => room.seats.includes(member.id)
    && (member.traveller || travellerRoles.has(member.roleId))).length;
  return { core: room.seats.length - travellers, travellers };
}

export function plannedBagTeams(room) {
  const { core, travellers } = setupSize(room);
  const size = room.seatSlots ? room.seatSlots.length - travellers : core;
  const [counts] = expectedSetupCounts(size, [], usesLilMonsta(room), room.script);
  if (!counts) return [];

  const types = ['townsfolk', 'outsider', 'minion', 'demon'];
  return counts.flatMap((count, index) => Array(count).fill(types[index]));
}

function roleCountTable(currentSize) {
  return h('details', {}, h('summary', {}, 'Base counts for 5–15 players'),
    h('div', { class: 'setup-counts' }, h('table', { class: 'fine', 'aria-label': 'Standard setup counts by number of non-Travellers' },
      h('thead', {}, h('tr', {}, ['Players', ...teams].map(name => h('th', { scope: 'col' }, name)))),
      h('tbody', {}, Object.entries(roleCounts).map(([size, counts]) => h('tr', { 'aria-current': Number(size) === currentSize ? 'true' : null },
        h('th', { scope: 'row' }, size), counts.map(count => h('td', {}, String(count)))))))),
    h('p', { class: 'fine' }, h('a', { href: 'https://bloodontheclocktower.com/products/rules-traveller-sheet', target: '_blank', rel: 'noopener noreferrer' },
      'Official Rules and Traveller Sheet')));
}

function renderCountRows(counts, size, label, caption) {
  return counts.map((option, i) => h('div', {
    class: 'actions bag-count-row', role: 'group',
    'aria-label': label + ' for ' + size + ' players' + (counts.length > 1 ? ', option ' + (i + 1) : ''),
  }, caption && h('strong', { class: 'fine' }, caption),
  h('div', { class: 'actions' }, option.map((count, index) => h('span', { class: 'tag' }, countLabel(count, teams[index]))))));
}

export function renderBagGuide(room, roleIds = [], { planned = false } = {}) {
  if (room.you.kind !== 'host' || room.phase !== 'lobby') return null;
  const { core: occupied, travellers } = setupSize(room);
  const core = planned && room.seatSlots ? room.seatSlots.length - travellers : occupied;
  const size = Math.min(core, 15);
  const lilMonsta = usesLilMonsta(room);
  const hasSummoner = !lilMonsta && room.script.roles.some(role => role.id === 'summoner');
  const outsiderRoleIds = roleIds.filter(bagRoleChangesOutsiders);
  const counts = expectedSetupCounts(size, outsiderRoleIds, lilMonsta, room.script);
  const summonerCounts = hasSummoner ? expectedSetupCounts(size, [...outsiderRoleIds, 'summoner'], false, room.script) : [];
  const countHeading = lilMonsta ? 'Lil’ Monsta bag counts' : outsiderRoleIds.length ? 'Adjusted counts' : 'Base counts';
  const roleNames = new Map(room.script.roles.map(role => [role.id, role.name]));
  const modifiers = [...new Set(outsiderRoleIds)].map(id => roleNames.get(id));
  const recommendedMinimum = ['Bad Moon Rising', 'Sects & Violets'].includes(room.script.name) ? 7 : 5;
  const excess = core - size;
  return h('section', { class: 'stack bag-guide', 'aria-label': 'Character setup reference' },
    h('p', { class: 'fine' }, 'Choose the characters privately and apply any setup changes before dealing. These counts are a starting point.'),
    (counts.length > 0 || summonerCounts.length > 0) && h('div', { class: 'bag-count-options' },
      renderCountRows(counts, size, countHeading, hasSummoner && 'Without the Summoner'),
      renderCountRows(summonerCounts, size, 'Summoner bag counts', 'With the Summoner')),
    core < 5 && h('p', { class: 'fine' }, 'Seat at least 5 players before starting.'),
    core >= 5 && (!counts.length || hasSummoner && !summonerCounts.length) && h('p', { class: 'fine' }, 'Review the combined setup modifiers with the script and its jinxes.'),
    lilMonsta && h('p', { class: 'fine' }, 'Lil’ Monsta adds one Minion in place of the Demon token.'),
    modifiers.length > 0 && h('p', { class: 'fine' }, hasBaronCap(room.script, size) && outsiderRoleIds.includes('baron')
      ? 'The Baron adds Outsiders up to a total of two.'
      : 'Outsider adjustments shown for ' + modifiers.join(' and ') + '.'),
    core >= 5 && core < recommendedMinimum && h('p', { class: 'fine' }, 'The rulebook recommends at least seven players for ' + room.script.name + '.'),
    room.script.teensyville === true && core > 6 && h('p', { class: 'fine' },
      'This script is designed for 5–6 players. For a larger group, choose a full-size script.'),
    excess > 0 && h('p', { class: 'fine' }, 'Use the 15-player row and assign the extra ' + (excess === 1 ? 'seat as a Traveller.' : excess + ' seats as Travellers.')),
    travellers > 0 && h('p', { class: 'fine' }, String(travellers) + (travellers === 1 ? ' assigned Traveller sits outside the base character counts.' : ' assigned Travellers sit outside the base character counts.')),
    h('div', { class: 'bag-guide-disclosures' },
      scriptRules(room.script, { includeManualEffects: true }), roleCountTable(size)));
}
