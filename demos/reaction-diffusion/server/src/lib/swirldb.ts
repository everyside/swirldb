// Copyright 2025 Everyside Innovations, LLC
// SPDX-License-Identifier: Apache-2.0

/**
 * SwirlDB Node.js Wrapper
 *
 * Provides a TypeScript interface for the swirldb-node WASM module.
 */

import { SwirlDB as WasmSwirlDB } from '../../../../../native/swirldb-node/pkg/swirldb_node.js';
import WebSocket from 'ws';

export interface SwirlDBData {
  [key: string]: any;
}

/**
 * Binary stream frame for high-frequency data
 */
export interface StreamFrame {
  streamId: string;
  frameType: 'keyframe' | 'delta';
  timestamp: number;
  data: Uint8Array;
}

/**
 * SwirlDB client for Node.js
 */
export class SwirlDB {
  private db: WasmSwirlDB;
  private observers: Map<string, Set<(value: any) => void>> = new Map();
  private streamHandlers: Map<string, Set<(frame: StreamFrame) => void>> = new Map();
  private ws: WebSocket | null = null;
  private streamWs: WebSocket | null = null;  // Separate connection for binary streaming
  private clientId: string = '';
  private subscriptions: string[] = [];
  private lastSyncedHeads: Uint8Array[] = [];
  private syncInterval: NodeJS.Timeout | null = null;

  /**
   * Proxy object for reactive data access
   */
  public data: any;

  private constructor(db: WasmSwirlDB) {
    this.db = db;
    this.data = this.createProxy();
  }

  /**
   * Create a new SwirlDB instance
   */
  static async create(): Promise<SwirlDB> {
    const db = new WasmSwirlDB();
    return new SwirlDB(db);
  }

  /**
   * Create a reactive proxy for data access
   */
  private createProxy(path: string = ''): any {
    return new Proxy({}, {
      get: (target, prop) => {
        if (prop === '$value') {
          return this.db.getPath(path);
        }

        const newPath = path ? `${path}.${String(prop)}` : String(prop);
        const value = this.db.getPath(newPath);

        // If the value is an object or array, return another proxy
        if (value !== null && typeof value === 'object') {
          return this.createProxy(newPath);
        }

        return value;
      },

      set: (target, prop, value) => {
        const newPath = path ? `${path}.${String(prop)}` : String(prop);
        this.db.setPath(newPath, value);
        this.notifyObservers(newPath);
        return true;
      }
    });
  }

  /**
   * Observe changes to a path
   */
  observe(path: string, callback: (value: any) => void): void {
    if (!this.observers.has(path)) {
      this.observers.set(path, new Set());

      // Set up WASM observer
      this.db.observe(path, (value: any) => {
        this.notifyObservers(path);
      });
    }

    this.observers.get(path)!.add(callback);

    // Call immediately with current value
    callback(this.db.getPath(path));
  }

  /**
   * Notify all observers for a path
   */
  private notifyObservers(path: string): void {
    const observers = this.observers.get(path);
    if (observers) {
      const value = this.db.getPath(path);
      observers.forEach(callback => callback(value));
    }
  }

