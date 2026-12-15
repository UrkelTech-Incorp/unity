/**
 * WebRTC signaling over the app database (Neon deployed, PGLite in preview).
 * Roster + SDP/ICE only. Unity host codes live in unity_hosts.
 */
import { z } from "zod";
import { getSql, type Sql } from "@/lib/db";
import { MAX_ROOM_PEERS, type PeerRow, type RtcPollDelta, type SignalRow } from "./p2p";

const ID = z.string().regex(/^[a-zA-Z0-9_-]{1,64}$/);
const signalSchema = z.object({
  op: z.literal("signal"),
  room: ID,
  from: ID,
  to: ID,
  kind: z.enum(["offer", "answer", "ice"]),
  payload: z.unknown().refine((v) => v !== undefined && JSON.stringify(v).length <= 32_768, {
    message: "payload too large",
  }),
});
const leaveSchema = z.object({ op: z.literal("leave"), room: ID, peer: ID });
const claimSchema = z.object({
  op: z.literal("claim"),
  room: ID,
  peer: ID,
  code: z.string().trim().min(1).max(64),
});
const postSchema = z.discriminatedUnion("op", [signalSchema, leaveSchema, claimSchema]);

// A peer with no poll for this long drops off the roster. Was 30 s, but an audience member
// holds no RTCPeerConnection, so browsers may throttle its poll timer (and the audience
// poll interval is deliberately long in big rooms); 60 s keeps >=5 polls of slack.
const PEER_TTL_SECONDS = 60;
const SIGNAL_TTL_SECONDS = 60;
// Don't rewrite a peer row more often than this; at 500 peers every poll was a write.
const TOUCH_MIN_INTERVAL_SECONDS = 10;
// Per-instance roster cache: 500 clients polling every 2 s would otherwise run ~250
// roster queries/s. Bypassed near capacity so the 500 cap stays tight.
const ROSTER_CACHE_MS = 1000;
const PRUNE_MIN_INTERVAL_MS = 5000;

const globalRef = globalThis as typeof globalThis & {
  __rtcSchemaPromise__?: Promise<void>;
  __rtcRosterCache__?: Map<string, { at: number; peers: PeerRow[]; host: string | null }>;
  __rtcLastPrune__?: number;
};

function ensureSchema(sql: Sql): Promise<void> {
  globalRef.__rtcSchemaPromise__ ??= (async () => {
    await sql.query(
      `CREATE TABLE IF NOT EXISTS webrtc_peers (
         room TEXT NOT NULL,
         peer_id TEXT NOT NULL,
         name TEXT NOT NULL DEFAULT '',
         last_seen TIMESTAMPTZ NOT NULL DEFAULT now(),
         PRIMARY KEY (room, peer_id)
       )`,
    );
    // Join order drives who is in the media group (see pickMediaPeers). Older tables lack it.
    await sql.query(
      `ALTER TABLE webrtc_peers ADD COLUMN IF NOT EXISTS joined_at TIMESTAMPTZ NOT NULL DEFAULT now()`,
    );
    await sql.query(
      `CREATE TABLE IF NOT EXISTS webrtc_signals (
         id BIGSERIAL PRIMARY KEY,
         room TEXT NOT NULL,
         to_peer TEXT NOT NULL,
         from_peer TEXT NOT NULL,
         kind TEXT NOT NULL,
         payload JSONB NOT NULL,
         created_at TIMESTAMPTZ NOT NULL DEFAULT now()
       )`,
    );
    await sql.query(
      `CREATE INDEX IF NOT EXISTS webrtc_signals_inbox
         ON webrtc_signals (room, to_peer, id)`,
    );
    await sql.query(
      `CREATE TABLE IF NOT EXISTS unity_hosts (
         room TEXT PRIMARY KEY,
         code TEXT NOT NULL,
         host_peer TEXT NOT NULL
       )`,
    );
  })().catch((err) => {
    globalRef.__rtcSchemaPromise__ = undefined;
    throw err;
  });
  return globalRef.__rtcSchemaPromise__;
}

