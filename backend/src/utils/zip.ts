import { crc32, deflateRawSync, inflateRawSync } from 'node:zlib';
import { badRequest } from './errors.js';

export interface ZipEntry {
  name: string;
  content: Buffer;
}

const LOCAL_HEADER_SIG = 0x04034b50;
const CENTRAL_HEADER_SIG = 0x02014b50;
const EOCD_SIG = 0x06054b50;
const UTF8_FLAG = 0x0800;
const MAX_UNCOMPRESSED_BYTES = 256 * 1024 * 1024; // 256 MiB safety cap

function dosDateTime(date: Date): { time: number; dosDate: number } {
  const year = Math.max(1980, date.getFullYear());
  const time = ((date.getHours() & 0x1f) << 11) | ((date.getMinutes() & 0x3f) << 5) | ((date.getSeconds() >> 1) & 0x1f);
  const dosDate = (((year - 1980) & 0x7f) << 9) | (((date.getMonth() + 1) & 0x0f) << 5) | (date.getDate() & 0x1f);
  return { time, dosDate };
}

function sanitizeEntryName(name: string): string {
  const normalized = name.replace(/\\/g, '/').replace(/^\/+/, '');
  if (!normalized || normalized.split('/').includes('..')) {
    throw badRequest(`Invalid ZIP entry path: ${name}`);
  }
  return normalized;
}

