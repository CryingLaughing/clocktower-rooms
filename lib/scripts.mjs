import { readFileSync, statSync } from 'node:fs';
import officialCharacters from './official-characters.json' with { type: 'json' };
import communityPicks from './community-picks.json' with { type: 'json' };
import deadlyPenanceDay from '../public/scripts/deadly-penance-day.json' with { type: 'json' };
import oneInOneOut from '../public/scripts/one-in-one-out.json' with { type: 'json' };
import aGrimmChorus from '../public/scripts/a-grimm-chorus.json' with { type: 'json' };
import hideAndSeek from '../public/scripts/hide-and-seek.json' with { type: 'json' };
import lunarEclipse from '../public/scripts/lunar-eclipse.json' with { type: 'json' };
import thePassageOfTime from '../public/scripts/the-passage-of-time.json' with { type: 'json' };
import devoutTheists from '../public/scripts/devout-theists.json' with { type: 'json' };
import haroldHoltsRevenge from '../public/scripts/harold-holts-revenge.json' with { type: 'json' };
import monkeyDoMath from '../public/scripts/monkey-do-math.json' with { type: 'json' };
import quickMaths from '../public/scripts/quick-maths.json' with { type: 'json' };
import revengeOfTheMartianVampires from '../public/scripts/revenge-of-the-martian-vampires.json' with { type: 'json' };
import whoseCultIsItAnyway from '../public/scripts/whose-cult-is-it-anyway.json' with { type: 'json' };
import servantOfOsiris from '../public/scripts/servant-of-osiris.json' with { type: 'json' };
import noGreaterJoy from '../public/scripts/no-greater-joy.json' with { type: 'json' };
import overTheRiver from '../public/scripts/over-the-river.json' with { type: 'json' };
import laissezUnFaire from '../public/scripts/laissez-un-faire.json' with { type: 'json' };

const [laissezUnFaireMetadata, ...laissezUnFaireRoleIds] = laissezUnFaire;
const MAX_SCRIPT_ROLES = 200;
const MAX_CATALOG_ROLES = 1000;
const MAX_CATALOG_BYTES = 2 * 1024 * 1024;
const teams = new Set(['townsfolk', 'outsider', 'minion', 'demon', 'traveller', 'fabled', 'loric']);
const specialTypes = new Set(['selection', 'ability', 'signal', 'vote', 'reveal', 'player', 'reminder']);
const specialNames = new Set(['grimoire', 'pointing', 'ghost-votes', 'distribute-roles', 'bag-disabled',
  'bag-duplicate', 'evil-duplicate', 'good-duplicate', 'multiplier', 'hidden', 'replace-character',
  'player', 'card', 'open-eyes', 'public']);
const specialTimes = new Set(['pregame', 'day', 'night', 'firstNight', 'firstDay', 'otherNight', 'otherDay']);
const specialScopes = new Set(['townsfolk', 'outsider', 'minion', 'demon', 'traveller', 'dead']);

