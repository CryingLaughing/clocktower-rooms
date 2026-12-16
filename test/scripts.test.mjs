import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmdirSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import officialCharacters from '../lib/official-characters.json' with { type: 'json' };
import { getDefaultScript, getScripts, normalizeScript, travellersForScript } from '../lib/scripts.mjs';
import { scriptPresetGroups, scriptPresetTags } from '../public/ui.mjs';

test('provides an isolated copy of the 22-character Trouble Brewing starter', () => {
  const script = getDefaultScript();
  assert.equal(script.name, 'Trouble Brewing');
  assert.equal(script.roles.length, 22);
  assert.ok(script.roles.every(role => role.ability));
  script.roles[0].name = 'Changed';
  assert.equal(getDefaultScript().roles[0].name, 'Washerwoman');
});

test('includes all three base editions and resolves mixed-script IDs from the same night sheet', () => {
  const presets = getScripts().filter(script => !script.custom);
  assert.deepEqual(presets.map(({ name, roles }) => [name, roles.length]), [
    ['Trouble Brewing', 22], ['Bad Moon Rising', 25], ['Sects & Violets', 25],
  ]);
  assert.equal(new Set(presets.flatMap(script => script.roles.map(role => role.id))).size, 72);
  for (const { roles } of presets) {
    assert.ok(roles.every(role => role.ability &&
      (!role.firstNight || role.firstNightReminder) && (!role.otherNight || role.otherNightReminder)));
  }
  const mix = normalizeScript(['poisoner', 'lunatic', 'clockmaker']).roles;
  assert.deepEqual(mix.map(role => role.firstNight), [33, 22, 60]);
  const [drunk, philosopher, mathematician] = normalizeScript(['drunk', 'philosopher', 'mathematician']).roles;
  assert.deepEqual(drunk.remindersGlobal, ['Is The Drunk']);
  assert.deepEqual(philosopher.remindersGlobal, ['Is The Philosopher']);
  assert.deepEqual(mathematician.reminders, Array(5).fill('Abnormal'));
});

test('installs the bundled Deadly Penance Day script as a custom preset', () => {
  const source = readFileSync(new URL('../public/scripts/deadly-penance-day.json', import.meta.url), 'utf8');
  const script = normalizeScript(JSON.parse(source));
  assert.equal(script.name, 'Deadly Penance Day');
  assert.equal(script.roles.length, 22);
  assert.deepEqual(script.roles.filter(({ team }) => team === 'minion').map(({ id }) => id),
    ['witch', 'spy', 'assassin', 'baron']);
  assert.deepEqual(script.roles.filter(({ team }) => team === 'demon').map(({ id }) => id), ['lilmonsta']);
  assert.equal(script.roles.some(({ team }) => team === 'fabled'), false);
  const preset = getScripts().find(({ name }) => name === script.name);
  assert.deepEqual(preset, { ...script, custom: true });
  assert.deepEqual(normalizeScript(preset), script);
});

test('uses the bundled ability text for presets, Travellers and imported IDs', () => {
  const abilities = new Map(officialCharacters.roles.map(({ id, ability }) => [id, ability]));
  assert.equal(abilities.get('dreamer'), 'Each night, choose a player (not yourself or Travellers): you learn 1 good & 1 evil character, 1 of which is correct.');
  assert.match(abilities.get('beggar'), /sober and healthy/);
  assert.match(abilities.get('apprentice'), /\(if good\) or/);
  for (const script of getScripts()) {
    for (const { id, ability } of [...script.roles, ...travellersForScript(script)]) {
      assert.equal(ability, abilities.get(id), id);
    }
  }
  for (const { id, ability } of normalizeScript([...abilities.keys()]).roles) {
    assert.equal(ability, abilities.get(id), id);
  }
  const custom = normalizeScript([{ id: 'zombuul', ability: 'Our table uses a house rule.' }]);
  assert.equal(custom.roles[0].ability, 'Our table uses a house rule.');
});

