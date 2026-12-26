/**
 * Raiden Anthology Web (raidenweb) — Cloudflare Worker + Hibernating SQLite DO Hub
 * ================================================================================
 * Serves static assets (`./public`) and runs a global 2-Player Room Browser,
 * WebRTC SDP/ICE signaling hub, and CGNAT-proof per-peer WebSocket binary relay
 * inside a single SQLite-backed Durable Object (`RaidenRelayHub`) using the
 * WebSocket Hibernation API (`ctx.acceptWebSocket`) so idle & P2P rooms burn 0 GB-s.
 *
 * 100% Cloudflare Workers Free Plan compatible (`new_sqlite_classes`, no credit card).
 *
 * Binary Wire Protocol:
 *   Client -> Server:
 *     0x01 [targetSlot:u8 (0=broadcast, 1..2=slot)] [...payload]
 *     0x03 [...utf8 JSON]  (Host updates room metadata, e.g. { name, game })
 *   Server -> Client:
 *     0x01 [senderSlot:u8 (1..2)] [...payload]
 *     0x02 [...utf8 JSON]  Room state snapshot { room, name, game, mySlot, hostSlot, slots, maxPlayers, playerCount, createdAt }
 *     0xFF [...utf8 text]  Rejection reason (room full, invalid, etc.)
 */

const FRAME_RELAY = 0x01;
const FRAME_ROOM_STATE = 0x02;
const FRAME_UPDATE_ROOM = 0x03;
const FRAME_REJECTED = 0xff;

const MAX_PLAYERS = 2;
const VALID_GAMES = new Set(["raidenu", "raiden2eua", "raidendxu"]);
const DEFAULT_GAME = "raidenu";

const CORS_HEADERS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type",
};

function sanitizeRoomCode(raw) {
  const cleaned = String(raw || "")
    .toUpperCase()
    .replace(/[^A-Z0-9_-]/g, "")
    .slice(0, 16);
  return cleaned || "RAIDEN";
}

function sanitizeRoomName(raw, roomId) {
  const cleaned = String(raw || "")
    .replace(/[\r\n\t<>]/g, " ")
    .trim()
    .slice(0, 40);
  return cleaned || `Sortie #${roomId}`;
}

function sanitizeGame(raw) {
  const g = String(raw || "").trim().toLowerCase();
  return VALID_GAMES.has(g) ? g : DEFAULT_GAME;
}

function encodeJsonFrame(frameType, payloadObj) {
  const jsonBytes = new TextEncoder().encode(JSON.stringify(payloadObj));
  const out = new Uint8Array(1 + jsonBytes.length);
  out[0] = frameType;
  out.set(jsonBytes, 1);
  return out;
}

function encodeReasonFrame(frameType, reason) {
  const textBytes = new TextEncoder().encode(String(reason || ""));
  const out = new Uint8Array(1 + textBytes.length);
  out[0] = frameType;
  out.set(textBytes, 1);
  return out;
}

function toUint8Array(data) {
  if (data instanceof Uint8Array) return data;
  if (data instanceof ArrayBuffer) return new Uint8Array(data);
  if (ArrayBuffer.isView(data)) {
    return new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
  }
  if (typeof data === "string") {
    return new TextEncoder().encode(data);
  }
  return null;
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);

    if (request.method === "OPTIONS") {
      return new Response(null, { status: 204, headers: CORS_HEADERS });
    }

    const upgradeHeader = request.headers.get("Upgrade") || "";
    if (
      upgradeHeader.toLowerCase() === "websocket" ||
      url.pathname.startsWith("/api/") ||
      url.pathname === "/ws"
    ) {
      const id = env.RELAY_HUB.idFromName("global-raiden-hub");
      const stub = env.RELAY_HUB.get(id);
      return stub.fetch(request);
    }

    if (env.ASSETS) {
      const res = await env.ASSETS.fetch(request);
      if (
        url.pathname.endsWith(".bin") ||
        url.pathname.endsWith(".zip") ||
        /\.part\d+$/.test(url.pathname)
      ) {
        const headers = new Headers(res.headers);
        headers.set(
          "Content-Type",
          url.pathname.endsWith(".zip") ? "application/zip" : "application/octet-stream"
        );
        headers.set("Cache-Control", "public, max-age=604800, immutable");
        return new Response(res.body, { status: res.status, headers });
      }
      return res;
    }

    return new Response("Raiden Anthology Web Relay Worker is online.", {
      status: 200,
      headers: { "Content-Type": "text/plain; charset=utf-8", ...CORS_HEADERS },
    });
  },
};

