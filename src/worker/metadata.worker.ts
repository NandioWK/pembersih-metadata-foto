/// <reference lib="webworker" />

import { cleanImage, inspectImage, ProcessingError, serializeError } from '../core/index.ts';
import type { WorkerRequest, WorkerResponse } from './protocol.ts';

const workerScope: DedicatedWorkerGlobalScope = self as DedicatedWorkerGlobalScope;

function emit(message: WorkerResponse, transfer?: Transferable[]): void {
  if (transfer && transfer.length > 0) {
    workerScope.postMessage(message, transfer);
  } else {
    workerScope.postMessage(message);
  }
}

async function offscreenNonJpegFallback(
  bytes: Uint8Array,
  mimeType: 'image/png' | 'image/webp'
): Promise<Uint8Array> {
  if (typeof OffscreenCanvas === 'undefined' || typeof createImageBitmap === 'undefined') {
    throw new ProcessingError(
      'Lingkungan browser tidak mendukung OffscreenCanvas untuk jalur cadangan non-JPEG.'
    );
  }
  const sourceCopy = new Uint8Array(bytes.byteLength);
  sourceCopy.set(bytes);
  const blob = new Blob([sourceCopy], { type: mimeType });
  const bitmap = await createImageBitmap(blob);
  try {
    const canvas = new OffscreenCanvas(bitmap.width, bitmap.height);
    const ctx = canvas.getContext('2d');
    if (!ctx) {
      throw new ProcessingError('Gagal menginisialisasi konteks 2D OffscreenCanvas.');
    }
    ctx.drawImage(bitmap, 0, 0);
    const cleanBlob = await canvas.convertToBlob({
      type: mimeType,
      quality: mimeType === 'image/webp' ? 0.95 : undefined,
    });
    return new Uint8Array(await cleanBlob.arrayBuffer());
  } finally {
    bitmap.close();
  }
}

function toExactArrayBuffer(bytes: Uint8Array): ArrayBuffer {
  if (
    bytes.buffer instanceof ArrayBuffer &&
    bytes.byteOffset === 0 &&
    bytes.byteLength === bytes.buffer.byteLength
  ) {
    return bytes.buffer;
  }
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  return copy.buffer;
}

const taskQueue: WorkerRequest[] = [];
let isRunning = false;

async function drainQueue(): Promise<void> {
  if (isRunning) return;
  isRunning = true;

  while (taskQueue.length > 0) {
    const req = taskQueue.shift();
    if (!req) continue;

    try {
      if (req.type === 'inspect') {
        emit({
          type: 'progress',
          jobId: req.jobId,
          action: 'inspect',
          percent: 30,
          stageLabel: 'Memeriksa header byte & segmen metadata…',
        });

        const result = inspectImage(req.buffer);

        emit({
          type: 'progress',
          jobId: req.jobId,
          action: 'inspect',
          percent: 100,
          stageLabel: 'Inspeksi selesai',
        });

        emit({
          type: 'done',
          jobId: req.jobId,
          action: 'inspect',
          result,
        });
      } else {
        emit({
          type: 'progress',
          jobId: req.jobId,
          action: 'clean',
          percent: 25,
          stageLabel: 'Memotong segmen metadata tersembunyi…',
        });

        const cleaned = await cleanImage(req.buffer, {
          preserveOrientation: req.preserveOrientation === true,
          nonJpegCanvasFallback: offscreenNonJpegFallback,
        });

        emit({
          type: 'progress',
          jobId: req.jobId,
          action: 'clean',
          percent: 85,
          stageLabel: 'Memverifikasi 0 metadata tersisa…',
        });

        const cleanedBuffer = toExactArrayBuffer(cleaned.cleanedBytes);

        emit(
          {
            type: 'done',
            jobId: req.jobId,
            action: 'clean',
            format: cleaned.format,
            mimeType: cleaned.mimeType,
            cleanedBuffer,
            originalByteLength: cleaned.originalByteLength,
            cleanedByteLength: cleaned.cleanedByteLength,
            removedBytes: cleaned.removedBytes,
            removedSegmentsCount: cleaned.removedSegmentsCount,
            preservedOrientation: cleaned.preservedOrientation,
            afterInspection: cleaned.afterInspection,
          },
          [cleanedBuffer]
        );
      }
    } catch (err: unknown) {
      emit({
        type: 'error',
        jobId: req.jobId,
        action: req.type,
        error: serializeError(err),
      });
    }
  }

  isRunning = false;
}

workerScope.addEventListener('message', (event: MessageEvent<WorkerRequest>) => {
  taskQueue.push(event.data);
  void drainQueue();
});
