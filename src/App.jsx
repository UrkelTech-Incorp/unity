import React, { useEffect, useRef, useState } from 'react';

const ICE = [{ urls: 'stun:stun.l.google.com:19302' }];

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

  useEffect(() => {
    sessionRef.current = session;
  }, [session]);

  useEffect(() => {
    return () => {
      streamRef.current?.getTracks().forEach((track) => track.stop());
      Object.values(peersRef.current).forEach((pc) => pc.close());
    };
  }, []);

  const send = (to, type, payload) => {
    const current = sessionRef.current;
    if (!current) return;
    void fetch(`/api/signal/${current.room}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ to, from: current.id, type, payload }),
    });
  };

  const ensurePeer = (remoteId) => {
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
    if (message.type === 'participant-update' && message.payload?.status === 'in') {
      ensurePeer(message.payload.id);
      return;
    }
    if (message.type === 'full-state') {
      Object.keys(message.payload?.participants || {}).forEach((id) => ensurePeer(id));
      return;
    }
    const pc = peersRef.current[message.from];
    if (!pc) return;
    if (message.type === 'offer' || message.type === 'answer') {
      await pc.setRemoteDescription(message.payload);
      if (message.type === 'offer') {
        const answer = await pc.createAnswer();
        await pc.setLocalDescription(answer);
        send(message.from, 'answer', pc.localDescription);
      }
    } else if (message.type === 'ice' && message.payload) {
      try {
        await pc.addIceCandidate(message.payload);
      } catch {
        /* candidate raced the description */
      }
    }
  };

  useEffect(() => {
    if (!session) return;
    let stop = false;
    const poll = async () => {
      while (!stop) {
        try {
          const res = await fetch(`/api/signal/${session.room}/${session.id}`);
          const data = await res.json();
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
  }, [session]);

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
      const res = await fetch(`/api/join/${cleanRoom}`, {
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
      setNotice(data.notice || '');
      setSession({ room: cleanRoom, name: cleanName, id, role: data.role, stream });
    } catch {
      stream.getTracks().forEach((track) => track.stop());
      setError('Could not reach the room.');
      setBusy(false);
    }
  };

  const leave = () => {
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
        <button type="button" className="danger" onClick={leave}>Leave</button>
      </div>
    </main>
  );
}
