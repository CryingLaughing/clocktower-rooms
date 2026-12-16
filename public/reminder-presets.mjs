export function reminderPlacement(role, label, seats, reminders, targetPlayerId, globalLabels = role.remindersGlobal ?? []) {
  const copiesInPlay = seats.filter(player => (player.shownRoleId ?? player.roleId) === role.id).length;
  const copiesPerCharacter = (role.reminders ?? []).filter(name => name === label).length
    || globalLabels.filter(name => name === label).length;
  const limit = copiesPerCharacter * Math.max(1, copiesInPlay);
  const copies = reminders.filter(reminder => reminder.sourceRoleId === role.id && reminder.text === label);
  const displaced = limit > 0 && copies.length >= limit
    ? copies.find(reminder => reminder.playerId !== targetPlayerId) ?? copies[0] : undefined;
  return { limit, displaced };
}