test('installs the credited community presets and preserves their character reference when selected', () => {
  const community = getScripts().filter(script => script.custom && !script.collection);
  assert.deepEqual(community.map(({ name, author, roles }) => [name, author, roles.length]), [
    ['Deadly Penance Day', 'Ben Burns', 22],
    ['One in one out', 'Baron von Klutz', 26],
    ['A Grimm Chorus', 'Zets', 30],
    ['Hide and Seek', 'Narninian and Zaba', 25],
    ['Lunar Eclipse', 'Ekin', 31],
    ['The Passage of Time', 'Delta', 30],
    ['Devout Theists', 'Emerald', 25],
    ['Harold Holt’s Revenge', 'Theo', 23],
    ['Monkey Do Math', 'Jams, Josh, Kerry, & Zak', 25],
    ['Quick Maths', 'Fran', 22],
    ['Revenge of the Martian Vampires', 'Rope', 25],
    ['Whose Cult Is It Anyway?', 'Aero', 31],
    ['Servant of Osiris', 'Schnauzer', 24],
    ['No Greater Joy', 'Steven Medway', 11],
    ['Over the River', 'Andrew Nathenson', 11],
    ['Laissez un Faire', 'Steven Medway', 11],
  ]);
  for (const script of community) {
    const { custom, ...content } = script;
    assert.deepEqual(normalizeScript(script), content);
    assert.ok(script.roles.every(role => role.ability &&
      (!role.firstNight || role.firstNightReminder) && (!role.otherNight || role.otherNightReminder)));
  }
  const [, oneInOneOut, chorus, hideAndSeek, lunarEclipse] = community;
  assert.deepEqual([oneInOneOut, lunarEclipse].map(script => script.roles.filter(role => role.team === 'fabled').map(role => role.id)),
    [['spiritofivory'], ['spiritofivory']]);
  assert.deepEqual(travellersForScript(chorus).slice(0, 5).map(role => role.id), ['thief', 'harlot', 'judge', 'beggar', 'scapegoat']);
  assert.deepEqual(travellersForScript(lunarEclipse).slice(0, 5).map(role => role.id), ['barista', 'harlot', 'apprentice', 'beggar', 'voudon']);
  assert.deepEqual(hideAndSeek.roles.filter(role => role.team === 'demon').map(role => role.id),
    ['pukka', 'vigormortis', 'imp', 'ojo']);
  assert.ok(lunarEclipse.roles.some(role => role.id === 'zombuul'));
});

test('separates the publisher’s Teensyville presets from full-size scripts', () => {
  const scripts = getScripts().filter(script => script.teensyville && !script.collection);
  assert.deepEqual(scripts.map(({ name, roles }) => [name, roles.map(({ id }) => id)]), [
    ['No Greater Joy', ['clockmaker', 'investigator', 'empath', 'chambermaid', 'artist', 'sage',
      'drunk', 'klutz', 'scarletwoman', 'baron', 'imp']],
    ['Over the River', ['grandmother', 'clockmaker', 'innkeeper', 'snakecharmer', 'professor', 'slayer',
      'lunatic', 'recluse', 'godfather', 'spy', 'imp']],
    ['Laissez un Faire', ['balloonist', 'savant', 'amnesiac', 'fisherman', 'artist', 'cannibal',
      'mutant', 'lunatic', 'widow', 'goblin', 'leviathan']],
  ]);
  for (const script of scripts) {
    assert.equal(normalizeScript(script).teensyville, true);
  }
});

test('groups the 18 community picks without duplicating The Midnight Oasis and prioritizes the four Teensyville scripts at 5–6 seats', () => {
  const scripts = getScripts();
  const collection = 'Community picks';
  const groups = scriptPresetGroups(scripts);
  assert.deepEqual(groups.map(([label]) => label), ['Base editions', 'Teensyville (5–6 players)', 'Custom scripts', collection]);
  const [, entries] = groups.at(-1);
  assert.equal(entries.length, 18);
  assert.equal(scripts.filter(script => script.name === 'The Midnight Oasis').length, 1);
  for (const [index, script] of entries) {
    assert.deepEqual(scripts[index], script);
    assert.ok(script.author);
    assert.match(script.source, new RegExp('/' + script.version.replaceAll('.', '\\.') + '$', 'u'));
    assert.ok(script.roles.every(role => role.ability));
  }
  const [, smallGameEntries] = scriptPresetGroups(scripts, true).find(([label]) => label === collection);
  assert.deepEqual(smallGameEntries.slice(0, 4).map(([, script]) => [script.presetId, scriptPresetTags(script)]), [
    ['a-lleech-of-distrust', ['5–6 players']],
    ['frankensteins-mayor', ['5–6 players']],
    ['gaslight-gatekeep-giggle', ['5–6 players']],
    ['string-theory', ['5–6 players']],
  ]);
  const labyrinth = scripts.find(script => script.presetId === 'the-minotaurs-labyrinth');
  assert.deepEqual(scriptPresetTags(labyrinth), ['2 Storytellers']);
});

