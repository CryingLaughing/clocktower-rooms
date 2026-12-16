const shownTeams = new Map([
  ['drunk', ['townsfolk']],
  ['lunatic', ['demon']],
]);
const goodTeams = new Set(['townsfolk', 'outsider']);
const evilTeams = new Set(['minion', 'demon']);

function hasSelectionEffect(role, name) {
  return role.special?.some(effect => effect.type === 'selection' && effect.name === name);
}

export function shownCharacterTeams(roleId) {
  return shownTeams.get(roleId);
}

export function bagRoleRestriction(role) {
  if (shownCharacterTeams(role.id) || role.id === 'marionette' || hasSelectionEffect(role, 'bag-disabled')) {
    return role.name + ' needs individual setup. Use Assign by seat.';
  }
  return '';
}

export function duplicateBagRoleError(roles, activeNpcs = []) {
  const modifiers = [...roles, ...activeNpcs];
  const allowGood = modifiers.some(role => hasSelectionEffect(role, 'good-duplicate'));
  const allowEvil = modifiers.some(role => hasSelectionEffect(role, 'evil-duplicate'));
  const selected = new Set();
  for (const role of roles) {
    if (selected.has(role.id) && !hasSelectionEffect(role, 'bag-duplicate')
      && !(allowGood && goodTeams.has(role.team)) && !(allowEvil && evilTeams.has(role.team))) {
      return role.name + ' can only be selected once for this shuffle.';
    }
    selected.add(role.id);
  }
  return '';
}
