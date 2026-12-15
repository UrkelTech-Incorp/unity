import React, { useEffect, useRef, useState } from 'react';

const ICE = [{ urls: 'stun:stun.l.google.com:19302' }];

// Same-origin ('' -> /api/...) works for `npm run dev` (Vite proxy) and the Express/Electron
// build. Tauri/Capacitor bundles have no /api on their own origin: set VITE_API_BASE
// (e.g. https://unity.example.com) at build time for those.
const API_BASE = (import.meta.env.VITE_API_BASE || '').replace(/\/+$/, '');
const api = (path) => `${API_BASE}${path}`;

function makeId() {
  return Math.random().toString(36).slice(2, 10);
}

async function openCamera() {
  const stream = await navigator.mediaDevices.getUserMedia({
    audio: true,
    video: { facingMode: 'user', width: { ideal: 1280 }, height: { ideal: 720 } },
  });
  const video = stream.getVideoTracks()[0];
  if (!video || video.readyState !== 'live') {
    stream.getTracks().forEach((track) => track.stop());
    throw new Error('camera');
  }
  return stream;
}

function Tile({ stream, label, muted }) {
  const ref = useRef(null);
  useEffect(() => {
    if (ref.current) ref.current.srcObject = stream || null;
  }, [stream]);
  return (
    <article className="tile">
      {stream ? <video ref={ref} autoPlay playsInline muted={muted} /> : <div className="placeholder">{label.slice(0, 1)}</div>}
      <p className="name">{label}</p>
    </article>
  );
}