test('recognizes the Script Tool’s Teensyville type and the publisher’s unmarked Laissez un Faire export', () => {
  const scripts = getScripts();
  for (const name of ['No Greater Joy', 'Over the River']) {
    const { author, roles } = scripts.find(script => script.name === name);
    const imported = normalizeScript([{ id: '_meta', name, author, type: 'teensy' }, ...roles.map(({ id }) => ({ id }))]);
    assert.equal(imported.teensyville, true);
  }

  const { author, roles } = scripts.find(script => script.name === 'Laissez un Faire');
  const metadata = { id: '_meta', name: 'Laissez Un Faire', author };
  const ids = roles.map(({ id }) => id);
  const imported = normalizeScript([metadata, ...ids]);
  assert.equal(imported.name, metadata.name);
  assert.equal(imported.teensyville, true);
  assert.equal(normalizeScript([{ ...metadata, author: 'Another Author' }, ...ids]).teensyville, undefined);
  assert.equal(normalizeScript([metadata, ...ids.slice(1), 'chef']).teensyville, undefined);
  assert.equal(normalizeScript([{ ...metadata, type: 'full' }, ...ids]).teensyville, undefined);
});

test('offers every bundled Townsfolk, Outsider, Minion and Demon in an installed preset', () => {
  const teams = new Set(['townsfolk', 'outsider', 'minion', 'demon']);
  const installedIds = new Set(getScripts().flatMap(script => script.roles.map(role => role.id)));
  const missing = officialCharacters.roles.filter(role => teams.has(role.team) && !installedIds.has(role.id));
  assert.deepEqual(missing.map(role => role.name), []);
});

test('imports an official-style script with legacy IDs, homebrew and a custom wake order', () => {
  const script = normalizeScript([
    { id: '_meta', name: 'Midnight', author: ' Table Group ', bootlegger: [' Table rule. '],
      firstNight: ['dusk', 'minioninfo', 'homebrew', 'washerwoman', 'dawn'],
      otherNight: ['dusk', 'imp', 'homebrew', 'dawn'] },
    'washerwoman',
    { id: 'imp' },
    { id: 'homebrew', name: 'Homebrew', team: 'minion', ability: 'A table rule.', firstNight: 8,
      firstNightReminder: 'Send a cue.', image: 'https://example.com/token.png',
      reminders: [' Marked ', 'Marked'], remindersGlobal: [' On script ', 'On script'],
      setup: true, jinxes: [{ id: 'imp', reason: 'Change the result.' }],
      special: [{ type: 'selection', name: 'bag-duplicate' },
        { type: 'ability', name: 'pointing', time: 'night', global: 'minion' },
        { type: 'signal', name: 'card', value: 'Tell the table.' },
        { type: 'vote', name: 'multiplier', value: -1 }] },
  ]);

  assert.equal(script.name, 'Midnight');
  assert.equal(script.author, 'Table Group');
  assert.deepEqual(script.bootlegger, ['Table rule.']);
  assert.deepEqual(script.firstNight, ['dusk', 'minioninfo', 'homebrew', 'washerwoman', 'dawn']);
  assert.deepEqual(script.otherNight, ['dusk', 'imp', 'homebrew', 'dawn']);
  assert.deepEqual(script.roles.map(role => [role.id, role.firstNight]), [
    ['washerwoman', 4], ['imp', 0], ['homebrew', 3],
  ]);
  assert.equal(script.roles[2].firstNightReminder, 'Send a cue.');
  assert.equal(script.roles[2].otherNight, 3);
  assert.deepEqual(script.roles[2].reminders, ['Marked', 'Marked']);
  assert.deepEqual(script.roles[2].remindersGlobal, ['On script', 'On script']);
  assert.equal(script.roles[2].setup, true);
  assert.deepEqual(script.roles[2].jinxes, [{ id: 'imp', reason: 'Change the result.' }]);
  assert.deepEqual(script.roles[2].special, [{ type: 'selection', name: 'bag-duplicate' },
    { type: 'ability', name: 'pointing', time: 'night', global: 'minion' },
    { type: 'signal', name: 'card', value: 'Tell the table.' },
    { type: 'vote', name: 'multiplier', value: -1 }]);
  assert.equal('image' in script.roles[2], false);
  assert.deepEqual(normalizeScript(script), script);
});

test('resolves ID-only exports across base editions, experimental characters and Fabled', () => {
  const script = normalizeScript([
    { id: '_meta', name: 'Official Custom Script' }, 'washerwoman', { id: 'widow' },
    'cannibal', 'fiddler', { id: 'lilmonsta' },
  ]);
  const [washerwoman, widow, cannibal, fiddler, lilMonsta] = script.roles;
  assert.equal(script.name, 'Official Custom Script');
  assert.equal(widow.name, 'Widow');
  assert.equal(cannibal.team, 'townsfolk');
  assert.equal(fiddler.team, 'fabled');
  assert.deepEqual(widow.special, [{ type: 'signal', name: 'grimoire', time: 'night' }]);
  assert.ok(widow.jinxes.some(jinx => jinx.id === 'poppygrower'));
  assert.deepEqual(lilMonsta.remindersGlobal, ['Is The Demon', 'Dead']);
  assert.ok(lilMonsta.firstNight < widow.firstNight && widow.firstNight < washerwoman.firstNight);
  assert.ok(widow.firstNightReminder && lilMonsta.otherNightReminder);
  assert.deepEqual(normalizeScript(script), script);
});