  /**
   * Connect to WebSocket server
   */
  async connect(url: string, clientId: string, subscriptions: string[]): Promise<void> {
    this.clientId = clientId;
    this.subscriptions = subscriptions;

    return new Promise((resolve, reject) => {
      try {
        // Configure WebSocket with increased max payload size (500MB) to handle large sync messages
        this.ws = new WebSocket(url, {
          maxPayload: 500 * 1024 * 1024  // 500MB - increase from default 100MB
        });
        this.ws.binaryType = 'arraybuffer';

        this.ws.on('open', () => {
          console.log('✅ WebSocket connected');
          console.log(`   WebSocket URL: ${url}`);
          console.log(`   WebSocket readyState: ${this.ws!.readyState}`);
          console.log(`   WebSocket protocol: ${this.ws!.protocol}`);

          // Send Connect message using WASM encoder
          const heads = this.db.getHeads();
          const connectMsg = this.db.encodeConnectMessage(clientId, subscriptions, heads);
          console.log(`📤 Sending Connect message (${connectMsg.length} bytes) for client: ${clientId}`);
          console.log(`   Message type: 0x${connectMsg[0].toString(16)}`);
          console.log(`   Client ID: ${clientId}`);
          console.log(`   Subscriptions: ${JSON.stringify(subscriptions)}`);
          console.log(`   Heads length: ${heads.length}`);
          console.log(`   First 50 bytes:`, connectMsg.subarray(0, 50));

          // Send as binary - Buffer is automatically sent as binary
          this.ws!.send(connectMsg, (err) => {
            if (err) {
              console.error('❌ Error sending Connect message:', err);
            } else {
              console.log('✅ Connect message sent successfully');
            }
          });

          // Start periodic sync (every 100ms to batch changes)
          this.syncInterval = setInterval(() => {
            this.syncChanges();
          }, 100);

          resolve();
        });

        this.ws.on('message', (data: Buffer | ArrayBuffer) => {
          const size = Buffer.isBuffer(data) ? data.length : data.byteLength;
          console.log(`📥 Received WebSocket message (${size} bytes)`);
          this.handleMessage(data);
        });

        this.ws.on('close', () => {
          console.log('❌ WebSocket disconnected');
          if (this.syncInterval) {
            clearInterval(this.syncInterval);
            this.syncInterval = null;
          }
        });

        this.ws.on('error', (error) => {
          console.error('❌ WebSocket error:', error);
          reject(error);
        });

        this.ws.on('ping', () => {
          console.log('🏓 Received ping from server');
        });

        this.ws.on('pong', () => {
          console.log('🏓 Received pong from server');
        });
      } catch (error) {
        console.error('Failed to connect:', error);
        reject(error);
      }
    });
  }

  /**
   * Connect to streaming WebSocket server for binary frames
   */
  async connectStreaming(url: string): Promise<void> {
    return new Promise((resolve, reject) => {
      try {
        this.streamWs = new WebSocket(url);
        this.streamWs.binaryType = 'arraybuffer';

        this.streamWs.on('open', () => {
          console.log('✅ Stream WebSocket connected');
          resolve();
        });

        this.streamWs.on('close', () => {
          console.log('❌ Stream WebSocket disconnected');
        });

        this.streamWs.on('error', (error) => {
          console.error('❌ Stream WebSocket error:', error);
          reject(error);
        });
      } catch (error) {
        console.error('Failed to connect streaming:', error);
        reject(error);
      }
    });
  }

  /**
   * Encode Connect message following SwirlDB protocol
   */
  private encodeConnectMessage(clientId: string, subscriptions: string[], heads: Uint8Array): Buffer {
    const buf: number[] = [];

    // Message type: Connect (0x01)
    buf.push(0x01);

    // Client ID (length-prefixed string)
    this.writeString(buf, clientId);

    // Subscriptions (array of strings)
    this.writeStringArray(buf, subscriptions);

    // Heads (length-prefixed bytes)
    this.writeBytes(buf, heads);

    return Buffer.from(buf);
  }

  /**
   * Encode Push message to send changes
   */
  private encodePushMessage(heads: Uint8Array, changes: Uint8Array[]): Buffer {
    const buf: number[] = [];

    // Message type: Push (0x03)
    buf.push(0x03);

    // Heads
    this.writeBytes(buf, heads);

    // Changes
    this.writeChanges(buf, changes);

    return Buffer.from(buf);
  }

