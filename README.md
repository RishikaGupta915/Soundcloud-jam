# Jam for SoundCloud 🎵

Listen to SoundCloud together, in sync, from anywhere — like Spotify Jam, but in the browser.

## Features

- **Rooms with invite links** — create a jam, share the link, friends join from any device
- **Real-time sync** — play/pause/seek/skip mirrored to everyone via WebSockets (clock-offset + drift correction)
- **Linked mode** — permanent always-on rooms with co-host control (anyone can play/pause for everyone)
- **In-page search** — type a song name, tap a result, it plays for the room (no link pasting)
- **Browser extension** — auto-broadcasts whatever you play on soundcloud.com; friends follow along. Bidirectional: friends' pause/play controls your tab too
- **Late-joiner sync, host handoff, autoplay rescue** for mobile browsers

## Stack

Node.js + Express + Socket.IO. No database — rooms live in memory; linked rooms persist to a JSON file. Audio is never proxied: every client plays through SoundCloud's official embedded widget.

## Run locally

```bash
npm install
npm start            # http://localhost:3000
```

Test from other devices with a tunnel:

```bash
cloudflared tunnel --url http://localhost:3000
```

## Tests

```bash
node test-e2e.js     # full jam flow: join, sync, security, handoff
node test-linked.js  # linked mode: co-host control, persistence, command relay
node test-search.js "song name"
```

## Deploy (Fly.io)

```bash
fly launch --no-deploy        # uses fly.toml; pick/confirm app name
fly volumes create jam_data --size 1 --region bom
fly deploy
```

The volume keeps `links.json` (permanent room keys) alive across deploys.

## Extension setup

1. `chrome://extensions` → Developer mode → Load unpacked → select `extension/`
2. Create a jam in the web app → copy the host key from the room page
3. Extension popup → enter server URL, jam code, host key → Start broadcasting
4. Play anything on soundcloud.com — the room follows

## Security notes

- `links.json` contains room host keys — **never commit it** (already in `.gitignore`)
- Host keys gate all broadcast/control endpoints; guests can't hijack playback
