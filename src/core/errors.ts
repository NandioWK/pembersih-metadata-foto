export type MetadataErrorKind =
  | 'UNSUPPORTED_FORMAT'
  | 'CORRUPTED_IMAGE'
  | 'MALFORMED_EXIF'
  | 'PROCESSING_ERROR';

export type SerializedMetadataError =
  | {
      readonly kind: 'UNSUPPORTED_FORMAT';
      readonly name: 'UnsupportedFormatError';
      readonly message: string;
      readonly technicalDetail?: string;
    }
  | {
      readonly kind: 'CORRUPTED_IMAGE';
      readonly name: 'CorruptedImageError';
      readonly message: string;
      readonly technicalDetail?: string;
    }
  | {
      readonly kind: 'MALFORMED_EXIF';
      readonly name: 'MalformedExifError';
      readonly message: string;
      readonly technicalDetail?: string;
    }
  | {
      readonly kind: 'PROCESSING_ERROR';
      readonly name: 'ProcessingError';
      readonly message: string;
      readonly technicalDetail?: string;
    };

export abstract class MetadataError extends Error {
  abstract readonly kind: MetadataErrorKind;
  readonly technicalDetail?: string;

  constructor(message: string, technicalDetail?: string) {
    super(message);
    this.technicalDetail = technicalDetail;
    Object.setPrototypeOf(this, new.target.prototype);
  }

  abstract serialize(): SerializedMetadataError;
}

export class UnsupportedFormatError extends MetadataError {
  readonly kind = 'UNSUPPORTED_FORMAT' as const;

  constructor(
    message = 'Format file tidak didukung. Unggah file gambar asli berformat JPEG, PNG, atau WebP.',
    technicalDetail?: string
  ) {
    super(message, technicalDetail);
    this.name = 'UnsupportedFormatError';
  }

  serialize(): SerializedMetadataError {
    return {
      kind: this.kind,
      name: 'UnsupportedFormatError',
      message: this.message,
      technicalDetail: this.technicalDetail,
    };
  }
}

export class CorruptedImageError extends MetadataError {
  readonly kind = 'CORRUPTED_IMAGE' as const;

  constructor(
    message = 'Struktur biner gambar rusak atau terpotong sehingga tidak dapat diproses dengan aman.',
    technicalDetail?: string
  ) {
    super(message, technicalDetail);
    this.name = 'CorruptedImageError';
  }

  serialize(): SerializedMetadataError {
    return {
      kind: this.kind,
      name: 'CorruptedImageError',
      message: this.message,
      technicalDetail: this.technicalDetail,
    };
  }
}

export class MalformedExifError extends MetadataError {
  readonly kind = 'MALFORMED_EXIF' as const;

  constructor(
    message = 'Segmen metadata EXIF/TIFF di dalam foto rusak atau memiliki offset di luar batas aman.',
    technicalDetail?: string
  ) {
    super(message, technicalDetail);
    this.name = 'MalformedExifError';
  }

  serialize(): SerializedMetadataError {
    return {
      kind: this.kind,
      name: 'MalformedExifError',
      message: this.message,
      technicalDetail: this.technicalDetail,
    };
  }
}

export class ProcessingError extends MetadataError {
  readonly kind = 'PROCESSING_ERROR' as const;

  constructor(
    message = 'Terjadi kesalahan saat memproses byte gambar di memori lokal.',
    technicalDetail?: string
  ) {
    super(message, technicalDetail);
    this.name = 'ProcessingError';
  }

  serialize(): SerializedMetadataError {
    return {
      kind: this.kind,
      name: 'ProcessingError',
      message: this.message,
      technicalDetail: this.technicalDetail,
    };
  }
}

export function serializeError(err: unknown): SerializedMetadataError {
  if (err instanceof MetadataError) {
    return err.serialize();
  }
  if (err instanceof Error) {
    return {
      kind: 'PROCESSING_ERROR',
      name: 'ProcessingError',
      message: 'Gagal memproses file karena kesalahan tak terduga pada buffer biner.',
      technicalDetail: `${err.name}: ${err.message}`,
    };
  }
  return {
    kind: 'PROCESSING_ERROR',
    name: 'ProcessingError',
    message: 'Gagal memproses file karena kesalahan yang tidak dikenali.',
    technicalDetail: String(err),
  };
}

export function rehydrateError(payload: SerializedMetadataError): MetadataError {
  switch (payload.kind) {
    case 'UNSUPPORTED_FORMAT':
      return new UnsupportedFormatError(payload.message, payload.technicalDetail);
    case 'CORRUPTED_IMAGE':
      return new CorruptedImageError(payload.message, payload.technicalDetail);
    case 'MALFORMED_EXIF':
      return new MalformedExifError(payload.message, payload.technicalDetail);
    case 'PROCESSING_ERROR':
      return new ProcessingError(payload.message, payload.technicalDetail);
  }
}
