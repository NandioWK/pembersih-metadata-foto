import { describe, expect, it } from 'vitest';
import {
  cleanJpeg,
  inspectImage,
  parseJpeg,
  scanJpegStructure,
} from '../src/core/index.ts';
import {
  buildExifApp1Segment,
  buildSyntheticJpeg,
  concatBuffers,
  wrapJpegSegment,
} from './helpers/binary-builders.ts';

function extractSosToEoiSlice(jpegBytes: Uint8Array): Uint8Array {
  const structure = scanJpegStructure(jpegBytes);
  expect(jpegBytes[structure.sosOffset]).toBe(0xff);
  // Skip any consecutive 0xFF padding to verify marker is 0xDA (SOS)
  let mPos = structure.sosOffset;
  while (jpegBytes[mPos] === 0xff) mPos++;
  expect(jpegBytes[mPos]).toBe(0xda);
  // Verify slice ends right at EOI (0xFF 0xD9)
  expect(jpegBytes[structure.eoiEndOffset - 2]).toBe(0xff);
  expect(jpegBytes[structure.eoiEndOffset - 1]).toBe(0xd9);
  return jpegBytes.subarray(structure.sosOffset, structure.eoiEndOffset);
}

describe('JPEG EXIF/TIFF Parser & Lossless Byte Cleaner', () => {
  it('parses Little-Endian ("II") EXIF + GPS accurately and strips to 0 metadata with bit-identical SOS..EOI', () => {
    const app1ExifLE = buildExifApp1Segment({
      endianness: 'II',
      make: 'Canon',
      model: 'Canon EOS R6 Mark II',
      lensModel: 'RF24-70mm F2.8 L IS USM',
      software: 'Firmware Ver 1.4.0',
      dateTimeOriginal: '2026:08:17 09:30:45',
      createDate: '2026:08:17 09:30:45',
      modifyDate: '2026:08:17 10:15:00',
      orientation: 1,
      iso: 200,
      artist: 'Budi Santoso',
      copyright: 'Copyright 2026 Budi',
      gps: {
        // Monas Jakarta: 6° 10' 31.41" S, 106° 49' 37.75" E => -6.175392, 106.827153
        latRef: 'S',
        latDms: [
          [6, 1],
          [10, 1],
          [3141, 100],
        ],
        lonRef: 'E',
        lonDms: [
          [106, 1],
          [49, 1],
          [3775, 100],
        ],
        altitudeMeters: [185, 10], // 18.5 m
      },
    });

    // Include XMP APP1, IPTC APP13, COM comment, and ICC_PROFILE APP2
    const xmpPayload = new TextEncoder().encode(
      'http://ns.adobe.com/xap/1.0/\0<x:xmpmeta>secret</x:xmpmeta>'
    );
    const iptcPayload = new TextEncoder().encode('Photoshop 3.0\x008BIM_IPTC_BLOCK');
    const comPayload = new TextEncoder().encode('Komentar rahasia lokasi rumah');
    const iccPayload = concatBuffers([
      new TextEncoder().encode('ICC_PROFILE\0'),
      new Uint8Array([1, 1, 0, 0, 0x44, 0x53, 0x50, 0x33]), // Display P3 stub
    ]);

    const originalJpeg = buildSyntheticJpeg({
      appSegments: [
        app1ExifLE,
        wrapJpegSegment(0xe1, xmpPayload),
        wrapJpegSegment(0xe2, iccPayload),
        wrapJpegSegment(0xed, iptcPayload),
        wrapJpegSegment(0xfe, comPayload),
      ],
      entropyPayloadSize: 512,
    });

    // 1. Verify byte-level inspection
    const before = inspectImage(originalJpeg);
    expect(before.format).toBe('jpeg');
    expect(before.hasMetadata).toBe(true);
    expect(before.hasGps).toBe(true);
    expect(before.hasIccProfile).toBe(true);
    expect(before.dimensions).toEqual({ width: 32, height: 16 });
    expect(before.gpsCoordinates).not.toBeNull();
    expect(before.gpsCoordinates!.latitude).toBeCloseTo(-6.175392, 5);
    expect(before.gpsCoordinates!.longitude).toBeCloseTo(106.827153, 5);
    expect(before.gpsCoordinates!.altitudeMeters).toBeCloseTo(18.5, 1);

    // Verify device, datetime, and other categories
    const deviceValues = before.categories.device.map((e) => e.value);
    expect(deviceValues).toContain('Canon');
    expect(deviceValues).toContain('Canon EOS R6 Mark II');
    expect(deviceValues).toContain('RF24-70mm F2.8 L IS USM');

    const timeValues = before.categories.datetime.map((e) => e.value);
    expect(timeValues).toContain('2026:08:17 09:30:45');
    expect(timeValues).toContain('2026:08:17 10:15:00');

    const otherValues = before.categories.other.map((e) => e.value);
    expect(otherValues).toContain('Budi Santoso');
    expect(otherValues).toContain('Komentar rahasia lokasi rumah');

    // 2. Clean JPEG directly via segment slicing (no Canvas)
    const cleaned = cleanJpeg(originalJpeg);
    expect(cleaned.removedBytes).toBeGreaterThan(0);
    expect(cleaned.cleanedByteLength).toBeLessThan(cleaned.originalByteLength);

    // 3. Re-parse cleaned JPEG: 0 metadata/GPS remaining, ICC profile still preserved
    const reParsed = parseJpeg(cleaned.cleanedBytes);
    expect(reParsed.hasMetadata).toBe(false);
    expect(reParsed.totalFields).toBe(0);
    expect(reParsed.hasGps).toBe(false);
    expect(reParsed.gpsCoordinates).toBeNull();
    expect(reParsed.categories.gps).toHaveLength(0);
    expect(reParsed.categories.device).toHaveLength(0);
    expect(reParsed.categories.datetime).toHaveLength(0);
    expect(reParsed.categories.other).toHaveLength(0);
    expect(reParsed.hasIccProfile).toBe(true);
    expect(reParsed.dimensions).toEqual({ width: 32, height: 16 });

    // 4. Verify pixel stream slice SOS (0xFFDA) .. EOI (0xFFD9) is 100% byte-for-byte identical
    const originalSosToEoi = extractSosToEoiSlice(originalJpeg);
    const cleanedSosToEoi = extractSosToEoiSlice(cleaned.cleanedBytes);
    expect(cleanedSosToEoi.byteLength).toBe(originalSosToEoi.byteLength);
    expect(cleanedSosToEoi).toEqual(originalSosToEoi);
  });

  it('parses Big-Endian ("MM") EXIF + N/W GPS + consecutive 0xFF fill bytes & handles Orientation option cleanly', () => {
    const app1ExifBE = buildExifApp1Segment(
      {
        endianness: 'MM',
        make: 'Apple',
        model: 'iPhone 16 Pro',
        software: '18.2',
        dateTimeOriginal: '2026:12:01 14:22:09',
        orientation: 6, // Left-justified Big-Endian SHORT (0x0006)
        iso: 64,
        gps: {
          // San Francisco: 37° 46' 29.74" N, 122° 25' 9.90" W => 37.774928, -122.419417
          latRef: 'N',
          latDms: [
            [37, 1],
            [46, 1],
            [2974, 100],
          ],
          lonRef: 'W',
          lonDms: [
            [122, 1],
            [25, 1],
            [990, 100],
          ],
        },
      },
      3 // Prepend 3 extra 0xFF padding bytes (FF FF FF FF E1)
    );

    const originalJpeg = buildSyntheticJpeg({
      appSegments: [app1ExifBE],
      entropyPayloadSize: 256,
      extraFillFFOnDqt: 2, // FF FF FF DB
    });

    const before = parseJpeg(originalJpeg);
    expect(before.hasMetadata).toBe(true);
    expect(before.hasGps).toBe(true);
    expect(before.exifOrientation).toBe(6);
    expect(before.detectedContainers).toContain('EXIF (Big-Endian MM)');
    expect(before.gpsCoordinates).not.toBeNull();
    expect(before.gpsCoordinates!.latitude).toBeCloseTo(37.774928, 5);
    expect(before.gpsCoordinates!.longitude).toBeCloseTo(-122.419417, 5);
    expect(before.categories.device.map((d) => d.value)).toContain('iPhone 16 Pro');
    expect(before.categories.datetime.map((d) => d.value)).toContain('2026:12:01 14:22:09');

    // Mode A (Default): Complete removal -> 0 metadata/GPS remaining
    const fullClean = cleanJpeg(originalJpeg);
    const reParsedFull = parseJpeg(fullClean.cleanedBytes);
    expect(reParsedFull.hasMetadata).toBe(false);
    expect(reParsedFull.totalFields).toBe(0);
    expect(reParsedFull.hasGps).toBe(false);
    expect(reParsedFull.exifOrientation).toBeNull();
    expect(extractSosToEoiSlice(fullClean.cleanedBytes)).toEqual(
      extractSosToEoiSlice(originalJpeg)
    );

    // Mode B (Optional preserveOrientation: true): Only 36-byte Orientation tag remains, 0 GPS/device/time
    const orientClean = cleanJpeg(originalJpeg, { preserveOrientation: true });
    expect(orientClean.preservedOrientation).toBe(6);
    const reParsedOrient = parseJpeg(orientClean.cleanedBytes);
    expect(reParsedOrient.hasGps).toBe(false);
    expect(reParsedOrient.gpsCoordinates).toBeNull();
    expect(reParsedOrient.categories.gps).toHaveLength(0);
    expect(reParsedOrient.categories.device).toHaveLength(0);
    expect(reParsedOrient.categories.datetime).toHaveLength(0);
    expect(reParsedOrient.exifOrientation).toBe(6);
    expect(reParsedOrient.totalFields).toBe(1);
    expect(extractSosToEoiSlice(orientClean.cleanedBytes)).toEqual(
      extractSosToEoiSlice(originalJpeg)
    );
  });
});
