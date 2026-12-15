import {
  MAX_MEDIA_PEERS,
  defaultIceServers,
  pickMediaPeers,
  type PeerRow,
  type RtcPollDelta,
  type SignalKind,
} from "@/lib/multiplayer/p2p";

export type Role = "host" | "guest";

export type PeerView = {
  id: string;
  name: string;
  role: Role;
  hand: boolean;
  stream: MediaStream | null;
  state: RTCPeerConnectionState;
};

export type RoomEvent =
  | {
      type: "peers";
      /** Peers we hold a media connection to (at most MAX_MEDIA_PEERS). */
      peers: PeerView[];
      /** Everyone in the room incl. us. Can be far larger than peers.length + 1. */
      total: number;
      /** True when the room is bigger than the media group and we are not in it: roster only, no video. */
      audience: boolean;
      /** Roster-only people (no media connection), first 100 in join order. */
      others: PeerRow[];
    }
  | { type: "full"; max: number }
  | { type: "chat"; from: string; name: string; text: string; ts: number }
  | { type: "react"; from: string; emoji: string }
  | { type: "mute" }
  | { type: "removed" };

type AppMsg =
  | { t: "hello"; role: Role; name: string }
  | { t: "chat"; text: string; name: string; ts: number }
  | { t: "hand"; raised: boolean }
  | { t: "react"; emoji: string }
  | { t: "mute"; target: string }
  | { t: "remove"; target: string };

type Slot = {
  pc: RTCPeerConnection;
  makingOffer: boolean;
  ignoreOffer: boolean;
  pending: RTCIceCandidateInit[];
  channel?: RTCDataChannel;
  name: string;
  role: Role;
  hand: boolean;
  stream: MediaStream | null;
  /** When this pair last made progress (created or connected); drives the stall watchdog. */
  since: number;
  attempts: number;
};

const FAST = 400;
const IDLE = 2000;
/** Audience members hold no connection and need no fast signaling: poll slower as the room grows. */
const AUDIENCE_IDLE_MAX = 12_000;
const STALL_MS = 12_000;
const MAX_ATTEMPTS = 3;
const OTHERS_SHOWN = 100;

export class MediaRoom {
  private peers = new Map<string, Slot>();
  private cursor = 0;
  private closed = false;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private queues = new Map<string, Promise<void>>();
  private local: MediaStream | null = null;
  private outbox: AppMsg[] = [];
  private roster: PeerRow[] = [];
  private rosterHash = "";
  private audience = false;
  /** Peers whose pair stalled MAX_ATTEMPTS times; skipped until they leave the roster. */
  private gaveUp = new Set<string>();

  constructor(
    private readonly opts: {
      room: string;
      selfId: string;
      name: string;
      role: Role;
      onEvent: (event: RoomEvent) => void;
    },
  ) {}

  setLocalStream(stream: MediaStream | null) {
    this.local = stream;
    for (const slot of this.peers.values()) this.syncSenders(slot);
  }

  setOutboundVideo(track: MediaStreamTrack | null) {
    this.replaceKind("video", track);
  }

  setOutboundAudio(track: MediaStreamTrack | null) {
    this.replaceKind("audio", track);
  }

  async join() {
    try {
      await this.pollOnce();
    } catch {
      /* retry on the loop */
    }
    if (!this.closed) this.schedule(this.nextDelay());
  }

