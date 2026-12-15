import { useEffect, useMemo, useRef, useState } from "react";
import {
  Copy,
  Download,
  Hand,
  Mic,
  MicOff,
  MonitorUp,
  PhoneOff,
  Pin,
  Sparkles,
  StickyNote,
  MessageSquare,
} from "lucide-react";
import { MediaRoom, captureMedia, type PeerView, type Role, type RoomEvent } from "@/lib/meeting/media-room";
import { MAX_MEDIA_PEERS, MAX_ROOM_PEERS } from "@/lib/multiplayer/p2p";

type Session = {
  room: string;
  name: string;
  peer: string;
  role: Role;
  notice: string;
  stream: MediaStream;
};

const REACTIONS = ["👏", "🔥", "😂", "✅", "❤️"];

function sanitizeRoom(value: string) {
  return value
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 48);
}

function makeId() {
  const bytes = new Uint8Array(8);
  crypto.getRandomValues(bytes);
  return [...bytes].map((b) => b.toString(16).padStart(2, "0")).join("");
}

function VideoTile({
  stream,
  label,
  muted,
  hand,
  role,
  pinned,
  state,
  onPin,
}: {
  stream: MediaStream | null;
  label: string;
  muted?: boolean;
  hand?: boolean;
  role?: Role;
  pinned?: boolean;
  state?: string;
  onPin?: () => void;
}) {
  const ref = useRef<HTMLVideoElement>(null);
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    el.srcObject = stream;
  }, [stream]);

  return (
    <article className="relative min-h-40 overflow-hidden rounded-2xl border border-border bg-surface">
      {stream ? (
        <video ref={ref} autoPlay playsInline muted={muted} className="h-full w-full object-cover" />
      ) : (
        <div className="flex h-full min-h-40 items-center justify-center text-muted">
          <span className="grid size-14 place-items-center rounded-full bg-surface-2 text-lg font-semibold text-fg">
            {label.slice(0, 1).toUpperCase()}
          </span>
        </div>
      )}
      <div className="absolute inset-x-0 bottom-0 flex items-center justify-between gap-2 bg-bg/80 px-3 py-2 text-sm">
        <span className="truncate font-medium">
          {label}
          {role === "host" ? <span className="ml-2 text-primary">Host</span> : null}
          {hand ? <span className="ml-2">Hand up</span> : null}
        </span>
        <span className="flex items-center gap-2 text-muted">
          {state && state !== "connected" ? <span className="text-xs">{state}</span> : null}
          {onPin ? (
            <button
              type="button"
              aria-label={pinned ? "Unpin" : "Pin"}
              onClick={onPin}
              className={`grid size-9 place-items-center rounded-full border border-border ${pinned ? "bg-primary text-primary-ink" : "bg-surface text-fg"}`}
            >
              <Pin className="size-4" />
            </button>
          ) : null}
        </span>
      </div>
    </article>
  );
}