async function roster(sql: Sql, room: string): Promise<PeerRow[]> {
  const rows = await sql.query<{ peer_id: string; name: string }>(
    `SELECT peer_id, name FROM webrtc_peers
     WHERE room = $1 AND last_seen > now() - make_interval(secs => $2)
     ORDER BY joined_at, peer_id LIMIT $3`,
    [room, PEER_TTL_SECONDS, MAX_ROOM_PEERS],
  );
  return rows.map((r) => ({ id: r.peer_id, name: r.name }));
}

/** Roster + live host seat, cached briefly per instance. */
type RosterEntry = { at: number; peers: PeerRow[]; host: string | null };
async function cachedRoster(sql: Sql, room: string): Promise<RosterEntry> {
  const cache = (globalRef.__rtcRosterCache__ ??= new Map());
  const hit = cache.get(room);
  if (hit && Date.now() - hit.at < ROSTER_CACHE_MS && hit.peers.length < MAX_ROOM_PEERS - 50) {
    return hit;
  }
  const peers = await roster(sql, room);
  const hostRows = await sql.query<{ host_peer: string }>(
    `SELECT host_peer FROM unity_hosts WHERE room = $1`,
    [room],
  );
  const hostPeer = hostRows[0]?.host_peer;
  const fresh: RosterEntry = {
    at: Date.now(),
    peers,
    host: hostPeer && peers.some((p) => p.id === hostPeer) ? hostPeer : null,
  };
  if (cache.size > 2000) cache.clear();
  cache.set(room, fresh);
  return fresh;
}

/** Cheap order-sensitive fingerprint (FNV-1a) so unchanged rosters aren't re-sent. */
function rosterHash(peers: PeerRow[]): string {
  let h = 2166136261;
  for (const p of peers) {
    const s = `${p.id}\u0000${p.name}\u0001`;
    for (let i = 0; i < s.length; i++) h = Math.imul(h ^ s.charCodeAt(i), 16777619);
  }
  return `${peers.length}-${(h >>> 0).toString(36)}`;
}

async function touchPeer(sql: Sql, room: string, peer: string, name: string) {
  // joined_at is set only on first insert; later polls are no-ops unless the name changed
  // or the row is getting old, so a 500-peer room doesn't rewrite 250 rows per second.
  await sql.query(
    `INSERT INTO webrtc_peers (room, peer_id, name, last_seen)
     VALUES ($1, $2, $3, now())
     ON CONFLICT (room, peer_id)
     DO UPDATE SET last_seen = now(), name = EXCLUDED.name
     WHERE webrtc_peers.name IS DISTINCT FROM EXCLUDED.name
        OR webrtc_peers.last_seen < now() - make_interval(secs => $4)`,
    [room, peer, name, TOUCH_MIN_INTERVAL_SECONDS],
  );
}

async function prune(sql: Sql) {
  // Every new joiner polls with since=0; at 500 joins that was 1000 DELETEs. Once per window is enough.
  const now = Date.now();
  if (now - (globalRef.__rtcLastPrune__ ?? 0) < PRUNE_MIN_INTERVAL_MS) return;
  globalRef.__rtcLastPrune__ = now;
  await Promise.all([
    sql.query(`DELETE FROM webrtc_signals WHERE created_at < now() - make_interval(secs => $1)`, [
      SIGNAL_TTL_SECONDS,
    ]),
    sql.query(`DELETE FROM webrtc_peers WHERE last_seen < now() - make_interval(secs => $1)`, [
      PEER_TTL_SECONDS,
    ]),
  ]);
}

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json", "cache-control": "no-store" },
  });
}

