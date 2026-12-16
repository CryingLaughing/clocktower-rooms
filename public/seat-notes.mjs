const notesPrefix = 'clocktower.notes.';

function storedNoteKeys(storage) {
  return Array.from({ length: storage.length }, (_, index) => storage.key(index))
    .filter(key => key?.startsWith(notesPrefix));
}

export function roomsWithSeatNotes() {
  try {
    const codes = storedNoteKeys(localStorage).map(key => key.slice(notesPrefix.length).split('.')[0]);
    return [...new Set(codes)];
  } catch {
    return [];
  }
}

export function forgetRoomNotes(code) {
  try {
    const prefix = notesPrefix + code + '.';
    for (const key of storedNoteKeys(localStorage)) {
      if (key.startsWith(prefix)) localStorage.removeItem(key);
    }
  } catch { /* Browser storage is optional. */ }
}

export function openSeatNotes(storage, { code, memberId, gameId }) {
  const key = notesPrefix + code + '.' + memberId;
  let notes = new Map();
  let reminders = [];
  try {
    const saved = JSON.parse(storage?.getItem(key) ?? 'null');
    if (saved?.gameId === gameId && saved.notes && typeof saved.notes === 'object') {
      notes = new Map(Object.entries(saved.notes).filter(([, note]) =>
        note && ['claim', 'suspect', 'text'].every(field => typeof note[field] === 'string')));
      if (Array.isArray(saved.reminders)) {
        reminders = saved.reminders.filter(note => note && ['id', 'playerId', 'text'].every(field => typeof note[field] === 'string'));
      }
    } else if (saved) storage.removeItem(key);
  } catch { /* Notes still work until the page is closed. */ }

  function persist() {
    try {
      if (notes.size || reminders.length) storage?.setItem(key, JSON.stringify({ gameId, notes: Object.fromEntries(notes), reminders }));
      else storage?.removeItem(key);
    } catch { /* Optional browser storage. */ }
  }

  return {
    get: id => notes.get(id),
    reminders: playerId => reminders.filter(note => note.playerId === playerId),
    save(id, { claim, suspect, text }) {
      const note = { claim, suspect, text: text.trim() };
      if (note.claim || note.suspect || note.text) notes.set(id, note);
      else notes.delete(id);
      persist();
    },
    changeReminder(type, { id, playerId, text, sourceRoleId, alignment }, { allowDuplicates = false } = {}) {
      if (type === 'reminder') {
        const label = text.trim();
        if (!label || reminders.length >= 100) return false;
        if (!allowDuplicates && sourceRoleId && reminders.some(note =>
          note.playerId === playerId && note.sourceRoleId === sourceRoleId && note.text === label)) return false;
        const id = crypto.getRandomValues(new Uint32Array(2)).join('-');
        reminders.push({ id, playerId, text: label, sourceRoleId,
          ...(['good', 'evil'].includes(alignment) && { alignment }) });
      } else {
        const note = reminders.find(note => note.id === id);
        if (!note) return false;
        if (type === 'flipReminder') note.flipped = !note.flipped;
        if (type === 'editReminder') note.text = text.trim();
        if (type === 'removeReminder' || !note.text) reminders = reminders.filter(entry => entry !== note);
      }
      persist();
      return true;
    },
  };
}
