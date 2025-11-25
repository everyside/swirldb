# Running the Collaborative Reaction-Diffusion Demo

This demo showcases SwirlDB's real-time sync capabilities with a collaborative Gray-Scott simulation.

## Architecture

```
┌─────────────────────────────────┐
│   SwirlDB Server (Rust)         │  ← Central sync hub
│   Port 8080 - WebSocket         │
└────────────┬────────────────────┘
             │
        ┌────┴─────┬──────────┬──────────
        │          │          │
    ┌───▼────┐ ┌───▼────┐ ┌──▼─────────────────────┐
    │Browser1│ │Browser2│ │ Simulation Server      │
    │        │ │        │ │ (Node.js)              │
    │Renderer│ │Renderer│ │ Gray-Scott CPU         │
    │+ Input │ │+ Input │ │ Publishes cells        │
    └────────┘ └────────┘ └────────────────────────┘
```

## Prerequisites

- Node.js v18+ (for simulation server)
- Rust (for SwirlDB server)
- pnpm

## Running the Demo

### 1. Build SwirlDB WASM (one time)

```bash
# From repo root
cd ../../
pnpm run build:wasm
```

### 2. Start SwirlDB Server

```bash
# From repo root
cd ../../native/swirldb-server
cargo run --release
```

This runs on `ws://localhost:8080`

### 3. Start Simulation Server

```bash
# From demos/reaction-diffusion/server
cd server
npm install  # First time only
npm run dev
```

The simulation server:
- Connects to SwirlDB server at `:8080`
- Runs Gray-Scott simulation at 30 FPS
- Observes `db.data.brushStrokes` → injects chemicals
- Observes `db.data.controls` → updates parameters
- Publishes `db.data.cells` → broadcasts to all clients

### 4. Start Browser Client(s)

```bash
# From demos/reaction-diffusion
pnpm install  # First time only
pnpm dev
```

Open multiple browsers at `http://localhost:5173` to see collaborative painting!

## What to Try

1. **Open multiple browsers** - all see the same simulation
2. **Paint in one browser** - everyone sees it instantly
3. **Move a knob** - all knobs move in sync across clients
4. **Watch automation** - server modulates parameters automatically

## Data Flow

**User paints:**
```
Browser → db.data.brushStrokes.push({...})
        → SwirlDB sync
        → Server observes
        → Injects into Gray-Scott
        → Publishes db.data.cells
        → All browsers render
```

**User moves knob:**
```
Browser → db.data.controls.feed = 0.025
        → SwirlDB sync
        → Server updates simulation
        → All browser knobs move
```

## Troubleshooting

**"Cannot connect to SwirlDB"**
- Make sure SwirlDB server is running on port 8080
- Check `cargo run --release` in `native/swirldb-server`

**"No cells rendering"**
- Make sure simulation server is running
- Check server console for logs
- Try painting on the canvas to inject chemicals

**"Changes not syncing"**
- Check browser console for SwirlDB connection
- Ensure all components are using the same SwirlDB server URL