export class RaidenRelayHub {
  constructor(ctx, env) {
    this.ctx = ctx;
    this.env = env;
  }

  safeSend(ws, data) {
    try {
      ws.send(data);
    } catch (_) {}
  }

  collectRoomMap(excludeWs = null) {
    const rooms = new Map();
    for (const ws of this.ctx.getWebSockets()) {
      if (ws === excludeWs) continue;
      const meta = ws.deserializeAttachment();
      if (!meta || meta.rejected || !meta.roomId || !meta.slot) continue;
      let room = rooms.get(meta.roomId);
      if (!room) {
        room = {
          id: meta.roomId,
          name: meta.roomName || sanitizeRoomName("", meta.roomId),
          game: sanitizeGame(meta.game),
          createdAt: meta.createdAt || Date.now(),
          slots: new Map(),
        };
        rooms.set(meta.roomId, room);
      }
      room.slots.set(meta.slot, { ws, meta });
    }
    return rooms;
  }

  getRoomSummaries() {
    const rooms = this.collectRoomMap();
    const list = [];
    for (const room of rooms.values()) {
      if (room.slots.size === 0) continue;
      const occupied = [...room.slots.keys()].sort((a, b) => a - b);
      list.push({
        id: room.id,
        name: room.name,
        game: room.game,
        playerCount: room.slots.size,
        maxPlayers: MAX_PLAYERS,
        slots: occupied,
        hostSlot: room.slots.has(1) ? 1 : occupied[0] || 1,
        createdAt: room.createdAt,
      });
    }
    list.sort((a, b) => b.createdAt - a.createdAt);
    return list;
  }

  broadcastRoomState(room) {
    if (!room || room.slots.size === 0) return;
    const occupied = [...room.slots.keys()].sort((a, b) => a - b);
    const hostSlot = room.slots.has(1) ? 1 : occupied[0] || 1;
    const base = {
      room: room.id,
      name: room.name,
      game: room.game,
      hostSlot,
      maxPlayers: MAX_PLAYERS,
      playerCount: room.slots.size,
      slots: occupied,
      createdAt: room.createdAt,
    };
    for (const [slot, entry] of room.slots.entries()) {
      this.safeSend(entry.ws, encodeJsonFrame(FRAME_ROOM_STATE, { ...base, mySlot: slot }));
    }
  }

  findFreeSlot(room) {
    if (!room) return 1;
    for (let s = 1; s <= MAX_PLAYERS; s++) {
      if (!room.slots.has(s)) return s;
    }
    return 0;
  }

  handleDisconnect(ws) {
    const meta = ws.deserializeAttachment();
    if (!meta || meta.rejected || !meta.roomId) return;

    const rooms = this.collectRoomMap(ws);
    const room = rooms.get(meta.roomId);
    if (!room || room.slots.size === 0) return;

    // Promote Slot 2 guest to Slot 1 if Host disconnected
    if (meta.slot === 1 && !room.slots.has(1)) {
      const nextSlot = [...room.slots.keys()].sort((a, b) => a - b)[0];
      if (nextSlot !== undefined) {
        const promoted = room.slots.get(nextSlot);
        room.slots.delete(nextSlot);
        promoted.meta.slot = 1;
        promoted.ws.serializeAttachment(promoted.meta);
        room.slots.set(1, promoted);
      }
    }

    this.broadcastRoomState(room);
  }

