# What your server stores

The [base installation](README.md) runs one Node.js service. It serves the browser interface, rules, scripts and artwork from the installation. Players use a display name and a room code. Each server has its own rooms, separate from other installations.

| Location | Contents | Who can access them |
| --- | --- | --- |
| Server data directory | `rooms.json` holds saved games, membership records, character assignments, reminders, chat and hashed session tokens. | The server operator and anyone with access to the volume or its backups. |
| Browser cookies | Each room uses a separate HTTP-only cookie scoped to that room’s API path. | The browser sends it to that installation when it requests the room. |
| Browser storage | Recent rooms, display name, player notes, claims, reminders and preferences. | Anyone using that browser profile. Use separate profiles on a shared computer. |
| Optional LiveKit service | The media server forwards audio and video to the participants authorised for each conversation. | The operator runs the service. Membership and in-game permissions determine which feeds a player receives. |

## Room privacy

The server filters game state for each participant. Storytellers share the Grimoire. Players see the character and prompts shown to them. The room owner can read player-to-player whispers. See [notes and chat](PLAYING.md#notes-and-chat) for the different audiences.

Invite links include the room code. Share them with the intended group. The Storyteller can lock new joins. The hosting password controls who can create a room. It does not restrict access to the rest of the site.

## Retention

- Browsers can resume a session for up to 24 hours while its room and membership still exist. A shorter `ROOM_TTL_HOURS` also limits cookie lifetime.
- A room normally closes five minutes after the last Storyteller or seated player disconnects. Spectators alone do not keep it open. The inactivity limit also applies to saved rooms.
- **Reset game** clears the game and chat while keeping the room and seats. **Close room** removes the room from the server. When a browser learns of the closure it clears that room’s local history and notes. Device and display preferences persist.
- A backup can retain information after the room closes. Keep backups and `.env` files private. Check any access logs you collect before sharing them, since URLs may contain room codes.

See [storage and updates](README.md#storage-and-updates) for backup and recovery steps and [voice and video](VOICE.md) for media networking.
