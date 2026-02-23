import { AppError } from './errors.js';

export function detectFileType(buffer: Buffer): { mimeType: string; ext: string } | null {
  if (buffer.length >= 8 &&
    buffer[0] === 0x89 && buffer[1] === 0x50 && buffer[2] === 0x4e && buffer[3] === 0x47 &&
    buffer[4] === 0x0d && buffer[5] === 0x0a && buffer[6] === 0x1a && buffer[7] === 0x0a) {
    return { mimeType: 'image/png', ext: '.png' };
  }

  if (buffer.length >= 3 && buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff) {
    return { mimeType: 'image/jpeg', ext: '.jpg' };
  }

  if (buffer.length >= 12 &&
    buffer.subarray(0, 4).toString('ascii') === 'RIFF' &&
    buffer.subarray(8, 12).toString('ascii') === 'WEBP') {
    return { mimeType: 'image/webp', ext: '.webp' };
  }

  if (buffer.length >= 12 &&
    buffer.subarray(0, 4).toString('ascii') === 'RIFF' &&
    buffer.subarray(8, 12).toString('ascii') === 'WAVE') {
    return { mimeType: 'audio/wav', ext: '.wav' };
  }

  if (buffer.length >= 3 && buffer.subarray(0, 3).toString('ascii') === 'ID3') {
    return { mimeType: 'audio/mpeg', ext: '.mp3' };
  }

  if (buffer.length >= 2) {
    const b0 = buffer[0]!;
    const b1 = buffer[1]!;
    if (b0 === 0xff && (b1 & 0xe0) === 0xe0) {
      return { mimeType: 'audio/mpeg', ext: '.mp3' };
    }
  }

  return null;
}

export function assertUploadMagicMatchesDeclared(args: {
  uploadType: 'logo' | 'image' | 'music';
  buffer: Buffer;
  declaredMimeType: string;
}): { safeMimeType: string } {
  const detected = detectFileType(args.buffer);
  if (!detected) {
    throw new AppError(400, 'Unsupported or unrecognized file content');
  }

  const normalizedDeclared = normalizeMime(args.declaredMimeType);
  const normalizedDetected = normalizeMime(detected.mimeType);

  if (args.uploadType === 'music' && !normalizedDetected.startsWith('audio/')) {
    throw new AppError(400, `Uploaded file content is not audio (${normalizedDetected})`);
  }
  if ((args.uploadType === 'logo' || args.uploadType === 'image') && !normalizedDetected.startsWith('image/')) {
    throw new AppError(400, `Uploaded file content is not an image (${normalizedDetected})`);
  }

  if (normalizedDeclared !== normalizedDetected) {
    throw new AppError(400, `MIME type mismatch (declared ${normalizedDeclared}, detected ${normalizedDetected})`);
  }

  return { safeMimeType: normalizedDetected };
}

function normalizeMime(mimeType: string): string {
  const value = mimeType.toLowerCase().trim();
  if (value === 'audio/x-wav') return 'audio/wav';
  if (value === 'audio/mp3') return 'audio/mpeg';
  return value;
}
