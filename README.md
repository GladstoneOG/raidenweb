# ✈ Raiden Anthology Web (`raidenweb`) — 2-Player Online Lockstep Co-op

- **Live Worker URL**: `https://raidenweb.johansans999.workers.dev`
- **GitHub Repository**: `https://github.com/GladstoneOG/raidenweb`

A zero-install browser port of the classic Seibu Kaihatsu arcade trilogy — **Raiden (1990)**, **Raiden II (1993)**, and **Raiden DX (1994)** — running on a patched **FinalBurn Neo (FBNeo) Libretro WebAssembly** core with **2-Player Online Deterministic Lockstep Co-op** powered by **WebRTC P2P DataChannels** and a CGNAT-proof **Cloudflare Workers + Hibernating SQLite Durable Objects** relay.

---

## ✨ Features

- **Classic Trilogy in One App**: Hot-swap cleanly between **Raiden (`raidenu`, 1990)**, **Raiden II (`raiden2eua`, 1993)**, and **Raiden DX (`raidendxu`, 1994)** from the top arcade bar.
- **2-Player Shared-Screen Online Lockstep Co-op**:
  - **Direct WebRTC P2P + CGNAT Relay Fallback**: Dual DataChannels (`raiden-fast` unordered/zero-retransmit for 60 FPS input bundles + `raiden-reliable` ordered for compressed savestates and heartbeats), with automatic fallback to a Hibernating SQLite Durable Object WebSocket relay (`?webrtc=0` to force relay testing).
  - **Asyncify-Safe Hot-Join State Sync & Mid-Session Cabinet Switching**: When Player 2 joins a room or opens a `?room=CODE` invite link, Player 2 automatically boots the Host's active Raiden title, receives the gzip-compressed arcade savestate (~75–160 KiB), and locks in on the exact same CPU cycle.
  - **180-Frame State Checksum & RTT Telemetry**: Order-independent FNV-1a savestate checksum + input digest verification every 3 seconds catches any drift immediately, with 1-click **Sync** recovery.
- **Authentic Vertical (`3:4`) Arcade Presentation**:
  - Full-height pixel-sharp vertical playfield with desktop aerospace cockpit side bezels (active cabinet specs, live P1/P2 squadron status, weapon legend, live illuminated keycaps).
  - **90° TATE Mode** toggle for rotated vertical monitors, **CRT Scanlines**, **Smooth/Pixel-Sharp** filter, **Focus Mode (`F9`)**, and **Fullscreen (`F11`)**.
  - **Portrait-First Mobile Support**: Vertical 3:4 playfield sits natively at the top of phone screens with a **1:1 Relative Touch-Drag Flight Pad** and tactile Fire / Bomb / Coin / Start controls below.
- **Shmup-Tuned Controls**:
  - **Hold-to-Autofire** selector (`OFF` / `15 Hz` / `30 Hz`) applied deterministically before network packing, plus a dedicated Rapid-Fire button.
  - **WASD + J/K** and **Arrows + Z/X** presets, interactive keybind remapping saved to `localStorage`, local 2P Numpad controls, and plug-and-play **1–2P USB/Bluetooth Gamepads**.
- **Cloudflare Workers Free Plan & GitHub Auto-Deploy Ready**:
  - Every static asset under `public/` is strictly `< 11 MiB` (`fbneo_libretro.wasm.bin` = 10.80 MiB, `raidenu.zip` = 0.95 MiB, `raiden2eua.zip` = 10.21 MiB, `raidendxu.zip` = 10.82 MiB) and cached locally in `IndexedDB` after the first load.

---

## 🎮 Default Controls

| Arcade Action | WASD Preset (Default) | Arrows Preset | Gamepad |
| :--- | :--- | :--- | :--- |
| **Move Fighter** | `W` `A` `S` `D` (or Arrows) | `Arrow Keys` | D-Pad / Left Stick |
| **Fire (Vulcan / Laser / Plasma)** | `J` or `Z` | `Z` or `J` | `A` / `X` (`✕` / `□`) |
| **Nuclear / Scatter Bomb** | `K` or `Space` | `X` or `Space` | `B` / `RB` (`○` / `R1`) |
| **Dedicated Rapid-Fire** | `U` | `C` | `Y` / `LB` (`△` / `L1`) |
| **Insert Coin** | `5` or `Backspace` | `5` or `Right Shift` | `Select` / `Back` |
| **Start / Drop-in** | `Enter` or `1` | `1` or `Enter` | `Start` / `Menu` |
| **Co-op Rooms / Focus Mode** | `F2` / `F9` | `F2` / `F9` | — |

---

## 🚀 Local Development & Cloudflare Deployment

```bash
# Stage ROMs & FBNeo core into public/ (already staged if present)
npm run build:assets

# Run local HTTP + 2P WebSocket relay server (http://localhost:8080)
npm run dev

# Deploy directly to Cloudflare Workers (Free Plan compatible)
npm run deploy
```
