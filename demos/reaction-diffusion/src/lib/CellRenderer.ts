// Copyright 2025 Everyside Innovations, LLC
// SPDX-License-Identifier: Apache-2.0

/**
 * Simple canvas renderer for cell data from SwirlDB
 * Browsers only render - they don't simulate!
 */

import type { Cell } from './dataModel';

export class CellRenderer {
  private ctx: CanvasRenderingContext2D;
  private imageData: ImageData;
  private width: number;
  private height: number;
  private cellSize: number;

  constructor(canvas: HTMLCanvasElement, width: number, height: number, cellSize: number = 1) {
    this.width = width;
    this.height = height;
    this.cellSize = cellSize;

    const ctx = canvas.getContext('2d');
    if (!ctx) throw new Error('Could not get 2D context');
    this.ctx = ctx;

    // Initialize image data
    this.imageData = ctx.createImageData(width, height);

    // Fill with black initially
    for (let i = 0; i < this.imageData.data.length; i += 4) {
      this.imageData.data[i + 3] = 255; // Alpha
    }
  }

  /**
   * Update cells from SwirlDB data
   * Only updates the cells that changed
   */
  updateCells(cells: { [id: number]: Cell }) {
    const data = this.imageData.data;

    for (const idStr in cells) {
      const cell = cells[idStr];
      if (!cell) continue;

      const id = cell.id;
      const pixelIndex = id * 4;

      // Simple intensity based on chemical B
      const intensity = Math.min(1.0, cell.B * 2.5);

      // Use user color if present, otherwise grayscale
      const hasColor = cell.r > 0 || cell.g > 0 || cell.b > 0;

      if (hasColor) {
        data[pixelIndex] = cell.r * intensity;
        data[pixelIndex + 1] = cell.g * intensity;
        data[pixelIndex + 2] = cell.b * intensity;
      } else {
        const gray = 255 * intensity;
        data[pixelIndex] = gray;
        data[pixelIndex + 1] = gray;
        data[pixelIndex + 2] = gray;
      }
      data[pixelIndex + 3] = 255; // Alpha
    }
  }

  /**
   * Render the image data to canvas
   */
  render() {
    if (this.cellSize === 1) {
      // Direct 1:1 rendering
      this.ctx.putImageData(this.imageData, 0, 0);
    } else {
      // Scaled rendering
      const tempCanvas = document.createElement('canvas');
      tempCanvas.width = this.width;
      tempCanvas.height = this.height;
      const tempCtx = tempCanvas.getContext('2d')!;
      tempCtx.putImageData(this.imageData, 0, 0);

      this.ctx.imageSmoothingEnabled = true;
      this.ctx.imageSmoothingQuality = 'high';
      this.ctx.drawImage(
        tempCanvas,
        0, 0, this.width, this.height,
        0, 0, this.width * this.cellSize, this.height * this.cellSize
      );
    }
  }

  /**
   * Clear the canvas
   */
  clear() {
    const data = this.imageData.data;
    for (let i = 0; i < data.length; i += 4) {
      data[i] = 0;
      data[i + 1] = 0;
      data[i + 2] = 0;
      data[i + 3] = 255;
    }
    this.render();
  }
}
