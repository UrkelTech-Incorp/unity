import { defaultIceServers, type SignalKind } from "@/lib/multiplayer/p2p";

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
  | { type: "peers"; peers: PeerView[] }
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
};

const FAST = 400;
const IDLE = 2000;

export class MediaRoom {
  private peers = new Map<string, Slot>();
  private cursor = 0;
  private closed = false;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private queues = new Map<string, Promise<void>>();
  private local: MediaStream | null = null;
  private outbox: AppMsg[] = [];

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
    if (!this.closed) this.schedule(this.busy() ? FAST : IDLE);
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
    this.timer = setTimeout(() => void this.poll(), ms);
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
    } catch {
      /* transient */
    }
    this.schedule(this.busy() ? FAST : IDLE);
  }

  private async pollOnce() {
    const params = new URLSearchParams({
      room: this.opts.room,
      peer: this.opts.selfId,
      name: this.opts.name,
      since: String(this.cursor),
    });
    const res = await fetch(`/api/rtc?${params}`);
    if (!res.ok || this.closed) return;
    const body = (await res.json()) as {
      peers: { id: string; name: string }[];
      signals: { id: number; from: string; kind: SignalKind; payload: unknown }[];
    };
    this.reconcile(body.peers);
    const roster = new Set(body.peers.map((p) => p.id));
    for (const sig of body.signals) {
      this.cursor = Math.max(this.cursor, sig.id);
      await this.onSignal(sig.from, sig.kind, sig.payload, roster);
      if (this.closed) return;
    }
  }

  private reconcile(peers: { id: string; name: string }[]) {
    const alive = new Set(peers.map((p) => p.id));
    for (const peer of peers) {
      if (peer.id === this.opts.selfId) continue;
      const slot = this.peers.get(peer.id);
      if (slot) slot.name = peer.name || slot.name;
      else this.connect(peer.id, peer.name, this.opts.selfId > peer.id);
    }
    for (const [id, slot] of this.peers) {
      if (!alive.has(id)) {
        slot.pc.close();
        this.peers.delete(id);
      }
    }
    this.emit();
  }

  private connect(peerId: string, name: string, initiator: boolean) {
    if (this.closed) return;
    const pc = new RTCPeerConnection({ iceServers: defaultIceServers() });
    const slot: Slot = {
      pc,
      makingOffer: false,
      ignoreOffer: false,
      pending: [],
      name: name || "Guest",
      role: "guest",
      hand: false,
      stream: null,
    };
    this.peers.set(peerId, slot);
    this.syncSenders(slot);

    pc.onicecandidate = (e) => {
      if (e.candidate) void this.signal(peerId, "ice", e.candidate.toJSON());
    };
    pc.onconnectionstatechange = () => this.emit();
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
      slot.role = msg.role;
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
    this.opts.onEvent({ type: "peers", peers });
  }

  private async onSignal(from: string, kind: SignalKind, payload: unknown, roster: Set<string>) {
    let slot = this.peers.get(from);
    if (!slot) {
      if (!roster.has(from)) return;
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
      await fetch("/api/rtc", {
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