/** Creates a standard ZIP archive using DEFLATE compression (STORE when smaller). */
export function createZip(entries: ZipEntry[]): Buffer {
  const now = dosDateTime(new Date());
  const localParts: Buffer[] = [];
  const centralParts: Buffer[] = [];
  let offset = 0;

  for (const entry of entries) {
    const cleanName = sanitizeEntryName(entry.name);
    const nameBuf = Buffer.from(cleanName, 'utf8');
    const raw = entry.content;
    const checksum = crc32(raw) >>> 0;
    const deflated = deflateRawSync(raw);
    const useDeflate = deflated.length < raw.length;
    const payload = useDeflate ? deflated : raw;
    const method = useDeflate ? 8 : 0;

    const localHeader = Buffer.alloc(30 + nameBuf.length);
    localHeader.writeUInt32LE(LOCAL_HEADER_SIG, 0);
    localHeader.writeUInt16LE(20, 4);
    localHeader.writeUInt16LE(UTF8_FLAG, 6);
    localHeader.writeUInt16LE(method, 8);
    localHeader.writeUInt16LE(now.time, 10);
    localHeader.writeUInt16LE(now.dosDate, 12);
    localHeader.writeUInt32LE(checksum, 14);
    localHeader.writeUInt32LE(payload.length, 18);
    localHeader.writeUInt32LE(raw.length, 22);
    localHeader.writeUInt16LE(nameBuf.length, 26);
    localHeader.writeUInt16LE(0, 28);
    nameBuf.copy(localHeader, 30);

    localParts.push(localHeader, payload);

    const centralHeader = Buffer.alloc(46 + nameBuf.length);
    centralHeader.writeUInt32LE(CENTRAL_HEADER_SIG, 0);
    centralHeader.writeUInt16LE(20, 4);
    centralHeader.writeUInt16LE(20, 6);
    centralHeader.writeUInt16LE(UTF8_FLAG, 8);
    centralHeader.writeUInt16LE(method, 10);
    centralHeader.writeUInt16LE(now.time, 12);
    centralHeader.writeUInt16LE(now.dosDate, 14);
    centralHeader.writeUInt32LE(checksum, 16);
    centralHeader.writeUInt32LE(payload.length, 20);
    centralHeader.writeUInt32LE(raw.length, 24);
    centralHeader.writeUInt16LE(nameBuf.length, 28);
    centralHeader.writeUInt16LE(0, 30);
    centralHeader.writeUInt16LE(0, 32);
    centralHeader.writeUInt16LE(0, 34);
    centralHeader.writeUInt16LE(0, 36);
    centralHeader.writeUInt32LE(0, 38);
    centralHeader.writeUInt32LE(offset, 42);
    nameBuf.copy(centralHeader, 46);

    centralParts.push(centralHeader);
    offset += localHeader.length + payload.length;
  }

  const centralDir = Buffer.concat(centralParts);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(EOCD_SIG, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(centralDir.length, 12);
  eocd.writeUInt32LE(offset, 16);
  eocd.writeUInt16LE(0, 20);

  return Buffer.concat([...localParts, centralDir, eocd]);
}

export function isZipBuffer(data: Buffer): boolean {
  return data.length >= 4 && data[0] === 0x50 && data[1] === 0x4b && (data[2] === 0x03 || data[2] === 0x05);
}

/** Extracts file entries from a ZIP archive with decompression size limits. */
export function readZip(data: Buffer, maxTotalBytes = MAX_UNCOMPRESSED_BYTES): ZipEntry[] {
  if (data.length < 22) throw badRequest('Invalid ZIP archive');

  let eocdOffset = -1;
  const minOffset = Math.max(0, data.length - 65557);
  for (let i = data.length - 22; i >= minOffset; i--) {
    if (data.readUInt32LE(i) === EOCD_SIG) {
      const commentLen = data.readUInt16LE(i + 20);
      if (i + 22 + commentLen === data.length) {
        eocdOffset = i;
        break;
      }
    }
  }
  if (eocdOffset === -1) throw badRequest('Invalid ZIP archive: end of central directory not found');

  const totalEntries = data.readUInt16LE(eocdOffset + 10);
  const centralSize = data.readUInt32LE(eocdOffset + 12);
  const centralOffset = data.readUInt32LE(eocdOffset + 16);
  if (centralOffset + centralSize > eocdOffset) throw badRequest('Corrupted ZIP archive');

  const entries: ZipEntry[] = [];
  let cursor = centralOffset;
  let totalUncompressed = 0;

  for (let i = 0; i < totalEntries; i++) {
    if (cursor + 46 > eocdOffset || data.readUInt32LE(cursor) !== CENTRAL_HEADER_SIG) {
      throw badRequest('Corrupted ZIP central directory');
    }
    const method = data.readUInt16LE(cursor + 10);
    const expectedCrc = data.readUInt32LE(cursor + 16);
    const compressedSize = data.readUInt32LE(cursor + 20);
    const uncompressedSize = data.readUInt32LE(cursor + 24);
    const nameLen = data.readUInt16LE(cursor + 28);
    const extraLen = data.readUInt16LE(cursor + 30);
    const commentLen = data.readUInt16LE(cursor + 32);
    const localOffset = data.readUInt32LE(cursor + 42);
    const rawName = data.subarray(cursor + 46, cursor + 46 + nameLen).toString('utf8');
    cursor += 46 + nameLen + extraLen + commentLen;

    // Ignore directories and macOS resource fork metadata.
    const baseName = rawName.split('/').at(-1) ?? '';
    if (rawName.endsWith('/') || rawName.startsWith('__MACOSX/') || baseName.startsWith('._')) continue;

    const cleanName = sanitizeEntryName(rawName);
    if (localOffset + 30 > data.length || data.readUInt32LE(localOffset) !== LOCAL_HEADER_SIG) {
      throw badRequest(`Corrupted ZIP entry: ${cleanName}`);
    }
    const localNameLen = data.readUInt16LE(localOffset + 26);
    const localExtraLen = data.readUInt16LE(localOffset + 28);
    const dataStart = localOffset + 30 + localNameLen + localExtraLen;
    const dataEnd = dataStart + compressedSize;
    if (dataEnd > data.length) throw badRequest(`Truncated ZIP entry: ${cleanName}`);

    const remaining = maxTotalBytes - totalUncompressed;
    if (uncompressedSize > remaining) throw badRequest('ZIP archive exceeds the maximum uncompressed size limit');

    const compressed = data.subarray(dataStart, dataEnd);
    let content: Buffer;
    if (method === 0) {
      content = Buffer.from(compressed);
    } else if (method === 8) {
      try {
        content = inflateRawSync(compressed, { maxOutputLength: remaining });
      } catch {
        throw badRequest(`Could not decompress ZIP entry: ${cleanName}`);
      }
    } else {
      throw badRequest(`Unsupported ZIP compression method (${method}) for ${cleanName}`);
    }

    if ((crc32(content) >>> 0) !== expectedCrc) {
      throw badRequest(`Checksum mismatch in ZIP entry: ${cleanName}`);
    }
    totalUncompressed += content.length;
    entries.push({ name: cleanName, content });
  }

  return entries;
}
