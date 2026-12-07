import { detectImageFormat, toUint8Array } from './format.ts';
import { cleanJpeg } from './jpeg-cleaner.ts';
import { parseJpeg } from './jpeg-parser.ts';
import { cleanPng, cleanWebp, inspectPng, inspectWebp } from './raster-fallback.ts';
import type { CleanOptions, CleanResult, InspectionResult } from './types.ts';

export * from './errors.ts';
export * from './exif-tiff.ts';
export * from './format.ts';
export * from './jpeg-cleaner.ts';
export * from './jpeg-parser.ts';
export * from './raster-fallback.ts';
export * from './types.ts';

/**
 * Menginspeksi format (berbasis magic bytes) dan seluruh metadata tersembunyi pada file gambar.
 */
export function inspectImage(input: ArrayBuffer | Uint8Array): InspectionResult {
  const bytes = toUint8Array(input);
  const { format } = detectImageFormat(bytes);

  switch (format) {
    case 'jpeg':
      return parseJpeg(bytes);
    case 'png':
      return inspectPng(bytes);
    case 'webp':
      return inspectWebp(bytes);
  }
}

/**
 * Membersihkan seluruh metadata tersembunyi pada JPEG (100% lossless byte-slicing tanpa Canvas),
 * PNG, atau WebP.
 */
export async function cleanImage(
  input: ArrayBuffer | Uint8Array,
  options?: CleanOptions
): Promise<CleanResult> {
  const bytes = toUint8Array(input);
  const { format } = detectImageFormat(bytes);

  switch (format) {
    case 'jpeg':
      return cleanJpeg(bytes, options);
    case 'png':
      return cleanPng(bytes, options);
    case 'webp':
      return cleanWebp(bytes, options);
  }
}
