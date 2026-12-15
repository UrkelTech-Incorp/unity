# OpenCode / local run

Unity is a React + Vite client with an Express signaling server.

## Quick start

```bash
npm install
npm run dev
```

- Client: http://localhost:5173
- Signaling: http://localhost:3001

## Electron desktop

```bash
npm run electron:dev
```

## Windows installer

```bash
npm run dist:win
```

Output lands in `release/`.

## Notes for agents

- First joiner with a **host code** becomes host; the code is locked for the room.
- Pure mesh WebRTC — practical for small rooms. Large rooms need an SFU later.
- Max 500 participants in a room and max 9 pins (enforced server-side). Media is a browser mesh, so only the first 16 admitted people (webapp: the host plus the first 15 to join) exchange video; everyone else is roster-only. Real 500-way video needs an SFU (LiveKit, mediasoup, Janus, ...).
