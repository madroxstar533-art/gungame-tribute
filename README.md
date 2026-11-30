# Gungame Tribute

A browser-based 2D multiplayer shooter with a Node.js account and WebSocket server.

## Run locally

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

GitHub Actions runs the JavaScript syntax checker and Node smoke tests on pushes and pull requests to `main`.

The smoke tests cover server startup, health checks, allowed/disallowed browser origins, sign-up, authenticated account requests, sign-in/sign-out, WebSocket account authentication, two-player ranked matchmaking, ranked forfeits, and account/session persistence across a server restart.

Run the same checks locally with `npm run check` and `npm test`.

## Release status

The current project is a browser game and Node.js multiplayer service. It is suitable for continued web deployment after live testing, but this repository does **not** yet contain a packaged Windows, macOS, or Linux desktop build. A Steam release therefore still needs a desktop packaging/build pipeline, Steamworks app/depot setup, store materials, and platform testing.

Before publishing anywhere, verify that you own or have permission to distribute every game name, logo, sound, font, texture, and other asset. This project describes itself as a fan-made tribute; that does not by itself grant permission to use another game's trademarks or content.

Automated checks do not replace browser/device playtesting, two-player network testing, load testing, or a security review of the live hosting configuration.
