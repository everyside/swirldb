// Copyright 2025 Everyside Innovations, LLC
// SPDX-License-Identifier: Apache-2.0

/**
 * Reaction-Diffusion Server
 *
 * GPU-accelerated Gray-Scott simulation server that syncs via SwirlDB.
 * Acts as the authoritative simulation engine for all connected clients.
 */

// Import shared libraries from parent src
import { SwirlDB } from './lib/swirldb.js';
import { ReactionDiffusionWebGL } from './lib/ReactionDiffusionWebGL.js';
import { createDefaultState } from './lib/dataModel.js';
import type { BrushStroke, Controls, AutomationSettings } from './lib/dataModel.js';
import { getCurveValue } from './lib/curves.js';
import { PRESETS } from './lib/presets.js';

const SWIRLDB_SERVER_URL = process.env.SWIRLDB_SERVER_URL || 'ws://localhost:3030/ws';
const TARGET_FPS = 30;
const FRAME_TIME = 1000 / TARGET_FPS;

class SimulationServer {
  private db: SwirlDB | null = null;
  private simulation: ReactionDiffusionWebGL | null = null;
  private lastFrameTime = 0;
  private frame = 0;
  private processedStrokes = new Set<string>();
  private lastBrushStrokeCount = 0;
  private lastControlsFeed: number = 0;
  private lastControlsKill: number = 0;
  private lastGridSize: number = 0;
  private coordinateScale: number = 1.0;
  private strokesNeedingScale = new Set<string>();

  async start() {
    console.log('🚀 Starting Reaction-Diffusion Server...');
    console.log(`📡 Connecting to SwirlDB server at ${SWIRLDB_SERVER_URL}...`);

    try {
      // Connect to SwirlDB (in-memory, syncs with server)
      this.db = await SwirlDB.create();

      // Connect to WebSocket server
      await this.db.connect(SWIRLDB_SERVER_URL, 'simulation-server', ['/**']);
      console.log('✅ SwirlDB connected');

      // Connect to streaming server for binary frames
      await this.db.connectStreaming('ws://localhost:3031');
      console.log('✅ Streaming server connected');

      // Initialize with default state (only if not already set - respect browser changes)
      const defaultState = createDefaultState();
      if (!this.db.data.controls?.$value) {
        this.db.data.controls = defaultState.controls;
      }
      if (!this.db.data.automation?.$value) {
        this.db.data.automation = defaultState.automation;
      }
      if (!this.db.data.gridSize?.$value) {
        this.db.data.gridSize = defaultState.gridSize;
      }
      this.db.data.serverRunning = true;
      // NOTE: Do NOT initialize brushStrokes here - let it come entirely from browser via CRDT sync
      // Initializing it can interfere with CRDT sync of strokes from the browser
      // Note: Cells are now sent via binary streaming, not CRDT

      // Read effective values (from CRDT if exists, otherwise defaults)
      const gridSize = this.db.data.gridSize?.$value ?? defaultState.gridSize;
      const controls = this.db.data.controls?.$value ?? defaultState.controls;

      console.log(`📐 Grid size: ${gridSize}x${gridSize}`);

      // Initialize GPU-accelerated simulation
      this.simulation = new ReactionDiffusionWebGL({
        width: gridSize,
        height: gridSize,
        feed: controls.feed,
        kill: controls.kill,
        diffA: 1.0,
        diffB: 0.3,
        dt: 1.0,
        swirlSpeed: controls.swirlSpeed,
        gpuNoiseStrength: controls.gpuNoiseStrength,
      });

      console.log('✅ GPU simulation initialized');

      // Set up observers
      this.setupObservers();

      // Start simulation loop
      console.log('🎬 Starting simulation loop at', TARGET_FPS, 'FPS...');
      this.runSimulationLoop();

      console.log('✨ Server ready!');
    } catch (error) {
      console.error('❌ Failed to start server:', error);
      process.exit(1);
    }
  }

  private setupObservers() {
    if (!this.db) return;

    // Observe brush strokes
    this.db.observe('brushStrokes', () => {
      this.handleBrushStrokes();
    });

    // Observe controls changes from UI (when automation is disabled)
    this.db.observe('controls', () => {
      this.handleControlsChange();
    });

    // Observe gridSize changes (just log for now - can't change at runtime)
    this.db.observe('gridSize', () => {
      this.handleGridSizeChange();
    });

    console.log('👀 Observers set up');
  }

