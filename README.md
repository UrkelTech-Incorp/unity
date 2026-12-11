# Unity

Instant video rooms. A camera is required to enter, and it stays on for the meeting. The first person with the host code becomes host. Guests join with the room code only.

## Current build

The latest app is in [`webapp/`](webapp/).

- Camera and microphone are required before join. There is no camera-off control.
- Host code locks the host seat for the room. A wrong code joins as a guest.
- WebRTC mesh for video, screen share, chat, reactions, raise hand, and notes.
- Studio audio turns echo cancellation off. Pin up to nine people.
- Decisions can be extracted from notes and chat, then exported.

## Desktop shell

The repo still includes the earlier Electron, Capacitor, and Tauri packaging files.

```bash
npm install
```

`npm install` builds the client and opens Unity. Installers do the same: the Windows setup runs Unity when you finish, and the Mac package opens it at the end of installation.

```bash
npm run dev
npm run dist:win
```
