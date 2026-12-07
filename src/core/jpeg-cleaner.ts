import {
  buildMinimalOrientationApp1Segment,
  hasExifApp1Prefix,
  parseExifTiff,
} from './exif-tiff.ts';
import { toUint8Array } from './format.ts';
import {
  isCleanJfifPayload,
  isIccProfilePayload,
  isJfifPayload,
  isStandardAdobeApp14Payload,
  parseJpeg,
  scanJpegStructure,
} from './jpeg-parser.ts';
import type { CleanOptions, CleanResult } from './types.ts';

function buildSanitizedJfifSegment(originalPayload: Uint8Array): Uint8Array {
  // 2B marker (FF E0) + 2B length (00 10 = 16) + 14B JFIF header without RGB thumbnail
  const out = new Uint8Array(18);
  out[0] = 0xff;
  out[1] = 0xe0;
  out[2] = 0x00;
  out[3] = 0x10;
  // Copy "JFIF\0" (5B) + version (2B) + units (1B) + Xdensity (2B) + Ydensity (2B) = 12 bytes
  out.set(originalPayload.subarray(0, 12), 4);
  // Zero Xthumbnail & Ythumbnail
  out[16] = 0x00;
  out[17] = 0x00;
  return out;
}

function isRemovableMetadataMarker(marker: number): boolean {
  // APP1 (0xE1), APP3..APP13 (0xE3..0xED), APP15 (0xEF), COM (0xFE)
  if (marker === 0xe1 || marker === 0xef || marker === 0xfe) {
    return true;
  }
  if (marker >= 0xe3 && marker <= 0xed) {
    return true;
  }
  return false;
}

/**
 * Membersihkan metadata JPEG secara 100% lossless melalui pemotongan segmen byte langsung.
 * DILARANG dan TIDAK PERNAH mendekode atau mengenkode ulang piksel (tanpa <canvas>).
 * Seluruh data stream piksel dari SOS (0xFFDA) hingga EOI (0xFFD9) disalin bit-identik.
 */
export function cleanJpeg(input: ArrayBuffer | Uint8Array, options?: CleanOptions): CleanResult {
  const bytes = toUint8Array(input);
  const structure = scanJpegStructure(bytes);

  let orientationToPreserve: number | null = null;
  if (options?.preserveOrientation === true) {
    for (const seg of structure.segments) {
      if (seg.marker === 0xe1) {
        const payload = bytes.subarray(seg.payloadOffset, seg.segmentEnd);
        if (hasExifApp1Prefix(payload)) {
          const parsed = parseExifTiff(payload);
          if (
            parsed.orientation !== null &&
            parsed.orientation >= 2 &&
            parsed.orientation <= 8
          ) {
            orientationToPreserve = parsed.orientation;
          }
          break;
        }
      }
    }
  }

  const chunks: Uint8Array[] = [];
  // 1. Canonical 2-byte SOI (0xFFD8)
  chunks.push(new Uint8Array([0xff, 0xd8]));

  let removedSegmentsCount = 0;
  let orientationInserted = false;

  for (const seg of structure.segments) {
    const payload = bytes.subarray(seg.payloadOffset, seg.segmentEnd);

    if (seg.marker === 0xe0) {
      if (isCleanJfifPayload(payload)) {
        chunks.push(bytes.subarray(seg.markerStart, seg.segmentEnd));
      } else if (isJfifPayload(payload)) {
        // Strip embedded RGB thumbnail inside JFIF APP0 while keeping pixel density header
        chunks.push(buildSanitizedJfifSegment(payload));
        removedSegmentsCount++;
      } else {
        // Drop JFXX thumbnail extension or vendor APP0
        removedSegmentsCount++;
      }
      continue;
    }

    // Insert optional minimal Orientation-only APP1 right after APP0 (or after SOI if no APP0)
    if (orientationToPreserve !== null && !orientationInserted) {
      chunks.push(buildMinimalOrientationApp1Segment(orientationToPreserve));
      orientationInserted = true;
    }

    if (seg.marker === 0xe2) {
      if (isIccProfilePayload(payload)) {
        // Preserve ICC color profile (Display P3 / Adobe RGB fidelity)
        chunks.push(bytes.subarray(seg.markerStart, seg.segmentEnd));
      } else {
        removedSegmentsCount++;
      }
      continue;
    }

    if (seg.marker === 0xee) {
      if (isStandardAdobeApp14Payload(payload)) {
        // Preserve 12-byte Adobe color-space transform marker (YCbCr/RGB/YCCK decoder flag)
        chunks.push(bytes.subarray(seg.markerStart, seg.segmentEnd));
      } else {
        removedSegmentsCount++;
      }
      continue;
    }

    if (isRemovableMetadataMarker(seg.marker)) {
      removedSegmentsCount++;
      continue;
    }

    // Keep all essential decoder segments bit-identically (DQT, DHT, DAC, DRI, SOF*, RST*, etc.)
    chunks.push(bytes.subarray(seg.markerStart, seg.segmentEnd));
  }

  if (orientationToPreserve !== null && !orientationInserted) {
    chunks.push(buildMinimalOrientationApp1Segment(orientationToPreserve));
    orientationInserted = true;
  }

  if (structure.eoiEndOffset < bytes.byteLength) {
    for (let i = structure.eoiEndOffset; i < bytes.byteLength; i++) {
      if (bytes[i] !== 0x00) {
        removedSegmentsCount++;
        break;
      }
    }
  }

  // 2. Append entire entropy-coded scan stream from SOS (0xFFDA) through EOI (0xFFD9) untouched
  const pixelScanSlice = bytes.subarray(structure.sosOffset, structure.eoiEndOffset);
  chunks.push(pixelScanSlice);

  let cleanedByteLength = 0;
  for (const chunk of chunks) {
    cleanedByteLength += chunk.byteLength;
  }

  const cleanedBytes = new Uint8Array(cleanedByteLength);
  let writeOffset = 0;
  for (const chunk of chunks) {
    cleanedBytes.set(chunk, writeOffset);
    writeOffset += chunk.byteLength;
  }

  const afterInspection = parseJpeg(cleanedBytes);

  return {
    format: 'jpeg',
    mimeType: 'image/jpeg',
    cleanedBytes,
    originalByteLength: bytes.byteLength,
    cleanedByteLength,
    removedBytes: bytes.byteLength - cleanedByteLength,
    removedSegmentsCount,
    preservedOrientation: orientationToPreserve,
    afterInspection,
  };
}