async function handleGet(url: URL): Promise<Response> {
  const parsed = z
    .object({
      room: ID,
      peer: ID,
      name: z.string().max(64).default(""),
      since: z.coerce.number().int().min(0).default(0),
      rh: z.string().max(64).optional(),
    })
    .safeParse({
      room: url.searchParams.get("room"),
      peer: url.searchParams.get("peer"),
      name: url.searchParams.get("name") ?? "",
      since: url.searchParams.get("since") ?? 0,
      rh: url.searchParams.get("rh") ?? undefined,
    });
  if (!parsed.success) return json({ error: "invalid query" }, 400);
  const { room, peer, name, since, rh } = parsed.data;

  const sql = await getSql();
  await ensureSchema(sql);
  if (since === 0 || Math.random() < 0.02) await prune(sql);
  const current = await cachedRoster(sql, room);
  if (current.peers.length >= MAX_ROOM_PEERS && !current.peers.some((p) => p.id === peer)) {
    return json({ error: "room full", max: MAX_ROOM_PEERS }, 403);
  }
  await touchPeer(sql, room, peer, name);
  const rows = await sql.query<{
    id: number;
    from_peer: string;
    kind: SignalRow["kind"];
    payload: unknown;
  }>(
    `SELECT id, from_peer, kind, payload FROM webrtc_signals
     WHERE room = $1 AND to_peer = $2 AND id > $3
     ORDER BY id LIMIT 200`,
    [room, peer, since],
  );
  // Authoritative host seat, so clients never have to trust a peer's own "I am host" message.
  const hash = rosterHash(current.peers);
  const body: RtcPollDelta = {
    // Clients that echo the last hash (rh) get the roster only when it changed.
    peers: rh === hash ? undefined : current.peers,
    rosterHash: hash,
    host: current.host,
    signals: rows.map((r) => ({
      id: Number(r.id),
      from: r.from_peer,
      kind: r.kind,
      payload: r.payload,
    })),
  };
  return json(body);
}

async function claimHost(
  sql: Sql,
  room: string,
  peer: string,
  code: string,
): Promise<"host" | "guest"> {
  const rows = await sql.query<{ code: string; host_peer: string }>(
    `SELECT code, host_peer FROM unity_hosts WHERE room = $1`,
    [room],
  );
  const live = await roster(sql, room);
  const liveIds = new Set(live.map((p) => p.id));

  if (rows.length === 0) {
    await sql.query(
      `INSERT INTO unity_hosts (room, code, host_peer) VALUES ($1, $2, $3)
       ON CONFLICT (room) DO NOTHING`,
      [room, code, peer],
    );
    const again = await sql.query<{ code: string; host_peer: string }>(
      `SELECT code, host_peer FROM unity_hosts WHERE room = $1`,
      [room],
    );
    const row = again[0];
    if (row && row.code === code && (row.host_peer === peer || !liveIds.has(row.host_peer))) {
      if (row.host_peer !== peer) {
        await sql.query(`UPDATE unity_hosts SET host_peer = $2 WHERE room = $1 AND code = $3`, [
          room,
          peer,
          code,
        ]);
      }
      return "host";
    }
    return "guest";
  }

  const row = rows[0];
  if (row.code !== code) return "guest";
  const holderLive = liveIds.has(row.host_peer) && row.host_peer !== peer;
  if (holderLive) return "guest";
  await sql.query(`UPDATE unity_hosts SET host_peer = $2 WHERE room = $1`, [room, peer]);
  return "host";
}

async function handlePost(request: Request): Promise<Response> {
  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return json({ error: "invalid JSON" }, 400);
  }
  const parsed = postSchema.safeParse(body);
  if (!parsed.success) return json({ error: "invalid request" }, 400);
  const msg = parsed.data;
  const sql = await getSql();
  await ensureSchema(sql);

  if (msg.op === "signal") {
    await sql.query(
      `INSERT INTO webrtc_signals (room, to_peer, from_peer, kind, payload)
       VALUES ($1, $2, $3, $4, $5::jsonb)`,
      [msg.room, msg.to, msg.from, msg.kind, JSON.stringify(msg.payload)],
    );
    return json({ ok: true });
  }
  if (msg.op === "leave") {
    globalRef.__rtcRosterCache__?.delete(msg.room);
    await sql.query(`DELETE FROM webrtc_peers WHERE room = $1 AND peer_id = $2`, [
      msg.room,
      msg.peer,
    ]);
    return json({ ok: true });
  }
  globalRef.__rtcRosterCache__?.delete(msg.room);
  const role = await claimHost(sql, msg.room, msg.peer, msg.code);
  return json({ ok: true, role });
}

export async function handleSignaling(request: Request): Promise<Response> {
  try {
    if (request.method === "GET") return await handleGet(new URL(request.url));
    if (request.method === "POST") return await handlePost(request);
    return json({ error: "method not allowed" }, 405);
  } catch (error) {
    console.error("[rtc] signaling error:", error);
    return json({ error: "signaling failed" }, 500);
  }
}