export default function App() {
  const [name, setName] = useState('');
  const [room, setRoom] = useState('');
  const [hostCode, setHostCode] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [session, setSession] = useState(null);
  const [remotes, setRemotes] = useState({});
  const [audioMuted, setAudioMuted] = useState(false);
  const [notice, setNotice] = useState('');
  const peersRef = useRef({});
  const streamRef = useRef(null);
  const sessionRef = useRef(null);
  const orderRef = useRef([]); // admitted ('in') ids in join order, including me
  const mediaLimitRef = useRef(15); // server's mediaPeerLimit: mesh video cannot reach 500 people
  const pendingIceRef = useRef({}); // ICE that arrived before its offer/answer

  useEffect(() => {
    sessionRef.current = session;
  }, [session]);

  useEffect(() => {
    return () => {
      streamRef.current?.getTracks().forEach((track) => track.stop());
      Object.values(peersRef.current).forEach((pc) => pc.close());
    };
  }, []);

  // Tell the server when the tab/window goes away so the host seat and the
  // participant count are released (there was no leave call before).
  useEffect(() => {
    if (!session) return;
    const bye = () => notifyLeave(session.room, session.id);
    window.addEventListener('pagehide', bye);
    return () => window.removeEventListener('pagehide', bye);
  }, [session]);

  const notifyLeave = (roomCode, id) => {
    void fetch(api(`/api/leave/${encodeURIComponent(roomCode)}`), {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ id }),
      keepalive: true,
    }).catch(() => {});
  };

  const send = (to, type, payload) => {
    const current = sessionRef.current;
    if (!current) return;
    void fetch(api(`/api/signal/${current.room}`), {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ to, from: current.id, type, payload }),
    }).catch(() => {});
  };

  const closePeer = (remoteId) => {
    peersRef.current[remoteId]?.close();
    delete peersRef.current[remoteId];
    delete pendingIceRef.current[remoteId];
    setRemotes((prev) => {
      if (!(remoteId in prev)) return prev;
      const next = { ...prev };
      delete next[remoteId];
      return next;
    });
  };

  const syncPeers = () => {
    const me = sessionRef.current;
    if (!me || me.status !== 'in') return;
    const limit = mediaLimitRef.current;
    const group = orderRef.current.slice(0, limit + 1);
    const inGroup = group.includes(me.id);
    Object.keys(peersRef.current).forEach((id) => {
      if (!inGroup || !group.includes(id)) closePeer(id);
    });
    if (inGroup) group.forEach((id) => ensurePeer(id));
    const audienceNotice = `This room has more than ${limit + 1} people. Video is limited to the first ${limit + 1} to join, so you are in the audience.`;
    setNotice((prev) => (inGroup ? (prev === audienceNotice ? '' : prev) : audienceNotice));
  };

  const ensurePeer = (remoteId) => {
    // A waiting-room participant must not connect media until the server admits them.
    if (sessionRef.current?.status !== 'in') return;
    // Full mesh: only the first (limit + 1) admitted people connect to each other. Both ends
    // compute the same group from the same order, so nobody dials a peer that will ignore them.
    const group = orderRef.current.slice(0, mediaLimitRef.current + 1);
    if (!group.includes(sessionRef.current.id) || !group.includes(remoteId)) return;
    if (!streamRef.current || remoteId === sessionRef.current?.id || peersRef.current[remoteId]) return;
    const pc = new RTCPeerConnection({ iceServers: ICE });
    peersRef.current[remoteId] = pc;
    streamRef.current.getTracks().forEach((track) => pc.addTrack(track, streamRef.current));
    pc.onicecandidate = (event) => {
      if (event.candidate) send(remoteId, 'ice', event.candidate);
    };
    pc.ontrack = (event) => {
      setRemotes((prev) => ({ ...prev, [remoteId]: event.streams[0] }));
    };
    const initiator = sessionRef.current.id > remoteId;
    if (initiator) {
      pc.onnegotiationneeded = async () => {
        const offer = await pc.createOffer();
        await pc.setLocalDescription(offer);
        send(remoteId, 'offer', pc.localDescription);
      };
    }
  };

  const onSignal = async (message) => {
    const me = sessionRef.current;
    if (!me) return;
    if (message.type === 'participant-update') {
      const p = message.payload || {};
      if (p.id === me.id) {
        // Server changed OUR status (admitted from the waiting room, denied, ...).
        if (p.status === 'left') {
          leave('The host did not let you into the room.');
          return;
        }
        if (p.status && p.status !== me.status) {
          sessionRef.current = { ...me, status: p.status };
          setSession(sessionRef.current);
          if (p.status === 'in') {
            // Admitted later than everyone already here: we go to the back of the line.
            orderRef.current = orderRef.current.filter((id) => id !== me.id).concat(me.id);
            syncPeers();
          }
        }
        return;
      }
      if (p.status === 'in') {
        if (!orderRef.current.includes(p.id)) orderRef.current.push(p.id);
      } else {
        orderRef.current = orderRef.current.filter((id) => id !== p.id);
        closePeer(p.id);
      }
      syncPeers();
      return;
    }
    if (message.type === 'full-state') {
      const participants = message.payload?.participants || {};
      // `order` is join order; object key order is not reliable for numeric-looking ids.
      const ids = (message.payload?.order || Object.keys(participants)).filter((id) => participants[id]?.status === 'in');
      orderRef.current = me.status === 'in' ? [...ids, me.id] : ids;
      syncPeers();
      return;
    }
    if (message.type === 'offer' && !peersRef.current[message.from]) {
      ensurePeer(message.from);
    }
    const pc = peersRef.current[message.from];
    if (!pc) return;
    if (message.type === 'offer' || message.type === 'answer') {
      await pc.setRemoteDescription(message.payload);
      const queued = pendingIceRef.current[message.from] || [];
      pendingIceRef.current[message.from] = [];
      for (const candidate of queued) {
        try {
          await pc.addIceCandidate(candidate);
        } catch {
          /* stale candidate */
        }
      }
      if (message.type === 'offer') {
        const answer = await pc.createAnswer();
        await pc.setLocalDescription(answer);
        send(message.from, 'answer', pc.localDescription);
      }
    } else if (message.type === 'ice' && message.payload) {
      if (!pc.remoteDescription) {
        (pendingIceRef.current[message.from] ||= []).push(message.payload);
        return;
      }
      try {
        await pc.addIceCandidate(message.payload);
      } catch {
        /* candidate for a closed/restarted pair */
      }
    }
  };

  useEffect(() => {
    if (!session) return;
    let stop = false;
    const poll = async () => {
      while (!stop) {
        try {
          const res = await fetch(api(`/api/signal/${session.room}/${session.id}`));
          // A non-2xx JSON body ({ error }) has no `messages`; without this check the
          // loop re-polls instantly and hammers the server.
          if (!res.ok) throw new Error(`poll failed: ${res.status}`);
          const data = await res.json();
          if (stop) break;
          for (const message of data.messages || []) {
            await onSignal(message);
          }
        } catch {
          await new Promise((resolve) => setTimeout(resolve, 1000));
        }
      }
    };
    void poll();
    return () => {
      stop = true;
    };
    // Depend on identity only: a status change (waiting -> in) replaces `session`
    // and must not restart the poll, or the old in-flight request swallows messages.
  }, [session?.room, session?.id]);

  const join = async (event) => {
    event.preventDefault();
    const cleanName = name.trim();
    const cleanRoom = room.trim().toLowerCase().replace(/[^a-z0-9_-]+/g, '-').replace(/^-+|-+$/g, '');
    if (!cleanName || !cleanRoom) {
      setError('Enter your name and a room code.');
      return;
    }
    setBusy(true);
    setError('');
    let stream;
    try {
      stream = await openCamera();
    } catch {
      setError('Allow the camera to continue. Unity does not join without video.');
      setBusy(false);
      return;
    }
    const id = makeId();
    try {
      const res = await fetch(api(`/api/join/${cleanRoom}`), {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ name: cleanName, id, hostCode: hostCode.trim() }),
      });
      const data = await res.json();
      if (!res.ok) {
        stream.getTracks().forEach((track) => track.stop());
        setError(data.error || 'Could not join.');
        setBusy(false);
        return;
      }
      streamRef.current = stream;
      orderRef.current = [];
      mediaLimitRef.current = Number.isInteger(data.mediaPeerLimit) ? data.mediaPeerLimit : 15;
      pendingIceRef.current = {};
      const status = data.status || 'in';
      setNotice(
        status === 'waiting'
          ? 'Waiting for the host to let you in.'
          : data.notice || ''
      );
      setSession({ room: cleanRoom, name: cleanName, id, role: data.role, status, stream });
    } catch {
      stream.getTracks().forEach((track) => track.stop());
      setError('Could not reach the room.');
      setBusy(false);
    }
  };

  const leave = (reason) => {
    const current = sessionRef.current;
    if (current) notifyLeave(current.room, current.id);
    sessionRef.current = null;
    orderRef.current = [];
    pendingIceRef.current = {};
    if (typeof reason === 'string') setError(reason);
    streamRef.current?.getTracks().forEach((track) => track.stop());
    streamRef.current = null;
    Object.values(peersRef.current).forEach((pc) => pc.close());
    peersRef.current = {};
    setRemotes({});
    setSession(null);
    setBusy(false);
    setAudioMuted(false);
  };

  const toggleAudio = () => {
    const track = streamRef.current?.getAudioTracks()[0];
    if (!track) return;
    track.enabled = !track.enabled;
    setAudioMuted(!track.enabled);
  };

  if (!session) {
    return (
      <main className="container lobby">
        <section>
          <p className="brand">Unity</p>
          <h1>Rooms that start when you do.</h1>
          <p className="lede">A camera is required. The first matching host code holds the room.</p>
        </section>
        <form className="panel" onSubmit={join}>
          <h2>Join a room</h2>
          <label htmlFor="unity-name">Your name</label>
          <input id="unity-name" value={name} onChange={(e) => setName(e.target.value)} />
          <label htmlFor="unity-room">Room code</label>
          <input id="unity-room" value={room} onChange={(e) => setRoom(e.target.value)} placeholder="design-sync" />
          <label htmlFor="unity-host">Host code</label>
          <input id="unity-host" type="password" value={hostCode} onChange={(e) => setHostCode(e.target.value)} />
          {error ? <p className="error">{error}</p> : null}
          <button type="submit" disabled={busy}>{busy ? 'Turning camera on…' : 'Enter room'}</button>
        </form>
      </main>
    );
  }

  return (
    <main className="container">
      <header className="topbar">
        <div>
          <strong>Unity</strong>
          <p>{session.room} · {session.role === 'host' ? 'Host' : 'Guest'}</p>
        </div>
      </header>
      {notice ? <p className="notice">{notice}</p> : null}
      <section className="grid">
        <Tile stream={session.stream} label={`${session.name} (you)`} muted />
        {Object.entries(remotes).map(([id, stream]) => (
          <Tile key={id} stream={stream} label={id} />
        ))}
      </section>
      <div className="controls">
        <button type="button" className="secondary" onClick={toggleAudio}>{audioMuted ? 'Unmute' : 'Mute'}</button>
        <button type="button" className="danger" onClick={() => leave()}>Leave</button>
      </div>
    </main>
  );
}
