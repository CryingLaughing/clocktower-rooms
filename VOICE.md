# Self-hosted voice and video

Clocktower Rooms works with text chat alone. To add microphones and cameras, run LiveKit alongside the app with `compose.livekit.yaml`. The app checks room membership and handles signalling. LiveKit carries the audio and video. Players can jump to [Use the Voice panel](#use-the-voice-panel).

## Enable LiveKit

1. Open the folder containing `compose.yaml`. If you haven't already [configured your server](README.md#configure-your-server), copy `.env.example` to `.env`. Keep any existing `.env` and hosting password.
2. In `.env`, uncomment `LIVEKIT_API_KEY` and `LIVEKIT_API_SECRET`. Use a password manager to generate two independent random alphanumeric strings. Use 24 characters for the key and 64 for the secret. The app requires a secret of at least 32 characters. Keep both values private. Compose reads the same file for both services.
3. For a test on the Docker host, leave `LIVEKIT_MEDIA_BIND` and `LIVEKIT_NODE_IP` commented out. Both default to `127.0.0.1`. For other devices, [configure the network](#connect-other-devices) before starting the services.

Run these commands in the same folder. If you already use a Compose project name or additional override files, keep those options so the app uses your existing room data.

```sh
docker compose -f compose.yaml -f compose.livekit.yaml config --quiet
docker compose -f compose.yaml -f compose.livekit.yaml up -d --build --wait
docker compose -f compose.yaml -f compose.livekit.yaml ps
```

Both services should report `healthy`. Use `config --quiet` to validate the configuration without printing credentials. Repeat the commands after changing `.env` or [updating the app](README.md#storage-and-updates). Include both Compose files whenever you manage this stack.

For a local test, open [localhost:8080](http://localhost:8080/) in two separate browser profiles. Adjust the port if you changed `HOST_PORT`. Host a game in one profile and join it in the other. Allow microphone and camera access when prompted. Use headphones to avoid feedback.

## Connect other devices

Serve the app at the root of an HTTPS hostname that players can reach. Forward WebSocket upgrades on `/media/` to the app along with the rest of the site. An HTTP tunnel or reverse proxy can carry signalling. Browsers also need to reach the LiveKit media ports directly. See [inviting players](README.md#invite-players) and [LiveKit ports and firewall](https://docs.livekit.io/transport/self-hosting/ports-firewall/).

In `.env`, uncomment both network settings. `LIVEKIT_MEDIA_BIND` selects an address on the Docker host. `LIVEKIT_NODE_IP` is the address LiveKit advertises to players.

| Where players connect from | `LIVEKIT_MEDIA_BIND` | `LIVEKIT_NODE_IP` |
| --- | --- | --- |
| Same LAN | Host's LAN IPv4 address | Host's LAN IPv4 address |
| Internet through a router | Host's stable LAN IPv4 address | Router's public IPv4 address |
| Internet with a public IP assigned directly to the host | Host's public IPv4 address | Host's public IPv4 address |

Allow **UDP 7882** and **TCP 7881** through the host firewall for your players. For internet play behind a router, forward those same ports and protocols to the Docker host. Keep the LiveKit API on **TCP 7880** inside the Compose network. Reapply the [startup commands](#enable-livekit) after changing settings.

## Verify voice and video

1. Join the lobby from two devices. For internet play, use separate networks. Unmute each microphone in turn and check that both people can hear one another. Enable a camera and check the picture on the other device.
2. During daytime discussion, have a player request entry to an occupied side room. Check that they hear the conversation only after approval. Recall everyone to Town Square and confirm the side-room audio stops.
3. At night, use **Night order → Talk privately** to visit a player. Invite a second player. Check that they remain isolated until they accept and that everyone reconnects to Town Square at dawn.

If the site loads but calls fail, check browser permissions, WebSocket forwarding, the advertised IP and the media ports. If your public IP changes, update `LIVEKIT_NODE_IP` and rerun Compose. Some routers cannot reach their own public IP from the LAN. Test from another network before changing the configuration.

Carrier-grade NAT can prevent inbound connections. A server with a reachable public IP is one option. Restrictive client networks may need a TURN relay. The supplied Compose files use direct media connections and leave TURN unconfigured. See the [LiveKit deployment guide](https://docs.livekit.io/transport/self-hosting/deployment/) and [TURN guidance](https://docs.livekit.io/transport/self-hosting/deployment/#improving-connectivity-with-turn).

## Use the Voice panel

### Microphone, camera and sound

- Voice connects automatically when you enter a game. Your microphone starts muted and your camera starts off. Select **Unmute mic** or **Turn camera on** when ready. Switching tabs keeps your manual microphone setting. If the browser blocks playback, click in the game to hear other players.
- Open **Settings → Voice settings** to choose and test your microphone, speaker or camera. Select **Save voice settings** to apply changes or **Cancel** to discard them. Speaker selection and microphone processing depend on browser support. **Camera display** controls your preview, mirroring and the cameras you see in Town Square and at reveal.
- In **Voice → Deafen**, choose **Deafen all** or **Deafen players only**. The latter keeps Storytellers audible while silencing players and spectators. Both options mute your mic. **Undeafen** restores your previous mic setting when you can speak. Adjust individual volumes in **Settings → Room members** or **Voice settings → Listening**.
- In **Settings → Voice settings → Shortcuts and sounds**, select a shortcut and press the desired key. Press **Esc** to cancel. **Reset shortcuts to defaults** restores **V** for push-to-talk and **Space** for voting. Save your changes. Releasing the key or leaving the tab mutes push-to-talk. Turning it off restores your previous mute state. Sounds for whispers, announcements and game updates start enabled. The discussion expiry tone is optional.

### Town Square and side rooms

- In the lobby, spectators and seated players can talk together in Town Square and enter any side room directly. Once play starts, only spectators can hear each other’s microphones in **Spectator voice**. During the day, **Listen to Town Square** adds a one-way feed of public microphones. Players see the listener count. The feed pauses at night and ends with the game.
- In the lobby and during daytime discussion, choose **Dark Alley**, **Library**, **Graveyard** or **Pie Shop** under **Rooms**. Each room lists its occupants or shows **Empty**. Long lists scroll unless your system requests reduced motion. Hover to pause or focus the list and use the arrow keys. Toggle **Display settings → Room name scrolling** to change this behaviour.
- During play, the first player in a side room handles join requests. When they leave, the next player in join order takes over. An empty room clears pending requests and anyone eligible can select **Join**. Storytellers can enter directly. Occupants share voice, video and new chat messages. A disconnected occupant has a short window to reconnect before returning to Town Square.
- Select **Town Square** to leave. In **Storyteller controls**, **Recall to Town Square** returns everyone and keeps side rooms available. **Recall and open nominations** closes them for nominations and voting.
- Storytellers choose **Nomination audio** in **Settings → Voice settings**. **Open discussion** allows regular conversation. **Baker** lowers everyone else’s volume to highlight the nominee. **Zookeeper** lets only the nominator, nominee and Storytellers speak. Switching into or out of Zookeeper reconnects voice briefly.

### Private night calls

At night, seated players are isolated automatically. In the Grimoire’s **Night order**, the Storyteller selects a player and chooses **Talk privately** or sends a night prompt. During a visit, **Invite players** lets other seated players choose **Join chat** or **Decline** in **Voice**. Anyone who accepts shares voice, video and messages sent from the time they join.

The Storyteller can select **Remove** beside a guest to return them to their cottage while the call continues. Guests can also choose **Leave chat**. **End private chat** returns everyone to their cottages. **Begin day** brings everyone back to Town Square.

Your first private call uses your last manual daytime mic setting. Your mic stays off in your cottage between calls. A manual change during a call applies for the rest of that night. Dawn restores your daytime setting. Push-to-talk requires a fresh key press in each call.
