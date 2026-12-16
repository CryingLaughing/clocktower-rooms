import { button, field, h, teamLabel } from './ui.mjs';

export function seatCharacterPicker({ name, roles, selectedId, canClear, choose, close, marker }) {
  const search = h('input', { type: 'search', autocomplete: 'off', autofocus: true,
    'aria-controls': 'seat-character-results' });
  const results = h('div', { class: 'stack', id: 'seat-character-results' });
  const status = h('p', { class: 'fine', role: 'status', hidden: true }, 'No matching characters.');
  const groups = Map.groupBy(roles, role => role.team);
  const render = () => {
    const query = search.value.trim().toLowerCase();
    const visible = [...groups].flatMap(([team, characters]) => {
      const label = teamLabel(team);
      const matches = characters.filter(role => (role.name + ' ' + label).toLowerCase().includes(query));
      if (!matches.length) return [];
      return h('section', {},
        h('h3', { class: 'team-' + team }, label),
        h('div', { class: 'seat-character-options' }, matches.map(role =>
          button([h('span', { class: 'seat-medallion team-' + team }, marker(role)), h('span', {}, role.name)],
            () => choose(role.id), { class: 'button small seat-character-option', 'aria-pressed': String(role.id === selectedId) }))));
    });
    results.replaceChildren(...visible);
    status.hidden = visible.length > 0;
  };
  search.addEventListener('input', render);
  render();
  return [
    h('div', { class: 'section-head' },
      h('h2', { id: 'seat-character-heading' }, 'Private guess for ' + name),
      button('Close', close, { class: 'button small' })),
    h('p', { class: 'fine' }, 'Only you can see this guess.'),
    field('Search characters', search),
    results, status,
    canClear && h('div', { class: 'actions' },
      button('Clear guess', () => choose(''), { class: 'button small' })),
  ].filter(Boolean);
}
