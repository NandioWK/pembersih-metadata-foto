import { UnsupportedFormatError } from './errors.ts';
import type { SupportedImageFormat, SupportedMimeType } from './types.ts';

export interface FormatDetectionResult {
  readonly format: SupportedImageFormat;
  readonly mimeType: SupportedMimeType;
  readonly magicSignature: string;
}

const PNG_SIGNATURE = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a] as const;

export function toUint8Array(input: ArrayBuffer | Uint8Array): Uint8Array {
  return input instanceof Uint8Array ? input : new Uint8Array(input);
}

function formatHexPreview(bytes: Uint8Array, maxBytes = 8): string {
  const len = Math.min(bytes.byteLength, maxBytes);
  const parts: string[] = [];
  for (let i = 0; i < len; i++) {
    parts.push(bytes[i].toString(16).toUpperCase().padStart(2, '0'));
  }
  return parts.join(' ');
}

export function detectImageFormat(input: ArrayBuffer | Uint8Array): FormatDetectionResult {
  const bytes = toUint8Array(input);

  if (bytes.byteLength === 0) {
    throw new UnsupportedFormatError(
      'File kosong (0 byte). Pilih file foto JPEG, PNG, atau WebP yang valid.',
      'Empty ArrayBuffer (0 bytes)'
    );
  }

  // 1. PNG: 8-byte signature 89 50 4E 47 0D 0A 1A 0A
  if (bytes.byteLength >= 8) {
    let isPng = true;
    for (let i = 0; i < 8; i++) {
      if (bytes[i] !== PNG_SIGNATURE[i]) {
        isPng = false;
        break;
      }
    }
    if (isPng) {
      return {
        format: 'png',
        mimeType: 'image/png',
        magicSignature: '89 50 4E 47 0D 0A 1A 0A',
      };
    }
  }

  // 2. WebP: 12-byte RIFF....WEBP header
  if (
    bytes.byteLength >= 12 &&
    bytes[0] === 0x52 && // 'R'
    bytes[1] === 0x49 && // 'I'
    bytes[2] === 0x46 && // 'F'
    bytes[3] === 0x46 && // 'F'
    bytes[8] === 0x57 && // 'W'
    bytes[9] === 0x45 && // 'E'
    bytes[10] === 0x42 && // 'B'
    bytes[11] === 0x50 // 'P'
  ) {
    return {
      format: 'webp',
      mimeType: 'image/webp',
      magicSignature: 'RIFF....WEBP',
    };
  }

  // 3. JPEG: 2-byte SOI 0xFF 0xD8
  if (bytes.byteLength >= 2 && bytes[0] === 0xff && bytes[1] === 0xd8) {
    return {
      format: 'jpeg',
      mimeType: 'image/jpeg',
      magicSignature: 'FF D8 (JPEG SOI)',
    };
  }

  // Diagnostic detection for common masquerading formats (e.g., PDF or text renamed to .jpg)
  const previewHex = formatHexPreview(bytes);
  if (
    bytes.byteLength >= 4 &&
    bytes[0] === 0x25 && // '%'
    bytes[1] === 0x50 && // 'P'
    bytes[2] === 0x44 && // 'D'
    bytes[3] === 0x46 // 'F'
  ) {
    throw new UnsupportedFormatError(
      'File ini terdeteksi sebagai dokumen PDF dari byte header (%PDF), bukan foto. Hanya gambar JPEG, PNG, dan WebP yang didukung.',
      `Detected PDF header: ${previewHex}`
    );
  }

  if (
    bytes.byteLength >= 4 &&
    bytes[0] === 0x47 && // 'G'
    bytes[1] === 0x49 && // 'I'
    bytes[2] === 0x46 && // 'F'
    bytes[3] === 0x38 // '8'
  ) {
    throw new UnsupportedFormatError(
      'Format gambar GIF tidak termasuk dalam cakupan aplikasi ini. Gunakan file JPEG, PNG, atau WebP.',
      `Detected GIF header: ${previewHex}`
    );
  }

  if (
    bytes.byteLength >= 12 &&
    bytes[4] === 0x66 && // 'f'
    bytes[5] === 0x74 && // 't'
    bytes[6] === 0x79 && // 'y'
    bytes[7] === 0x70 // 'p'
  ) {
    throw new UnsupportedFormatError(
      'Format kontainer ISO/HEIC/AVIF belum didukung. Konversi atau gunakan foto JPEG, PNG, atau WebP.',
      `Detected ISO BMFF ftyp header: ${previewHex}`
    );
  }

  throw new UnsupportedFormatError(
    'Bukan file gambar yang didukung (byte header tidak cocok dengan JPEG, PNG, maupun WebP meskipun ekstensi file diganti).',
    `Unrecognized magic bytes: ${previewHex}`
  );
}
