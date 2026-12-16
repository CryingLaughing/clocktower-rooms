import { button, field, h } from './ui.mjs';
import { reminderPlacement } from './reminder-presets.mjs';

const small = 'button small';
export const favouriteReminderLimit = 10;
const suspicionGlyphs = { good: '✦', evil: '!' };

export function reminderMarker(reminder, role, marker) {
  return role ? marker(role) : h('span', { class: 'reminder-glyph', 'aria-hidden': 'true' },
    suspicionGlyphs[reminder.alignment] ?? '✎');
}

export function reminderControls({ player, players, roles, reminders, act, marker, editingId, onEditSaved,
  query = '', onSearch, allowDuplicates = false, privateNotes = false, favouriteTools, idPrefix = 'grimoire-reminder' }) {
  const roleById = new Map(roles.map(role => [role.id, role]));
  const inPlay = new Set(players.flatMap(({ roleId, shownRoleId }) => [roleId, shownRoleId]));
  const seatReminders = reminders.filter(({ playerId }) => playerId === player.id);
  const presets = [];
  for (const role of roles) {
    const global = new Set(role.remindersGlobal);
    const labels = new Set([...(role.reminders ?? []), ...global]);
    for (const text of labels) {
      if (!allowDuplicates && seatReminders.some(note => note.sourceRoleId === role.id && note.text === text)) continue;
      const displaced = privateNotes ? undefined : reminderPlacement(role, text, players, reminders, player.id).displaced;
      const from = displaced && players.find(candidate => candidate.id === displaced.playerId)?.name;
      presets.push({ text, sourceRoleId: role.id, name: role.name, relevant: global.has(text) || inPlay.has(role.id), displaced, from });
    }
  }

  const placement = h('p', { id: idPrefix + '-placement', class: 'fine reminder-token-placement', hidden: true });
  const submitPreset = h('button', { type: 'submit', class: small, disabled: true }, 'Add token');
  const preset = h('select', { name: 'reminderPreset', required: true,
    'aria-describedby': placement.id, onchange: updatePlacement });
  const search = h('input', { type: 'search', maxlength: 80, value: query, placeholder: 'Search by token or character',
    oninput: event => {
      query = event.currentTarget.value;
      onSearch?.(query);
      filterPresets();
    } });
  function updatePlacement() {
    const selected = preset.value === '' ? undefined : presets[Number(preset.value)];
    submitPreset.disabled = !selected;
    submitPreset.textContent = selected?.displaced ? 'Move token' : 'Add token';
    placement.hidden = !selected?.displaced;
    placement.textContent = selected?.displaced ? 'Move this token from ' + (selected.from ?? 'another seat') + ' to ' + player.name + '.' : '';
  }

  function filterPresets() {
    const value = preset.value;
    const groups = [[], []];
    const terms = query.trim().toLowerCase().split(/\s+/u).filter(Boolean);
    presets.forEach(({ text, name, relevant, from }, index) => {
      const label = text + ' · ' + name;
      if (terms.every(term => label.toLowerCase().includes(term))) {
        groups[relevant ? 0 : 1].push(h('option', { value: index }, label + (from ? ' · On ' + from : '')));
      }
    });
    preset.replaceChildren(h('option', { value: '' }, groups.some(group => group.length) ? 'Choose a reminder' : 'No matching reminders'),
      ...groups.flatMap((group, index) => group.length ? [h('optgroup', {
        label: index === 0 ? 'Relevant reminders' : 'Other script reminders',
      }, group)] : []));
    preset.value = Array.from(preset.options).some(option => option.value === value) ? value : '';
    updatePlacement();
  }
  filterPresets();
  const presetForm = presets.length > 0 && h('form', { class: 'compact-form', onsubmit: async event => {
    event.preventDefault();
    if (preset.value === '') return;
    const { text, sourceRoleId, displaced } = presets[Number(preset.value)];
    const saved = displaced
      ? await act('moveReminder', { id: displaced.id, playerId: player.id, expectedPlayerId: displaced.playerId })
      : await act('reminder', { playerId: player.id, text, sourceRoleId, ...(!privateNotes && { expectedReplacementId: null }) });
    if (saved) {
      preset.value = '';
      updatePlacement();
    }
  } }, field('Script reminder', preset), submitPreset, placement);

  const custom = h('input', { name: 'reminder', maxlength: 160, required: true, placeholder: 'e.g. Protected tonight' });
  const favourites = favouriteTools.favourites;
  const atFavouriteLimit = favourites.length >= favouriteReminderLimit;
  const favourite = h('select', { name: 'favouriteReminder' }, favourites.map(text => h('option', { value: text }, text)));
  const customForm = h('form', { class: 'compact-form', onsubmit: async event => {
    event.preventDefault();
    if (await act('reminder', { playerId: player.id, text: custom.value })) custom.value = '';
  } }, field('Custom reminder', custom), h('button', { type: 'submit', class: small }, 'Add custom reminder'),
  button('Save as favourite', () => {
    if (custom.reportValidity()) favouriteTools.save(custom.value);
  }, { class: small, disabled: atFavouriteLimit, 'aria-describedby': idPrefix + '-favourite-help' }));
  const favouriteSection = h('section', { class: 'reminder-favourites', 'aria-labelledby': idPrefix + '-favourite-heading' },
    h('h3', { id: idPrefix + '-favourite-heading' }, 'Favourite reminders (' + favourites.length + '/' + favouriteReminderLimit + ')'),
    h('p', { id: idPrefix + '-favourite-help', class: 'fine' }, favourites.length > favouriteReminderLimit
      ? 'Remove ' + (favourites.length - favouriteReminderLimit + 1) + ' favourites before saving another.'
      : atFavouriteLimit ? 'Remove a favourite before saving another.'
      : favourites.length ? 'Saved in this browser.' : 'Save custom reminder text here to reuse it in this browser.'),
    favourites.length > 0 && h('div', { class: 'compact-form' }, field('Favourite reminder', favourite),
      button('Add favourite', () => act('reminder', { playerId: player.id, text: favourite.value }), { class: small }),
      button('Remove favourite', () => favouriteTools.remove(favourite.value), { class: small })));
  const suspicionControls = privateNotes && h('div', { class: 'actions reminder-suspicion-controls' },
    ...[['good', 'Good'], ['evil', 'Evil']].map(([alignment, label]) => button([
      h('span', { class: 'reminder-disc reminder-alignment-' + alignment, 'aria-hidden': 'true' }, reminderMarker({ alignment })),
      'Mark suspected ' + label,
    ], () => act('reminder', { playerId: player.id, alignment, text: 'Suspected ' + alignment }),
    { class: small, 'aria-label': 'Mark suspected ' + label })));

  const list = seatReminders.length ? h('ul', { class: 'reminder-list' }, seatReminders.map(reminder => {
    const { id, sourceRoleId, text, flipped } = reminder;
    const source = roleById.get(sourceRoleId);
    const label = source ? text + ' (' + source.name + ')' : text;
    const flipLabel = flipped ? 'Unflip' : 'Flip';
    const editInput = !sourceRoleId && h('input', { name: 'editReminder', maxlength: 160, value: text,
      'aria-label': 'Edit reminder note for ' + player.name });
    const editor = editInput && h('details', { class: 'reminder-editor', open: editingId === id, 'data-reminder-id': id },
      h('summary', { 'aria-label': 'Edit ' + label }, 'Edit'),
      h('form', { class: 'compact-form', onsubmit: async event => {
        event.preventDefault();
        if (await act('editReminder', { id, text: editInput.value })) onEditSaved?.(id);
      } }, field('Reminder note', editInput), h('button', { type: 'submit', class: small }, 'Save note')),
      h('p', { class: 'fine' }, 'Clear the text and save to remove this note.'));

    return h('li', { class: 'reminder-row' },
      h('span', { class: 'reminder-disc' + (reminder.alignment ? ' reminder-alignment-' + reminder.alignment : ''),
        'aria-hidden': 'true', 'data-flipped': String(Boolean(flipped)) }, reminderMarker(reminder, source, marker)),
      h('div', { class: 'reminder-label' }, h('strong', {}, text),
        h('small', { class: 'muted' }, source?.name ?? 'Custom', flipped && ' · Flipped')),
      h('div', { class: 'reminder-actions' },
        sourceRoleId && button(flipLabel, () => act('flipReminder', { id }), { class: small, 'aria-label': flipLabel + ' ' + label }),
        button('Remove', () => act('removeReminder', { id }), { class: small, 'aria-label': 'Remove ' + label })), editor);
  })) : h('p', { class: 'fine' }, 'No reminders for this player.');

  return h('div', { class: 'stack reminder-controls' }, list,
    h('div', { class: 'reminder-forms' }, presets.length > 0 && field('Search reminders', search), presetForm, customForm,
      suspicionControls, favouriteSection));
}