  /**
   * Handle incoming WebSocket messages using WASM decoder
   */
  private handleMessage(data: Buffer | ArrayBuffer): void {
    try {
      const buf = Buffer.isBuffer(data) ? data : Buffer.from(data);
      if (buf.length === 0) return;

      // Check if this is a binary stream frame (0xFF)
      if (buf[0] === 0xFF) {
        this.handleStreamFrame(buf);
        return;
      }

      // Use WASM decoder for protocol messages
      const msg = this.db.decodeMessage(new Uint8Array(buf));

      switch (msg.type) {
        case 'Sync': {
          console.log(`📥 RECV: Initial sync with ${msg.changes.length} changes`);

          if (msg.changes.length > 0) {
            this.db.applyChanges(msg.changes);
          }
          break;
        }

        case 'Broadcast': {
          // Skip our own broadcasts to avoid infinite observer loops
          if (msg.fromClientId === this.clientId) {
            console.log(`📥 RECV: Skipping ${msg.changes.length} changes from self (${msg.fromClientId})`);
            break;
          }

          console.log(`📥 RECV: ${msg.changes.length} changes from ${msg.fromClientId}`);

          if (msg.changes.length > 0) {
            this.db.applyChanges(msg.changes);
          }
          break;
        }

        case 'PushAck': {
          // Server acknowledged our push
          break;
        }

        case 'Error': {
          console.error(`📥 RECV: Server error: ${msg.message}`);
          break;
        }

        default:
          console.warn(`📥 RECV: Unknown message type: ${msg.type}`);
      }
    } catch (error) {
      console.error('Error handling message:', error);
    }
  }

  /**
   * Send local changes to server using WASM encoder
   */
  syncChanges(): void {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) {
      return;
    }