  close() {
    this.closed = true;
    if (this.timer) clearTimeout(this.timer);
    for (const slot of this.peers.values()) slot.pc.close();
    this.peers.clear();
    void fetch("/api/rtc", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ op: "leave", room: this.opts.room, peer: this.opts.selfId }),
      keepalive: true,
    }).catch(() => {});
  }

  send(msg: AppMsg) {
    const wire = JSON.stringify(msg);
    let sent = false;
    for (const slot of this.peers.values()) {
      if (slot.channel?.readyState === "open") {
        slot.channel.send(wire);
        sent = true;
      }
    }
    if (!sent) this.outbox.push(msg);
  }

  private replaceKind(kind: "audio" | "video", track: MediaStreamTrack | null) {
    for (const slot of this.peers.values()) {
      const sender = slot.pc.getSenders().find((s) => s.track?.kind === kind);
      if (sender) void sender.replaceTrack(track);
      else if (track && this.local) slot.pc.addTrack(track, this.local);
    }
  }

  private syncSenders(slot: Slot) {
    if (!this.local) return;
    for (const track of this.local.getTracks()) {
      const sender = slot.pc.getSenders().find((s) => s.track?.kind === track.kind);
      if (sender) void sender.replaceTrack(track);
      else slot.pc.addTrack(track, this.local);
    }
  }

  private schedule(ms: number) {
    if (this.closed) return;
    if (this.timer) clearTimeout(this.timer);
    // +-10% jitter so a room that joined together doesn't poll in lockstep.
    this.timer = setTimeout(() => void this.poll(), ms * (0.9 + Math.random() * 0.2));
  }

  private nextDelay() {
    if (this.busy()) return FAST;
    if (this.audience) return Math.min(AUDIENCE_IDLE_MAX, IDLE + 20 * this.roster.length);
    return IDLE;
  }

  /**
   * A pair that never reaches "connected" (offer dropped because the other side's view of the
   * roster briefly disagreed, NAT, suspend) is rebuilt by the dialer; the other side just frees the slot.
   */
  private watchdog() {
    const now = Date.now();
    for (const [id, slot] of [...this.peers]) {
      if (slot.pc.connectionState === "connected") {
        slot.since = now;
        slot.attempts = 0;
        continue;
      }
      if (now - slot.since < STALL_MS) continue;
      slot.pc.close();
      this.peers.delete(id);
      if (slot.attempts + 1 >= MAX_ATTEMPTS) {
        this.gaveUp.add(id);
        continue;
      }
      if (this.opts.selfId > id) {
        this.connect(id, slot.name, true, slot.role);
        const fresh = this.peers.get(id);
        if (fresh) fresh.attempts = slot.attempts + 1;
      }
    }
  }

  private busy() {
    for (const slot of this.peers.values()) {
      if (slot.pc.connectionState !== "connected") return true;
    }
    return false;
  }

  private async poll() {
    if (this.closed) return;
    try {
      await this.pollOnce();
      this.watchdog();
    } catch {
      /* transient */
    }
    this.schedule(this.nextDelay());
  }

  private async pollOnce() {
    const params = new URLSearchParams({
      room: this.opts.room,
      peer: this.opts.selfId,
      name: this.opts.name,
      since: String(this.cursor),
    });
    // Echo the last roster fingerprint: an unchanged 500-person roster is then not re-sent.
    if (this.rosterHash) params.set("rh", this.rosterHash);
    const res = await fetch(`/api/rtc?${params}`);
    if (this.closed) return;
    if (res.status === 403) {
      const err = (await res.json().catch(() => null)) as { error?: string; max?: number } | null;
      if (err?.error === "room full") this.opts.onEvent({ type: "full", max: err.max ?? 0 });
      return;
    }
    if (!res.ok) return;
    const body = (await res.json()) as RtcPollDelta;
    if (body.peers) this.roster = body.peers;
    this.rosterHash = body.rosterHash ?? "";
    this.reconcile(this.roster, body.host);
    const roster = new Set(this.roster.map((p) => p.id));
    for (const sig of body.signals) {
      this.cursor = Math.max(this.cursor, sig.id);
      await this.onSignal(sig.from, sig.kind, sig.payload, roster);
      if (this.closed) return;
    }
  }

  private reconcile(peers: { id: string; name: string }[], host?: string | null) {
    const alive = new Set(peers.map((p) => p.id));
    for (const id of this.gaveUp) if (!alive.has(id)) this.gaveUp.delete(id);
    // Media is a full mesh, so only the deterministic group (host + first joiners) connects.
    const group = pickMediaPeers(this.opts.selfId, peers, host);
    this.audience = group.audience;
    for (const peer of peers) {
      if (peer.id === this.opts.selfId) continue;
      // Role comes from the server's host seat (/api/rtc claim), not from the peer's own hello.
      const role: Role | undefined = host === undefined ? undefined : peer.id === host ? "host" : "guest";
      const slot = this.peers.get(peer.id);
      if (slot) {
        slot.name = peer.name || slot.name;
        if (role) slot.role = role;
      } else if (
        group.peers.has(peer.id) &&
        !this.gaveUp.has(peer.id) &&
        this.peers.size < MAX_MEDIA_PEERS
      ) {
        this.connect(peer.id, peer.name, this.opts.selfId > peer.id, role);
      }
    }
    for (const [id, slot] of this.peers) {
      // Drop leavers; drop everyone if we became audience; drop unconnected pairs the group no longer wants.
      if (!alive.has(id) || this.audience || (!group.peers.has(id) && slot.pc.connectionState !== "connected")) {
        slot.pc.close();
        this.peers.delete(id);
      }
    }
    this.tuneVideo();
    this.emit();
  }

  private connect(peerId: string, name: string, initiator: boolean, role: Role = "guest") {
    if (this.closed) return;
    const pc = new RTCPeerConnection({ iceServers: defaultIceServers() });
    const slot: Slot = {
      pc,
      makingOffer: false,
      ignoreOffer: false,
      pending: [],
      name: name || "Guest",
      role,
      hand: false,
      stream: null,
      since: Date.now(),
      attempts: 0,
    };
    this.peers.set(peerId, slot);
    this.syncSenders(slot);

    pc.onicecandidate = (e) => {
      if (e.candidate) void this.signal(peerId, "ice", e.candidate.toJSON());
    };
    pc.onconnectionstatechange = () => {
      if (pc.connectionState === "connected") this.tuneVideo();
      this.emit();
    };
    pc.ontrack = (e) => {
      slot.stream = e.streams[0] ?? new MediaStream([e.track]);
      this.emit();
    };
    pc.onnegotiationneeded = async () => {
      try {
        slot.makingOffer = true;
        await pc.setLocalDescription();
        if (pc.localDescription) await this.signal(peerId, "offer", pc.localDescription.toJSON());
      } catch {
        /* next cycle retries */
      } finally {
        slot.makingOffer = false;
      }
    };
    pc.ondatachannel = (e) => this.bindChannel(slot, e.channel);

    if (initiator) {
      this.bindChannel(slot, pc.createDataChannel("unity", { ordered: true }));
    }
    this.emit();
  }

  private bindChannel(slot: Slot, channel: RTCDataChannel) {
    slot.channel = channel;
    channel.onopen = () => {
      channel.send(JSON.stringify({ t: "hello", role: this.opts.role, name: this.opts.name } satisfies AppMsg));
      for (const msg of this.outbox) channel.send(JSON.stringify(msg));
      this.outbox = [];
    };
    channel.onmessage = (e) => {
      let msg: AppMsg;
      try {
        msg = JSON.parse(String(e.data)) as AppMsg;
      } catch {
        return;
      }
      this.onApp(slot, msg);
    };
  }

  private onApp(slot: Slot, msg: AppMsg) {
    if (msg.t === "hello") {
      // msg.role is self-reported and untrusted; the roster poll sets slot.role.
      slot.name = msg.name || slot.name;
      this.emit();
      return;
    }
    if (msg.t === "hand") {
      slot.hand = msg.raised;
      this.emit();
      return;
    }
    if (msg.t === "chat") {
      this.opts.onEvent({
        type: "chat",
        from: slot.pc ? slot.name : slot.name,
        name: msg.name || slot.name,
        text: msg.text.slice(0, 500),
        ts: msg.ts,
      });
      return;
    }
    if (msg.t === "react") {
      this.opts.onEvent({ type: "react", from: slot.name, emoji: msg.emoji.slice(0, 8) });
      return;
    }
    if (slot.role !== "host") return;
    if (msg.t === "mute" && msg.target === this.opts.selfId) this.opts.onEvent({ type: "mute" });
    if (msg.t === "remove" && msg.target === this.opts.selfId) this.opts.onEvent({ type: "removed" });
  }

  private emit() {
    const peers: PeerView[] = [...this.peers.entries()].map(([id, slot]) => ({
      id,
      name: slot.name,
      role: slot.role,
      hand: slot.hand,
      stream: slot.stream,
      state: slot.pc.connectionState,
    }));
    const others = this.roster
      .filter((p) => p.id !== this.opts.selfId && !this.peers.has(p.id))
      .slice(0, OTHERS_SHOWN);
    const total = Math.max(this.roster.length, this.peers.size + 1);
    this.opts.onEvent({ type: "peers", peers, total, audience: this.audience, others });
  }

  /**
   * Each extra connection re-encodes and uploads our video again. Scale the outgoing video
   * down as the group grows so a 16-person group is not 15 full 720p uploads.
   * Best effort: setParameters can fail before negotiation finishes; it is re-applied on connect.
   */
  private tuneVideo() {
    const n = this.peers.size;
    const scale = n > 8 ? 4 : n > 4 ? 2 : 1;
    const maxBitrate = n > 8 ? 150_000 : n > 4 ? 400_000 : undefined;
    for (const slot of this.peers.values()) {
      for (const sender of slot.pc.getSenders()) {
        if (sender.track?.kind !== "video") continue;
        const params = sender.getParameters();
        const enc = params.encodings?.[0];
        if (!enc) continue;
        if ((enc.scaleResolutionDownBy ?? 1) === scale && enc.maxBitrate === maxBitrate) continue;
        enc.scaleResolutionDownBy = scale;
        if (maxBitrate) enc.maxBitrate = maxBitrate;
        else delete enc.maxBitrate;
        void sender.setParameters(params).catch(() => {});
      }
    }
  }

  private async onSignal(from: string, kind: SignalKind, payload: unknown, roster: Set<string>) {
    let slot = this.peers.get(from);
    if (!slot) {
      // Unknown sender: only accept inside our connection budget (and never while audience).
      if (!roster.has(from) || this.audience || this.peers.size >= MAX_MEDIA_PEERS) return;
      this.connect(from, "", false);
      slot = this.peers.get(from);
      if (!slot) return;
    }
    const polite = this.opts.selfId < from;
    try {
      if (kind === "offer" || kind === "answer") {
        const description = payload as RTCSessionDescriptionInit;
        const collision = kind === "offer" && (slot.makingOffer || slot.pc.signalingState !== "stable");
        slot.ignoreOffer = !polite && collision;
        if (slot.ignoreOffer) return;
        await slot.pc.setRemoteDescription(description);
        while (slot.pending.length) {
          const candidate = slot.pending.shift();
          if (candidate) await slot.pc.addIceCandidate(candidate);
        }
        if (kind === "offer") {
          await slot.pc.setLocalDescription();
          if (slot.pc.localDescription) {
            await this.signal(from, "answer", slot.pc.localDescription.toJSON());
          }
        }
      } else {
        const candidate = payload as RTCIceCandidateInit;
        if (!slot.pc.remoteDescription) slot.pending.push(candidate);
        else await slot.pc.addIceCandidate(candidate);
      }
    } catch {
      /* next offer cycle */
    }
  }

  private signal(to: string, kind: SignalKind, payload: unknown) {
    const prev = this.queues.get(to) ?? Promise.resolve();
    const next = prev.then(async () => {
      // The relay answers non-2xx on cold-DB/deploy blips. Without a check + retry the
      // offer/answer is lost for good (no watchdog here) and the pair never connects.
      for (let attempt = 0; attempt < 3 && !this.closed; attempt++) {
        try {
          const res = await fetch("/api/rtc", {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({
              op: "signal",
              room: this.opts.room,
              from: this.opts.selfId,
              to,
              kind,
              payload,
            }),
          });
          if (res.ok) return;
        } catch {
          /* network blip: retry */
        }
        await new Promise((r) => setTimeout(r, 250 * 3 ** attempt));
      }
    });
    this.queues.set(to, next.catch(() => {}));
    return next;
  }
}

export async function captureMedia(studio: boolean): Promise<MediaStream> {
  const stream = await navigator.mediaDevices.getUserMedia({
    audio: studio
      ? {
          echoCancellation: false,
          noiseSuppression: false,
          autoGainControl: false,
          channelCount: 2,
        }
      : true,
    video: { facingMode: "user", width: { ideal: 1280 }, height: { ideal: 720 } },
  });
  const video = stream.getVideoTracks()[0];
  if (!video || video.readyState !== "live") {
    stream.getTracks().forEach((track) => track.stop());
    throw new Error("camera required");
  }
  return stream;
}
