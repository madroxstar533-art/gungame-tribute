# Gungame Online (game + server in one)

Deploy this folder to any Node host (Render, Railway, Fly.io).

- Build command: `npm install`
- Start command: `npm start`
- Environment variable: `HOST=0.0.0.0` (the host sets `PORT` itself)
- Health check path: `/healthz`

Open the host's URL and the game connects to its own server for accounts,
friends, clans, chat and multiplayer. No other settings needed.

Accounts are stored in `data/accounts.json`. Attach a persistent disk and set
`GUNGAME_DATA_FILE=/your/disk/path/accounts.json`, or accounts reset on redeploy.
