import { RoomError, voiceRoomFor } from './rooms.mjs';

const heartbeatIntervalMs = 15_000;
const maxStreamsPerMember = 8;

function countsAsPresent(room, member) {
  return member.kind === 'host' || (member.kind === 'player' && room.seats.includes(member.id));
}

function canPollLobbySideRoom(room, member) {
  return room.phase === 'lobby' && member.kind === 'spectator'
    && Boolean(voiceRoomFor(room, member)?.memberIds);
}

export function createRoomPresence({ emptyRoomGraceMs, memberPresenceGraceMs, expire, changed }) {
  const rooms = new Map();

  function forRoom(code) {
    if (!rooms.has(code)) {
      rooms.set(code, { streams: new Map(), memberPolls: new Map(), observed: false, emptySince: null, pollUntil: 0, timer: null });
    }
    return rooms.get(code);
  }

  function remove(code) {
    const entry = rooms.get(code);
    if (!entry) return;
    rooms.delete(code);
    clearTimeout(entry.timer);
    for (const response of entry.streams.keys()) response.end();
    entry.streams.clear();
  }

  function synchronize(code, entry) {
    if (Array.from(entry.streams.values()).some(stream => stream.participant)) {
      entry.observed = true;
      entry.emptySince = null;
      clearTimeout(entry.timer);
      entry.timer = null;
      return;
    }
    if (!entry.observed || entry.timer) return;
    entry.emptySince ??= performance.now();
    const expiresAt = Math.max(entry.emptySince + emptyRoomGraceMs, entry.pollUntil);
    entry.timer = setTimeout(() => {
      entry.timer = null;
      if (rooms.get(code) !== entry) return;
      if (Math.max(entry.emptySince + emptyRoomGraceMs, entry.pollUntil) > performance.now()) {
        synchronize(code, entry);
        return;
      }
      try {
        expire(code);
        remove(code);
      } catch (error) {
        console.error('Empty room cleanup failed.', error);
        entry.emptySince = performance.now();
        synchronize(code, entry);
      }
    }, Math.max(1, expiresAt - performance.now()));
    entry.timer.unref();
  }

  const heartbeat = setInterval(() => {
    for (const entry of rooms.values()) {
      for (const response of entry.streams.keys()) {
        if (!response.writableEnded && response.writableLength === 0) response.write(': heartbeat\n\n');
      }
    }
  }, heartbeatIntervalMs);
  heartbeat.unref();

  function notifyRevision(room, member, response, stream) {
    const revision = String(member.viewRevision ?? room.revision);
    if (stream.revision === null || stream.revision === revision || response.writableEnded || response.writableNeedDrain) return;
    stream.revision = revision;
    response.write(`data: ${revision}\n\n`);
  }

  return {
    open(room, member, response, since = null) {
      const { code } = room;
      const entry = forRoom(code);
      const memberStreams = Array.from(entry.streams.values()).filter(stream => stream.id === member.id);
      if (memberStreams.length >= maxStreamsPerMember) return false;
      const stream = { id: member.id, participant: countsAsPresent(room, member), revision: since };
      entry.streams.set(response, stream);
      response.once('close', () => {
        if (rooms.get(code) === entry && entry.streams.delete(response)) {
          synchronize(code, entry);
          changed(code);
        }
      });
      synchronize(code, entry);
      changed(code);
      response.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
      response.setHeader('X-Accel-Buffering', 'no');
      response.write(': connected\n\n');
      notifyRevision(room, member, response, stream);
      return true;
    },
    notePoll(room, member) {
      const participant = countsAsPresent(room, member);
      if (!participant && !canPollLobbySideRoom(room, member)) return;
      const entry = forRoom(room.code);
      if (participant) entry.pollUntil = Math.max(entry.pollUntil, performance.now() + emptyRoomGraceMs);
      entry.memberPolls.set(member.id, Date.now() + memberPresenceGraceMs);
      changed(room.code);
    },
    hasStream(room, member, { participantOnly = true } = {}) {
      const streams = rooms.get(room.code)?.streams;
      return Boolean(streams && Array.from(streams.values()).some(stream => stream.id === member.id
        && (!participantOnly || stream.participant)));
    },
    pollDeadline(room, member) {
      return rooms.get(room.code)?.memberPolls.get(member.id) ?? 0;
    },
    reconcile(room) {
      const entry = rooms.get(room.code);
      if (!entry) return;
      const members = new Map(room.members.map(member => [member.id, member]));
      for (const id of entry.memberPolls.keys()) {
        const member = members.get(id);
        if (!member || (!countsAsPresent(room, member) && !canPollLobbySideRoom(room, member))) {
          entry.memberPolls.delete(id);
        }
      }
      for (const [response, stream] of entry.streams) {
        const member = members.get(stream.id);
        if (member) {
          stream.participant = countsAsPresent(room, member);
          notifyRevision(room, member, response, stream);
        } else {
          entry.streams.delete(response);
          response.end();
        }
      }
      synchronize(room.code, entry);
    },
    remove,
    close() {
      clearInterval(heartbeat);
      for (const code of rooms.keys()) remove(code);
    },
  };
}

export function createSideRoomPresence({ getRoom, connected, pollDeadline, expire, graceMs }) {
  const roomAbsences = new Map();

  function observe(room) {
    const previous = roomAbsences.get(room.code);
    const absent = new Map();
    if ((room.phase === 'lobby' || room.phase === 'day') && room.voice?.sideRooms?.length) {
      const newDeadline = Date.now() + graceMs;
      for (const member of room.members) {
        const channel = voiceRoomFor(room, member);
        if (!channel?.memberIds || connected(room, member)) continue;
        const last = previous?.get(member.id);
        // Rotating the media room must not extend a disconnected member's grace period.
        const deadline = last?.channelId === channel.id ? last.deadline : newDeadline;
        absent.set(member.id, { channelId: channel.id, deadline: Math.max(deadline, pollDeadline(room, member)) });
      }
    }
    if (absent.size) roomAbsences.set(room.code, absent);
    else roomAbsences.delete(room.code);
  }

  function refresh(code, sweep = false) {
    try {
      const room = getRoom(code);
      observe(room);
      if (sweep) {
        const now = Date.now();
        const expired = [...(roomAbsences.get(code) ?? [])]
          .filter(([, absence]) => absence.deadline <= now)
          .map(([id]) => id);
        if (expired.length) expire(room, expired);
      }
    } catch (error) {
      if (error instanceof RoomError && error.status === 404) roomAbsences.delete(code);
      else console.error('Could not update side-room occupancy.', error);
    }
  }

  const timer = setInterval(() => {
    for (const code of roomAbsences.keys()) refresh(code, true);
  }, 1_000);
  timer.unref();

  return {
    observe,
    refresh,
    remove: code => roomAbsences.delete(code),
    close() {
      clearInterval(timer);
      roomAbsences.clear();
    },
  };
}