function Lobby({ onJoin, denied }: { onJoin: (session: Session) => void; denied?: string }) {
  const [name, setName] = useState("");
  const [room, setRoom] = useState("");
  const [hostCode, setHostCode] = useState("");
  const [error, setError] = useState(denied ?? "");
  const [busy, setBusy] = useState(false);

  const submit = async () => {
    const cleanRoom = sanitizeRoom(room);
    const cleanName = name.trim().slice(0, 48);
    if (!cleanName || !cleanRoom) {
      setError("Enter your name and a room code.");
      return;
    }
    setBusy(true);
    setError("");
    let stream: MediaStream;
    try {
      stream = await captureMedia(false);
      const video = stream.getVideoTracks()[0];
      if (!video || video.readyState !== "live") {
        stream.getTracks().forEach((track) => track.stop());
        setError("A camera is required. Turn it on, then enter the room.");
        setBusy(false);
        return;
      }
    } catch {
      setError("Allow the camera to continue. Unity does not join without video.");
      setBusy(false);
      return;
    }
    const peer = makeId();
    let role: Role = "guest";
    let notice = "";
    if (hostCode.trim()) {
      try {
        const res = await fetch("/api/rtc", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ op: "claim", room: cleanRoom, peer, code: hostCode.trim() }),
        });
        const data = (await res.json()) as { role?: Role; error?: string };
        if (!res.ok) {
          stream.getTracks().forEach((track) => track.stop());
          setError(data.error || "Could not check the host code.");
          setBusy(false);
          return;
        }
        role = data.role === "host" ? "host" : "guest";
        if (role !== "host") notice = "That host code does not match this room, so you joined as a guest.";
      } catch {
        stream.getTracks().forEach((track) => track.stop());
        setError("Could not reach the room. Try again.");
        setBusy(false);
        return;
      }
    }
    onJoin({ room: cleanRoom, name: cleanName, peer, role, notice, stream });
  };

  return (
    <main className="mx-auto grid min-h-dvh max-w-5xl items-center gap-10 px-5 py-10 md:grid-cols-2">
      <section>
        <p className="text-sm font-medium tracking-wide text-primary">Unity</p>
        <h1 className="mt-3 text-5xl font-extrabold leading-none text-fg md:text-6xl">Rooms that start when you do.</h1>
        <p className="mt-4 max-w-md text-lg text-muted">
          Share a code. The first person with the host code holds the room. A camera is required to enter.
        </p>
        <ul className="mt-6 space-y-2 text-sm text-muted">
          <li>Your camera stays on for the whole meeting. The microphone can be muted.</li>
          <li>Pin up to nine people. Chat, hands, and reactions stay in the room.</li>
          <li>Notes stay on this device. Export decisions when you are done.</li>
        </ul>
      </section>
      <form
        className="rounded-3xl border border-border bg-surface p-6 shadow-none"
        onSubmit={(e) => {
          e.preventDefault();
          void submit();
        }}
      >
        <h2 className="text-2xl font-bold">Join a room</h2>
        <label className="mt-5 block text-sm text-muted" htmlFor="unity-name">
          Your name
        </label>
        <input
          id="unity-name"
          value={name}
          onChange={(e) => setName(e.target.value)}
          autoComplete="nickname"
          className="mt-1 w-full rounded-xl border border-border bg-bg px-3 py-3 text-fg outline-none focus:border-primary"
        />
        <label className="mt-4 block text-sm text-muted" htmlFor="unity-room">
          Room code
        </label>
        <input
          id="unity-room"
          value={room}
          onChange={(e) => setRoom(e.target.value)}
          placeholder="design-sync"
          className="mt-1 w-full rounded-xl border border-border bg-bg px-3 py-3 text-fg outline-none focus:border-primary"
        />
        <label className="mt-4 block text-sm text-muted" htmlFor="unity-host">
          Host code (only to become host)
        </label>
        <input
          id="unity-host"
          type="password"
          value={hostCode}
          onChange={(e) => setHostCode(e.target.value)}
          className="mt-1 w-full rounded-xl border border-border bg-bg px-3 py-3 text-fg outline-none focus:border-primary"
        />
        {error ? <p className="mt-3 text-sm text-danger">{error}</p> : null}
        <button
          type="submit"
          disabled={busy}
          className="mt-5 h-12 w-full rounded-full bg-primary text-base font-semibold text-primary-ink disabled:opacity-60"
        >
          {busy ? "Turning camera on…" : "Enter room"}
        </button>
      </form>
    </main>
  );
}

