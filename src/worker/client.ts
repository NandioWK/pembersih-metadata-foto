import { MetadataError, ProcessingError, rehydrateError } from '../core/errors.ts';
import type { InspectionResult, SupportedImageFormat, SupportedMimeType } from '../core/types.ts';
import type { WorkerCleanDoneResponse, WorkerResponse } from './protocol.ts';

export interface CleanWorkerOutput {
  readonly format: SupportedImageFormat;
  readonly mimeType: SupportedMimeType;
  readonly cleanedBuffer: ArrayBuffer;
  readonly originalByteLength: number;
  readonly cleanedByteLength: number;
  readonly removedBytes: number;
  readonly removedSegmentsCount: number;
  readonly preservedOrientation: number | null;
  readonly afterInspection: InspectionResult;
}

export interface QueueStatusSnapshot {
  readonly pendingCount: number;
  readonly activeJobId: string | null;
  readonly completedInBatch: number;
  readonly totalInBatch: number;
}

type QueueTask = {
  readonly jobId: string;
  readonly action: 'inspect' | 'clean';
  readonly fileName: string;
  readonly getBuffer: () => Promise<ArrayBuffer>;
  readonly preserveOrientation?: boolean;
  readonly onProgress?: (percent: number, stageLabel: string) => void;
  readonly resolveInspect?: (res: InspectionResult) => void;
  readonly resolveClean?: (res: CleanWorkerOutput) => void;
  readonly reject: (err: MetadataError) => void;
};

export class MetadataWorkerClient {
  private readonly worker: Worker;
  private readonly pendingQueue: QueueTask[] = [];
  private activeTask: QueueTask | null = null;
  private completedInBatch = 0;
  private totalInBatch = 0;
  private jobCounter = 0;
  private readonly queueListeners = new Set<(snapshot: QueueStatusSnapshot) => void>();

  constructor() {
    this.worker = new Worker(new URL('./metadata.worker.ts', import.meta.url), {
      type: 'module',
    });

    this.worker.addEventListener('message', (event: MessageEvent<WorkerResponse>) => {
      this.handleWorkerMessage(event.data);
    });

    this.worker.addEventListener('error', (event: ErrorEvent) => {
      const fatalErr = new ProcessingError(
        'Web Worker pemroses byte mengalami gangguan tak terduga.',
        event.message
      );
      if (this.activeTask) {
        const current = this.activeTask;
        this.activeTask = null;
        this.completedInBatch++;
        current.reject(fatalErr);
        this.notifyQueueListeners();
        void this.pumpNext();
      }
    });
  }

  onQueueStatusChange(listener: (snapshot: QueueStatusSnapshot) => void): () => void {
    this.queueListeners.add(listener);
    return () => {
      this.queueListeners.delete(listener);
    };
  }

  private notifyQueueListeners(): void {
    const snapshot: QueueStatusSnapshot = {
      pendingCount: this.pendingQueue.length + (this.activeTask ? 1 : 0),
      activeJobId: this.activeTask?.jobId ?? null,
      completedInBatch: this.completedInBatch,
      totalInBatch: this.totalInBatch,
    };
    for (const listener of this.queueListeners) {
      listener(snapshot);
    }
  }

  enqueueInspect(
    file: File,
    onProgress?: (percent: number, stageLabel: string) => void
  ): Promise<InspectionResult> {
    const jobId = `job-${++this.jobCounter}`;
    this.totalInBatch++;
    this.notifyQueueListeners();

    return new Promise<InspectionResult>((resolve, reject) => {
      this.pendingQueue.push({
        jobId,
        action: 'inspect',
        fileName: file.name,
        getBuffer: () => file.arrayBuffer(),
        onProgress,
        resolveInspect: resolve,
        reject,
      });
      void this.pumpNext();
    });
  }

  enqueueClean(
    file: File,
    options?: {
      preserveOrientation?: boolean;
      onProgress?: (percent: number, stageLabel: string) => void;
    }
  ): Promise<CleanWorkerOutput> {
    const jobId = `job-${++this.jobCounter}`;
    this.totalInBatch++;
    this.notifyQueueListeners();

    return new Promise<CleanWorkerOutput>((resolve, reject) => {
      this.pendingQueue.push({
        jobId,
        action: 'clean',
        fileName: file.name,
        getBuffer: () => file.arrayBuffer(),
        preserveOrientation: options?.preserveOrientation,
        onProgress: options?.onProgress,
        resolveClean: resolve,
        reject,
      });
      void this.pumpNext();
    });
  }

  private async pumpNext(): Promise<void> {
    if (this.activeTask !== null) return;
    const next = this.pendingQueue.shift();
    if (!next) {
      this.completedInBatch = 0;
      this.totalInBatch = 0;
      this.notifyQueueListeners();
      return;
    }

    this.activeTask = next;
    this.notifyQueueListeners();

    try {
      next.onProgress?.(10, 'Membaca byte file ke memori lokal…');
      const buffer = await next.getBuffer();

      if (next.action === 'inspect') {
        this.worker.postMessage(
          {
            type: 'inspect',
            jobId: next.jobId,
            fileName: next.fileName,
            buffer,
          },
          [buffer]
        );
      } else {
        this.worker.postMessage(
          {
            type: 'clean',
            jobId: next.jobId,
            fileName: next.fileName,
            buffer,
            preserveOrientation: next.preserveOrientation === true,
          },
          [buffer]
        );
      }
    } catch (err: unknown) {
      this.activeTask = null;
      this.completedInBatch++;
      next.reject(
        new ProcessingError(
          'Gagal membaca byte file dari penyimpanan perangkat.',
          err instanceof Error ? err.message : String(err)
        )
      );
      this.notifyQueueListeners();
      void this.pumpNext();
    }
  }

  private handleWorkerMessage(msg: WorkerResponse): void {
    const current = this.activeTask;
    if (!current || current.jobId !== msg.jobId) return;

    if (msg.type === 'progress') {
      current.onProgress?.(msg.percent, msg.stageLabel);
      return;
    }

    this.activeTask = null;
    this.completedInBatch++;

    if (msg.type === 'error') {
      current.reject(rehydrateError(msg.error));
    } else if (msg.action === 'inspect') {
      current.resolveInspect?.(msg.result);
    } else {
      const cleanDone: WorkerCleanDoneResponse = msg;
      current.resolveClean?.({
        format: cleanDone.format,
        mimeType: cleanDone.mimeType,
        cleanedBuffer: cleanDone.cleanedBuffer,
        originalByteLength: cleanDone.originalByteLength,
        cleanedByteLength: cleanDone.cleanedByteLength,
        removedBytes: cleanDone.removedBytes,
        removedSegmentsCount: cleanDone.removedSegmentsCount,
        preservedOrientation: cleanDone.preservedOrientation,
        afterInspection: cleanDone.afterInspection,
      });
    }

    this.notifyQueueListeners();
    void this.pumpNext();
  }

  dispose(): void {
    this.worker.terminate();
  }
}