  private handleBrushStrokes() {
    if (!this.db || !this.simulation) return;

    const brushStrokesValue = this.db.data.brushStrokes?.$value;
    const strokes = (brushStrokesValue as BrushStroke[]) || [];

    console.log(`📦 brushStrokes observer fired: ${strokes.length} total strokes, ${this.processedStrokes.size} processed`);

    // Only process new strokes
    for (const stroke of strokes) {
      if (!this.processedStrokes.has(stroke.id)) {
        console.log(`🖌️  Processing NEW stroke at (${stroke.x}, ${stroke.y}), size=${stroke.size}, color=(${stroke.color.r},${stroke.color.g},${stroke.color.b})`);
        this.applyBrushStroke(stroke);
        this.processedStrokes.add(stroke.id);
      }
    }

    // Track count for logging
    if (strokes.length !== this.lastBrushStrokeCount) {
      console.log(`✏️  Stroke array size changed: ${this.lastBrushStrokeCount} → ${strokes.length}`);
      this.lastBrushStrokeCount = strokes.length;
    }
  }

  private applyBrushStroke(stroke: BrushStroke) {
    if (!this.simulation) return;

    // Check if this stroke needs scaling (from before grid size change)
    let x = stroke.x;
    let y = stroke.y;
    let size = stroke.size;

    if (this.strokesNeedingScale.has(stroke.id)) {
      x *= this.coordinateScale;
      y *= this.coordinateScale;
      size *= this.coordinateScale;
      this.strokesNeedingScale.delete(stroke.id);

      // Reset scale once all old strokes are processed
      if (this.strokesNeedingScale.size === 0) {
        this.coordinateScale = 1.0;
      }
    }

    // Inject chemical B at the stroke position
    this.simulation.inject(
      x,
      y,
      size,
      stroke.color,
      stroke.brushShape,
      stroke.flowRate
    );
  }

  private handleControlsChange() {
    if (!this.db || !this.simulation) return;

    const controls = this.db.data.controls?.$value as Controls;
    if (!controls) return;

    const automation = this.db.data.automation?.$value as AutomationSettings;

    // Only update simulation if the values actually changed (avoid loops from our own writes)
    let updated = false;

    // Update feed if automation is disabled AND value changed
    if (!automation?.feedEnabled && Math.abs(controls.feed - this.lastControlsFeed) > 0.0001) {
      this.simulation.updateConfig({ feed: controls.feed });
      this.lastControlsFeed = controls.feed;
      updated = true;
    }

    // Update kill if automation is disabled AND value changed
    if (!automation?.killEnabled && Math.abs(controls.kill - this.lastControlsKill) > 0.0001) {
      this.simulation.updateConfig({ kill: controls.kill });
      this.lastControlsKill = controls.kill;
      updated = true;
    }

    if (updated) {
      console.log(`⚙️  Controls from UI: feed=${controls.feed.toFixed(4)}, kill=${controls.kill.toFixed(4)}`);
    }
  }

  private handleGridSizeChange() {
    if (!this.db) return;

    const newGridSize = this.db.data.gridSize?.$value as number;
    if (!newGridSize || newGridSize === this.lastGridSize) return;

    if (this.lastGridSize > 0) {
      // Grid size changed after initialization - recreate simulation
      console.log(`📐 Grid size changed from ${this.lastGridSize} to ${newGridSize}, recreating simulation...`);

      const controls = this.db.data.controls?.$value as Controls;
      const oldGridSize = this.lastGridSize;
      const scale = newGridSize / oldGridSize;

      // Store scale factor to apply when injecting strokes
      this.coordinateScale = scale;

      // Recreate simulation with new grid size
      this.simulation = new ReactionDiffusionWebGL({
        width: newGridSize,
        height: newGridSize,
        feed: controls?.feed ?? 0.022,
        kill: controls?.kill ?? 0.051,
        diffA: 1.0,
        diffB: 0.3,
        dt: 1.0,
        swirlSpeed: controls?.swirlSpeed ?? 0.5,
        gpuNoiseStrength: controls?.gpuNoiseStrength ?? 1.0,
      });

      // Mark existing strokes for scaling, then clear processed set to reapply them
      const strokes = this.db.data.brushStrokes.$value as BrushStroke[] || [];
      this.strokesNeedingScale = new Set(strokes.map(s => s.id));
      this.processedStrokes.clear();

      console.log(`✅ Simulation recreated at ${newGridSize}x${newGridSize}, will scale ${strokes.length} strokes by ${scale.toFixed(2)}x`);
    }
    this.lastGridSize = newGridSize;
  }

  private runSimulationLoop() {
    console.log('🔄 Simulation loop starting...');
    const step = (timestamp: number) => {
      try {
        const deltaTime = timestamp - this.lastFrameTime;

        if (deltaTime >= FRAME_TIME) {
          this.updateSimulation(timestamp);
          this.lastFrameTime = timestamp;
        }

        // Measure time after simulation to calculate correct wait
        const now = Date.now();
        const elapsed = now - timestamp;
        const remainingTime = FRAME_TIME - elapsed;

        // Always wait at least 10ms to ensure event loop can process WebSocket messages
        const waitTime = Math.max(10, remainingTime);
        setTimeout(() => {
          step(Date.now());
        }, waitTime);
      } catch (error) {
        console.error('❌ FATAL: Error in simulation step:', error);
        console.error('Stack trace:', (error as Error).stack);
        // Try to recover by restarting the loop
        console.log('🔄 Attempting to restart simulation loop...');
        setTimeout(() => step(Date.now()), 1000);
      }
    };

    step(Date.now());
  }

