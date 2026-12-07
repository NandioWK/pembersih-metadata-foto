import { describe, expect, it } from 'vitest';
import {
  cleanImage,
  cleanJpeg,
  CorruptedImageError,
  inspectImage,
  MalformedExifError,
  scanJpegStructure,
  UnsupportedFormatError,
} from '../src/core/index.ts';
import {
  buildExifApp1Segment,
  buildSyntheticJpeg,
  wrapJpegSegment,
} from './helpers/binary-builders.ts';

describe('Corrupted Files, Non-Images, Malformed EXIF & >= 20 MB Stress Test', () => {
  it('throws UnsupportedFormatError on empty buffer, text file, or fake PDF renamed to .jpg', async () => {
    expect(() => inspectImage(new Uint8Array(0))).toThrow(UnsupportedFormatError);

    const fakeTextAsJpg = new TextEncoder().encode('Ini hanya teks biasa yang dinamai foto.jpg');
    expect(() => inspectImage(fakeTextAsJpg)).toThrow(UnsupportedFormatError);
    await expect(cleanImage(fakeTextAsJpg)).rejects.toBeInstanceOf(UnsupportedFormatError);

    const fakePdfAsJpg = new TextEncoder().encode('%PDF-1.7\n1 0 obj\n<< /Type /Catalog >>\nendobj');
    try {
      inspectImage(fakePdfAsJpg);
      expect.unreachable('Should have thrown UnsupportedFormatError');
    } catch (err) {
      expect(err).toBeInstanceOf(UnsupportedFormatError);
      expect((err as UnsupportedFormatError).kind).toBe('UNSUPPORTED_FORMAT');
      expect((err as UnsupportedFormatError).message).toMatch(/PDF/i);
    }
  });

  it('throws CorruptedImageError on truncated JPEGs and out-of-bounds APP1 segment length', () => {
    // 1. Truncated right after SOI (2 bytes)
    expect(() => inspectImage(new Uint8Array([0xff, 0xd8]))).toThrow(CorruptedImageError);

    // 2. Truncated mid-header before SOS
    const validJpeg = buildSyntheticJpeg({ entropyPayloadSize: 64 });
    const truncatedHeader = validJpeg.subarray(0, 12);
    expect(() => inspectImage(truncatedHeader)).toThrow(CorruptedImageError);

    // 3. Truncated mid-scan after SOS (missing EOI 0xFFD9)
    const missingEoi = validJpeg.subarray(0, validJpeg.byteLength - 2);
    expect(() => inspectImage(missingEoi)).toThrow(CorruptedImageError);
    expect(() => cleanJpeg(missingEoi)).toThrow(CorruptedImageError);

    // 4. APP1 segment declaring length (5000 bytes) larger than entire file buffer
    const badLenApp1 = new Uint8Array([
      0xff, 0xd8, // SOI
      0xff, 0xe1, 0x13, 0x88, // APP1 claiming 5000 bytes
      0x45, 0x78, 0x69, 0x66, 0x00, 0x00,
      0xff, 0xd9,
    ]);
    try {
      inspectImage(badLenApp1);
      expect.unreachable('Should have thrown CorruptedImageError');
    } catch (err) {
      expect(err).toBeInstanceOf(CorruptedImageError);
      expect((err as CorruptedImageError).kind).toBe('CORRUPTED_IMAGE');
    }
  });

  it('throws MalformedExifError on out-of-bounds TIFF offsets, out-of-bounds tag pointers, and cyclic IFD loops', () => {
    // 1. IFD0 offset pointing outside APP1 buffer (0x0000FFFF)
    const oobIfd0Payload = new Uint8Array([
      0x45, 0x78, 0x69, 0x66, 0x00, 0x00, // "Exif\0\0"
      0x49, 0x49, // "II"
      0x2a, 0x00, // 0x002A
      0xff, 0xff, 0x00, 0x00, // IFD0 offset = 65535 (way past 14-byte APP1!)
    ]);
    const jpegWithOobIfd0 = buildSyntheticJpeg({
      appSegments: [wrapJpegSegment(0xe1, oobIfd0Payload)],
    });
    expect(() => inspectImage(jpegWithOobIfd0)).toThrow(MalformedExifError);

    // 2. Tag value pointer (> 4 bytes) pointing outside TIFF buffer
    const oobTagValPayload = new Uint8Array(32);
    const view1 = new DataView(oobTagValPayload.buffer);
    oobTagValPayload.set([0x45, 0x78, 0x69, 0x66, 0x00, 0x00], 0);
    // Big-Endian "MM" TIFF at byte 6
    oobTagValPayload.set([0x4d, 0x4d, 0x00, 0x2a, 0x00, 0x00, 0x00, 0x08], 6);
    view1.setUint16(14, 1, false); // 1 entry
    view1.setUint16(16, 0x010f, false); // Make
    view1.setUint16(18, 2, false); // ASCII
    view1.setUint32(20, 20, false); // 20 bytes (> 4 inline)
    view1.setUint32(24, 9999, false); // Out-of-bounds offset 9999
    view1.setUint32(28, 0, false); // nextIFD = 0

    const jpegWithOobTag = buildSyntheticJpeg({
      appSegments: [wrapJpegSegment(0xe1, oobTagValPayload)],
    });
    expect(() => inspectImage(jpegWithOobTag)).toThrow(MalformedExifError);

    // 3. Cyclic IFD pointer: ExifIFDPointer (0x8769) pointing back to IFD0 (offset 8) -> must not hang!
    const cyclicPayload = new Uint8Array(32);
    const view2 = new DataView(cyclicPayload.buffer);
    cyclicPayload.set([0x45, 0x78, 0x69, 0x66, 0x00, 0x00], 0);
    cyclicPayload.set([0x49, 0x49, 0x2a, 0x00, 0x08, 0x00, 0x00, 0x00], 6);
    view2.setUint16(14, 1, true); // 1 entry in IFD0 (tiffOffset 8)
    view2.setUint16(16, 0x8769, true); // ExifIFDPointer
    view2.setUint16(18, 4, true); // LONG
    view2.setUint32(20, 1, true); // count = 1
    view2.setUint32(24, 8, true); // Points directly back to IFD0 offset 8!
    view2.setUint32(28, 0, true);

    const jpegWithCyclicIfd = buildSyntheticJpeg({
      appSegments: [wrapJpegSegment(0xe1, cyclicPayload)],
    });
    try {
      inspectImage(jpegWithCyclicIfd);
      expect.unreachable('Should have thrown MalformedExifError on cyclic IFD');
    } catch (err) {
      expect(err).toBeInstanceOf(MalformedExifError);
      expect((err as MalformedExifError).kind).toBe('MALFORMED_EXIF');
    }
  });

  it('processes a large >= 20 MB JPEG buffer rapidly with bit-identical SOS..EOI and 0 remaining metadata', () => {
    const TWENTY_ONE_MB = 21 * 1024 * 1024;
    const app1 = buildExifApp1Segment({
      endianness: 'II',
      make: 'Nikon Corporation',
      model: 'NIKON Z 8 (45.7 MP High-Res)',
      dateTimeOriginal: '2026:10:03 06:15:22',
      gps: {
        latRef: 'S',
        latDms: [
          [8, 1],
          [24, 1],
          [3400, 100],
        ],
        lonRef: 'E',
        lonDms: [
          [115, 1],
          [11, 1],
          [2000, 100],
        ],
      },
    });
    const com = wrapJpegSegment(0xfe, new TextEncoder().encode('Large 21MB RAW-export JPEG'));

    const largeJpeg = buildSyntheticJpeg({
      appSegments: [app1, com],
      entropyPayloadSize: TWENTY_ONE_MB,
    });

    expect(largeJpeg.byteLength).toBeGreaterThan(20 * 1024 * 1024);

    const t0 = performance.now();
    const before = inspectImage(largeJpeg);
    const cleaned = cleanJpeg(largeJpeg);
    const elapsedMs = performance.now() - t0;

    expect(before.hasMetadata).toBe(true);
    expect(before.hasGps).toBe(true);
    expect(cleaned.afterInspection.hasMetadata).toBe(false);
    expect(cleaned.afterInspection.totalFields).toBe(0);
    expect(cleaned.removedBytes).toBe(app1.byteLength + com.byteLength);

    // Must complete fast (< 1000 ms even on busy CI; typically ~15-40 ms)
    expect(elapsedMs).toBeLessThan(1000);

    // Verify 21 MB SOS..EOI slice is 100% byte-identical
    const origStruct = scanJpegStructure(largeJpeg);
    const cleanStruct = scanJpegStructure(cleaned.cleanedBytes);
    const origScan = largeJpeg.subarray(origStruct.sosOffset, origStruct.eoiEndOffset);
    const cleanScan = cleaned.cleanedBytes.subarray(
      cleanStruct.sosOffset,
      cleanStruct.eoiEndOffset
    );

    expect(cleanScan.byteLength).toBe(origScan.byteLength);
    let diffIndex = -1;
    for (let i = 0; i < origScan.byteLength; i++) {
      if (origScan[i] !== cleanScan[i]) {
        diffIndex = i;
        break;
      }
    }
    expect(diffIndex).toBe(-1);
  });
});
