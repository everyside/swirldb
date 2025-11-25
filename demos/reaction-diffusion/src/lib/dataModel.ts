// Copyright 2025 Everyside Innovations, LLC
// SPDX-License-Identifier: Apache-2.0

/**
 * Shared data model for collaborative reaction-diffusion simulation
 * All data syncs bidirectionally between browsers and server via SwirlDB
 */

import type { CurveName } from './curves';

/**
 * A single brush stroke event from a user
 */
export interface BrushStroke {
  id: string;           // Unique ID for this stroke
  userId: string;       // Who painted this
  timestamp: number;    // When it was painted
  x: number;            // Grid X coordinate
  y: number;            // Grid Y coordinate
  size: number;         // Brush size
  color: {              // User's color
    r: number;
    g: number;
    b: number;
  };
  brushShape: number;   // Brush shape index
  flowRate: number;     // How much chemical B to inject
}

/**
 * A single cell in the simulation grid
 */
export interface Cell {
  id: number;          // Linear index (y * width + x)
  A: number;           // Chemical A concentration (0.0 - 1.0)
  B: number;           // Chemical B concentration (0.0 - 1.0)
  r: number;           // Red (0-255)
  g: number;           // Green (0-255)
  b: number;           // Blue (0-255)
}

/**
 * Shared simulation controls - anyone can change, everyone sees
 */
export interface Controls {
  currentPreset: string;
  feed: number;
  kill: number;
  brushSize: number;
  brushShape: string;
  symmetry: number;
  swirlSpeed: number;
  gpuNoiseStrength: number;
  rotationSpeed: number;
  colorOpacity: number;
  flowRate: number;
  taperMin: number;
  taperSensitivity: number;
  smoothing: number;
}

/**
 * Automation settings - control how server modulates parameters
 */
export interface AutomationSettings {
  speed: number;                    // Overall automation speed multiplier
  animationSpeed: number;           // Simulation speed multiplier
  curve: CurveName;                 // Automation curve type

  feedEnabled: boolean;
  feedMin: number;
  feedMax: number;

  killEnabled: boolean;
  killMin: number;
  killMax: number;

  swirlEnabled: boolean;
  swirlMin: number;
  swirlMax: number;

  symmetryEnabled: boolean;
  symmetryMin: number;
  symmetryMax: number;

  presetEnabled: boolean;
  presetMin: number;
  presetMax: number;

  rotationEnabled: boolean;
  rotationMin: number;
  rotationMax: number;
}

/**
 * User information
 */
export interface User {
  id: string;
  name: string;
  color: {
    r: number;
    g: number;
    b: number;
  };
  lastSeen: number;    // Timestamp
}

/**
 * Complete application state
 */
export interface AppState {
  // User inputs (browsers → server)
  brushStrokes: BrushStroke[];

  // Shared controls (anyone can change)
  controls: Controls;

  // Automation settings (anyone can change)
  automation: AutomationSettings;

  // Simulation state (server → browsers)
  // Only changed cells are stored to minimize sync traffic
  cells: { [id: number]: Cell };

  // User registry
  users: { [userId: string]: User };

  // Metadata
  gridSize: number;
  serverRunning: boolean;
}

/**
 * Initialize default state
 */
export function createDefaultState(): AppState {
  return {
    brushStrokes: [],
    controls: {
      currentPreset: 'coral',
      feed: 0.022,
      kill: 0.051,
      brushSize: 96,
      brushShape: 'circle',
      symmetry: 4,
      swirlSpeed: 0.5,
      gpuNoiseStrength: 1.0,
      rotationSpeed: 0.5,
      colorOpacity: 1.0,
      flowRate: 10.0,
      taperMin: 0.1,
      taperSensitivity: 0.7,
      smoothing: 0.9,
    },
    automation: {
      speed: 1.0,
      animationSpeed: 1.0,
      curve: 'smooth',
      feedEnabled: true,
      feedMin: 0,
      feedMax: 0.1,
      killEnabled: true,
      killMin: 0,
      killMax: 0.1,
      swirlEnabled: true,
      swirlMin: 0,
      swirlMax: 1,
      symmetryEnabled: true,
      symmetryMin: 4,
      symmetryMax: 8,
      presetEnabled: true,
      presetMin: 0,
      presetMax: 5,
      rotationEnabled: false,
      rotationMin: 0,
      rotationMax: 1,
    },
    cells: {},
    users: {},
    gridSize: 1024,
    serverRunning: false,
  };
}