    try {
      const heads = this.db.getHeads();
      // Only sync changes since last sync (incremental sync)
      const changes = this.db.getChangesSince(this.lastSyncedHeads);

      if (changes.length === 0) {
        return;
      }

      const pushMsg = this.db.encodePushMessage(heads, changes);
      this.ws.send(pushMsg);

      // Update last synced heads after successful send
      this.lastSyncedHeads = this.db.getHeadsArray();

      console.log(`📤 SEND: ${changes.length} changes`);
    } catch (error) {
      console.error('Error syncing changes:', error);
    }
  }

  // Protocol encoding helpers

  private writeString(buf: number[], str: string): void {
    const bytes = Buffer.from(str, 'utf8');
    this.writeU32(buf, bytes.length);
    for (let i = 0; i < bytes.length; i++) {
      buf.push(bytes[i]);
    }
  }

  private writeBytes(buf: number[], data: Uint8Array): void {
    this.writeU32(buf, data.length);
    for (let i = 0; i < data.length; i++) {
      buf.push(data[i]);
    }
  }

  private writeStringArray(buf: number[], strings: string[]): void {
    this.writeU32(buf, strings.length);
    for (const str of strings) {
      this.writeString(buf, str);
    }
  }

  private writeChanges(buf: number[], changes: Uint8Array[]): void {
    this.writeU32(buf, changes.length);
    for (const change of changes) {
      this.writeBytes(buf, change);
    }
  }

  private writeU32(buf: number[], value: number): void {
    buf.push((value >> 24) & 0xFF);
    buf.push((value >> 16) & 0xFF);
    buf.push((value >> 8) & 0xFF);
    buf.push(value & 0xFF);
  }

  // Protocol decoding helpers

  private readU32(buf: Buffer, offset: number): number {
    return buf.readUInt32BE(offset);
  }

  private readString(buf: Buffer, offset: number): [string, number] {
    const len = this.readU32(buf, offset);
    offset += 4;
    const str = buf.toString('utf8', offset, offset + len);
    return [str, 4 + len];
  }

  private readBytes(buf: Buffer, offset: number): [Uint8Array, number] {
    const len = this.readU32(buf, offset);
    offset += 4;
    const bytes = new Uint8Array(buf.buffer, buf.byteOffset + offset, len);
    return [bytes, 4 + len];
  }

  private readStringArray(buf: Buffer, offset: number): [string[], number] {
    const count = this.readU32(buf, offset);
    offset += 4;
    let totalLen = 4;

    const strings: string[] = [];
    for (let i = 0; i < count; i++) {
      const [str, len] = this.readString(buf, offset);
      strings.push(str);
      offset += len;
      totalLen += len;
    }

    return [strings, totalLen];
  }

  private readChanges(buf: Buffer, offset: number): [Uint8Array[], number] {
    const count = this.readU32(buf, offset);
    offset += 4;
    let totalLen = 4;

    const changes: Uint8Array[] = [];
    for (let i = 0; i < count; i++) {
      const [bytes, len] = this.readBytes(buf, offset);
      changes.push(bytes);
      offset += len;
      totalLen += len;
    }

    return [changes, totalLen];
  }

  /**
   * Send a binary stream frame (bypasses CRDT)
   */
  sendStreamFrame(streamId: string, frameType: 'keyframe' | 'delta', data: Uint8Array): void {
    if (!this.streamWs || this.streamWs.readyState !== WebSocket.OPEN) {
      return;
    }

    const timestamp = Date.now();

    // Custom binary protocol: [type:1][streamId:string][frameType:1][timestamp:8][dataLen:4][data:N]
    const streamIdBytes = Buffer.from(streamId, 'utf8');
    const frameTypeValue = frameType === 'keyframe' ? 1 : 0;

    const buf = Buffer.allocUnsafe(1 + 4 + streamIdBytes.length + 1 + 8 + 4 + data.length);
    let offset = 0;

    // Message type: 0xFF for binary stream (outside SwirlDB protocol range)
    buf.writeUInt8(0xFF, offset);
    offset += 1;

    // Stream ID
    buf.writeUInt32BE(streamIdBytes.length, offset);
    offset += 4;
    streamIdBytes.copy(buf, offset);
    offset += streamIdBytes.length;

    // Frame type
    buf.writeUInt8(frameTypeValue, offset);
    offset += 1;

    // Timestamp (8 bytes, big endian)
    buf.writeBigUInt64BE(BigInt(timestamp), offset);
    offset += 8;

    // Data
    buf.writeUInt32BE(data.length, offset);
    offset += 4;
    Buffer.from(data).copy(buf, offset);

    this.streamWs.send(buf);
  }

  /**
   * Register a handler for binary stream frames
   */
  onStreamFrame(streamId: string, callback: (frame: StreamFrame) => void): void {
    if (!this.streamHandlers.has(streamId)) {
      this.streamHandlers.set(streamId, new Set());
    }
    this.streamHandlers.get(streamId)!.add(callback);
  }

  /**
   * Handle incoming stream frame
   */
  private handleStreamFrame(data: Buffer): void {
    try {
      let offset = 1; // Skip message type

      // Read stream ID
      const streamIdLen = data.readUInt32BE(offset);
      offset += 4;
      const streamId = data.toString('utf8', offset, offset + streamIdLen);
      offset += streamIdLen;

      // Read frame type
      const frameTypeValue = data.readUInt8(offset);
      offset += 1;
      const frameType: 'keyframe' | 'delta' = frameTypeValue === 1 ? 'keyframe' : 'delta';

      // Read timestamp
      const timestamp = Number(data.readBigUInt64BE(offset));
      offset += 8;

      // Read data
      const dataLen = data.readUInt32BE(offset);
      offset += 4;
      const frameData = new Uint8Array(data.buffer, data.byteOffset + offset, dataLen);

      const frame: StreamFrame = {
        streamId,
        frameType,
        timestamp,
        data: frameData,
      };

      // Notify handlers
      const handlers = this.streamHandlers.get(streamId);
      if (handlers) {
        handlers.forEach(callback => callback(frame));
      }
    } catch (error) {
      console.error('Error handling stream frame:', error);
    }
  }

  /**
   * Save the database state to bytes
   */
  saveState(): Uint8Array {
    return this.db.saveState();
  }

  /**
   * Load the database state from bytes
   */
  loadState(bytes: Uint8Array): void {
    this.db.loadState(bytes);
  }
}
