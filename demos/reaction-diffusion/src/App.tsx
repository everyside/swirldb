import { useEffect, useRef, useState } from 'react';
// @ts-ignore - swirldb.js is JavaScript
import { SwirlDB } from './lib/swirldb.js';
import { CellRenderer } from './lib/CellRenderer';
import { createDefaultState } from './lib/dataModel';
import type { BrushStroke, Cell } from './lib/dataModel';
import { Controls as ControlsComponent } from './components/Controls';
import { BRUSH_SHAPE_NAMES } from './lib/brushShapes';
import './App.css';

const CELL_SIZE = 1;

// Generate unique user ID
const USER_ID = `user-${Math.random().toString(36).substr(2, 9)}`;

function App() {
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const rendererRef = useRef<CellRenderer | null>(null);
  const dbRef = useRef<SwirlDB | null>(null);

  // UI state (synced from SwirlDB)
  const [gridSize, setGridSize] = useState(1024);
  const [fps, setFps] = useState(0);
  const [connected, setConnected] = useState(false);
  const [userColor, setUserColor] = useState({ r: 100, g: 150, b: 200 });

  // Controls state (synced bidirectionally with SwirlDB)
  const [brushSize, setBrushSize] = useState(96);
  const [brushShape, setBrushShape] = useState('circle');
  const [colorOpacity, setColorOpacity] = useState(1.0);
  const [flowRate, setFlowRate] = useState(10.0);
  const [currentPreset, setCurrentPreset] = useState('coral');
  const [feed, setFeed] = useState(0.022);
  const [kill, setKill] = useState(0.051);
  const [symmetry, setSymmetry] = useState(4);
  const [swirlSpeed, setSwirlSpeed] = useState(0.5);
  const [gpuNoiseStrength, setGpuNoiseStrength] = useState(1.0);
  const [rotationSpeed, setRotationSpeed] = useState(0.5);
  const [taperMin, setTaperMin] = useState(0.1);
  const [taperSensitivity, setTaperSensitivity] = useState(0.7);
  const [smoothing, setSmoothing] = useState(0.9);
  const [automationSpeed, setAutomationSpeed] = useState(1.0);
  const [animationSpeed, setAnimationSpeed] = useState(1.0);
  const [automationCurve, setAutomationCurve] = useState<string>('smooth');

  // Automation settings state
  const [feedAutomationEnabled, setFeedAutomationEnabled] = useState(true);
  const [feedAutomationMin, setFeedAutomationMin] = useState(0);
  const [feedAutomationMax, setFeedAutomationMax] = useState(0.1);
  const [killAutomationEnabled, setKillAutomationEnabled] = useState(true);
  const [killAutomationMin, setKillAutomationMin] = useState(0);
  const [killAutomationMax, setKillAutomationMax] = useState(0.1);
  const [swirlAutomationEnabled, setSwirlAutomationEnabled] = useState(true);
  const [swirlAutomationMin, setSwirlAutomationMin] = useState(0);
  const [swirlAutomationMax, setSwirlAutomationMax] = useState(1);
  const [symmetryAutomationEnabled, setSymmetryAutomationEnabled] = useState(true);
  const [symmetryAutomationMin, setSymmetryAutomationMin] = useState(4);
  const [symmetryAutomationMax, setSymmetryAutomationMax] = useState(8);
  const [presetAutomationEnabled, setPresetAutomationEnabled] = useState(true);
  const [presetAutomationMin, setPresetAutomationMin] = useState(0);
  const [presetAutomationMax, setPresetAutomationMax] = useState(5);
  const [rotationAutomationEnabled, setRotationAutomationEnabled] = useState(false);
  const [rotationAutomationMin, setRotationAutomationMin] = useState(0);
  const [rotationAutomationMax, setRotationAutomationMax] = useState(1);

  // Drawing state
  const [isDrawing, setIsDrawing] = useState(false);
  const [cursorPos, setCursorPos] = useState<{ x: number; y: number } | null>(null);

  const GRID_WIDTH = gridSize;
  const GRID_HEIGHT = gridSize;
  const CANVAS_WIDTH = GRID_WIDTH * CELL_SIZE;
  const CANVAS_HEIGHT = GRID_HEIGHT * CELL_SIZE;

  // Initialize SwirlDB connection
  useEffect(() => {
    let mounted = true;

    const initDB = async () => {
      console.log('🔌 Connecting to SwirlDB...');

      try {
        // Create SwirlDB instance (in-memory, will sync with server)
        const db = await SwirlDB.create();
        dbRef.current = db;

        // Connect to WebSocket server
        // @ts-expect-error - Vite env types
        const wsUrl = import.meta.env.VITE_SWIRLDB_URL || 'ws://localhost:3030/ws';
        await db.connect(wsUrl, USER_ID, ['/**']);
        console.log('✅ Connected to WebSocket server');

        // Initialize with default state if needed
        const defaultState = createDefaultState();

        // Check if server has initialized state
        const existingGridSize = db.data.gridSize.$value;
        if (!existingGridSize) {
          console.log('📝 Initializing default state...');
          db.data.gridSize = defaultState.gridSize;
          db.data.controls = defaultState.controls;
          db.data.automation = defaultState.automation;
          db.data.users = {};
          // Note: Cells are now sent via binary streaming, not CRDT
        }

        // Always ensure brushStrokes array exists (separate from other state)
        if (!db.data.brushStrokes?.$value) {
          console.log('📝 Initializing brushStrokes array...');
          db.data.brushStrokes = [];
        }

        // Register this user
        db.data.users[USER_ID] = {
          id: USER_ID,
          name: `User ${USER_ID.substr(-4)}`,
          color: userColor,
          lastSeen: Date.now(),
        };

        if (mounted) {
          setConnected(true);
          console.log('✅ Connected to SwirlDB');
        }

        // Set up observers for controls (server → client sync)
        setupControlObservers(db);

        // Connect binary streaming for cell updates (port 3031 is standalone streaming server)
        db.connectStreaming('ws://localhost:3031');

        // Set up binary stream handler for cells
        db.onStreamFrame('cells', (frame: { streamId: string; frameType: string; timestamp: number; data: Uint8Array }) => {
          if (!rendererRef.current) return;

          // Decode binary cell data: [cellId: 4 bytes BE][A: 4 bytes float BE][B: 4 bytes float BE][R: 1 byte][G: 1 byte][B: 1 byte] repeated
          const cells: { [id: number]: Cell } = {};
          const dataView = new DataView(frame.data.buffer, frame.data.byteOffset, frame.data.byteLength);

          for (let offset = 0; offset < frame.data.length; offset += 15) {
            const cellId = dataView.getUint32(offset, false); // big-endian
            const aValue = dataView.getFloat32(offset + 4, false); // big-endian
            const bValue = dataView.getFloat32(offset + 8, false); // big-endian
            const r = dataView.getUint8(offset + 12);
            const g = dataView.getUint8(offset + 13);
            const b = dataView.getUint8(offset + 14);
            cells[cellId] = { id: cellId, A: aValue, B: bValue, r, g, b };
          }

          // Update renderer and render frame
          rendererRef.current.updateCells(cells);
          rendererRef.current.render();
        });

        console.log('✅ Binary streaming connected');
      } catch (error) {
        console.error('❌ Failed to connect to SwirlDB:', error);
      }
    };

    initDB();

    return () => {
      mounted = false;
    };
  }, []);

  // Set up control observers (server controls → local React state)
  const setupControlObservers = (db: SwirlDB) => {
    db.observe('controls.feed', (value: number) => setFeed(value));
    db.observe('controls.kill', (value: number) => setKill(value));
    db.observe('controls.currentPreset', (value: string) => setCurrentPreset(value));
    db.observe('controls.brushSize', (value: number) => setBrushSize(value));
    db.observe('controls.brushShape', (value: string) => setBrushShape(value));
    db.observe('controls.symmetry', (value: number) => setSymmetry(value));
    db.observe('controls.swirlSpeed', (value: number) => setSwirlSpeed(value));
    db.observe('controls.rotationSpeed', (value: number) => setRotationSpeed(value));
    db.observe('controls.colorOpacity', (value: number) => setColorOpacity(value));
    db.observe('controls.flowRate', (value: number) => setFlowRate(value));
    db.observe('controls.gpuNoiseStrength', (value: number) => setGpuNoiseStrength(value));
    db.observe('controls.taperMin', (value: number) => setTaperMin(value));
    db.observe('controls.taperSensitivity', (value: number) => setTaperSensitivity(value));
    db.observe('controls.smoothing', (value: number) => setSmoothing(value));
    db.observe('gridSize', (value: number) => {
      if (value && value > 0) setGridSize(value);
    });

    console.log('👀 Control observers set up');
  };

  // Initialize renderer
  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas || !connected) return;

    rendererRef.current = new CellRenderer(canvas, GRID_WIDTH, GRID_HEIGHT, CELL_SIZE);
    console.log('🎨 Renderer initialized');
  }, [connected, GRID_WIDTH, GRID_HEIGHT]);

  // FPS counter
  useEffect(() => {
    let frameCount = 0;
    let lastFpsUpdate = Date.now();

    const updateFps = () => {
      frameCount++;
      const now = Date.now();
      if (now - lastFpsUpdate >= 1000) {
        setFps(frameCount);
        frameCount = 0;
        lastFpsUpdate = now;
      }
      requestAnimationFrame(updateFps);
    };

    updateFps();
  }, []);

  // Mouse/touch handlers for painting
  const handlePointerDown = (e: React.PointerEvent<HTMLCanvasElement>) => {
    console.log('🖱️  Pointer down, dbRef:', !!dbRef.current);
    setIsDrawing(true);
    const pos = getCanvasPosition(e);
    console.log('📍 Canvas position:', pos, 'gridSize:', GRID_WIDTH);
    if (pos && dbRef.current) {
      console.log('✏️  Calling paintAt with', pos);
      paintAt(pos.x, pos.y);
    } else {
      console.log('❌ Skipped paint: pos?', !!pos, 'db?', !!dbRef.current);
    }
    setCursorPos({ x: e.clientX, y: e.clientY });
  };

  const handlePointerMove = (e: React.PointerEvent<HTMLCanvasElement>) => {
    setCursorPos({ x: e.clientX, y: e.clientY });

    if (!isDrawing) return;

    const pos = getCanvasPosition(e);
    if (pos && dbRef.current) {
      paintAt(pos.x, pos.y);
    }
  };

  const handlePointerUp = () => {
    setIsDrawing(false);
  };

  const handlePointerLeave = () => {
    setCursorPos(null);
    setIsDrawing(false);
  };

  const getCanvasPosition = (e: React.PointerEvent<HTMLCanvasElement>): { x: number; y: number } | null => {
    const canvas = canvasRef.current;
    if (!canvas) return null;

    const rect = canvas.getBoundingClientRect();
    const x = Math.floor(((e.clientX - rect.left) / rect.width) * GRID_WIDTH);
    const y = Math.floor(((e.clientY - rect.top) / rect.height) * GRID_HEIGHT);

    if (x >= 0 && x < GRID_WIDTH && y >= 0 && y < GRID_HEIGHT) {
      return { x, y };
    }
    return null;
  };

  const paintAt = (x: number, y: number) => {
    console.log('💾 paintAt called, dbRef.current:', !!dbRef.current);
    if (!dbRef.current) {
      console.log('❌ No db ref!');
      return;
    }

    console.log('📋 Current brushStrokes path exists:', !!dbRef.current.data.brushStrokes);
    console.log('📋 Current brushStrokes $value:', dbRef.current.data.brushStrokes?.$value);

    const brushShapeIndex = BRUSH_SHAPE_NAMES.indexOf(brushShape);
    const opacityColor = {
      r: userColor.r * colorOpacity,
      g: userColor.g * colorOpacity,
      b: userColor.b * colorOpacity,
    };

    // Create brush stroke and push to SwirlDB
    const stroke: BrushStroke = {
      id: `${USER_ID}-${Date.now()}-${Math.random()}`,
      userId: USER_ID,
      timestamp: Date.now(),
      x,
      y,
      size: brushSize,
      color: opacityColor,
      brushShape: brushShapeIndex,
      flowRate,
    };

    console.log('🎨 Stroke object created:', stroke.id);

    // Push to brushStrokes array in SwirlDB
    // Wrap in try-catch to handle WASM reentrancy issues
    try {
      const currentStrokes = dbRef.current.data.brushStrokes?.$value || [];
      console.log(`📦 Current strokes count: ${currentStrokes.length}, adding new stroke...`);
      const newStrokes = [...currentStrokes, stroke];
      console.log(`📝 New array length will be: ${newStrokes.length}`);
      dbRef.current.data.brushStrokes = newStrokes;
      console.log(`✅ Stroke assigned to db.data.brushStrokes`);
    } catch (error) {
      console.error('❌ Error adding stroke:', error);
      // Suppress WASM reentrancy errors - they're harmless for brush strokes
      if (!(error as Error).message?.includes('recursive use')) {
        throw error;
      }
    }
  };

  // Control change handlers (local → SwirlDB)
  // Only write to SwirlDB if automation is disabled for that setting
  const handleFeedChange = (newFeed: number) => {
    setFeed(newFeed);
    if (dbRef.current && !feedAutomationEnabled) {
      dbRef.current.data.controls.feed = newFeed;
    }
  };

  const handleKillChange = (newKill: number) => {
    setKill(newKill);
    if (dbRef.current && !killAutomationEnabled) {
      dbRef.current.data.controls.kill = newKill;
    }
  };

  const handlePresetChange = (newPreset: string) => {
    setCurrentPreset(newPreset);
    if (dbRef.current && !presetAutomationEnabled) {
      dbRef.current.data.controls.currentPreset = newPreset;
    }
  };

  const handleSymmetryChange = (newSymmetry: number) => {
    setSymmetry(newSymmetry);
    if (dbRef.current && !symmetryAutomationEnabled) {
      dbRef.current.data.controls.symmetry = newSymmetry;
    }
  };

  const handleSwirlSpeedChange = (newSwirl: number) => {
    setSwirlSpeed(newSwirl);
    if (dbRef.current && !swirlAutomationEnabled) {
      dbRef.current.data.controls.swirlSpeed = newSwirl;
    }
  };

  const handleRotationSpeedChange = (newRotationSpeed: number) => {
    setRotationSpeed(newRotationSpeed);
    if (dbRef.current && !rotationAutomationEnabled) {
      dbRef.current.data.controls.rotationSpeed = newRotationSpeed;
    }
  };

  const handleBrushSizeChange = (newBrushSize: number) => {
    setBrushSize(newBrushSize);
    if (dbRef.current) {
      dbRef.current.data.controls.brushSize = newBrushSize;
    }
  };

  const handleBrushShapeChange = (newBrushShape: string) => {
    setBrushShape(newBrushShape);
    if (dbRef.current) {
      dbRef.current.data.controls.brushShape = newBrushShape;
    }
  };

  const handleGridSizeChange = (newGridSize: number) => {
    setGridSize(newGridSize);
    if (dbRef.current) {
      dbRef.current.data.gridSize = newGridSize;
    }
  };

  const handleColorOpacityChange = (newOpacity: number) => {
    setColorOpacity(newOpacity);
    if (dbRef.current) {
      dbRef.current.data.controls.colorOpacity = newOpacity;
    }
  };

  const handleFlowRateChange = (newFlowRate: number) => {
    setFlowRate(newFlowRate);
    if (dbRef.current) {
      dbRef.current.data.controls.flowRate = newFlowRate;
    }
  };

  const handleGpuNoiseStrengthChange = (newStrength: number) => {
    setGpuNoiseStrength(newStrength);
    if (dbRef.current) {
      dbRef.current.data.controls.gpuNoiseStrength = newStrength;
    }
  };

  const handleTaperMinChange = (newTaperMin: number) => {
    setTaperMin(newTaperMin);
    if (dbRef.current) {
      dbRef.current.data.controls.taperMin = newTaperMin;
    }
  };

  const handleTaperSensitivityChange = (newSensitivity: number) => {
    setTaperSensitivity(newSensitivity);
    if (dbRef.current) {
      dbRef.current.data.controls.taperSensitivity = newSensitivity;
    }
  };

  const handleSmoothingChange = (newSmoothing: number) => {
    setSmoothing(newSmoothing);
    if (dbRef.current) {
      dbRef.current.data.controls.smoothing = newSmoothing;
    }
  };

  const handleClearCanvas = () => {
    if (dbRef.current) {
      // Clear cells on server
      dbRef.current.data.cells = {};
    }
    if (rendererRef.current) {
      rendererRef.current.clear();
    }
  };

  const handleResetSettings = () => {
    const defaultState = createDefaultState();
    if (dbRef.current) {
      dbRef.current.data.controls = defaultState.controls;
      dbRef.current.data.automation = defaultState.automation;
    }
  };

  return (
    <div className="app">
      <div className="canvas-container">
        {!connected && (
          <div style={{ position: 'absolute', top: '50%', left: '50%', transform: 'translate(-50%, -50%)', color: 'white', fontSize: '24px' }}>
            Connecting to server...
          </div>
        )}
        <canvas
          ref={canvasRef}
          width={CANVAS_WIDTH}
          height={CANVAS_HEIGHT}
          className="simulation-canvas"
          onPointerDown={handlePointerDown}
          onPointerMove={handlePointerMove}
          onPointerUp={handlePointerUp}
          onPointerLeave={handlePointerLeave}
          style={{ touchAction: 'none', cursor: 'none', opacity: connected ? 1 : 0.3 }}
        />
        {cursorPos && canvasRef.current && (() => {
          const rect = canvasRef.current.getBoundingClientRect();
          const scaleX = rect.width / GRID_WIDTH;
          const scaleY = rect.height / GRID_HEIGHT;
          const scale = Math.min(scaleX, scaleY);
          const size = brushSize * scale;

          return (
            <div
              className="custom-cursor"
              style={{
                left: cursorPos.x,
                top: cursorPos.y,
                width: size,
                height: size,
                borderColor: `rgb(${userColor.r}, ${userColor.g}, ${userColor.b})`,
                backgroundColor: `rgba(${userColor.r}, ${userColor.g}, ${userColor.b}, 0.7)`,
              }}
            />
          );
        })()}
      </div>

      <div className="sidebar">
        <ControlsComponent
          currentPreset={currentPreset}
          brushSize={brushSize}
          gridSize={gridSize}
          feed={feed}
          kill={kill}
          taperMin={taperMin}
          taperSensitivity={taperSensitivity}
          smoothing={smoothing}
          symmetry={symmetry}
          fps={fps}
          userColor={userColor}
          feedAutomationEnabled={feedAutomationEnabled}
          feedAutomationMin={feedAutomationMin}
          feedAutomationMax={feedAutomationMax}
          killAutomationEnabled={killAutomationEnabled}
          killAutomationMin={killAutomationMin}
          killAutomationMax={killAutomationMax}
          swirlAutomationEnabled={swirlAutomationEnabled}
          swirlAutomationMin={swirlAutomationMin}
          swirlAutomationMax={swirlAutomationMax}
          symmetryAutomationEnabled={symmetryAutomationEnabled}
          symmetryAutomationMin={symmetryAutomationMin}
          symmetryAutomationMax={symmetryAutomationMax}
          presetAutomationEnabled={presetAutomationEnabled}
          presetAutomationMin={presetAutomationMin}
          presetAutomationMax={presetAutomationMax}
          rotationSpeed={rotationSpeed}
          rotationAutomationEnabled={rotationAutomationEnabled}
          rotationAutomationMin={rotationAutomationMin}
          rotationAutomationMax={rotationAutomationMax}
          onColorChange={setUserColor}
          onPresetChange={handlePresetChange}
          onBrushSizeChange={handleBrushSizeChange}
          brushShape={brushShape}
          onBrushShapeChange={handleBrushShapeChange}
          colorOpacity={colorOpacity}
          onColorOpacityChange={handleColorOpacityChange}
          flowRate={flowRate}
          onFlowRateChange={handleFlowRateChange}
          onGridSizeChange={handleGridSizeChange}
          onFeedChange={handleFeedChange}
          onKillChange={handleKillChange}
          onTaperMinChange={handleTaperMinChange}
          onTaperSensitivityChange={handleTaperSensitivityChange}
          onSmoothingChange={handleSmoothingChange}
          onSymmetryChange={handleSymmetryChange}
          swirlSpeed={swirlSpeed}
          onSwirlSpeedChange={handleSwirlSpeedChange}
          gpuNoiseStrength={gpuNoiseStrength}
          onGpuNoiseStrengthChange={handleGpuNoiseStrengthChange}
          onRotationSpeedChange={handleRotationSpeedChange}
          automationSpeed={automationSpeed}
          onAutomationSpeedChange={setAutomationSpeed}
          animationSpeed={animationSpeed}
          onAnimationSpeedChange={setAnimationSpeed}
          automationCurve={automationCurve as any}
          onAutomationCurveChange={setAutomationCurve}
          onFeedAutomationToggle={() => setFeedAutomationEnabled(!feedAutomationEnabled)}
          onFeedAutomationRangeChange={(min, max) => {
            setFeedAutomationMin(min);
            setFeedAutomationMax(max);
          }}
          onKillAutomationToggle={() => setKillAutomationEnabled(!killAutomationEnabled)}
          onKillAutomationRangeChange={(min, max) => {
            setKillAutomationMin(min);
            setKillAutomationMax(max);
          }}
          onSwirlAutomationToggle={() => setSwirlAutomationEnabled(!swirlAutomationEnabled)}
          onSwirlAutomationRangeChange={(min, max) => {
            setSwirlAutomationMin(min);
            setSwirlAutomationMax(max);
          }}
          onSymmetryAutomationToggle={() => setSymmetryAutomationEnabled(!symmetryAutomationEnabled)}
          onSymmetryAutomationRangeChange={(min, max) => {
            setSymmetryAutomationMin(min);
            setSymmetryAutomationMax(max);
          }}
          onPresetAutomationToggle={() => setPresetAutomationEnabled(!presetAutomationEnabled)}
          onPresetAutomationRangeChange={(min, max) => {
            setPresetAutomationMin(min);
            setPresetAutomationMax(max);
          }}
          onRotationAutomationToggle={() => setRotationAutomationEnabled(!rotationAutomationEnabled)}
          onRotationAutomationRangeChange={(min, max) => {
            setRotationAutomationMin(min);
            setRotationAutomationMax(max);
          }}
          onClearCanvas={handleClearCanvas}
          onResetSettings={handleResetSettings}
        />
      </div>
    </div>
  );
}

export default App;
