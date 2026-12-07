import { unzipSync } from 'fflate';
import { describe, expect, it } from 'vitest';
import { cleanImage, inspectImage } from '../src/core/index.ts';
import { buildZipArchiveBytes } from '../src/ui/zip-download.ts';
import {
  buildPngChunk,
  buildSyntheticJpeg,
  buildSyntheticPng,
  buildSyntheticWebp,
  buildTiffPayload,
} from './helpers/binary-builders.ts';

describe('Clean Images, PNG/WebP Chunk Stripping & ZIP Packaging', () => {
  it('detects clean plain JPEG without metadata as hasMetadata === false without error', () => {
    const cleanJpegBytes = buildSyntheticJpeg({
      appSegments: [],
      entropyPayloadSize: 128,
    });

    const result = inspectImage(cleanJpegBytes);
    expect(result.format).toBe('jpeg');
    expect(result.hasMetadata).toBe(false);
    expect(result.totalFields).toBe(0);
    expect(result.hasGps).toBe(false);
    expect(result.gpsCoordinates).toBeNull();
  });

  it('detects clean PNG screenshot without metadata as hasMetadata === false without error', () => {
    const cleanPngBytes = buildSyntheticPng();

    const result = inspectImage(cleanPngBytes);
    expect(result.format).toBe('png');
    expect(result.hasMetadata).toBe(false);
    expect(result.totalFields).toBe(0);
    expect(result.hasGps).toBe(false);
    expect(result.dimensions).toEqual({ width: 4, height: 4 });
  });

  it('detects and strips PNG eXIf, tEXt, iTXt (XMP), and tIME chunks cleanly', async () => {
    const tiffWithGps = buildTiffPayload({
      endianness: 'II',
      make: 'Fujifilm',
      model: 'X-T5',
      dateTimeOriginal: '2026:05:10 08:00:00',
      gps: {
        latRef: 'S',
        latDms: [
          [7, 1],
          [47, 1],
          [4900, 100],
        ],
        lonRef: 'E',
        lonDms: [
          [110, 1],
          [22, 1],
          [1400, 100],
        ],
      },
    });

    const textSoftware = new TextEncoder().encode('Software\0Adobe ImageReady');
    const itxtXmp = new TextEncoder().encode(
      'XML:com.adobe.xmp\0\0\0\0\0<x:xmpmeta>private</x:xmpmeta>'
    );
    const timeChunkData = new Uint8Array([0x07, 0xea, 12, 7, 19, 30, 0]); // 2026-12-07 19:30:00

    const dirtyPng = buildSyntheticPng([
      buildPngChunk('eXIf', tiffWithGps),
      buildPngChunk('tEXt', textSoftware),
      buildPngChunk('iTXt', itxtXmp),
      buildPngChunk('tIME', timeChunkData),
    ]);

    const before = inspectImage(dirtyPng);
    expect(before.format).toBe('png');
    expect(before.hasMetadata).toBe(true);
    expect(before.hasGps).toBe(true);
    expect(before.totalFields).toBeGreaterThanOrEqual(5);

    const cleaned = await cleanImage(dirtyPng);
    expect(cleaned.removedSegmentsCount).toBe(4);
    expect(cleaned.afterInspection.hasMetadata).toBe(false);
    expect(cleaned.afterInspection.totalFields).toBe(0);
    expect(cleaned.afterInspection.hasGps).toBe(false);
    expect(cleaned.afterInspection.dimensions).toEqual({ width: 4, height: 4 });
  });

  it('detects and strips RIFF WebP EXIF & XMP chunks while clearing VP8X metadata flags and keeping ICCP', async () => {
    const tiff = buildTiffPayload({
      endianness: 'MM',
      make: 'Google',
      model: 'Pixel 9 Pro',
      dateTimeOriginal: '2026:09:12 11:20:30',
      gps: {
        latRef: 'N',
        latDms: [
          [1, 1],
          [17, 1],
          [2500, 100],
        ],
        lonRef: 'E',
        lonDms: [
          [103, 1],
          [51, 1],
          [700, 100],
        ],
      },
    });

    const dirtyWebp = buildSyntheticWebp({
      exifTiff: tiff,
      xmpXml: '<x:xmpmeta>location-history</x:xmpmeta>',
      includeIcc: true,
    });

    const before = inspectImage(dirtyWebp);
    expect(before.format).toBe('webp');
    expect(before.hasMetadata).toBe(true);
    expect(before.hasGps).toBe(true);
    expect(before.hasIccProfile).toBe(true);

    const cleaned = await cleanImage(dirtyWebp);
    expect(cleaned.removedSegmentsCount).toBe(2);
    expect(cleaned.afterInspection.hasMetadata).toBe(false);
    expect(cleaned.afterInspection.totalFields).toBe(0);
    expect(cleaned.afterInspection.hasIccProfile).toBe(true);

    // Verify RIFF size header & VP8X flags bitfield at byte 20 (12 RIFF + 8 VP8X header)
    const view = new DataView(
      cleaned.cleanedBytes.buffer,
      cleaned.cleanedBytes.byteOffset,
      cleaned.cleanedBytes.byteLength
    );
    expect(view.getUint32(4, true)).toBe(cleaned.cleanedByteLength - 8);
    const vp8xFlags = cleaned.cleanedBytes[20];
    expect(vp8xFlags & 0x08).toBe(0); // EXIF bit cleared
    expect(vp8xFlags & 0x04).toBe(0); // XMP bit cleared
    expect(vp8xFlags & 0x20).toBe(0x20); // ICCP bit preserved
  });

  it('packages multiple cleaned files into a valid local ZIP archive via fflate with collision-safe names', () => {
    const cleanJpeg = buildSyntheticJpeg({ entropyPayloadSize: 32 });
    const cleanPng = buildSyntheticPng();

    const zipBytes = buildZipArchiveBytes([
      {
        originalName: 'liburan.jpg',
        format: 'jpeg',
        mimeType: 'image/jpeg',
        bytes: cleanJpeg,
      },
      {
        originalName: 'liburan.jpg',
        format: 'jpeg',
        mimeType: 'image/jpeg',
        bytes: cleanJpeg,
      },
      {
        originalName: 'bukti.png',
        format: 'png',
        mimeType: 'image/png',
        bytes: cleanPng,
      },
    ]);

    const extracted = unzipSync(zipBytes);
    expect(Object.keys(extracted).sort()).toEqual([
      'bukti-bersih.png',
      'liburan-bersih-2.jpg',
      'liburan-bersih.jpg',
    ]);
    expect(extracted['liburan-bersih.jpg']).toEqual(cleanJpeg);
    expect(extracted['bukti-bersih.png']).toEqual(cleanPng);
  });
});