  private updateSimulation(timestamp: number) {
    try {
      if (!this.db || !this.simulation) {
        return;
      }

      const automation = this.db.data.automation.$value as AutomationSettings;
      const controls = this.db.data.controls.$value as Controls;

      // Apply automation (server-side parameter modulation)
      this.applyAutomation(timestamp, automation, controls);

      // Step the simulation
      this.simulation.step();
      this.frame++;

      // Publish changed cells via binary stream (bypasses CRDT entirely)
      const changedCells = this.simulation.getChangedCells(0.05);

      // Encode cells as binary data: [cellId: 4 bytes][A: 4 bytes float][B: 4 bytes float][R: 1 byte][G: 1 byte][B: 1 byte] repeated
      const buffer = Buffer.allocUnsafe(changedCells.length * 15);
      let offset = 0;
      for (const cell of changedCells) {
        buffer.writeUInt32BE(cell.id, offset);
        buffer.writeFloatBE(cell.A, offset + 4);
        buffer.writeFloatBE(cell.B, offset + 8);
        buffer.writeUInt8(cell.r, offset + 12);
        buffer.writeUInt8(cell.g, offset + 13);
        buffer.writeUInt8(cell.b, offset + 14);
        offset += 15;
      }

      // Send as binary stream frame (every 30 frames send keyframe, otherwise delta)
      const frameType = this.frame % 30 === 0 ? 'keyframe' : 'delta';
      this.db.sendStreamFrame('cells', frameType, new Uint8Array(buffer));

      if (this.frame % 60 === 0) {
        const sizeKB = (buffer.length / 1024).toFixed(2);
        console.log(`📊 Frame ${this.frame}: ${changedCells.length} cells changed (${sizeKB} KB binary)`);
      }
    } catch (error) {
      console.error('❌ Error in updateSimulation:', error);
      console.error('Stack trace:', (error as Error).stack);
      throw error; // Re-throw to be caught by runSimulationLoop
    }
  }

  private applyAutomation(timestamp: number, automation: AutomationSettings, controls: Controls) {
    if (!this.db || !this.simulation) return;

    let updated = false;

    // Feed automation
    if (automation.feedEnabled) {
      const noise = getCurveValue(automation.curve, timestamp * 3 * automation.speed, 0);
      const modulatedFeed = automation.feedMin + ((noise + 1) * 0.5) * (automation.feedMax - automation.feedMin);

      if (Math.abs(modulatedFeed - controls.feed) > 0.0001) {
        this.db.data.controls.feed = modulatedFeed;
        this.simulation.updateConfig({ feed: modulatedFeed });
        updated = true;
      }
    }

    // Kill automation
    if (automation.killEnabled) {
      const noise = getCurveValue(automation.curve, timestamp * 3 * automation.speed, 100);
      const modulatedKill = automation.killMin + ((noise + 1) * 0.5) * (automation.killMax - automation.killMin);

      if (Math.abs(modulatedKill - controls.kill) > 0.0001) {
        this.db.data.controls.kill = modulatedKill;
        this.simulation.updateConfig({ kill: modulatedKill });
        updated = true;
      }
    }

    // Preset automation
    if (automation.presetEnabled) {
      const noise = getCurveValue(automation.curve, timestamp * 1 * automation.speed, 400);
      const normalizedNoise = (noise + 1) * 0.5;
      const continuousValue = automation.presetMin + normalizedNoise * (automation.presetMax - automation.presetMin);

      const presetKeys = Object.keys(PRESETS);
      const newPresetIndex = Math.round(continuousValue);
      const clampedIndex = Math.max(automation.presetMin, Math.min(automation.presetMax, newPresetIndex));
      const newPreset = presetKeys[clampedIndex];

      if (newPreset && newPreset !== controls.currentPreset) {
        this.db.data.controls.currentPreset = newPreset;
        const preset = PRESETS[newPreset];
        this.db.data.controls.feed = preset.feed;
        this.db.data.controls.kill = preset.kill;
        this.simulation.updateConfig({ feed: preset.feed, kill: preset.kill });
        updated = true;
      }
    }

    if (updated && this.frame % 60 === 0) {
      console.log(`🤖 Automation applied at frame ${this.frame}`);
    }
  }

  async stop() {
    if (this.db) {
      this.db.data.serverRunning = false;
    }
    console.log('🛑 Server stopped');
  }
}

// Start the server
const server = new SimulationServer();

process.on('SIGINT', async () => {
  console.log('\n👋 Shutting down gracefully...');
  await server.stop();
  process.exit(0);
});

process.on('SIGTERM', async () => {
  console.log('\n👋 Shutting down gracefully...');
  await server.stop();
  process.exit(0);
});

server.start().catch((error) => {
  console.error('💥 Fatal error:', error);
  process.exit(1);
});
