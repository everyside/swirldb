// Copyright 2025 Everyside Innovations, LLC
// SPDX-License-Identifier: Apache-2.0

/**
 * Simple WebSocket broadcast server for binary streaming
 * Bypasses SwirlDB CRDT entirely - just broadcasts binary frames to all connected clients
 */

import WebSocket, { WebSocketServer } from 'ws';

const PORT = 3031;

// Store all connected clients
const clients = new Set<WebSocket>();

// Create WebSocket server
const wss = new WebSocketServer({ port: PORT });

wss.on('connection', (ws: WebSocket) => {
  console.log('📱 Client connected to stream server');
  clients.add(ws);

  ws.on('close', () => {
    console.log('❌ Client disconnected from stream server');
    clients.delete(ws);
  });

  ws.on('error', (error) => {
    console.error('WebSocket error:', error);
    clients.delete(ws);
  });

  // When a client (simulation server) sends a binary frame, broadcast to all other clients
  ws.on('message', (data: Buffer) => {
    // Broadcast to all OTHER clients (not the sender)
    clients.forEach((client) => {
      if (client !== ws && client.readyState === WebSocket.OPEN) {
        client.send(data);
      }
    });
  });
});

console.log(`🚀 Binary stream broadcast server listening on ws://localhost:${PORT}`);
console.log('   Clients can connect to receive binary stream frames');
