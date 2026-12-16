import { roleArt } from './role-art.mjs';

export function h(tag, attributes = {}, ...children) {
  const node = document.createElement(tag);
  for (const [name, value] of Object.entries(attributes)) {
    if (value == null || value === false) continue;
    if (name.startsWith('on')) node.addEventListener(name.slice(2), value);
    else node.setAttribute(name, value === true ? '' : value);
  }
  for (const child of children.flat(Infinity)) {
    if (child != null && child !== false) node.append(child);
  }
  return node;
}

export const button = (label, click, attributes = {}) =>
  h('button', { type: 'button', onclick: click, ...attributes }, label);

export function intro(kicker, heading, description) {
  return h('div', { class: 'page-intro' },
    h('p', { class: 'eyebrow' }, kicker), h('h1', {}, heading), h('p', { class: 'lede' }, description));
}

export function entryCard(kicker, heading, ...content) {
  return h('section', { class: 'play-hero' },
    h('div', { class: 'hero-content' }, h('p', { class: 'eyebrow' }, kicker), heading, content),
    h('div', { class: 'hero-art', 'aria-hidden': 'true' }, h('img', { src: '/clock.svg', alt: '' })));
}

export function field(label, control) {
  return h('label', { class: 'field' }, h('span', {}, label), control);
}

export function select(name, options, selected, attributes = {}) {
  const node = h('select', { name, ...attributes }, options.map(([id, label]) => h('option', { value: id }, label)));
  if (selected !== undefined) node.value = selected;
  return node;
}

export async function api(url, { method = 'GET', body, signal } = {}) {
  const result = await fetch(url, {
    method, credentials: 'same-origin', signal, cache: 'no-store',
    ...(body !== undefined && { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }),
  });
  if (result.status === 204) return null;
  if (!result.ok) {
    const data = await result.json().catch(error => {
      if (error instanceof SyntaxError) return null;
      throw error;
    });
    const error = new Error(data?.error || 'The request could not be completed.');
    error.status = result.status;
    if (result.status === 429) error.retryAfter = result.headers.get('Retry-After');
    throw error;
  }
  return result.json();
}

export function notice(className = '') {
  return h('p', { class: ('notice ' + className).trim(), role: 'status', 'aria-live': 'polite' });
}

const recentRoomsKey = 'clocktower.recentRooms';
const recentRoomLifetime = 24 * 60 * 60 * 1000;

function readStoredRooms() {
  try {
    const saved = JSON.parse(window.localStorage.getItem(recentRoomsKey) || '{}');
    return saved && typeof saved === 'object' && !Array.isArray(saved) ? saved : {};
  } catch {
    return {};
  }
}

function writeStoredRooms(rooms) {
  try {
    if (Object.keys(rooms).length) window.localStorage.setItem(recentRoomsKey, JSON.stringify(rooms));
    else window.localStorage.removeItem(recentRoomsKey);
  } catch { /* Optional browser history. */ }
}

export function recentRooms() {
  const stored = Object.entries(readStoredRooms());
  const current = stored.filter(([code, info]) => codePattern.test(code) && info?.until > Date.now());
  if (current.length !== stored.length) writeStoredRooms(Object.fromEntries(current));
  return current;
}

export function rememberRoom(room) {
  const storyteller = room.members.find(member => member.id === room.ownerId)
    ?? room.members.find(member => member.kind === 'host');
  const rooms = recentRooms();
  const prior = rooms.find(([code]) => code === room.code)?.[1];
  const stored = rooms.filter(([code]) => code !== room.code);
  const info = {
    name: room.you.name, kind: room.you.kind,
    title: storyteller ? storyteller.name + '’s Room' : room.name,
    until: prior?.until || Date.now() + recentRoomLifetime,
  };
  writeStoredRooms(Object.fromEntries([[room.code, info], ...stored].slice(0, 8)));
  return info;
}

export function forgetRoom(code) {
  const rooms = readStoredRooms();
  delete rooms[code];
  writeStoredRooms(rooms);
}

export const codePattern = /^[a-z0-9]{6,16}$/i;
export const teamLabel = value => String(value).replace(/^./, char => char.toUpperCase());

const effectLabels = {
  'grimoire': 'Grimoire signal',
  'pointing': 'Choose Player',
  'ghost-votes': 'restore ghost votes',
  'distribute-roles': 'send assigned characters',
  'good-duplicate': 'duplicate good characters',
  'evil-duplicate': 'duplicate evil characters',
  'multiplier': 'weighted votes',
  'hidden': 'secret votes',
  'replace-character': 'replace character at reveal',
  'player': 'custom player response',
  'card': 'custom night card',
  'open-eyes': 'open or peek at night',
  'public': 'public reminders',
};

function automaticEffect(role, effect) {
  if (effect.type === 'selection') return !['traveller', 'fabled', 'loric'].includes(role.team)
    && ['bag-disabled', 'bag-duplicate', 'good-duplicate', 'evil-duplicate'].includes(effect.name);
  if (effect.type === 'reveal' && effect.name === 'replace-character') return ['drunk', 'philosopher'].includes(role.id);
  if (effect.type === 'signal') return ['card', 'player'].includes(effect.name)
    && typeof effect.value === 'string' && Boolean(effect.value.trim());
  return effect.type === 'ability' && ((effect.name === 'pointing' && ['fiddler', 'lilmonsta', 'boomdandy'].includes(role.id))
    || (effect.name === 'ghost-votes' && role.id === 'ferryman') || (effect.name === 'distribute-roles' && role.id === 'gardener'));
}

