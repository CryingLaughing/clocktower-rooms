export const nominationAudioModes = new Set(['open', 'baker', 'zookeeper']);

export function nominationAudio(room) {
  const ballot = room.nomination;
  return room.phase === 'day' && ballot && ballot.kind !== 'exile' ? room.nominationAudioMode : undefined;
}

export function nominationSpeakers(room) {
  if (nominationAudio(room) !== 'zookeeper') return undefined;
  const { nominatorId, nomineeId } = room.nomination;
  return room.members.filter(({ id, kind, vacant }) => !vacant
    && (kind === 'host' || kind === 'player' && (id === nominatorId || id === nomineeId)))
    .map(({ id }) => id).sort();
}
