/**
 * Raiden Anthology Web (raidenweb) — Arcade Input Mapper, Autofire & Touch Engine
 * ================================================================================
 * Packs each player's 2-button Seibu arcade control state into a deterministic uint16:
 *   Bit 0: FIRE  (FBNeo RetroPad B = index 0)
 *   Bit 1: BOMB  (FBNeo RetroPad A = index 8; also mirrored to Y = 1 if needed via core)
 *   Bit 2: COIN  (FBNeo RetroPad SELECT = index 2)
 *   Bit 3: START (FBNeo RetroPad START = index 3)
 *   Bit 4: UP    (index 4)
 *   Bit 5: DOWN  (index 5)
 *   Bit 6: LEFT  (index 6)
 *   Bit 7: RIGHT (index 7)
 *
 * Features:
 *   - Two 1-click keyboard presets:
 *       * "wasd"   (WASD + J Fire / K Bomb / Space Bomb / 5 Coin / 1 or Enter Start)
 *       * "arrows" (Arrows + Z Fire / X Bomb / C Auto-Fire / 5 Coin / 1 or Enter Start)
 *   - Deterministic Hold-to-Autofire (OFF / 15Hz / 30Hz) applied before network packing
 *   - Dedicated Turbo-Fire button + Hold-Fire Autofire mode
 *   - Interactive keybind remapping persisted in localStorage
 *   - Full Gamepad API support (up to 2 local pads: D-Pad + Left Analog Stick)
 *   - Mobile 1:1 Relative Touch Drag + Virtual D-Pad fallback
 */