function Meeting({ session, onLeave }: { session: Session; onLeave: (reason?: string) => void }) {
  const [peers, setPeers] = useState<PeerView[]>([]);
  const [info, setInfo] = useState<{ total: number; audience: boolean; others: { id: string; name: string }[] }>({
    total: 1,
    audience: false,
    others: [],
  });
  const [local, setLocal] = useState<MediaStream | null>(session.stream);
  const [camError, setCamError] = useState("");
  const [audioMuted, setAudioMuted] = useState(false);
  const [studio, setStudio] = useState(false);
  const [sharing, setSharing] = useState(false);
  const [hand, setHand] = useState(false);
  const [pins, setPins] = useState<string[]>([]);
  const [chat, setChat] = useState<{ id: string; name: string; text: string }[]>([]);
  const [draft, setDraft] = useState("");
  const [panel, setPanel] = useState<"chat" | "notes" | null>(null);
  const [notes, setNotes] = useState("");
  const [decisions, setDecisions] = useState<string[]>([]);
  const [floats, setFloats] = useState<{ id: string; emoji: string }[]>([]);
  const [notice, setNotice] = useState(session.notice);
  const [copied, setCopied] = useState(false);
  const roomRef = useRef<MediaRoom | null>(null);
  const localRef = useRef<MediaStream | null>(null);
  const cameraRef = useRef<MediaStream | null>(null);
  const recentRef = useRef<number[]>([]);
  const leaveRef = useRef(onLeave);
  const sharingRef = useRef(false);
  leaveRef.current = onLeave;

  const stopMedia = () => {
    localRef.current?.getTracks().forEach((track) => track.stop());
    cameraRef.current?.getTracks().forEach((track) => track.stop());
  };

  const finish = (reason?: string) => {
    stopMedia();
    leaveRef.current(reason);
  };

  useEffect(() => {
    const video = session.stream.getVideoTracks()[0];
    if (!video || video.readyState !== "live") {
      session.stream.getTracks().forEach((track) => track.stop());
      leaveRef.current("A camera is required. Turn it on, then enter the room.");
      return;
    }
    let dead = false;
    const room = new MediaRoom({
      room: session.room,
      selfId: session.peer,
      name: session.name,
      role: session.role,
      onEvent: (event: RoomEvent) => {
        if (dead) return;
        if (event.type === "peers") {
          setPeers(event.peers);
          setInfo({ total: event.total, audience: event.audience, others: event.others });
        }
        if (event.type === "full") finish(`This room is full (${event.max || MAX_ROOM_PEERS} people).`);
        if (event.type === "chat") {
          setChat((prev) => [...prev, { id: `${event.ts}-${prev.length}`, name: event.name, text: event.text }].slice(-80));
        }
        if (event.type === "react") {
          const id = `${event.from}-${Date.now()}`;
          setFloats((prev) => [...prev, { id, emoji: event.emoji }].slice(-12));
          window.setTimeout(() => setFloats((prev) => prev.filter((f) => f.id !== id)), 1700);
        }
        if (event.type === "mute") {
          const track = localRef.current?.getAudioTracks()[0];
          if (track) track.enabled = false;
          setAudioMuted(true);
          setNotice("The host muted you.");
        }
        if (event.type === "removed") {
          setNotice("The host removed you from the room.");
          finish();
        }
      },
    });
    roomRef.current = room;
    cameraRef.current = session.stream;
    localRef.current = session.stream;
    setLocal(session.stream);
    room.setLocalStream(session.stream);
    void room.join();
    const onEnded = () => {
      if (dead || sharingRef.current) return;
      finish("The camera stopped. Unity only stays in a room while video is on.");
    };
    video.addEventListener("ended", onEnded);
    return () => {
      dead = true;
      video.removeEventListener("ended", onEnded);
      room.close();
    };
  }, [session.name, session.peer, session.role, session.room, session.stream]);

  const tiles = useMemo(() => {
    const selfId = "self";
    const all = [
      { id: selfId, name: `${session.name} (you)`, role: session.role, hand, stream: local, state: "connected" },
      ...peers,
    ];
    const pinned = all.filter((t) => pins.includes(t.id));
    const rest = all.filter((t) => !pins.includes(t.id));
    return { pinned, rest, all };
  }, [hand, local, peers, pins, session.name, session.role]);

  const togglePin = (id: string) => {
    setPins((prev) => {
      if (prev.includes(id)) return prev.filter((p) => p !== id);
      if (prev.length >= 9) return prev;
      return [...prev, id];
    });
  };

  const toggleAudio = () => {
    const track = localRef.current?.getAudioTracks()[0];
    if (!track) return;
    track.enabled = !track.enabled;
    setAudioMuted(!track.enabled);
  };

  const toggleStudio = async () => {
    const next = !studio;
    try {
      const stream = await captureMedia(next);
      const video = stream.getVideoTracks()[0];
      if (!video || video.readyState !== "live") {
        stream.getTracks().forEach((track) => track.stop());
        setCamError("A camera is required to stay in the room.");
        return;
      }
      const old = cameraRef.current;
      cameraRef.current = stream;
      if (!sharing) {
        localRef.current = stream;
        setLocal(stream);
        roomRef.current?.setLocalStream(stream);
      } else {
        const audio = stream.getAudioTracks()[0];
        if (audio) roomRef.current?.setOutboundAudio(audio);
      }
      old?.getTracks().forEach((track) => {
        if (sharing && track.kind === "video") return;
        track.stop();
      });
      setStudio(next);
      setAudioMuted(false);
    } catch {
      setCamError("Could not switch audio mode. The camera stays on.");
    }
  };

  const share = async () => {
    if (sharing) {
      const cam = cameraRef.current;
      if (!cam?.getVideoTracks().some((track) => track.readyState === "live")) {
        finish("The camera stopped. Unity only stays in a room while video is on.");
        return;
      }
      sharingRef.current = false;
      localRef.current = cam;
      setLocal(cam);
      roomRef.current?.setLocalStream(cam);
      setSharing(false);
      return;
    }
    try {
      const display = await navigator.mediaDevices.getDisplayMedia({ video: true, audio: true });
      const video = display.getVideoTracks()[0];
      if (!video) return;
      sharingRef.current = true;
      video.addEventListener("ended", () => {
        sharingRef.current = false;
        const cam = cameraRef.current;
        if (!cam?.getVideoTracks().some((track) => track.readyState === "live")) {
          finish("The camera stopped. Unity only stays in a room while video is on.");
          return;
        }
        localRef.current = cam;
        setLocal(cam);
        roomRef.current?.setLocalStream(cam);
        setSharing(false);
      });
      const mixed = new MediaStream([
        video,
        ...(cameraRef.current?.getAudioTracks() ?? display.getAudioTracks()),
      ]);
      localRef.current = mixed;
      setLocal(mixed);
      roomRef.current?.setOutboundVideo(video);
      setSharing(true);
    } catch {
      setCamError("Screen share was cancelled. Your camera is still on.");
    }
  };

  const sendChat = () => {
    const text = draft.trim();
    if (!text) return;
    const now = Date.now();
    recentRef.current = recentRef.current.filter((t) => now - t < 10_000);
    if (recentRef.current.length >= 5) {
      setNotice("Slow down — too many messages.");
      return;
    }
    if (info.audience) {
      setNotice("Chat is limited to the video group in a room this large.");
      return;
    }
    recentRef.current.push(now);
    roomRef.current?.send({ t: "chat", text, name: session.name, ts: now });
    setChat((prev) => [...prev, { id: `me-${now}`, name: "You", text }]);
    setDraft("");
  };

  const react = (emoji: string) => {
    roomRef.current?.send({ t: "react", emoji });
    const id = `me-${Date.now()}`;
    setFloats((prev) => [...prev, { id, emoji }]);
    window.setTimeout(() => setFloats((prev) => prev.filter((f) => f.id !== id)), 1700);
  };

  const extract = () => {
    const lines = `${notes}\n${chat.map((c) => c.text).join("\n")}`
      .split("\n")
      .map((l) => l.trim())
      .filter(Boolean);
    const found = lines.filter((l) =>
      /\b(will|should|must|agreed|action|decision|todo|next)\b/i.test(l),
    );
    setDecisions(found.length ? found : ["Nothing decisive yet. Use words like will, should, or action."]);
  };

  const exportNotes = () => {
    const body = [`Unity decisions — ${session.room}`, new Date().toISOString(), "", ...decisions.map((d, i) => `${i + 1}. ${d}`)].join(
      "\n",
    );
    const blob = new Blob([body], { type: "text/plain" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = `unity-${session.room}.txt`;
    a.click();
    URL.revokeObjectURL(url);
  };

  const stage = tiles.pinned.length ? tiles.pinned : tiles.all;
  const strip = tiles.pinned.length ? tiles.rest : [];

  return (
    <main className="flex min-h-dvh flex-col">
      <header className="flex items-center justify-between gap-3 border-b border-border px-4 py-3">
        <div>
          <p className="font-display text-xl font-bold">Unity</p>
          <p className="text-sm text-muted">
            {session.room} · {session.role === "host" ? "Host" : "Guest"} · {info.total} here
          </p>
        </div>
        <button
          type="button"
          className="inline-flex h-11 items-center gap-2 rounded-full border border-border px-4 text-sm"
          onClick={() => {
            void navigator.clipboard?.writeText(session.room);
            setCopied(true);
            window.setTimeout(() => setCopied(false), 1200);
          }}
        >
          <Copy className="size-4" />
          {copied ? "Copied" : "Copy code"}
        </button>
      </header>

      {notice ? (
        <p className="border-b border-border bg-surface px-4 py-2 text-sm text-muted">{notice}</p>
      ) : null}
      {camError ? <p className="px-4 py-2 text-sm text-danger">{camError}</p> : null}
      {info.total > MAX_MEDIA_PEERS + 1 ? (
        <div className="border-b border-border bg-surface px-4 py-2 text-sm text-muted">
          <p>
            {info.audience
              ? `This room has ${info.total} people. Video is limited to the host and the first ${MAX_MEDIA_PEERS} to join, so you are watching from the audience (no video, chat or hand-raise).`
              : `This room has ${info.total} people. Video is shared with the host and the first ${MAX_MEDIA_PEERS} to join; everyone else is listed below.`}
          </p>
          {info.others.length ? (
            <details className="mt-1">
              <summary className="cursor-pointer">Also here ({info.total - peers.length - 1})</summary>
              <p className="mt-1 max-h-32 overflow-y-auto">
                {info.others.map((p) => p.name || "Guest").join(", ")}
                {info.total - peers.length - 1 > info.others.length ? ` and ${info.total - peers.length - 1 - info.others.length} more` : ""}
              </p>
            </details>
          ) : null}
        </div>
      ) : null}

      <div className="relative flex min-h-0 flex-1 flex-col gap-3 p-3 md:flex-row">
        <section className="flex min-w-0 flex-1 flex-col gap-3">
          <div
            className={`grid flex-1 gap-3 ${stage.length > 1 ? "sm:grid-cols-2" : "grid-cols-1"} ${stage.length > 4 ? "lg:grid-cols-3" : ""}`}
          >
            {stage.map((tile) => (
              <VideoTile
                key={tile.id}
                stream={tile.stream}
                label={tile.name}
                muted={tile.id === "self"}
                hand={tile.hand}
                role={tile.role}
                pinned={pins.includes(tile.id)}
                state={tile.state}
                onPin={() => togglePin(tile.id)}
              />
            ))}
          </div>
          {strip.length ? (
            <div className="flex gap-3 overflow-x-auto">
              {strip.map((tile) => (
                <div key={tile.id} className="w-40 shrink-0">
                  <VideoTile
                    stream={tile.stream}
                    label={tile.name}
                    muted={tile.id === "self"}
                    hand={tile.hand}
                    role={tile.role}
                    pinned={false}
                    onPin={() => togglePin(tile.id)}
                  />
                </div>
              ))}
            </div>
          ) : null}
          <div className="pointer-events-none absolute left-6 top-6 flex flex-col gap-2">
            {floats.map((f) => (
              <span key={f.id} className="unity-float text-3xl">
                {f.emoji}
              </span>
            ))}
          </div>
        </section>

        {panel ? (
          <aside className="flex w-full flex-col rounded-2xl border border-border bg-surface md:w-80">
            <div className="flex border-b border-border">
              <button type="button" className="h-11 flex-1 text-sm" onClick={() => setPanel("chat")}>
                Chat
              </button>
              <button type="button" className="h-11 flex-1 text-sm" onClick={() => setPanel("notes")}>
                Notes
              </button>
            </div>
            {panel === "chat" ? (
              <>
                <div className="flex max-h-80 flex-1 flex-col gap-2 overflow-y-auto p-3 text-sm">
                  {chat.length === 0 ? <p className="text-muted">No messages yet.</p> : null}
                  {chat.map((m) => (
                    <p key={m.id}>
                      <span className="text-primary">{m.name}</span> {m.text}
                    </p>
                  ))}
                </div>
                <form
                  className="flex gap-2 border-t border-border p-3"
                  onSubmit={(e) => {
                    e.preventDefault();
                    sendChat();
                  }}
                >
                  <input
                    value={draft}
                    onChange={(e) => setDraft(e.target.value)}
                    aria-label="Message"
                    className="min-w-0 flex-1 rounded-xl border border-border bg-bg px-3 py-2"
                  />
                  <button type="submit" className="rounded-full bg-primary px-4 font-semibold text-primary-ink">
                    Send
                  </button>
                </form>
              </>
            ) : (
              <div className="flex flex-col gap-3 p-3">
                <textarea
                  value={notes}
                  onChange={(e) => setNotes(e.target.value)}
                  aria-label="Meeting notes"
                  className="min-h-36 rounded-xl border border-border bg-bg p-3 text-sm"
                />
                <button type="button" className="h-11 rounded-full border border-border" onClick={extract}>
                  Find decisions
                </button>
                <ul className="space-y-1 text-sm text-muted">
                  {decisions.map((d) => (
                    <li key={d}>{d}</li>
                  ))}
                </ul>
                <button type="button" className="inline-flex h-11 items-center justify-center gap-2 rounded-full border border-border" onClick={exportNotes}>
                  <Download className="size-4" /> Export
                </button>
              </div>
            )}
          </aside>
        ) : null}
      </div>

      <footer className="flex flex-wrap items-center justify-center gap-2 border-t border-border px-3 py-3">
        <Dock icon={audioMuted ? MicOff : Mic} label={audioMuted ? "Unmute" : "Mute"} onClick={toggleAudio} active={audioMuted} />
        <Dock icon={MonitorUp} label={sharing ? "Stop share" : "Share"} onClick={() => void share()} active={sharing} />
        <Dock
          icon={Hand}
          label="Hand"
          active={hand}
          onClick={() => {
            const next = !hand;
            setHand(next);
            roomRef.current?.send({ t: "hand", raised: next });
          }}
        />
        <Dock icon={Sparkles} label={studio ? "Studio on" : "Studio"} onClick={() => void toggleStudio()} active={studio} />
        <Dock icon={MessageSquare} label="Chat" onClick={() => setPanel((p) => (p === "chat" ? null : "chat"))} active={panel === "chat"} />
        <Dock icon={StickyNote} label="Notes" onClick={() => setPanel((p) => (p === "notes" ? null : "notes"))} active={panel === "notes"} />
        {REACTIONS.map((emoji) => (
          <button key={emoji} type="button" aria-label={`React ${emoji}`} className="grid size-11 place-items-center rounded-full border border-border text-lg" onClick={() => react(emoji)}>
            {emoji}
          </button>
        ))}
        {session.role === "host"
          ? peers.map((p) => (
              <span key={p.id} className="flex items-center gap-1 rounded-full border border-border px-2 py-1 text-xs">
                {p.name}
                <button
                  type="button"
                  className="h-8 rounded-full px-2"
                  onClick={() => roomRef.current?.send({ t: "mute", target: p.id })}
                >
                  Mute
                </button>
                <button
                  type="button"
                  className="h-8 rounded-full px-2 text-danger"
                  onClick={() => roomRef.current?.send({ t: "remove", target: p.id })}
                >
                  Remove
                </button>
              </span>
            ))
          : null}
        <button
          type="button"
          className="inline-flex h-11 items-center gap-2 rounded-full bg-danger px-4 font-semibold text-bg"
          onClick={() => finish()}
        >
          <PhoneOff className="size-4" />
          Leave
        </button>
      </footer>
    </main>
  );
}

function Dock({
  icon: Icon,
  label,
  onClick,
  active,
}: {
  icon: typeof Mic;
  label: string;
  onClick: () => void;
  active?: boolean;
}) {
  return (
    <button
      type="button"
      aria-label={label}
      onClick={onClick}
      className={`inline-flex h-11 items-center gap-2 rounded-full border border-border px-3 text-sm ${active ? "bg-primary text-primary-ink" : "bg-surface text-fg"}`}
    >
      <Icon className="size-4" />
      <span className="hidden sm:inline">{label}</span>
    </button>
  );
}

export function UnityApp() {
  const [session, setSession] = useState<Session | null>(null);
  const [denied, setDenied] = useState("");
  if (!session) return <Lobby denied={denied} onJoin={(next) => { setDenied(""); setSession(next); }} />;
  return (
    <Meeting
      session={session}
      onLeave={(reason) => {
        setSession(null);
        if (reason) setDenied(reason);
      }}
    />
  );
}