test('rejects unknown references, duplicate roles and invalid role fields', () => {
  assert.throws(() => normalizeScript(['newrole']), /Unknown character newrole/);
  assert.throws(() => normalizeScript(['imp', { id: 'Imp' }]), /repeats imp/);
  assert.throws(() => normalizeScript([{ id: 'custom', name: 'Custom', team: 'unknown' }]), /Invalid team/);
  assert.throws(() => normalizeScript([{ id: 'imp', otherNight: '5' }]), /must be a number/);
  assert.throws(() => normalizeScript([{ id: 'imp', remindersGlobal: 'Marked' }]), /Global reminders for imp must be a list/);
  assert.throws(() => normalizeScript([{ id: 'imp', remindersGlobal: [' '] }]), /Global reminders for imp must be non-empty text/);
  assert.throws(() => normalizeScript([{ id: '_meta', name: 'Empty' }]), /1 to 200 characters/);
});

test('rejects malformed script author, Bootlegger rules, jinxes and special effects', () => {
  const withMetadata = metadata => normalizeScript([{ id: '_meta', name: 'Table', ...metadata }, 'imp']);
  const withRole = fields => normalizeScript([{ id: 'imp', ...fields }]);
  assert.throws(() => withMetadata({ author: 'x'.repeat(51) }), /Script author/);
  assert.throws(() => withMetadata({ bootlegger: 'Table rule.' }), /Bootlegger rules/);
  assert.throws(() => withMetadata({ bootlegger: Array(11).fill('Rule.') }), /Bootlegger rules/);
  assert.throws(() => withRole({ setup: 'yes' }), /Setup for imp must be a boolean/);
  assert.throws(() => withRole({ jinxes: [null] }), /Each jinx for imp/);
  assert.throws(() => withRole({ jinxes: [{ id: 'chef', reason: 'x'.repeat(501) }] }), /Jinx reason for imp/);
  assert.throws(() => withRole({ special: [{ type: 'selection', name: 'unknown' }] }), /valid type and name/);
  assert.throws(() => withRole({ special: [{ type: 'ability', name: 'pointing', time: 'dusk' }] }), /special effect time/);
  assert.throws(() => withRole({ special: [{ type: 'ability', name: 'pointing', global: 'none' }] }), /special effect scope/);
  assert.throws(() => withRole({ special: [{ type: 'vote', name: 'multiplier', value: {} }] }), /Special effect value/);
});

test('resolves local catalog definitions and a separately mounted night sheet', () => {
  const directory = mkdtempSync(join(tmpdir(), 'clocktower-catalog-'));
  const catalog = join(directory, 'characters.json');
  const sheet = join(directory, 'night-sheet.json');
  try {
    writeFileSync(catalog, JSON.stringify([
      { id: 'lantern', name: 'Lantern', team: 'townsfolk', ability: 'A table rule.' },
      { id: 'widow', name: 'Table Widow', otherNight: 42 },
    ]));
    writeFileSync(sheet, JSON.stringify({ firstNight: ['dusk', 'lantern', 'widow', 'dawn'] }));
    const moduleUrl = new URL('../lib/scripts.mjs', import.meta.url).href;
    const result = spawnSync(process.execPath, ['--input-type=module', '-e', `
      import { normalizeScript } from ${JSON.stringify(moduleUrl)};
      console.log(JSON.stringify(normalizeScript(['lantern', 'widow']).roles));
    `], {
      encoding: 'utf8',
      env: { ...process.env, CHARACTER_CATALOG_FILE: catalog, NIGHT_SHEET_FILE: sheet },
    });
    assert.equal(result.status, 0, result.stderr);
    const [lantern, widow] = JSON.parse(result.stdout);
    assert.deepEqual(lantern, {
      id: 'lantern', name: 'Lantern', team: 'townsfolk', ability: 'A table rule.',
      firstNight: 2, otherNight: 0, firstNightReminder: '', otherNightReminder: '', reminders: [], remindersGlobal: [],
    });
    assert.equal(widow.name, 'Table Widow');
    assert.equal(widow.firstNight, 3);
    assert.equal(widow.otherNight, 42);
  } finally {
    unlinkSync(catalog);
    unlinkSync(sheet);
    rmdirSync(directory);
  }
});
