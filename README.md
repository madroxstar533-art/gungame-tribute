# Gungame Tribute

A browser-based 2D multiplayer shooter with a Node.js account and WebSocket server, plus an Electron Windows desktop wrapper.

## Windows desktop app

The Windows app opens the official hosted game in a secure desktop window. Players can use their existing game accounts and connect to the same worldwide multiplayer service as browser players.

- Build locally on Windows: `npm install`, then `npm run dist:win`.
- Installer output: `release/Gungame-Tribute-Setup-<version>.exe`.
- The GitHub Actions workflow builds the installer on pushes to `main` and manual workflow runs. Download it from the run's **Artifacts** section.
- Default online game: `https://gungame-tribute.ethiodeploy.app`.
- Override the website at build/run time with `GUNGAME_WEB_URL` if you later move the hosted game.

### Windows save location

Electron stores the desktop app's persistent browser profile under:

`%APPDATA%\Gungame Tribute`

This includes browser local storage used by the game for local preferences, saved custom maps and the sign-in session. Do not delete this folder if you want to keep those local saves. Uninstalling the app should not be treated as a backup; players should keep a copy of this folder if they need to preserve local data.

Account profiles, friends, clans, ranked ratings and other server-managed data remain on the online account server and can be accessed from other devices after signing in. The Windows local folder is not automatically synchronized to other computers.

The desktop app currently uses the existing username/password account flow. Google sign-in inside the desktop app needs a separate native OAuth callback configuration and should be tested before promising it to players. The desktop app requires an internet connection to play online. It is a desktop wrapper for the hosted game, not a fully offline copy of the game.

## Run the server locally

Requirements: Node.js 18 or newer.

```sh
npm install
npm run check
npm test
npm start
```

Open `http://localhost:3000`.

## Production deployment

- Build/install command: `npm install`
- Start command: `npm start`
- Bind address: `HOST=0.0.0.0`
- Port: the hosting platform should provide `PORT`
- Health check: `/healthz`
- Set `ALLOWED_ORIGINS` to the exact HTTPS origin(s) that host the game, comma-separated.
- Attach persistent storage and set `GUNGAME_DATA_FILE` to a file path on that disk. Without persistent storage, accounts, clans, and ranked ratings can be lost when the host replaces its container.
- Configure `GOOGLE_CLIENT_ID` to the OAuth web client authorized for the deployed website.

Use HTTPS/WSS in production. Do not commit account data, secrets, or environment files.

## Quality checks

GitHub Actions runs JavaScript syntax checks and Node smoke tests on pushes and pull requests. On pushes to `main` and manual runs, it also builds a Windows installer and uploads it as a workflow artifact.

Run checks locally with `npm run check` and `npm test`.

## Release limitations

The Windows installer is currently unsigned. Windows SmartScreen may show an unknown-publisher warning until a code-signing certificate is configured. A public commercial release also needs signed installers, crash/update strategy, load and security testing, and clear support/privacy information.

The current desktop wrapper depends on the hosted online game. If the website/server is down or the player has no internet, online gameplay is unavailable.

Before publishing anywhere, verify that you own or have permission to distribute every game name, logo, sound, font, texture, and other asset. This project describes itself as a fan-made tribute; that does not by itself grant permission to use another game's trademarks or content.