function isRecord(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function roleId(value) {
  const id = typeof value === 'string' ? value.trim().toLowerCase() : '';
  if (!/^[a-z0-9][a-z0-9_-]{0,49}$/.test(id)) {
    throw new Error('Character IDs must contain 1 to 50 letters, numbers, hyphens or underscores.');
  }
  return id;
}

function boundedText(value, label, limit, required = false) {
  if (typeof value !== 'string' || value.length > limit || (required && !value.trim())) {
    throw new Error(`${label} must be ${required ? 'non-empty ' : ''}text of at most ${limit} characters.`);
  }
  return value.trim();
}

function priority(value, label) {
  if (!Number.isFinite(value) || value < 0 || value > 10000) {
    throw new Error(`${label} must be a number from 0 to 10000.`);
  }
  return value;
}

function nightOrder(value, label, limit) {
  if (value === undefined) return null;
  if (!Array.isArray(value) || value.length > limit) {
    throw new Error(`${label} must list at most ${limit} character IDs.`);
  }
  const order = new Map();
  for (const entry of value) {
    const id = roleId(entry);
    if (order.has(id)) throw new Error(`${label} repeats ${id}.`);
    order.set(id, order.size + 1);
  }
  return order;
}

function reminderLabels(value, label) {
  if (!Array.isArray(value) || value.length > 20) {
    throw new Error(`${label} must be a list of at most 20 labels.`);
  }
  return value.map(text => boundedText(text, label, 60, true));
}

function normalizeJinxes(value, id) {
  if (!Array.isArray(value)) throw new Error(`Jinxes for ${id} must be a list.`);
  return value.map(jinx => {
    if (!isRecord(jinx)) throw new Error(`Each jinx for ${id} must identify a character and give a reason.`);
    return { id: roleId(jinx.id), reason: boundedText(jinx.reason, `Jinx reason for ${id}`, 500, true) };
  });
}

function normalizeSpecial(value, id) {
  if (!Array.isArray(value)) throw new Error(`Special effects for ${id} must be a list.`);
  return value.map(effect => {
    if (!isRecord(effect) || !specialTypes.has(effect.type) || !specialNames.has(effect.name)) {
      throw new Error(`Each special effect for ${id} must have a valid type and name.`);
    }
    const { type, name, time, global } = effect;
    if (time !== undefined && !specialTimes.has(time)) throw new Error(`Invalid special effect time for ${id}.`);
    if (global !== undefined && !specialScopes.has(global)) throw new Error(`Invalid special effect scope for ${id}.`);
    let value = effect.value;
    if (value !== undefined && !Number.isFinite(value)) value = boundedText(value, `Special effect value for ${id}`, 50);
    return { type, name, ...(time !== undefined && { time }), ...(global !== undefined && { global }),
      ...(value !== undefined && { value }) };
  });
}

function characterMetadata(role, fallback) {
  const { setup, jinxes, special } = { ...fallback, ...role };
  return { ...(setup !== undefined && { setup }), ...(jinxes !== undefined && { jinxes }),
    ...(special !== undefined && { special }) };
}

function normalizeRole(entry, fallbackCatalog) {
  const data = typeof entry === 'string' ? { id: entry } : entry;
  if (!isRecord(data)) throw new Error('Each character must be an ID or a character object.');
  const id = roleId(data.id);
  const known = fallbackCatalog.get(id);
  if (!known && (data.name === undefined || data.team === undefined)) {
    throw new Error(`Unknown character ${id}. Include its definition or add it to the server's character catalog.`);
  }

  const name = boundedText(data.name ?? known?.name, `Name for ${id}`, 60, true);
  const team = data.team ?? known?.team;
  if (!teams.has(team)) throw new Error(`Invalid team for ${id}.`);
  const { setup, jinxes, special } = characterMetadata(data, known);
  if (setup !== undefined && typeof setup !== 'boolean') throw new Error(`Setup for ${id} must be a boolean.`);

  return {
    id, name, team,
    ability: boundedText(data.ability ?? known?.ability ?? '', `Ability for ${id}`, 500),
    firstNight: priority(data.firstNight ?? known?.firstNight ?? 0, `First night priority for ${id}`),
    otherNight: priority(data.otherNight ?? known?.otherNight ?? 0, `Other nights priority for ${id}`),
    firstNightReminder: boundedText(data.firstNightReminder ?? known?.firstNightReminder ?? '', `First night instructions for ${id}`, 1000),
    otherNightReminder: boundedText(data.otherNightReminder ?? known?.otherNightReminder ?? '', `Other nights instructions for ${id}`, 1000),
    reminders: reminderLabels(data.reminders ?? known?.reminders ?? [], `Reminders for ${id}`),
    remindersGlobal: reminderLabels(data.remindersGlobal ?? known?.remindersGlobal ?? [], `Global reminders for ${id}`),
    ...(setup !== undefined && { setup }),
    ...(jinxes !== undefined && { jinxes: normalizeJinxes(jinxes, id) }),
    ...(special !== undefined && { special: normalizeSpecial(special, id) }),
  };
}

function readConfigFile(path, variable) {
  try {
    const stat = statSync(path);
    if (!stat.isFile() || stat.size > MAX_CATALOG_BYTES) throw new Error('Expected a JSON file no larger than 2 MB.');
    return JSON.parse(readFileSync(path, 'utf8').replace(/^\uFEFF/, ''));
  } catch (error) {
    throw new Error(`Cannot read ${variable}. ${error.message}`);
  }
}

function loadCatalog() {
  const catalogFile = process.env.CHARACTER_CATALOG_FILE;
  const sheetFile = process.env.NIGHT_SHEET_FILE;
  const input = catalogFile ? readConfigFile(catalogFile, 'CHARACTER_CATALOG_FILE') : [];
  const definitions = isRecord(input) ? input.roles : input;
  if (!Array.isArray(definitions) || definitions.length > MAX_CATALOG_ROLES) {
    throw new Error('The character catalog must contain an array of at most 1,000 character definitions.');
  }

  const sheet = sheetFile ? readConfigFile(sheetFile, 'NIGHT_SHEET_FILE') : isRecord(input) ? input : {};
  if (!isRecord(sheet)) throw new Error('The night sheet must be an object with firstNight and otherNight lists.');
  const first = nightOrder(sheet.firstNight, 'Catalog first night order', MAX_CATALOG_ROLES);
  const other = nightOrder(sheet.otherNight, 'Catalog other nights order', MAX_CATALOG_ROLES);
  // Based on botc-release revision f10cd02e3401af227ce406287eaae7bb99a06a42, with ability text checked against the official wiki.
  const officialFirst = nightOrder(officialCharacters.firstNight, 'Publisher first night order', MAX_CATALOG_ROLES);
  const officialOther = nightOrder(officialCharacters.otherNight, 'Publisher other nights order', MAX_CATALOG_ROLES);
  const publishedRoles = new Map(officialCharacters.roles.map(role => [role.id, role]));
  // Retain edition ordering for the default Traveller list and local catalogue overrides.
  const builtInOrder = new Set([
    ...officialCharacters.editions.flatMap(edition => edition.roles),
    ...officialCharacters.editions.flatMap(edition => edition.travellers),
    ...publishedRoles.keys(),
  ]);
  const roles = new Map();
  for (const id of builtInOrder) {
    const definition = publishedRoles.get(id);
    roles.set(id, normalizeRole({
      ...definition,
      firstNight: first?.get(id) ?? officialFirst.get(id) ?? 0,
      otherNight: other?.get(id) ?? officialOther.get(id) ?? 0,
    }, roles));
  }

  const configured = new Set();
  const editions = new Map();
  for (const entry of definitions) {
    if (!isRecord(entry)) throw new Error('Each catalog entry must be a character definition.');
    const role = normalizeRole(entry, roles);
    if (configured.has(role.id)) throw new Error(`The character catalog repeats ${role.id}.`);
    configured.add(role.id);
    roles.set(role.id, {
      ...role,
      firstNight: entry.firstNight ?? first?.get(role.id) ?? role.firstNight,
      otherNight: entry.otherNight ?? other?.get(role.id) ?? role.otherNight,
    });
    if (typeof entry.edition === 'string') {
      if (!editions.has(entry.edition)) editions.set(entry.edition, []);
      editions.get(entry.edition).push(role.id);
    }
  }

  return { roles, editions };
}

const catalog = loadCatalog();

export const LUNATIC_IDENTITY_REMINDER = 'Is The Lunatic';

export function globalReminderLabels(role) {
  const labels = role.remindersGlobal ?? catalog.roles.get(role.id)?.remindersGlobal ?? [];
  if (role.id === 'lunatic' && role.team === 'outsider' && !labels.includes(LUNATIC_IDENTITY_REMINDER)) {
    return [...labels, LUNATIC_IDENTITY_REMINDER];
  }
  return labels;
}

export function catalogRoleMetadata(role) {
  return characterMetadata(role, catalog.roles.get(role.id));
}

export function travellersForScript(script) {
  const scripted = script.roles.filter(role => role.team === 'traveller');
  const edition = officialCharacters.editions.find(candidate => candidate.name === script.name);
  const scriptIds = new Set(script.roles.map(role => role.id));
  const preferred = (edition?.travellers ?? []).filter(id => !scriptIds.has(id))
    .map(id => catalog.roles.get(id)).filter(role => role.team === 'traveller');
  const available = new Map([...scripted, ...preferred].map(role => [role.id, role]));
  for (const role of catalog.roles.values()) {
    if (role.team === 'traveller' && !scriptIds.has(role.id) && !available.has(role.id)) available.set(role.id, role);
  }
  return [...available.values()];
}

export function npcsForScript(script) {
  const isNpc = role => role.team === 'fabled' || role.team === 'loric';
  const scripted = new Map(script.roles.map(role => [role.id, role]));
  return [
    ...script.roles.filter(isNpc),
    ...[...catalog.roles.values()].filter(role => isNpc(role) && !scripted.has(role.id)),
  ];
}

export function normalizeScript(input) {
  const source = Array.isArray(input) ? input : input?.roles;
  if (!Array.isArray(source) || source.length === 0 || source.length > MAX_SCRIPT_ROLES + 1) {
    throw new Error('Provide a script with 1 to 200 characters and optional metadata.');
  }
  let metadata;
  const ids = new Set();
  const roles = [];
  for (const entry of source) {
    if (isRecord(entry) && entry.id === '_meta') {
      if (metadata) throw new Error('A script can contain only one _meta entry.');
      metadata = entry;
      continue;
    }
    const role = normalizeRole(entry, catalog.roles);
    if (ids.has(role.id)) throw new Error(`The script repeats ${role.id}.`);
    ids.add(role.id);
    roles.push(role);
  }

  if (roles.length === 0 || roles.length > MAX_SCRIPT_ROLES) {
    throw new Error('Provide a script with 1 to 200 characters.');
  }
  const name = boundedText(metadata?.name ?? input?.name ?? 'Custom Script', 'Script name', 100, true);
  const options = Array.isArray(input) ? metadata ?? {} : { ...input, ...metadata };
  const { author, bootlegger, firstNight, otherNight } = options;
  // The publisher's older Laissez un Faire export has no format marker.
  const legacyLaissezUnFaire = options.type === undefined && options.teensyville === undefined
    && name.toLowerCase() === laissezUnFaireMetadata.name.toLowerCase() && author === laissezUnFaireMetadata.author
    && ids.size === laissezUnFaireRoleIds.length && laissezUnFaireRoleIds.every(id => ids.has(id));
  const teensyville = options.teensyville === true || options.type === 'teensy' || legacyLaissezUnFaire;
  const first = nightOrder(firstNight, 'Script first night order', MAX_SCRIPT_ROLES);
  const other = nightOrder(otherNight, 'Script other nights order', MAX_SCRIPT_ROLES);
  if (bootlegger !== undefined && (!Array.isArray(bootlegger) || bootlegger.length > 10
    || bootlegger.some(rule => typeof rule !== 'string'))) {
    throw new Error('Bootlegger rules must be a list of at most 10 text entries.');
  }
  for (const role of roles) {
    if (first) role.firstNight = first.get(role.id) ?? 0;
    if (other) role.otherNight = other.get(role.id) ?? 0;
  }
  return {
    name, roles,
    ...(teensyville && { teensyville: true }),
    ...(author !== undefined && { author: boundedText(author, 'Script author', 50) }),
    ...(bootlegger !== undefined && { bootlegger: bootlegger.map(rule => rule.trim()) }),
    ...(first && { firstNight: [...first.keys()] }),
    ...(other && { otherNight: [...other.keys()] }),
  };
}

const presets = officialCharacters.editions.map(({ id, name, roles: roleIds }) => {
  const roles = (catalog.editions.get(id) ?? []).map(roleId => catalog.roles.get(roleId));
  const counts = { townsfolk: 13, outsider: 4, minion: 4, demon: 4 };
  if (id !== 'tb' && Object.entries(counts).every(([team, count]) => roles.filter(role => role.team === team).length === count)) {
    return { name, roles: roles.filter(role => Object.hasOwn(counts, role.team)) };
  }
  return { name, roles: roleIds.map(roleId => catalog.roles.get(roleId)) };
});
for (const script of [
  deadlyPenanceDay, oneInOneOut, aGrimmChorus, hideAndSeek, lunarEclipse, thePassageOfTime,
  devoutTheists, haroldHoltsRevenge, monkeyDoMath, quickMaths,
  revengeOfTheMartianVampires, whoseCultIsItAnyway, servantOfOsiris, noGreaterJoy, overTheRiver, laissezUnFaire,
]) {
  presets.push({ ...normalizeScript(script), custom: true });
}

const installedScripts = new Map();
const setupGuides = Object.create(null);
for (const [presetId, { scriptId, version, notes, guide }] of Object.entries(communityPicks)) {
  const roster = JSON.parse(readFileSync(new URL('../public/scripts/' + presetId + '.json', import.meta.url), 'utf8'));
  const preset = { ...normalizeScript(roster), custom: true, presetId, collection: 'Community picks', version,
    source: 'https://www.botcscripts.com/script/' + scriptId + '/' + version };
  presets.push(preset);
  installedScripts.set(presetId, preset);
  setupGuides[presetId] = { notes, ...(guide && { guide }) };
}

export function getInstalledScript(presetId) {
  return structuredClone(installedScripts.get(presetId));
}

export function getScriptSetupGuides() {
  return structuredClone(setupGuides);
}

export function getDefaultScript() {
  return structuredClone(presets[0]);
}

export function getScripts() {
  return structuredClone(presets);
}