  async fetch(request) {
    const url = new URL(request.url);

    if (url.pathname === "/api/info") {
      const rooms = this.getRoomSummaries();
      return new Response(
        JSON.stringify({
          mode: "cloudflare-durable-object-hibernating",
          maxPlayers: MAX_PLAYERS,
          activeRooms: rooms.length,
          games: [...VALID_GAMES],
          defaultRoom: "RAIDEN",
        }),
        {
          status: 200,
          headers: { "Content-Type": "application/json; charset=utf-8", ...CORS_HEADERS },
        }
      );
    }

    if (url.pathname === "/api/rooms") {
      return new Response(JSON.stringify({ rooms: this.getRoomSummaries() }), {
        status: 200,
        headers: {
          "Content-Type": "application/json; charset=utf-8",
          "Cache-Control": "no-store",
          ...CORS_HEADERS,
        },
      });
    }

    const upgradeHeader = request.headers.get("Upgrade") || "";
    if (upgradeHeader.toLowerCase() !== "websocket") {
      return new Response("Expected WebSocket upgrade", { status: 426, headers: CORS_HEADERS });
    }

    const roomId = sanitizeRoomCode(url.searchParams.get("room"));
    const requestedName = url.searchParams.get("name");
    const requestedGame = sanitizeGame(url.searchParams.get("game"));

    const rooms = this.collectRoomMap();
    let room = rooms.get(roomId);

    const pair = new WebSocketPair();
    const [clientWs, serverWs] = Object.values(pair);

    const assignedSlot = this.findFreeSlot(room);
    if (assignedSlot === 0) {
      this.ctx.acceptWebSocket(serverWs);
      serverWs.serializeAttachment({ rejected: true });
      this.safeSend(
        serverWs,
        encodeReasonFrame(FRAME_REJECTED, `Room ${roomId} is full (2/2 pilots).`)
      );
      try {
        serverWs.close(1008, "Room full");
      } catch (_) {}
      return new Response(null, { status: 101, webSocket: clientWs });
    }

    const createdAt = room ? room.createdAt : Date.now();
    const roomName =
      assignedSlot === 1 && requestedName
        ? sanitizeRoomName(requestedName, roomId)
        : room
          ? room.name
          : sanitizeRoomName(requestedName, roomId);
    const roomGame =
      assignedSlot === 1 && url.searchParams.get("game")
        ? requestedGame
        : room
          ? room.game
          : requestedGame;

    if (!room) {
      room = {
        id: roomId,
        name: roomName,
        game: roomGame,
        createdAt,
        slots: new Map(),
      };
    } else {
      room.name = roomName;
      room.game = roomGame;
    }

    const meta = {
      roomId,
      slot: assignedSlot,
      roomName,
      game: roomGame,
      createdAt,
      joinedAt: Date.now(),
    };

    this.ctx.acceptWebSocket(serverWs);
    serverWs.serializeAttachment(meta);
    room.slots.set(assignedSlot, { ws: serverWs, meta });

    this.broadcastRoomState(room);
    return new Response(null, { status: 101, webSocket: clientWs });
  }

  async webSocketMessage(ws, message) {
    const meta = ws.deserializeAttachment();
    if (!meta || meta.rejected || !meta.roomId || !meta.slot) return;

    const bytes = toUint8Array(message);
    if (!bytes || bytes.length === 0) return;

    const frameType = bytes[0];
    const rooms = this.collectRoomMap();
    const activeRoom = rooms.get(meta.roomId);
    if (!activeRoom) return;

    if (frameType === FRAME_RELAY && bytes.length >= 2) {
      const targetSlot = bytes[1];
      const payload = bytes.subarray(2);
      const forwarded = new Uint8Array(2 + payload.length);
      forwarded[0] = FRAME_RELAY;
      forwarded[1] = meta.slot;
      forwarded.set(payload, 2);

      if (targetSlot === 0) {
        for (const [slot, entry] of activeRoom.slots.entries()) {
          if (slot !== meta.slot) {
            this.safeSend(entry.ws, forwarded);
          }
        }
      } else {
        const target = activeRoom.slots.get(targetSlot);
        if (target && targetSlot !== meta.slot) {
          this.safeSend(target.ws, forwarded);
        }
      }
    } else if (frameType === FRAME_UPDATE_ROOM && meta.slot === 1) {
      try {
        const obj = JSON.parse(new TextDecoder().decode(bytes.subarray(1)));
        const nextName = obj.name ? sanitizeRoomName(obj.name, activeRoom.id) : activeRoom.name;
        const nextGame = obj.game ? sanitizeGame(obj.game) : activeRoom.game;
        activeRoom.name = nextName;
        activeRoom.game = nextGame;
        for (const entry of activeRoom.slots.values()) {
          entry.meta.roomName = nextName;
          entry.meta.game = nextGame;
          entry.ws.serializeAttachment(entry.meta);
        }
        this.broadcastRoomState(activeRoom);
      } catch (_) {}
    }
  }

  async webSocketClose(ws, code, reason) {
    try {
      ws.close(code, reason);
    } catch (_) {}
    this.handleDisconnect(ws);
  }

  async webSocketError(ws) {
    this.handleDisconnect(ws);
  }
}
