# Clocktower Rooms

Host a private Blood on the Clocktower game on your own computer or server. One person runs the server. Everyone else joins in a browser with a room link or code.

The base app includes a shared Town Square, a private Grimoire, 37 scripts, night prompts, nominations, voting and text chat. It stores rooms locally and works without a separate database. [Voice and video](VOICE.md) are optional.

[Run with Docker Compose](#run-with-docker-compose) · [Set a hosting password](#set-a-hosting-password) · [Invite players](#invite-players)

![The Storyteller’s Town Square during a ten-player game of Trouble Brewing, with character tokens, chat, a discussion timer and the script](docs/screenshots/town-square.png)

The Storyteller can see every character in Town Square. [See the private Grimoire and a player’s view of voting](#grimoire-and-voting).

## Run with Docker Compose

Install Docker with Compose. Clone this repository or download and extract the source ZIP. Open a terminal in the folder containing `compose.yaml`.

```sh
docker compose up -d --build --wait
docker compose ps
```

Open [localhost:8080](http://localhost:8080/) on the Docker host. The first build downloads the base image and dependencies. The `clocktower` service should report `healthy` and [the health check](http://localhost:8080/health) should return `{"ok":true}`.

**If port 8080 is busy**, copy `.env.example` to `.env` if needed, change `HOST_PORT` to `18080`, then repeat the commands and open [localhost:18080](http://localhost:18080/).

**Try a room locally.** A fresh install has no hosting password. Enter a display name, leave the second field blank and select **Host game**. Select **Copy invite** and open the link in a different browser profile. Join with another name. The Storyteller can now add a seat for the guest to claim. [Run a game](PLAYING.md) covers setup, scripts, voting and role reveals.

The default server accepts connections only from this computer. To play with other people, choose how they will reach it below.

## Configure your server

For custom settings, copy [`.env.example`](.env.example) to `.env` next to `compose.yaml`. Keep an existing `.env` if you already have one. Compose reads it automatically. Keep your credentials in the local file and leave the example free of secrets.

| Setting | Default | What it controls |
| --- | --- | --- |
| `BIND_IP` | `127.0.0.1` | Interface where Docker publishes the web port. |
| `HOST_PORT` | `8080` | Port on the Docker host. |
| `HOST_GAME_PASSWORD` | Empty | Password for opening new rooms. With no password, anyone who can reach the app can host. |
| `HOST_GAME_PASSWORD_REQUIRED` | `false` | Set to `true` to stop startup if the hosting password is missing. |
| `ROOM_TTL_HOURS` | `168` | Inactivity limit for saved rooms, from 1 to 8,760 hours. Empty rooms can close earlier. |
| `MAX_ROOMS` | `40` | Maximum simultaneous rooms, from 1 to 200. |
| `TRUST_CLOUDFLARE_IP` | `false` | Enable only if all requests come through a trusted Cloudflare proxy that controls the client IP and protocol headers. |

### Set a hosting password

The hosting password controls who can create rooms on this server. **Players join with an invite or room code.** They do not need the hosting password.

Before allowing other devices to connect, open your local `.env` file next to `compose.yaml`.

1. Generate a unique password with a password manager. For example, use 24 random letters and digits.
2. Paste it after `HOST_GAME_PASSWORD=` in `.env`. Keep it out of `.env.example` and Git.
3. Set `HOST_GAME_PASSWORD_REQUIRED=true` and save the file. This stops the server from starting if the password is missing.

Apply changes from the same directory. Use the [LiveKit commands](VOICE.md#enable-livekit) instead if you enable voice.

```sh
docker compose config --quiet
docker compose up -d --build --wait
```

Enter the password in **Room code or hosting password** and select **Host game**. Share the password only with people who should create rooms. To restrict access to the whole site, use a private network or access controls at your proxy.

## Invite players

| Where you play | Web setup |
| --- | --- |
| On this computer | Leave the defaults. Use a separate browser profile for each participant. |
| On a trusted LAN | Set `BIND_IP` to the host’s LAN address, reapply Compose and allow the web port on that network. Use the LAN address and `HOST_PORT` on every device. Use HTTPS for microphones and cameras. |
| Over the internet | Give the app its own HTTPS hostname, such as `https://games.example.org/`. For a reverse proxy running directly on the Docker host, keep the default binding and forward requests to `http://127.0.0.1:8080`. |

Serve the app at the root of your hostname. Preserve the public `Host` header, cookies and query strings. Pass through the event stream at `/api/rooms/<code>/presence` without buffering and support WebSocket upgrades under `/media/` for voice. Keep room responses out of shared caches.

**Open the game at the address your players will use before copying an invite.** Invites use the current browser address. A `localhost` invite points back to each player’s own computer. Test the invite on a second device before game night.

For audio and webcams, follow the [LiveKit setup](VOICE.md). The web proxy handles signalling. Audio and video need separate network ports.

## Grimoire and voting

| Storyteller’s Grimoire | Player’s voting clock |
| --- | --- |
| ![Player 3 is the Librarian with a private Poisoned reminder](docs/screenshots/grimoire.png) | ![Seat 6 nominates Seat 5. Three votes have been counted and five are needed](docs/screenshots/voting.png) |
| The Storyteller can change a character, mark a death or add a private reminder. | Players can raise or lower their hands until the clock reaches their seat. |

## Storage and updates

Compose stores `/data/rooms.json` in the `clocktower-data` volume. Keep the same project name, working directory and Compose overrides for updates. Run one app instance per volume. A normal restart preserves saved rooms. After everyone playing or storytelling disconnects, a room normally closes after five minutes. Spectators alone do not keep it open.

- **Back up** after creating a room. Create a local `data` directory first, then run `docker compose cp clocktower:/data/rooms.json ./data/rooms-backup.json`. Protect the backup like a private conversation. It contains roles and chat.
- **Update** between games. If you cloned the repository, run `git pull --ff-only`, then repeat the startup command with your usual Compose files. For ZIP installs, retain your private configuration and project name when replacing source files.
- **Restore** with the app stopped. Replace `/data/rooms.json` in the volume with the backup, ensure the container’s `node` user can read it and start the app again.
- **Stop** with `docker compose down`. The volume is retained. Adding `-v` deletes saved rooms.

See [what the server stores](INSPECTION.md) for details on guest sessions, chat and local browser data.

## Troubleshooting

| Symptom | Check |
| --- | --- |
| Startup fails | Run `docker compose logs --tail=100 clocktower`. Check that the port is free and required settings are present. |
| Players can load the page but cannot join | Check that they are using the same server and the room is open. A proxy must preserve the original `Host` header. |
| New games are rate limited | The server allows six new rooms per client address per hour. Proxied players may share an address. Use **Reset game** to reuse a room. |
| The room works but voice fails | Check [media connectivity](VOICE.md#verify-voice-and-video) from a second network. |

## Run from source

For text chat and game controls, run `node server.mjs` with Node.js 24 or newer. It listens on `127.0.0.1:8080` and stores data in `./data`. Set `HOST`, `PORT` and `DATA_DIR` in the process environment to override those values. This command does not load the Compose `.env` file. For media, the [Compose setup](VOICE.md) supplies the LiveKit service and its internal URL.

- [Game and script guide](PLAYING.md) covers Storyteller and player controls, character imports and custom catalogues.
- [Testing](qa/README.md) covers Node tests, isolated browser games and media checks.

## Credits

Blood on the Clocktower was created by Steven Medway and is published by The Pandemonium Institute. See the [artwork sources](ROLE-ART-SOURCES.md) and [script credits](PLAYING.md#scripts-and-public-pages).