export function scriptRules(script, { includeManualEffects = false } = {}) {
  const roles = new Map(script.roles.map(role => [role.id, role]));
  const pairs = new Set();
  const jinxes = [];
  for (const role of script.roles) {
    for (const jinx of role.jinxes ?? []) {
      const other = roles.get(jinx.id);
      if (!other) continue;
      const pair = JSON.stringify([[role.id, other.id].sort(), jinx.reason]);
      if (pairs.has(pair)) continue;
      pairs.add(pair);
      jinxes.push(h('li', {}, h('strong', {}, role.name + ' and ' + other.name), h('p', {}, jinx.reason)));
    }
  }
  const effects = includeManualEffects ? script.roles.flatMap(role => {
    const labels = [...new Set((role.special ?? []).filter(effect => !automaticEffect(role, effect))
      .map(effect => effectLabels[effect.name] ?? effect.name.replaceAll('-', ' ')))];
    return labels.length ? [h('li', {}, role.name + ' · ' + labels.join(', '))] : [];
  }) : [];
  const rules = script.bootlegger?.filter(Boolean) ?? [];
  return [
    jinxes.length > 0 && h('details', { class: 'role-group' }, h('summary', {}, 'Jinxes'), h('ul', { class: 'plain' }, jinxes)),
    rules.length > 0 && h('details', { class: 'role-group' }, h('summary', {}, 'Bootlegger rules'),
      h('ul', {}, rules.map(rule => h('li', {}, rule)))),
    effects.length > 0 && h('details', { class: 'role-group' }, h('summary', {}, 'Effects for the Storyteller to handle'),
      h('ul', { class: 'plain' }, effects)),
  ];
}

function officialCharacterLink(role) {
  if (!Object.hasOwn(roleArt, role.id)) return role.name;
  const title = role.name.replaceAll('’', "'").replaceAll(' ', '_');
  return h('a', { href: 'https://wiki.bloodontheclocktower.com/' + encodeURIComponent(title),
    target: '_blank', rel: 'noopener noreferrer', title: 'Open ' + role.name + ' on the official wiki' }, role.name);
}

export function scriptPresetGroups(scripts, prioritizeTeensyville = false) {
  const base = ['Base editions', []];
  const teensyville = ['Teensyville (5–6 players)', []];
  const custom = ['Custom scripts', []];
  const communityPicks = ['Community picks', []];
  for (const entry of scripts.entries()) {
    const [, script] = entry;
    const [, group] = script.collection === communityPicks[0] ? communityPicks
      : script.teensyville === true ? teensyville : script.custom ? custom : base;
    group.push(entry);
  }
  if (prioritizeTeensyville) {
    communityPicks[1].sort(([, a], [, b]) => Number(Boolean(b.teensyville)) - Number(Boolean(a.teensyville)));
  }
  return (prioritizeTeensyville ? [teensyville, communityPicks, base, custom] : [base, teensyville, custom, communityPicks])
    .filter(([, entries]) => entries.length > 0);
}

export function scriptPresetTags(script) {
  return [
    ...(script.collection && script.teensyville ? ['5–6 players'] : []),
    ...(script.roles.some(role => role.id === 'knaves') ? ['2 Storytellers'] : []),
  ];
}

export function scriptDetails(script, expanded = false, { activeNpcs = [] } = {}) {
  const categories = ['townsfolk', 'outsider', 'minion', 'demon', 'traveller', 'fabled', 'loric'];
  const groups = [...new Set(script.roles.map(role => role.team))].sort((a, b) => categories.indexOf(a) - categories.indexOf(b));
  const zoom = button('Larger text', () => {
    const larger = details.classList.toggle('script-reference-large');
    zoom.setAttribute('aria-pressed', String(larger));
  }, { class: 'button small script-card-zoom', 'aria-pressed': 'false' });
  const details = h('details', { class: 'script-card panel', open: expanded },
    h('summary', {}, h('strong', {}, script.name),
      scriptPresetTags(script).map(tag => [' ', h('span', { class: 'tag' }, tag)]),
      ' ', h('span', { class: 'tag' }, script.roles.length + ' characters')),
    zoom,
    script.author && h('p', { class: 'fine script-card-author' }, 'By ' + script.author,
      script.source && [' · ', h('a', { href: script.source, target: '_blank', rel: 'noopener noreferrer' }, 'Version ' + script.version)]),
    scriptRules(script),
    activeNpcs.length > 0 && h('section', { class: 'role-group' }, h('h3', {}, 'NPCs in play'),
      h('dl', {}, activeNpcs.map(role => h('div', {}, h('dt', {}, officialCharacterLink(role)), h('dd', {}, role.ability))))),
    groups.map(team => h('section', { class: 'role-group' },
      h('h3', { class: 'team-' + team }, teamLabel(team)),
      h('dl', {}, script.roles.filter(role => role.team === team).map(role => h('div', {},
        h('dt', {}, officialCharacterLink(role)), h('dd', {}, role.ability || 'See the Storyteller for details.')))))));
  return details;
}
