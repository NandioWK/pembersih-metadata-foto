import type { SerializedMetadataError } from '../core/errors.ts';
import type {
  InspectionResult,
  SupportedImageFormat,
  SupportedMimeType,
} from '../core/types.ts';

export type WorkerInspectRequest = {
  readonly type: 'inspect';
  readonly jobId: string;
  readonly fileName: string;
  readonly buffer: ArrayBuffer;
};

export type WorkerCleanRequest = {
  readonly type: 'clean';
  readonly jobId: string;
  readonly fileName: string;
  readonly buffer: ArrayBuffer;
  readonly preserveOrientation?: boolean;
};

export type WorkerRequest = WorkerInspectRequest | WorkerCleanRequest;

export type WorkerProgressResponse = {
  readonly type: 'progress';
  readonly jobId: string;
  readonly action: 'inspect' | 'clean';
  readonly percent: number;
  readonly stageLabel: string;
};

export type WorkerInspectDoneResponse = {
  readonly type: 'done';
  readonly jobId: string;
  readonly action: 'inspect';
  readonly result: InspectionResult;
};

export type WorkerCleanDoneResponse = {
  readonly type: 'done';
  readonly jobId: string;
  readonly action: 'clean';
  readonly format: SupportedImageFormat;
  readonly mimeType: SupportedMimeType;
  readonly cleanedBuffer: ArrayBuffer;
  readonly originalByteLength: number;
  readonly cleanedByteLength: number;
  readonly removedBytes: number;
  readonly removedSegmentsCount: number;
  readonly preservedOrientation: number | null;
  readonly afterInspection: InspectionResult;
};

export type WorkerErrorResponse = {
  readonly type: 'error';
  readonly jobId: string;
  readonly action: 'inspect' | 'clean';
  readonly error: SerializedMetadataError;
};

export type WorkerResponse =
  | WorkerProgressResponse
  | WorkerInspectDoneResponse
  | WorkerCleanDoneResponse
  | WorkerErrorResponse;
