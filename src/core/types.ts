export type SupportedImageFormat = 'jpeg' | 'png' | 'webp';

export type SupportedMimeType = 'image/jpeg' | 'image/png' | 'image/webp';

export type MetadataCategoryKey = 'gps' | 'device' | 'datetime' | 'other';

export interface MetadataEntry {
  readonly id: string;
  readonly category: MetadataCategoryKey;
  readonly label: string;
  readonly value: string;
  readonly tagHex?: string;
  readonly sensitive?: boolean;
}

export interface GpsCoordinates {
  readonly latitude: number;
  readonly longitude: number;
  readonly latitudeRef: 'N' | 'S';
  readonly longitudeRef: 'E' | 'W';
  readonly decimalText: string;
  readonly dmsText: string;
  readonly altitudeMeters?: number;
  readonly timestampUtc?: string;
  readonly mapDatum?: string;
}

export interface CategorizedMetadata {
  readonly gps: readonly MetadataEntry[];
  readonly device: readonly MetadataEntry[];
  readonly datetime: readonly MetadataEntry[];
  readonly other: readonly MetadataEntry[];
}

export interface ImageDimensions {
  readonly width: number;
  readonly height: number;
}

export interface InspectionResult {
  readonly format: SupportedImageFormat;
  readonly mimeType: SupportedMimeType;
  readonly magicSignature: string;
  readonly byteLength: number;
  readonly dimensions: ImageDimensions | null;
  readonly hasMetadata: boolean;
  readonly totalFields: number;
  readonly hasGps: boolean;
  readonly gpsCoordinates: GpsCoordinates | null;
  readonly categories: CategorizedMetadata;
  readonly exifOrientation: number | null;
  readonly hasIccProfile: boolean;
  readonly detectedContainers: readonly string[];
}

export interface CleanOptions {
  /**
   * Bila true dan foto JPEG memiliki EXIF Orientation > 1 (2..8),
   * menyuntikkan kembali segmen APP1 sintetis minimal (38 byte) yang hanya berisi tag Orientation (0x0112).
   * Default: false (menghapus seluruh APP1 hingga 0 field metadata tersisa).
   */
  readonly preserveOrientation?: boolean;
  /**
   * Jalur cadangan re-encode khusus non-JPEG (PNG/WebP) bila diinjeksi oleh pemanggil.
   * Dilarang dan tidak pernah dipanggil untuk JPEG.
   */
  readonly nonJpegCanvasFallback?: (
    bytes: Uint8Array,
    mimeType: 'image/png' | 'image/webp'
  ) => Promise<Uint8Array>;
}

export interface CleanResult {
  readonly format: SupportedImageFormat;
  readonly mimeType: SupportedMimeType;
  readonly cleanedBytes: Uint8Array;
  readonly originalByteLength: number;
  readonly cleanedByteLength: number;
  readonly removedBytes: number;
  readonly removedSegmentsCount: number;
  readonly preservedOrientation: number | null;
  readonly afterInspection: InspectionResult;
}
