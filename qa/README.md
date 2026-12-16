# Testing Clocktower Rooms

Run these commands from the project root with Node.js 24 or newer. Use a fresh terminal without any server credentials or Compose settings exported.

```sh
npm ci --ignore-scripts
npm test
```

The Node tests cover the game engine, script import, HTTP sessions, room storage and media signalling. The [GitHub workflow](../.github/workflows/test.yml) also runs headless browser checks.

## Browser checks

Use Chromium or Firefox for the corresponding suites. The Chromium helper defaults to Microsoft Edge on Windows and Google Chrome on Linux. Set `CHROMIUM_PATH` or `FIREFOX_PATH` to select a different executable.

For gameplay and media, use the disposable Compose project below. It reads test-only values from `qa/.env.example` and uses its own volume, web port 8797 and media ports 7891 and 7892. Use an unused project name if that project already exists. Keep these tests on loopback and separate from active games.

```sh
docker compose --env-file qa/.env.example -p clocktower-browser-test -f compose.yaml -f compose.livekit.yaml -f qa/compose.yaml up -d --build --wait
npm run test:browser
```

For the additional suites that use the Compose server, set `TEST_SITE` to `http://127.0.0.1:8797`. Use `export TEST_SITE=http://127.0.0.1:8797` in a POSIX shell or `$env:TEST_SITE = 'http://127.0.0.1:8797'` in PowerShell.

| Command | Coverage |
| --- | --- |
| `npm run test:browser:beginners` | Eight players and a Storyteller through each base edition |
| `node qa/media-settings.mjs` | Chromium media controls and spectator audio |
| `node qa/firefox-media.mjs` | Firefox media and spectator audio |
| `node qa/parallel-night-calls.mjs` | Simultaneous private calls |

The remaining suites start temporary local servers. Run `npm run test:browser:firefox` for an eight-seat game, `npm run test:browser:roles` for private distribution, NPCs and custom scripts, and `npm run test:browser:layout` for 5–15 seats across six desktop sizes.

Set `BROWSER_ARTIFACTS` to save screenshots. The default folder for gameplay failure captures is `qa-artifacts/`.

## Clean up the test project

The following command deletes the disposable test volume. Check the project name first.

```sh
docker compose --env-file qa/.env.example -p clocktower-browser-test -f compose.yaml -f compose.livekit.yaml -f qa/compose.yaml down --volumes
```