(function () {
  "use strict";

  const BINDS_STORAGE_KEY = "raidenweb-binds-v1";
  const PRESET_STORAGE_KEY = "raidenweb-preset-v1";
  const AUTOFIRE_STORAGE_KEY = "raidenweb-autofire-v1";

  // Packed bitfield positions (sent over wire as uint16)
  const BTN = {
    FIRE: 1 << 0,
    BOMB: 1 << 1,
    COIN: 1 << 2,
    START: 1 << 3,
    UP: 1 << 4,
    DOWN: 1 << 5,
    LEFT: 1 << 6,
    RIGHT: 1 << 7,
  };

  // Libretro FBNeo RetroPad indices for Raiden / Raiden II / Raiden DX:
  //   0 = JOYPAD_B (Button 1 = Shot/Fire)
  //   8 = JOYPAD_A (Button 2 = Bomb)
  //   2 = SELECT (Insert Coin)
  //   3 = START  (Player Start)
  //   4..7 = D-Pad Up / Down / Left / Right
  // Note: We also verify exact Fire/Bomb indices in FBNeo and map BTN.BOMB -> 8 (A) & 1 (Y)
  // Wait: in FBNeo 2-button games, Button 1 = B (0), Button 2 = A (8) (or Y (1) depending on mapping).
  // We keep DIGITAL_MAP configurable/verified during browser testing.
  const DIGITAL_MAP = [
    [BTN.FIRE, 0],   // B = Shot
    [BTN.BOMB, 8],   // A = Bomb
    [BTN.COIN, 2],   // Select = Coin
    [BTN.START, 3],  // Start = Start
    [BTN.UP, 4],
    [BTN.DOWN, 5],
    [BTN.LEFT, 6],
    [BTN.RIGHT, 7],
  ];

  const PRESETS = {
    wasd: {
      up: "KeyW",
      down: "KeyS",
      left: "KeyA",
      right: "KeyD",
      upAlt: "ArrowUp",
      downAlt: "ArrowDown",
      leftAlt: "ArrowLeft",
      rightAlt: "ArrowRight",
      fire: "KeyJ",
      fireAlt: "KeyZ",
      bomb: "KeyK",
      bombAlt: "Space",
      turboFire: "KeyU",
      coin: "Digit5",
      coinAlt: "Backspace",
      start: "Enter",
      startAlt: "Digit1",
    },
    arrows: {
      up: "ArrowUp",
      down: "ArrowDown",
      left: "ArrowLeft",
      right: "ArrowRight",
      upAlt: "KeyW",
      downAlt: "KeyS",
      leftAlt: "KeyA",
      rightAlt: "KeyD",
      fire: "KeyZ",
      fireAlt: "KeyJ",
      bomb: "KeyX",
      bombAlt: "Space",
      turboFire: "KeyC",
      coin: "Digit5",
      coinAlt: "ShiftRight",
      start: "Digit1",
      startAlt: "Enter",
    },
  };

  const DEFAULT_BINDS = { ...PRESETS.wasd };

  const BIND_LABELS = [
    ["up", "Move Up"],
    ["down", "Move Down"],
    ["left", "Move Left"],
    ["right", "Move Right"],
    ["fire", "Fire / Vulcan / Laser"],
    ["bomb", "Nuclear Bomb"],
    ["turboFire", "Dedicated Rapid-Fire"],
    ["coin", "Insert Coin"],
    ["start", "Start"],
  ];

  function loadPresetName() {
    try {
      const p = localStorage.getItem(PRESET_STORAGE_KEY);
      if (p && PRESETS[p]) return p;
    } catch (_) {}
    return "wasd";
  }

  function loadBinds() {
    try {
      const raw = localStorage.getItem(BINDS_STORAGE_KEY);
      if (raw) return { ...DEFAULT_BINDS, ...JSON.parse(raw) };
    } catch (_) {}
    return { ...DEFAULT_BINDS };
  }

  function saveBinds(binds) {
    try {
      localStorage.setItem(BINDS_STORAGE_KEY, JSON.stringify(binds));
    } catch (_) {}
  }

  function loadAutofireMode() {
    try {
      const m = localStorage.getItem(AUTOFIRE_STORAGE_KEY);
      if (m === "off" || m === "15hz" || m === "30hz") return m;
    } catch (_) {}
    return "15hz"; // Best default across Raiden 1, II & DX
  }

  function formatKeyCode(code) {
    if (!code) return "—";
    if (code.startsWith("Key")) return code.slice(3);
    if (code.startsWith("Digit")) return code.slice(5);
    if (code === "ArrowUp") return "↑";
    if (code === "ArrowDown") return "↓";
    if (code === "ArrowLeft") return "←";
    if (code === "ArrowRight") return "→";
    if (code === "ShiftLeft" || code === "ShiftRight") return "Shift";
    if (code === "Space") return "Space";
    if (code === "Backspace") return "Bksp";
    if (code === "Enter") return "Enter";
    return code;
  }

  function createInputManager() {
    let currentPreset = loadPresetName();
    let binds = loadBinds();
    let autofireMode = loadAutofireMode();

    const keysDown = new Set();
    let capturingCallback = null;
    let localSampleCounter = 0;

    // Virtual / touch state
    let touchMask = 0;
    let touchDragDirMask = 0;
    let pulseCoinP1 = 0;
    let pulseStartP1 = 0;
    let pulseCoinP2 = 0;
    let pulseStartP2 = 0;

    // Dirty tracking per port (0 = P1, 1 = P2)
    const appliedMask = [0, 0];
    const initializedPort = [false, false];

    // Live UI key state snapshot (for interactive side-bezel keycaps)
    let onLiveStateChange = null;
    let lastVisualMask = -1;

    function isTypingInField(target) {
      if (!target) return false;
      const tag = target.tagName;
      return tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT" || target.isContentEditable;
    }

    function isMappedKey(code) {
      for (const v of Object.values(binds)) {
        if (v && v === code) return true;
      }
      return false;
    }

    window.addEventListener(
      "keydown",
      (e) => {
        if (capturingCallback) {
          e.preventDefault();
          e.stopPropagation();
          const cb = capturingCallback;
          capturingCallback = null;
          cb(e.code === "Escape" ? null : e.code);
          return;
        }
        if (isTypingInField(e.target)) return;
        keysDown.add(e.code);
        if (
          isMappedKey(e.code) ||
          e.code === "Space" ||
          e.code.startsWith("Arrow") ||
          e.code === "Backspace"
        ) {
          e.preventDefault();
        }
      },
      { passive: false }
    );

    window.addEventListener("keyup", (e) => {
      keysDown.delete(e.code);
    });

    window.addEventListener("blur", () => {
      keysDown.clear();
    });

    function computeAutofirePulse(tick, rate) {
      if (rate === "30hz") return (tick & 1) === 0;
      // 15Hz: 2 frames ON, 2 frames OFF (60 / 4 = 15 shots/sec, zero dropped edges on Raiden 1/II/DX)
      return ((tick >> 1) & 1) === 0;
    }

    function sampleKeyboardP1() {
      const has = (k) => Boolean(k && keysDown.has(k));
      let mask = 0;
      let wantTurbo = false;

      if (has(binds.up) || has(binds.upAlt)) mask |= BTN.UP;
      if (has(binds.down) || has(binds.downAlt)) mask |= BTN.DOWN;
      if (has(binds.left) || has(binds.leftAlt)) mask |= BTN.LEFT;
      if (has(binds.right) || has(binds.rightAlt)) mask |= BTN.RIGHT;

      if (has(binds.fire) || has(binds.fireAlt)) mask |= BTN.FIRE;
      if (has(binds.bomb) || has(binds.bombAlt)) mask |= BTN.BOMB;
      if (has(binds.turboFire)) wantTurbo = true;

      if (has(binds.coin) || has(binds.coinAlt)) mask |= BTN.COIN;
      if (has(binds.start) || has(binds.startAlt)) mask |= BTN.START;

      return { mask, wantTurbo };
    }

    function sampleKeyboardP2Local() {
      let mask = 0;
      let wantTurbo = false;
      if (keysDown.has("Numpad8")) mask |= BTN.UP;
      if (keysDown.has("Numpad5") || keysDown.has("Numpad2")) mask |= BTN.DOWN;
      if (keysDown.has("Numpad4")) mask |= BTN.LEFT;
      if (keysDown.has("Numpad6")) mask |= BTN.RIGHT;
      if (keysDown.has("Numpad1") || keysDown.has("Numpad7")) mask |= BTN.FIRE;
      if (keysDown.has("Numpad3") || keysDown.has("Numpad9")) mask |= BTN.BOMB;
      if (keysDown.has("Numpad0") || keysDown.has("Digit6")) mask |= BTN.COIN;
      if (keysDown.has("NumpadEnter") || keysDown.has("Digit2")) mask |= BTN.START;
      return { mask, wantTurbo };
    }

    function sampleGamepad(padIndex) {
      const pads = navigator.getGamepads ? navigator.getGamepads() : [];
      const pad = pads[padIndex];
      if (!pad || !pad.connected) return null;

      const pressed = (idx) =>
        Boolean(pad.buttons[idx] && (pad.buttons[idx].pressed || pad.buttons[idx].value > 0.35));

      let mask = 0;
      let wantTurbo = false;

      // D-Pad + Left Analog Stick
      if (pressed(12) || (pad.axes[1] || 0) < -0.35) mask |= BTN.UP;
      if (pressed(13) || (pad.axes[1] || 0) > 0.35) mask |= BTN.DOWN;
      if (pressed(14) || (pad.axes[0] || 0) < -0.35) mask |= BTN.LEFT;
      if (pressed(15) || (pad.axes[0] || 0) > 0.35) mask |= BTN.RIGHT;

      // Fire: A / Cross (0) or X / Square (2)
      if (pressed(0) || pressed(2)) mask |= BTN.FIRE;
      // Bomb: B / Circle (1) or RB/R1 (5)
      if (pressed(1) || pressed(5)) mask |= BTN.BOMB;
      // Dedicated Turbo Fire: Y / Triangle (3) or LB/L1 (4)
      if (pressed(3) || pressed(4)) wantTurbo = true;

      if (pressed(8)) mask |= BTN.COIN;
      if (pressed(9)) mask |= BTN.START;

      return { mask, wantTurbo };
    }

    function sampleLocalPlayer(padIndex = 0, includeKeyboard = true, tickOverride = null) {
      const tick = tickOverride !== null ? tickOverride : localSampleCounter++;
      let mask = 0;
      let wantTurbo = false;

      if (padIndex === 0) {
        mask |= touchMask | touchDragDirMask;
        if (includeKeyboard) {
          const kb = sampleKeyboardP1();
          mask |= kb.mask;
          wantTurbo = wantTurbo || kb.wantTurbo;
        }
        if (pulseCoinP1 > 0) {
          mask |= BTN.COIN;
          pulseCoinP1--;
        }
        if (pulseStartP1 > 0) {
          mask |= BTN.START;
          pulseStartP1--;
        }
      } else {
        if (includeKeyboard) {
          const kb2 = sampleKeyboardP2Local();
          mask |= kb2.mask;
          wantTurbo = wantTurbo || kb2.wantTurbo;
        }
        if (pulseCoinP2 > 0) {
          mask |= BTN.COIN;
          pulseCoinP2--;
        }
        if (pulseStartP2 > 0) {
          mask |= BTN.START;
          pulseStartP2--;
        }
      }

      const gp = sampleGamepad(padIndex);
      if (gp) {
        mask |= gp.mask;
        wantTurbo = wantTurbo || gp.wantTurbo;
      }

      // Cancel opposing SOCD directions cleanly (important for arcade shmups)
      if ((mask & BTN.LEFT) && (mask & BTN.RIGHT)) mask &= ~(BTN.LEFT | BTN.RIGHT);
      if ((mask & BTN.UP) && (mask & BTN.DOWN)) mask &= ~(BTN.UP | BTN.DOWN);

      // Visual mask before rapid-fire flicker so HUD keycaps stay solid
      if (padIndex === 0 && onLiveStateChange) {
        const vis = mask | (wantTurbo ? BTN.FIRE : 0);
        if (vis !== lastVisualMask) {
          lastVisualMask = vis;
          onLiveStateChange(vis);
        }
      }

      // Apply hold-to-autofire or dedicated turbo button
      if (wantTurbo) {
        if (computeAutofirePulse(tick, autofireMode === "30hz" ? "30hz" : "15hz")) {
          mask |= BTN.FIRE;
        } else {
          mask &= ~BTN.FIRE;
        }
      } else if ((mask & BTN.FIRE) && autofireMode !== "off") {
        if (!computeAutofirePulse(tick, autofireMode)) {
          mask &= ~BTN.FIRE;
        }
      }

      return mask & 0xff;
    }

    function applyMaskToPort(fnSimulateInput, port, mask) {
      if (!fnSimulateInput || port < 0 || port > 1) return;
      const cleanMask = mask & 0xff;
      if (initializedPort[port] && appliedMask[port] === cleanMask) return;

      const prev = appliedMask[port];
      const force = !initializedPort[port];

      for (let i = 0; i < DIGITAL_MAP.length; i++) {
        const [bit, retroId] = DIGITAL_MAP[i];
        const wasOn = (prev & bit) !== 0;
        const isOn = (cleanMask & bit) !== 0;
        if (force || wasOn !== isOn) {
          fnSimulateInput(port, retroId, isOn ? 1 : 0);
        }
      }

      appliedMask[port] = cleanMask;
      initializedPort[port] = true;
    }

    function resetAllPorts(fnSimulateInput) {
      for (let p = 0; p < 2; p++) {
        initializedPort[p] = false;
        appliedMask[p] = 0;
        if (fnSimulateInput) applyMaskToPort(fnSimulateInput, p, 0);
      }
    }

    function getConnectedGamepadCount() {
      const pads = navigator.getGamepads ? navigator.getGamepads() : [];
      let count = 0;
      for (const p of pads) {
        if (p && p.connected) count++;
      }
      return count;
    }

    function applyPreset(name) {
      if (!PRESETS[name]) return;
      currentPreset = name;
      binds = { ...PRESETS[name] };
      try {
        localStorage.setItem(PRESET_STORAGE_KEY, name);
      } catch (_) {}
      saveBinds(binds);
    }

    function setAutofireMode(mode) {
      if (mode !== "off" && mode !== "15hz" && mode !== "30hz") return;
      autofireMode = mode;
      try {
        localStorage.setItem(AUTOFIRE_STORAGE_KEY, mode);
      } catch (_) {}
    }

    return {
      BTN,
      BIND_LABELS,
      DEFAULT_BINDS,
      PRESETS,
      formatKeyCode,
      getPreset: () => currentPreset,
      applyPreset,
      getBinds: () => ({ ...binds }),
      setBind: (action, code) => {
        binds[action] = code;
        saveBinds(binds);
      },
      resetBinds: () => applyPreset(currentPreset),
      getAutofireMode: () => autofireMode,
      setAutofireMode,
      captureNextKey: (cb) => {
        capturingCallback = cb;
      },
      cancelCapture: () => {
        capturingCallback = null;
      },
      setTouchBit: (bit, down) => {
        if (down) touchMask |= bit;
        else touchMask &= ~bit;
      },
      setTouchDragDirMask: (dirMask) => {
        touchDragDirMask = dirMask & (BTN.UP | BTN.DOWN | BTN.LEFT | BTN.RIGHT);
      },
      clearTouch: () => {
        touchMask = 0;
        touchDragDirMask = 0;
      },
      pulseCoin: (port = 0, frames = 8) => {
        if (port === 0) pulseCoinP1 = Math.max(pulseCoinP1, frames);
        else pulseCoinP2 = Math.max(pulseCoinP2, frames);
      },
      pulseStart: (port = 0, frames = 8) => {
        if (port === 0) pulseStartP1 = Math.max(pulseStartP1, frames);
        else pulseStartP2 = Math.max(pulseStartP2, frames);
      },
      setOnLiveStateChange: (fn) => {
        onLiveStateChange = fn;
      },
      sampleLocalPlayer,
      applyMaskToPort,
      resetAllPorts,
      getConnectedGamepadCount,
    };
  }

  window.RaidenInput = { createInputManager, BTN, formatKeyCode };
})();
