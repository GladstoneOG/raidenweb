/**
 * Raiden Anthology Web (raidenweb) — 2-Player Deterministic Lockstep Engine
 * =========================================================================
 * - Host = Slot 1 (P1 Red Fighter), Guest = Slot 2 (P2 Blue Fighter)
 * - Dual WebRTC DataChannels + CGNAT-proof Cloudflare DO WebSocket relay:
 *     * `raiden-fast`: Unordered, 0-retransmit DataChannel for 60 FPS input bundles
 *     * `raiden-reliable`: Ordered, reliable DataChannel for compressed savestates,
 *       game switches, and state-checksum heartbeats
 *     * Automatic fallback to Hibernating Cloudflare DO WS relay with 2-frame batching
 * - 100% Asyncify-safe: Every WASM savestate capture & load executes synchronously
 *   inside `onPreMainLoop()` with zero out-of-band `MainLoop.func` re-entrancy!
 * - Seamless Anthology Switching: Host switches Raiden / Raiden II / Raiden DX,
 *   Guest auto-boots the matching ROM, and Host streams a synchronized savestate.
 * - Order-independent 180-frame state checksum + RTT ping heartbeat.
 */

(function () {
  "use strict";

  // Outer Worker / Server framing (matches cloudflare_worker.js & server.js)
  const FRAME_RELAY = 0x01;
  const FRAME_ROOM_STATE = 0x02;
  const FRAME_UPDATE_ROOM = 0x03;
  const FRAME_REJECTED = 0xff;

  // Inner peer packet types
  const PKT_READY = 0x10;
  const PKT_RTC_SIGNAL = 0x11;
  const PKT_GAME_SWITCH = 0x12;
  const PKT_STATE_START = 0x20;
  const PKT_STATE_CHUNK = 0x21;
  const PKT_STATE_ACK = 0x22;
  const PKT_LOCKSTEP_GO = 0x23;
  const PKT_GUEST_INPUT = 0x30;
  const PKT_HOST_BUNDLE = 0x31;
  const PKT_HEARTBEAT = 0x40;
  const PKT_HEARTBEAT_PONG = 0x41;

  const STATE_CHUNK_SIZE = 16384; // 16 KiB chunks
  const BUFFER_HIGH_WATER = 262144; // 256 KiB backpressure threshold
  const RTC_ICE_SERVERS = [
    { urls: "stun:stun.cloudflare.com:3478" },
    { urls: "stun:stun.l.google.com:19302" },
  ];

  async function gzipCompress(u8) {
    const cs = new CompressionStream("gzip");
    const writer = cs.writable.getWriter();
    writer.write(u8);
    writer.close();
    const res = new Response(cs.readable);
    return new Uint8Array(await res.arrayBuffer());
  }

  async function gzipDecompress(u8) {
    const ds = new DecompressionStream("gzip");
    const writer = ds.writable.getWriter();
    writer.write(u8);
    writer.close();
    const res = new Response(ds.readable);
    return new Uint8Array(await res.arrayBuffer());
  }

  function createNetEngine(opts) {
    const {
      getRelayBaseUrl,
      getGameId,
      isEmulatorReady,
      captureSaveState,
      queueLoadSaveState,
      getStateChecksum,
      sampleLocalInput,
      applyPortInput,
      resetAllPorts,
      getCoreFrameCount,
      onStatusChange,
      onSyncProgress,
      onToast,
      onRemoteGameSwitch,
    } = opts;

    const urlParams = new URLSearchParams(window.location.search);
    const forceNoWebRTC = urlParams.get("webrtc") === "0";

    let ws = null;
    let roomId = null;
    let roomName = "";
    let roomGame = "";
    let mySlot = 0; // 0 = offline, 1 = Host (P1), 2 = Guest (P2)
    let activeSlots = [];

    let inputDelay = 2; // Default 2 frames (~33ms)
    let lockstepActive = false;
    let syncInProgress = false;
    let driftWarning = false;

    // Asyncify-safe main-loop sync state machine:
    //   "idle"                -> normal execution
    //   "host_want_capture"   -> next onPreMainLoop captures state, queues reload, runs 1 flush frame
    //   "host_flushing"       -> flush frame completed; begin streaming compressed state
    //   "guest_want_load"     -> next onPreMainLoop queues load of pendingGuestRawState, runs 1 flush frame
    //   "guest_flushing"      -> flush frame completed; send PKT_STATE_ACK to Host
    let syncPhase = "idle";
    let pendingHostRawState = null;
    let pendingGuestRawState = null;
    let pendingGuestSyncId = 0;
    let pendingGuestInputDelay = 2;

    // Lockstep frame counters & queues
    let netFrame = 0;
    let lastScheduledFrame = 0;
    let lastCommittedBundleFrame = 0;
    let highestReceivedBundleFrame = 0;
    let lastSendMs = 0;

    // Smart WS relay batching trackers
    let lastWsSentHostBundleFrame = -1;
    let lastWsSentGuestFrame = -1;

    // Host state
    const peerInputs = { 1: new Map(), 2: new Map() };
    const bundles = new Map();
    let guestReportedFrame = 0;
    let guestReady = false;
    let guestSynced = false;
    let currentSyncId = 0;
    let activeSyncId = 0;
    let syncTimeoutTimer = null;

    // Guest state
    const guestLocalInputs = new Map();
    let hostReportedFrame = 0;
    let incomingSync = null;

    // Peer WebRTC link + RTT
    let rtcLink = null;
    let peerRttMs = 0;

    // Telemetry / drift check (order-independent)
    let lastHeartbeatFrame = 0;
    let baseCoreFrameCount = 0;
    const peerHashes = new Map();
    const localHashes = new Map();
    let localInputDigest = 0x811c9dc5;
    let lastHeartbeatDebug = null;

    function compareGuestHeartbeat(frame, hostHb, localHb) {
      if (!hostHb || !localHb) return;
      peerHashes.delete(frame);
      localHashes.delete(frame);
      const digestMismatch = hostHb.digest !== localHb.digest;
      const stateMismatch =
        hostHb.stateHash !== null &&
        hostHb.stateHash !== undefined &&
        localHb.stateHash !== null &&
        localHb.stateHash !== undefined &&
        hostHb.stateHash !== localHb.stateHash;
      lastHeartbeatDebug = {
        frame,
        hostDigest: hostHb.digest,
        localDigest: localHb.digest,
        hostStateHash: hostHb.stateHash,
        localStateHash: localHb.stateHash,
        digestMismatch,
        stateMismatch,
      };
      if (digestMismatch || stateMismatch) {
        driftWarning = true;
        sendReliableJson(1, PKT_HEARTBEAT, { syncId: activeSyncId, frame, mismatch: true });
        emitStatus();
      } else if (driftWarning) {
        driftWarning = false;
        sendReliableJson(1, PKT_HEARTBEAT, { syncId: activeSyncId, frame, mismatch: false });
        emitStatus();
      }
    }

    function getTransportSummary() {
      if (mySlot === 0) {
        return {
          mode: "solo",
          roomId: null,
          roomName: "",
          mySlot: 0,
          activeSlots: [],
          peerConnected: false,
          lockstepActive: false,
          syncInProgress: false,
          inputDelay,
          netFrame: 0,
          driftWarning: false,
          transport: "local",
          rtt: 0,
        };
      }
      const peerSlot = mySlot === 1 ? 2 : 1;
      const peerConnected = activeSlots.includes(peerSlot);
      const isP2P = Boolean(rtcLink && rtcLink.rtcOpen);
      return {
        mode: mySlot === 1 ? "host" : "guest",
        roomId,
        roomName,
        roomGame,
        mySlot,
        activeSlots: [...activeSlots],
        peerConnected,
        lockstepActive,
        syncInProgress,
        inputDelay,
        netFrame,
        driftWarning,
        lastHeartbeatDebug,
        transport: peerConnected ? (isP2P ? "p2p" : "relay") : "waiting",
        rtt: peerRttMs,
      };
    }

    function emitStatus() {
      if (onStatusChange) onStatusChange(getTransportSummary());
    }

    function sendWsRelay(targetSlot, innerBytes) {
      if (!ws || ws.readyState !== WebSocket.OPEN) return false;
      const out = new Uint8Array(2 + innerBytes.length);
      out[0] = FRAME_RELAY;
      out[1] = targetSlot & 0xff;
      out.set(innerBytes, 2);
      ws.send(out);
      return true;
    }

    function isPeerP2P() {
      return Boolean(rtcLink && rtcLink.rtcOpen && rtcLink.dc && rtcLink.dc.readyState === "open");
    }

    function sendReliableBytes(targetSlot, innerBytes) {
      if (
        rtcLink &&
        rtcLink.peerSlot === targetSlot &&
        rtcLink.reliableDc &&
        rtcLink.reliableDc.readyState === "open"
      ) {
        try {
          rtcLink.reliableDc.send(innerBytes);
          return "p2p";
        } catch (_) {}
      }
      sendWsRelay(targetSlot, innerBytes);
      return "relay";
    }

    function sendReliableJson(targetSlot, pktType, obj, forceWs = false) {
      const jsonBytes = new TextEncoder().encode(JSON.stringify(obj || {}));
      const inner = new Uint8Array(1 + jsonBytes.length);
      inner[0] = pktType;
      inner.set(jsonBytes, 1);
      if (forceWs) return sendWsRelay(targetSlot, inner);
      return sendReliableBytes(targetSlot, inner);
    }

    function sendFastToSlot(targetSlot, innerBytes) {
      if (
        rtcLink &&
        rtcLink.peerSlot === targetSlot &&
        rtcLink.rtcOpen &&
        rtcLink.dc &&
        rtcLink.dc.readyState === "open"
      ) {
        try {
          rtcLink.dc.send(innerBytes);
          return "p2p";
        } catch (_) {}
      }
      sendWsRelay(targetSlot, innerBytes);
      return "relay";
    }

    async function waitBackpressure() {
      let congested = false;
      if (rtcLink?.reliableDc?.readyState === "open") {
        if (rtcLink.reliableDc.bufferedAmount > BUFFER_HIGH_WATER) congested = true;
      } else if (ws && ws.bufferedAmount > BUFFER_HIGH_WATER) {
        congested = true;
      }
      if (congested) {
        await new Promise((r) => setTimeout(r, 8));
      }
    }

    function closeRtcLink() {
      if (!rtcLink) return;
      const old = rtcLink;
      rtcLink = null;
      peerRttMs = 0;
      try { old.dc?.close(); } catch (_) {}
      try { old.reliableDc?.close(); } catch (_) {}
      try { old.pc?.close(); } catch (_) {}
    }

    function ensureRtcLink(peerSlot, isInitiator) {
      if (forceNoWebRTC) return;
      if (rtcLink && rtcLink.peerSlot === peerSlot) return;
      closeRtcLink();

      const pc = new RTCPeerConnection({ iceServers: RTC_ICE_SERVERS });
      const entry = { peerSlot, pc, dc: null, reliableDc: null, rtcOpen: false };
      rtcLink = entry;

      const bindFastDc = (dc) => {
        entry.dc = dc;
        dc.binaryType = "arraybuffer";
        dc.onopen = () => {
          entry.rtcOpen = true;
          emitStatus();
          onToast?.(`⚡ P${peerSlot} upgraded to Direct WebRTC P2P`);
        };
        dc.onclose = () => {
          entry.rtcOpen = false;
          emitStatus();
        };
        dc.onerror = () => {
          entry.rtcOpen = false;
          emitStatus();
        };
        dc.onmessage = (ev) => {
          if (ev.data instanceof ArrayBuffer) {
            handleInnerPacket(peerSlot, new Uint8Array(ev.data));
          }
        };
      };

      const bindReliableDc = (dc) => {
        entry.reliableDc = dc;
        dc.binaryType = "arraybuffer";
        dc.onmessage = (ev) => {
          if (ev.data instanceof ArrayBuffer) {
            handleInnerPacket(peerSlot, new Uint8Array(ev.data));
          }
        };
      };

      pc.onicecandidate = (ev) => {
        if (ev.candidate) {
          sendReliableJson(
            peerSlot,
            PKT_RTC_SIGNAL,
            { type: "ice", candidate: ev.candidate.toJSON() },
            true
          );
        }
      };

      pc.onconnectionstatechange = () => {
        if (pc.connectionState === "failed" || pc.connectionState === "closed") {
          entry.rtcOpen = false;
          emitStatus();
        }
      };

      if (isInitiator) {
        const fastDc = pc.createDataChannel("raiden-fast", {
          ordered: false,
          maxRetransmits: 0,
        });
        bindFastDc(fastDc);
        const relDc = pc.createDataChannel("raiden-reliable", {
          ordered: true,
        });
        bindReliableDc(relDc);

        pc.createOffer()
          .then((offer) => pc.setLocalDescription(offer))
          .then(() => {
            sendReliableJson(
              peerSlot,
              PKT_RTC_SIGNAL,
              { type: "offer", sdp: pc.localDescription },
              true
            );
          })
          .catch(() => {});
      } else {
        pc.ondatachannel = (ev) => {
          if (ev.channel.label === "raiden-reliable") {
            bindReliableDc(ev.channel);
          } else {
            bindFastDc(ev.channel);
          }
        };
      }
    }

    async function handleRtcSignal(senderSlot, sig) {
      if (forceNoWebRTC) return;
      if (sig.type === "offer") {
        closeRtcLink();
        ensureRtcLink(senderSlot, false);
        if (!rtcLink) return;
        try {
          await rtcLink.pc.setRemoteDescription(new RTCSessionDescription(sig.sdp));
          const ans = await rtcLink.pc.createAnswer();
          await rtcLink.pc.setLocalDescription(ans);
          sendReliableJson(
            senderSlot,
            PKT_RTC_SIGNAL,
            { type: "answer", sdp: rtcLink.pc.localDescription },
            true
          );
        } catch (_) {}
      } else if (sig.type === "answer") {
        if (!rtcLink) return;
        try {
          await rtcLink.pc.setRemoteDescription(new RTCSessionDescription(sig.sdp));
        } catch (_) {}
      } else if (sig.type === "ice" && sig.candidate) {
        if (!rtcLink) return;
        try {
          await rtcLink.pc.addIceCandidate(new RTCIceCandidate(sig.candidate));
        } catch (_) {}
      }
    }

    function resetLockstepState(newDelay = inputDelay) {
      inputDelay = Math.max(1, Math.min(6, newDelay | 0));
      netFrame = 0;
      lastScheduledFrame = inputDelay;
      lastCommittedBundleFrame = inputDelay;
      highestReceivedBundleFrame = inputDelay;
      hostReportedFrame = 0;
      guestReportedFrame = 0;
      lastWsSentHostBundleFrame = -1;
      lastWsSentGuestFrame = -1;
      driftWarning = false;
      localInputDigest = 0x811c9dc5;
      lastHeartbeatFrame = 0;
      baseCoreFrameCount = getCoreFrameCount ? getCoreFrameCount() : 0;
      peerHashes.clear();
      localHashes.clear();

      peerInputs[1].clear();
      peerInputs[2].clear();
      bundles.clear();
      guestLocalInputs.clear();

      for (let f = 0; f <= inputDelay; f++) {
        peerInputs[1].set(f, 0);
        peerInputs[2].set(f, 0);
        bundles.set(f, [0, 0]);
        guestLocalInputs.set(f, 0);
      }

      resetAllPorts();
    }

    function buildGuestInputPacket(currFrame, upToFrame, fullRecovery) {
      const minStart = fullRecovery
        ? Math.max(0, Math.min(hostReportedFrame, upToFrame - 5))
        : Math.max(0, upToFrame - 5);
      const startFrame = Math.max(minStart, upToFrame - 23);
      const count = Math.max(1, Math.min(24, upToFrame - startFrame + 1));

      const buf = new ArrayBuffer(10 + count * 2);
      const view = new DataView(buf);
      view.setUint8(0, PKT_GUEST_INPUT);
      view.setUint32(1, currFrame >>> 0, true);
      view.setUint32(5, startFrame >>> 0, true);
      view.setUint8(9, count);

      let fallback = guestLocalInputs.get(upToFrame) ?? 0;
      for (let i = 0; i < count; i++) {
        const val = guestLocalInputs.get(startFrame + i);
        if (val !== undefined) fallback = val;
        view.setUint16(10 + i * 2, (val !== undefined ? val : fallback) & 0xffff, true);
      }
      return new Uint8Array(buf);
    }

    function buildHostBundlePacket(currFrame, startFrame, count) {
      const buf = new ArrayBuffer(10 + count * 4);
      const view = new DataView(buf);
      view.setUint8(0, PKT_HOST_BUNDLE);
      view.setUint32(1, currFrame >>> 0, true);
      view.setUint32(5, startFrame >>> 0, true);
      view.setUint8(9, count);

      for (let i = 0; i < count; i++) {
        const b = bundles.get(startFrame + i) || [0, 0];
        const off = 10 + i * 4;
        view.setUint16(off, b[0] & 0xffff, true);
        view.setUint16(off + 2, b[1] & 0xffff, true);
      }
      return new Uint8Array(buf);
    }

    function sendHostBundlesToGuest(forceImmediate = false) {
      if (mySlot !== 1 || !guestSynced) return;
      const upTo = lastCommittedBundleFrame;
      if (upTo < 0) return;

      const p2p = isPeerP2P();
      if (!p2p && !forceImmediate) {
        const unsent = upTo - lastWsSentHostBundleFrame;
        const nearStall = upTo <= guestReportedFrame + 1;
        if (unsent < 2 && !nearStall) return;
      }

      const desiredStart = forceImmediate
        ? Math.max(0, Math.min(guestReportedFrame, upTo - 5))
        : Math.max(0, upTo - 5);
      const startFrame = Math.max(desiredStart, upTo - 23);
      const count = Math.max(1, Math.min(24, upTo - startFrame + 1));
      const pkt = buildHostBundlePacket(netFrame, startFrame, count);
      const via = sendFastToSlot(2, pkt);
      if (via === "relay") lastWsSentHostBundleFrame = upTo;
      lastSendMs = performance.now();
    }

    function tryCommitHostBundles() {
      if (mySlot !== 1) return false;
      let committedAny = false;
      while (true) {
        const nextF = lastCommittedBundleFrame + 1;
        const p1 = peerInputs[1].get(nextF);
        const p2 = peerInputs[2].get(nextF);
        if (p1 === undefined || p2 === undefined) break;

        bundles.set(nextF, [p1, p2]);
        lastCommittedBundleFrame = nextF;
        committedAny = true;
      }
      return committedAny;
    }

    // Request a state sync; actual WASM capture + reload runs safely inside onPreMainLoop()
    function hostBroadcastSaveState() {
      if (mySlot !== 1 || !isEmulatorReady() || syncInProgress) return;
      if (!guestReady || !activeSlots.includes(2)) {
        onToast?.("Waiting for Player 2 to finish loading the ROM...");
        return;
      }

      syncInProgress = true;
      lockstepActive = false;
      driftWarning = false;
      guestSynced = false;
      currentSyncId = (currentSyncId + 1) & 0xffff;
      if (currentSyncId === 0) currentSyncId = 1;
      syncPhase = "host_want_capture";
      pendingHostRawState = null;
      emitStatus();
      onSyncProgress?.("Capturing Seibu Arcade state...", 10);
    }

    async function streamCapturedHostState(rawState, syncId) {
      try {
        onSyncProgress?.(`Compressing ${(rawState.byteLength / 1024).toFixed(0)} KiB arcade state...`, 25);
        const compressed = await gzipCompress(rawState);
        if (!syncInProgress || mySlot !== 1 || syncId !== currentSyncId) return;

        const totalChunks = Math.ceil(compressed.byteLength / STATE_CHUNK_SIZE);
        const startMeta = {
          syncId,
          game: getGameId?.() || "raidenu",
          rawSize: rawState.byteLength,
          compressedSize: compressed.byteLength,
          totalChunks,
          inputDelay,
        };
        sendReliableJson(2, PKT_STATE_START, startMeta);

        for (let idx = 0; idx < totalChunks; idx++) {
          if (!syncInProgress || mySlot !== 1 || syncId !== currentSyncId) return;
          const slice = compressed.subarray(idx * STATE_CHUNK_SIZE, (idx + 1) * STATE_CHUNK_SIZE);
          const inner = new Uint8Array(5 + slice.byteLength);
          inner[0] = PKT_STATE_CHUNK;
          inner[1] = syncId & 0xff;
          inner[2] = (syncId >> 8) & 0xff;
          inner[3] = idx & 0xff;
          inner[4] = (idx >> 8) & 0xff;
          inner.set(slice, 5);
          sendReliableBytes(2, inner);

          if ((idx & 3) === 3 || idx === totalChunks - 1) {
            const pct = 30 + Math.round(((idx + 1) / totalChunks) * 62);
            onSyncProgress?.(`Streaming state to Wingman (P2)... ${pct}%`, pct);
            await waitBackpressure();
            await new Promise((r) => setTimeout(r, 1));
          }
        }

        onSyncProgress?.("Waiting for Wingman (P2) lock-in...", 96);
        clearTimeout(syncTimeoutTimer);
        syncTimeoutTimer = setTimeout(() => {
          if (!syncInProgress || syncId !== currentSyncId) return;
          syncInProgress = false;
          syncPhase = "idle";
          guestSynced = false;
          lockstepActive = false;
          onSyncProgress?.(null, 0);
          emitStatus();
          onToast?.("⚠️ Sync timed out — click Sync to retry.");
        }, 20000);
      } catch (err) {
        console.error("[RaidenNet] State stream failed:", err);
        syncInProgress = false;
        syncPhase = "idle";
        onSyncProgress?.(null, 0);
        emitStatus();
        onToast?.("⚠️ State sync failed — click Sync to retry.");
      }
    }

    function finishHostSync() {
      clearTimeout(syncTimeoutTimer);
      syncInProgress = false;
      syncPhase = "idle";
      activeSyncId = currentSyncId;
      guestSynced = true;
      lockstepActive = true;
      driftWarning = false;
      onSyncProgress?.(null, 0);
      sendReliableJson(2, PKT_LOCKSTEP_GO, {
        syncId: currentSyncId,
        inputDelay,
      });
      emitStatus();
      onToast?.("🚀 2-Player Co-op Locked In! Insert Coin & Start!");
    }

    async function handleGuestStateComplete() {
      const inc = incomingSync;
      incomingSync = null;
      if (!inc) return;
      try {
        onSyncProgress?.("Decompressing Host arcade state...", 92);
        const merged = new Uint8Array(inc.compressedSize);
        let offset = 0;
        for (let i = 0; i < inc.totalChunks; i++) {
          merged.set(inc.chunks[i], offset);
          offset += inc.chunks[i].byteLength;
        }
        const raw = await gzipDecompress(merged);
        if (mySlot !== 2 || !syncInProgress) return;

        // Hand off to onPreMainLoop() so fnLoadState runs safely between frames (Asyncify-safe!)
        pendingGuestRawState = raw;
        pendingGuestSyncId = inc.syncId;
        pendingGuestInputDelay = inc.inputDelay || 2;
        syncPhase = "guest_want_load";
        onSyncProgress?.("Applying Host arcade state...", 96);
      } catch (err) {
        console.error("[RaidenNet] Failed to decompress host savestate:", err);
        syncInProgress = false;
        syncPhase = "idle";
        onSyncProgress?.(null, 0);
        emitStatus();
        onToast?.("⚠️ Failed to apply Host arcade state.");
      }
    }

    function computeCoreStateHash() {
      if (getStateChecksum) {
        const c = getStateChecksum();
        if (c !== null && c !== undefined) return c >>> 0;
      }
      return null;
    }

    function handleInnerPacket(senderSlot, inner) {
      if (!inner || inner.length === 0) return;
      const pktType = inner[0];

      if (pktType === PKT_RTC_SIGNAL) {
        try {
          const sig = JSON.parse(new TextDecoder().decode(inner.subarray(1)));
          handleRtcSignal(senderSlot, sig);
        } catch (_) {}
        return;
      }

      if (pktType === PKT_READY && mySlot === 1 && senderSlot === 2) {
        try {
          const msg = JSON.parse(new TextDecoder().decode(inner.subarray(1)));
          const myGame = getGameId?.() || "raidenu";
          if (msg.game && msg.game !== myGame) {
            sendReliableJson(2, PKT_GAME_SWITCH, { game: myGame });
            return;
          }
          guestReady = true;
          ensureRtcLink(2, true);
          if (isEmulatorReady() && !syncInProgress) {
            setTimeout(() => hostBroadcastSaveState(), 250);
          }
        } catch (_) {}
        return;
      }

      if (pktType === PKT_GAME_SWITCH && mySlot === 2 && senderSlot === 1) {
        try {
          const msg = JSON.parse(new TextDecoder().decode(inner.subarray(1)));
          if (msg.game && msg.game !== getGameId?.()) {
            lockstepActive = false;
            syncInProgress = false;
            syncPhase = "idle";
            incomingSync = null;
            pendingGuestRawState = null;
            onSyncProgress?.(null, 0);
            emitStatus();
            onRemoteGameSwitch?.(msg.game);
          }
        } catch (_) {}
        return;
      }

      if (pktType === PKT_STATE_START && mySlot === 2 && senderSlot === 1) {
        try {
          const meta = JSON.parse(new TextDecoder().decode(inner.subarray(1)));
          if (meta.game && meta.game !== getGameId?.()) {
            onRemoteGameSwitch?.(meta.game);
            return;
          }
          syncInProgress = true;
          lockstepActive = false;
          syncPhase = "idle";
          pendingGuestRawState = null;
          incomingSync = {
            syncId: meta.syncId,
            rawSize: meta.rawSize,
            compressedSize: meta.compressedSize,
            totalChunks: meta.totalChunks,
            inputDelay: meta.inputDelay || 2,
            received: 0,
            chunks: new Array(meta.totalChunks),
          };
          emitStatus();
          onSyncProgress?.(
            `Receiving Host state (${(meta.compressedSize / 1024).toFixed(0)} KiB)... 0%`,
            5
          );
        } catch (_) {}
        return;
      }

      if (pktType === PKT_STATE_CHUNK && mySlot === 2 && senderSlot === 1 && incomingSync) {
        if (inner.length < 5) return;
        const sid = inner[1] | (inner[2] << 8);
        const idx = inner[3] | (inner[4] << 8);
        if (sid !== incomingSync.syncId || idx >= incomingSync.totalChunks) return;
        if (!incomingSync.chunks[idx]) {
          incomingSync.chunks[idx] = inner.slice(5);
          incomingSync.received++;
          if ((incomingSync.received & 3) === 0 || incomingSync.received === incomingSync.totalChunks) {
            const pct = Math.round((incomingSync.received / incomingSync.totalChunks) * 88);
            onSyncProgress?.(`Receiving Host state... ${pct}%`, pct);
          }
          if (incomingSync.received >= incomingSync.totalChunks) {
            handleGuestStateComplete();
          }
        }
        return;
      }

      if (pktType === PKT_STATE_ACK && mySlot === 1 && senderSlot === 2) {
        try {
          const ack = JSON.parse(new TextDecoder().decode(inner.subarray(1)));
          if (ack.syncId === currentSyncId) {
            finishHostSync();
          }
        } catch (_) {}
        return;
      }

      if (pktType === PKT_LOCKSTEP_GO && mySlot === 2 && senderSlot === 1) {
        try {
          const go = JSON.parse(new TextDecoder().decode(inner.subarray(1)));
          activeSyncId = go.syncId || pendingGuestSyncId || 0;
          inputDelay = go.inputDelay || inputDelay;
          syncInProgress = false;
          syncPhase = "idle";
          lockstepActive = true;
          driftWarning = false;
          onSyncProgress?.(null, 0);
          emitStatus();
          onToast?.("🚀 Joined as Player 2 (Blue Fighter) — Press Coin & Start!");
        } catch (_) {}
        return;
      }

      if (pktType === PKT_GUEST_INPUT && mySlot === 1 && senderSlot === 2 && guestSynced) {
        if (inner.length < 10) return;
        const view = new DataView(inner.buffer, inner.byteOffset, inner.byteLength);
        const gCurr = view.getUint32(1, true);
        const startF = view.getUint32(5, true);
        const count = view.getUint8(9);
        if (gCurr > guestReportedFrame) guestReportedFrame = gCurr;

        const map = peerInputs[2];
        for (let i = 0; i < count; i++) {
          const off = 10 + i * 2;
          if (off + 2 > inner.byteLength) break;
          const f = startF + i;
          if (!map.has(f)) {
            map.set(f, view.getUint16(off, true));
          }
        }
        if (tryCommitHostBundles()) {
          sendHostBundlesToGuest(false);
        }
        return;
      }

      if (pktType === PKT_HOST_BUNDLE && mySlot === 2 && senderSlot === 1) {
        if (inner.length < 10) return;
        const view = new DataView(inner.buffer, inner.byteOffset, inner.byteLength);
        const hCurr = view.getUint32(1, true);
        const startF = view.getUint32(5, true);
        const count = view.getUint8(9);
        if (hCurr > hostReportedFrame) hostReportedFrame = hCurr;

        for (let i = 0; i < count; i++) {
          const off = 10 + i * 4;
          if (off + 4 > inner.byteLength) break;
          const f = startF + i;
          if (!bundles.has(f)) {
            bundles.set(f, [view.getUint16(off, true), view.getUint16(off + 2, true)]);
          }
          if (f > highestReceivedBundleFrame) highestReceivedBundleFrame = f;
        }
        return;
      }

      if (pktType === PKT_HEARTBEAT) {
        try {
          const hb = JSON.parse(new TextDecoder().decode(inner.subarray(1)));
          if (hb.syncId && activeSyncId && hb.syncId !== activeSyncId) return;
          if (mySlot === 2 && senderSlot === 1) {
            if (!lockstepActive || syncInProgress) return;
            const hostHb = { digest: hb.digest, stateHash: hb.stateHash };
            if (localHashes.has(hb.frame)) {
              compareGuestHeartbeat(hb.frame, hostHb, localHashes.get(hb.frame));
            } else {
              peerHashes.set(hb.frame, hostHb);
              if (peerHashes.size > 12) {
                const oldest = peerHashes.keys().next().value;
                peerHashes.delete(oldest);
              }
            }
            if (hb.ts) {
              sendReliableJson(1, PKT_HEARTBEAT_PONG, { ts: hb.ts });
            }
          } else if (mySlot === 1 && senderSlot === 2 && typeof hb.mismatch === "boolean") {
            if (!lockstepActive || syncInProgress) return;
            driftWarning = hb.mismatch;
            emitStatus();
          }
        } catch (_) {}
        return;
      }

      if (pktType === PKT_HEARTBEAT_PONG) {
        try {
          const pong = JSON.parse(new TextDecoder().decode(inner.subarray(1)));
          if (pong.ts && mySlot === 1) {
            peerRttMs = Math.max(1, Math.round(performance.now() - pong.ts));
            sendReliableJson(2, PKT_HEARTBEAT_PONG, { rtt: peerRttMs });
            emitStatus();
          } else if (pong.rtt && mySlot === 2 && senderSlot === 1) {
            peerRttMs = pong.rtt;
            emitStatus();
          }
        } catch (_) {}
      }
    }

    function handleRoomState(state) {
      const prevSlot = mySlot;
      const prevSlots = new Set(activeSlots);
      roomId = state.room;
      roomName = state.name;
      roomGame = state.game || "";
      mySlot = state.mySlot;
      activeSlots = state.slots || [];

      if (mySlot === 2 && roomGame && getGameId && roomGame !== getGameId()) {
        onRemoteGameSwitch?.(roomGame);
      }

      const peerSlot = mySlot === 1 ? 2 : 1;
      if (!activeSlots.includes(peerSlot)) {
        closeRtcLink();
      }

      if (mySlot === 1) {
        if (!activeSlots.includes(2)) {
          if (guestSynced || prevSlots.has(2)) {
            onToast?.("👋 Player 2 (Wingman) left the sortie.");
          }
          guestReady = false;
          guestSynced = false;
          lockstepActive = false;
          syncInProgress = false;
          syncPhase = "idle";
          onSyncProgress?.(null, 0);
        }
        if (prevSlot === 2) {
          closeRtcLink();
          syncInProgress = false;
          syncPhase = "idle";
          lockstepActive = false;
          guestReady = false;
          guestSynced = false;
          onSyncProgress?.(null, 0);
          onToast?.("👑 Host left — you are now Squadron Leader (Player 1)!");
        }
        if (activeSlots.includes(2) && !prevSlots.has(2)) {
          onToast?.(`🤝 Player 2 joined Sortie ${roomId}!`);
        }
      } else if (mySlot === 2 && prevSlot !== 2) {
        if (isEmulatorReady() && (!roomGame || roomGame === getGameId?.())) {
          sendReliableJson(1, PKT_READY, { game: getGameId?.() || "raidenu" });
        }
      }

      emitStatus();
    }

    function connectToRoom(targetRoomId, options = {}) {
      disconnect();
      const code =
        String(targetRoomId || "RAIDEN")
          .toUpperCase()
          .replace(/[^A-Z0-9_-]/g, "")
          .slice(0, 16) || "RAIDEN";

      const base = getRelayBaseUrl();
      const wsProto = base.startsWith("https://") ? "wss://" : "ws://";
      const wsHost = base.replace(/^https?:\/\//, "").replace(/\/+$/, "");
      const qs = new URLSearchParams({
        room: code,
        game: getGameId?.() || "raidenu",
      });
      if (options.name) qs.set("name", options.name);
      if (options.create) qs.set("create", "1");

      const wsUrl = `${wsProto}${wsHost}/ws?${qs.toString()}`;
      ws = new WebSocket(wsUrl);
      ws.binaryType = "arraybuffer";

      ws.onopen = () => {
        onToast?.(`🌐 Connected to Sortie ${code}`);
      };

      ws.onmessage = (ev) => {
        if (!(ev.data instanceof ArrayBuffer)) return;
        const bytes = new Uint8Array(ev.data);
        if (bytes.length === 0) return;

        const frameType = bytes[0];
        if (frameType === FRAME_ROOM_STATE) {
          try {
            const st = JSON.parse(new TextDecoder().decode(bytes.subarray(1)));
            handleRoomState(st);
          } catch (_) {}
        } else if (frameType === FRAME_RELAY && bytes.length >= 3) {
          const senderSlot = bytes[1];
          handleInnerPacket(senderSlot, bytes.subarray(2));
        } else if (frameType === FRAME_REJECTED) {
          const reason = new TextDecoder().decode(bytes.subarray(1));
          onToast?.(`❌ ${reason || "Could not join room"}`);
          disconnect();
        }
      };

      ws.onclose = () => {
        if (mySlot !== 0) {
          onToast?.("🔌 Disconnected from online sortie.");
        }
        cleanupLocalSession();
      };

      ws.onerror = () => {
        onToast?.("⚠️ Relay connection error.");
      };
    }

    function cleanupLocalSession() {
      clearTimeout(syncTimeoutTimer);
      closeRtcLink();
      ws = null;
      roomId = null;
      roomName = "";
      roomGame = "";
      mySlot = 0;
      activeSlots = [];
      guestReady = false;
      guestSynced = false;
      syncInProgress = false;
      syncPhase = "idle";
      pendingHostRawState = null;
      pendingGuestRawState = null;
      lockstepActive = false;
      driftWarning = false;
      incomingSync = null;
      onSyncProgress?.(null, 0);
      emitStatus();
    }

    function disconnect() {
      if (ws) {
        const old = ws;
        ws = null;
        try { old.close(); } catch (_) {}
      }
      cleanupLocalSession();
    }

    function notifyHostGameChanged(nextGameId) {
      if (mySlot !== 1 || !ws || ws.readyState !== WebSocket.OPEN) return;
      roomGame = nextGameId;
      lockstepActive = false;
      syncInProgress = false;
      syncPhase = "idle";
      driftWarning = false;
      activeSyncId = 0;
      guestReady = false;
      guestSynced = false;
      const payload = new TextEncoder().encode(
        JSON.stringify({ name: roomName, game: nextGameId })
      );
      const frame = new Uint8Array(1 + payload.length);
      frame[0] = FRAME_UPDATE_ROOM;
      frame.set(payload, 1);
      ws.send(frame);
      if (activeSlots.includes(2)) {
        sendReliableJson(2, PKT_GAME_SWITCH, { game: nextGameId });
      }
      emitStatus();
    }

    function notifyEmulatorBooted() {
      const g = getGameId?.() || "raidenu";
      if (mySlot === 2 && ws && ws.readyState === WebSocket.OPEN) {
        sendReliableJson(1, PKT_READY, { game: g });
      } else if (mySlot === 1 && guestReady && !syncInProgress) {
        setTimeout(() => hostBroadcastSaveState(), 250);
      }
    }

    function setInputDelay(frames) {
      inputDelay = Math.max(1, Math.min(6, Number(frames) || 2));
      emitStatus();
    }

    function mixDigest(frame, vec) {
      let h = localInputDigest ^ frame;
      h ^= vec[0] | (vec[1] << 16);
      h = Math.imul(h, 0x01000193) >>> 0;
      localInputDigest = h >>> 0;
    }

    function applyBundleAndAdvance(f, vec) {
      applyPortInput(0, vec[0]);
      applyPortInput(1, vec[1]);
      mixDigest(f, vec);

      if (f > 0 && f - lastHeartbeatFrame >= 180) {
        lastHeartbeatFrame = f;
        const relCoreF = ((getCoreFrameCount ? getCoreFrameCount() : 0) - baseCoreFrameCount) >>> 0;
        const digest = (localInputDigest ^ relCoreF) >>> 0;
        const stateHash = computeCoreStateHash();
        if (mySlot === 1 && guestSynced) {
          sendReliableJson(2, PKT_HEARTBEAT, {
            syncId: activeSyncId,
            frame: f,
            digest,
            stateHash,
            ts: performance.now(),
          });
        } else if (mySlot === 2) {
          const localHb = { digest, stateHash };
          if (peerHashes.has(f)) {
            compareGuestHeartbeat(f, peerHashes.get(f), localHb);
          } else {
            localHashes.set(f, localHb);
            if (localHashes.size > 12) {
              const oldest = localHashes.keys().next().value;
              localHashes.delete(oldest);
            }
          }
        }
      }

      if (f > 240) {
        bundles.delete(f - 240);
        peerInputs[1].delete(f - 240);
        peerInputs[2].delete(f - 240);
        guestLocalInputs.delete(f - 240);
      }

      netFrame = f + 1;
    }

    function onPreMainLoop() {
      if (!isEmulatorReady()) return true;

      // 1. Asyncify-safe savestate capture & 1-frame flush state machine
      if (syncPhase === "host_want_capture") {
        const raw = captureSaveState();
        if (!raw) {
          syncPhase = "idle";
          syncInProgress = false;
          onSyncProgress?.(null, 0);
          emitStatus();
          onToast?.("⚠️ Couldn't capture arcade state yet — try again.");
          return true;
        }
        pendingHostRawState = raw;
        resetAllPorts();
        queueLoadSaveState(raw);
        syncPhase = "host_flushing";
        // Let this 1 normal RetroArch tick execute `task_load_handler` cleanly!
        return true;
      }

      if (syncPhase === "host_flushing") {
        syncPhase = "idle";
        const raw = pendingHostRawState;
        pendingHostRawState = null;
        resetLockstepState(inputDelay);
        if (raw) {
          streamCapturedHostState(raw, currentSyncId);
        }
        return false;
      }

      if (syncPhase === "guest_want_load") {
        const raw = pendingGuestRawState;
        pendingGuestRawState = null;
        if (!raw) {
          syncPhase = "idle";
          return false;
        }
        resetAllPorts();
        queueLoadSaveState(raw);
        syncPhase = "guest_flushing";
        // Let this 1 normal RetroArch tick execute `task_load_handler` cleanly!
        return true;
      }

      if (syncPhase === "guest_flushing") {
        syncPhase = "idle";
        resetLockstepState(pendingGuestInputDelay);
        sendReliableJson(1, PKT_STATE_ACK, { syncId: pendingGuestSyncId });
        onSyncProgress?.("Waiting for Host launch signal...", 98);
        return false;
      }

      // 2. Offline / Solo / Host waiting for Wingman (supports Local 2P too!)
      if (mySlot === 0 || (mySlot === 1 && !syncInProgress && !guestSynced)) {
        applyPortInput(0, sampleLocalInput(0, true, null));
        applyPortInput(1, sampleLocalInput(1, true, null));
        return true;
      }

      // 3. Paused while state sync is in flight
      if (syncInProgress || !lockstepActive) {
        return false;
      }

      // 4. Deterministic 2P Lockstep Tick
      const f = netFrame;
      const targetFrame = f + inputDelay;

      if (mySlot === 1) {
        if (lastScheduledFrame < targetFrame) {
          for (let sf = lastScheduledFrame + 1; sf <= targetFrame; sf++) {
            peerInputs[1].set(sf, sampleLocalInput(0, true, sf));
          }
          lastScheduledFrame = targetFrame;
          if (tryCommitHostBundles()) {
            sendHostBundlesToGuest(false);
          }
        }

        const bundle = bundles.get(f);
        if (!bundle) {
          if (performance.now() - lastSendMs > 20) {
            sendHostBundlesToGuest(true);
          }
          return false;
        }

        applyBundleAndAdvance(f, bundle);
        return true;
      } else {
        if (lastScheduledFrame < targetFrame) {
          for (let sf = lastScheduledFrame + 1; sf <= targetFrame; sf++) {
            guestLocalInputs.set(sf, sampleLocalInput(0, true, sf));
          }
          lastScheduledFrame = targetFrame;

          const p2p = isPeerP2P();
          const unsent = targetFrame - lastWsSentGuestFrame;
          const nearStall = targetFrame <= hostReportedFrame + inputDelay;
          if (p2p || unsent >= 2 || nearStall) {
            const pkt = buildGuestInputPacket(f, targetFrame, false);
            const via = sendFastToSlot(1, pkt);
            if (via === "relay") lastWsSentGuestFrame = targetFrame;
            lastSendMs = performance.now();
          }
        }

        const bundle = bundles.get(f);
        if (!bundle) {
          if (performance.now() - lastSendMs > 20) {
            const pkt = buildGuestInputPacket(f, lastScheduledFrame, true);
            const via = sendFastToSlot(1, pkt);
            if (via === "relay") lastWsSentGuestFrame = lastScheduledFrame;
            lastSendMs = performance.now();
          }
          return false;
        }

        applyBundleAndAdvance(f, bundle);
        return true;
      }
    }

    return {
      connectToRoom,
      disconnect,
      hostBroadcastSaveState,
      notifyHostGameChanged,
      notifyEmulatorBooted,
      setInputDelay,
      onPreMainLoop,
      getStatus: getTransportSummary,
    };
  }

  window.RaidenNet = { createNetEngine };
})();
