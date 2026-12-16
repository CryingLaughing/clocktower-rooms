export const nightCardTitles = Object.freeze({
  minion: 'Minion info',
  demon: 'Demon info',
  legion: 'Legion info',
  bluffs: 'Demon bluffs',
  characters: 'Characters',
  number: 'Number',
  answer: 'Yes or no',
  grimoire: 'Grimoire snapshot',
});

export const nightCardTextLimits = Object.freeze({ title: 60, context: 120 });
export const nightCardTitle = card => card?.title || nightCardTitles[card?.kind] || 'Night card';

export const snapshotReminders = reminders => reminders.filter(note => Boolean(note.sourceRoleId));

export function nightSignalOptions(role, name, day) {
  const period = day === 0 ? 'firstNight' : 'otherNight';
  const labels = role?.special?.filter(effect =>
    effect.type === 'signal' && effect.name === name
    && (!effect.time || effect.time === 'night' || effect.time === period)
    && typeof effect.value === 'string' && effect.value.trim()).map(effect => effect.value);
  return [...new Set(labels)];
}

export function makeNightCard(room, config) {
  const { kind } = config;
  const findPlayer = id => room.members.find(member => member.id === id)
    ?? room.vacantPlayers?.find(player => player.id === id);
  const playerName = id => {
    const player = findPlayer(id);
    return player.vacant ? 'Seat ' + (room.seats.indexOf(id) + 1) : player.name;
  };
  if (kind === 'minion' || kind === 'demon') {
    return { kind, demons: config.demonIds.map(playerName), minions: config.minionIds.map(playerName) };
  }
  if (kind === 'legion') {
    return { kind, legion: config.legionIds.map(playerName), good: config.goodIds.map(playerName) };
  }
  if (kind === 'bluffs') return { kind, roleIds: [...config.roleIds] };
  if (kind === 'characters') return { kind, playerName: playerName(config.characterPlayerId), roleIds: [...config.roleIds] };
  if (kind === 'number' || kind === 'answer') {
    const title = config.title?.trim().replace(/\s+/gu, ' ');
    const context = config.context?.trim().replace(/\s+/gu, ' ');
    return { kind, value: config.value, ...(title && { title }), ...(context && { context }) };
  }
  const included = new Set(config.playerIds);
  const selectedReminders = config.reminderIds && new Set(config.reminderIds);
  const shared = config.includeReminders ? snapshotReminders(room.reminders) : [];
  return {
    kind, players: room.seats.filter(id => included.has(id)).map(id => {
      const { roleId, shownRoleId, alignment, alive } = findPlayer(id);
      const reminders = shared.filter(note => note.playerId === id && (!selectedReminders || selectedReminders.has(note.id)))
        .map(({ text, sourceRoleId, flipped }) => ({ text, sourceRoleId, flipped: Boolean(flipped) }));
      return { name: playerName(id), roleId, shownRoleId, alignment, alive, reminders };
    }),
  };
}
