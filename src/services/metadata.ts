import crypto from "crypto";
import fs from "fs";
import path from "path";
import { config } from "../config";

export interface ExtractedMetadata {
  title: string;
  artist: string;
  album: string;
  track_number: number | null;
  year: number | null;
  genre: string | null;
  duration: number;
  cover_key: string | null;
}

let ffprobeAvailable: boolean | null = null;

function hasFfprobe(): boolean {
  if (ffprobeAvailable !== null) return ffprobeAvailable;
  ffprobeAvailable = Boolean(Bun.which("ffprobe"));
  return ffprobeAvailable;
}

async function readSlice(filePath: string, start: number, length: number): Promise<Buffer> {
  const file = Bun.file(filePath);
  const end = Math.min(start + length, file.size);
  if (end <= start) return Buffer.alloc(0);
  const ab = await file.slice(start, end).arrayBuffer();
  return Buffer.from(ab);
}

export function saveCoverBuffer(data: Buffer, mime = "image/jpeg"): string | null {
  if (!data || data.length < 32) return null;
  fs.mkdirSync(config.coverCacheDir, { recursive: true });
  const hash = crypto.createHash("sha256").update(data).digest("hex").slice(0, 16);
  let ext = "jpg";
  if (mime.includes("png") || (data[0] === 0x89 && data[1] === 0x50)) ext = "png";
  else if (mime.includes("webp")) ext = "webp";
  const key = `${hash}.${ext}`;
  const outPath = path.join(config.coverCacheDir, key);
  if (!fs.existsSync(outPath)) {
    fs.writeFileSync(outPath, data);
  }
  return key;
}

export function saveFolderCoverFile(imagePath: string): string | null {
  try {
    const stat = fs.statSync(imagePath);
    if (stat.size > 10 * 1024 * 1024) return null; // skip >10MB images
    const buf = fs.readFileSync(imagePath);
    const ext = path.extname(imagePath).toLowerCase();
    const mime = ext === ".png" ? "image/png" : ext === ".webp" ? "image/webp" : "image/jpeg";
    return saveCoverBuffer(buf, mime);
  } catch {
    return null;
  }
}

function parseFilenameFallback(filename: string, folder: string): {
  title: string;
  artist: string;
  album: string;
  track_number: number | null;
} {
  const base = path.basename(filename, path.extname(filename)).trim();
  const folderParts = folder ? folder.split("/").filter(Boolean) : [];
  const defaultAlbum = folderParts.length > 0 ? folderParts[folderParts.length - 1]! : "Singles";

  let cleaned = base;
  let trackNumber: number | null = null;

  // Match leading track number like "01 - ", "01. ", "1 "
  const numMatch = cleaned.match(/^(\d{1,3})\s*[-._)]\s*(.+)$/);
  if (numMatch) {
    trackNumber = parseInt(numMatch[1]!, 10);
    cleaned = numMatch[2]!.trim();
  }

  // Match "Artist - Title"
  const dashIdx = cleaned.indexOf(" - ");
  if (dashIdx > 0) {
    const artist = cleaned.slice(0, dashIdx).trim();
    const title = cleaned.slice(dashIdx + 3).trim();
    if (artist && title) {
      return { title, artist, album: defaultAlbum, track_number: trackNumber };
    }
  }

  return {
    title: cleaned || base,
    artist: folderParts.length >= 2 ? folderParts[folderParts.length - 2]! : "Unknown Artist",
    album: defaultAlbum,
    track_number: trackNumber,
  };
}

// ==================== ID3v2 (MP3) PARSER ====================

function decodeId3Text(buf: Buffer, encoding: number): string {
  if (buf.length === 0) return "";
  try {
    if (encoding === 0) {
      // ISO-8859-1 / Latin1
      return buf.toString("latin1").replace(/\0+$/g, "").trim();
    }
    if (encoding === 1) {
      // UTF-16 with BOM
      if (buf.length >= 2 && buf[0] === 0xfe && buf[1] === 0xff) {
        // UTF-16BE -> swap to LE
        const body = Buffer.from(buf.subarray(2));
        for (let i = 0; i + 1 < body.length; i += 2) {
          const tmp = body[i]!;
          body[i] = body[i + 1]!;
          body[i + 1] = tmp;
        }
        return body.toString("utf16le").replace(/\0+$/g, "").trim();
      }
      const start = buf.length >= 2 && buf[0] === 0xff && buf[1] === 0xfe ? 2 : 0;
      return buf.subarray(start).toString("utf16le").replace(/\0+$/g, "").trim();
    }
    if (encoding === 2) {
      // UTF-16BE without BOM
      const body = Buffer.from(buf);
      for (let i = 0; i + 1 < body.length; i += 2) {
        const tmp = body[i]!;
        body[i] = body[i + 1]!;
        body[i + 1] = tmp;
      }
      return body.toString("utf16le").replace(/\0+$/g, "").trim();
    }
    // UTF-8 (encoding === 3)
    return buf.toString("utf8").replace(/\0+$/g, "").trim();
  } catch {
    return buf.toString("utf8").replace(/\0+$/g, "").trim();
  }
}

function readSynchsafeInt(buf: Buffer, offset: number): number {
  return (
    ((buf[offset]! & 0x7f) << 21) |
    ((buf[offset + 1]! & 0x7f) << 14) |
    ((buf[offset + 2]! & 0x7f) << 7) |
    (buf[offset + 3]! & 0x7f)
  );
}

function parseMp3Duration(buf: Buffer, audioStart: number, fileSize: number): number {
  const BITRATES_V1_L3 = [0, 32, 40, 48, 56, 64, 80, 96, 112, 128, 160, 192, 224, 256, 320, 0];
  const BITRATES_V2_L3 = [0, 8, 16, 24, 32, 40, 48, 56, 64, 80, 96, 112, 128, 144, 160, 0];
  const SAMPLE_RATES_V1 = [44100, 48000, 32000, 0];
  const SAMPLE_RATES_V2 = [22050, 24000, 16000, 0];

  const limit = Math.min(buf.length - 4, audioStart + 16384);
  for (let i = Math.max(0, audioStart); i < limit; i++) {
    if (buf[i] === 0xff && (buf[i + 1]! & 0xe0) === 0xe0) {
      const b1 = buf[i + 1]!;
      const b2 = buf[i + 2]!;
      const b3 = buf[i + 3]!;
      const versionBits = (b1 >> 3) & 0x03;
      const layerBits = (b1 >> 1) & 0x03;
      const bitrateIdx = (b2 >> 4) & 0x0f;
      const sampleRateIdx = (b2 >> 2) & 0x03;
      const channelMode = (b3 >> 6) & 0x03;

      if (versionBits === 1 || layerBits !== 1 || bitrateIdx === 0 || bitrateIdx === 15 || sampleRateIdx === 3) {
        continue;
      }

      const isV1 = versionBits === 3;
      const bitrateKbps = isV1 ? BITRATES_V1_L3[bitrateIdx]! : BITRATES_V2_L3[bitrateIdx]!;
      const sampleRate = isV1 ? SAMPLE_RATES_V1[sampleRateIdx]! : SAMPLE_RATES_V2[sampleRateIdx]!;
      if (!bitrateKbps || !sampleRate) continue;

      // Check for Xing/Info VBR header
      const sideInfoSize = isV1 ? (channelMode === 3 ? 17 : 32) : channelMode === 3 ? 9 : 17;
      const xingOffset = i + 4 + sideInfoSize;
      if (xingOffset + 12 < buf.length) {
        const tag = buf.subarray(xingOffset, xingOffset + 4).toString("ascii");
        if (tag === "Xing" || tag === "Info") {
          const flags = buf.readUInt32BE(xingOffset + 4);
          if (flags & 0x01) {
            const totalFrames = buf.readUInt32BE(xingOffset + 8);
            const samplesPerFrame = isV1 ? 1152 : 576;
            if (totalFrames > 0) {
              return (totalFrames * samplesPerFrame) / sampleRate;
            }
          }
        }
      }

      // CBR estimate
      const audioBytes = Math.max(0, fileSize - audioStart);
      return (audioBytes * 8) / (bitrateKbps * 1000);
    }
  }
  return 0;
}

async function parseMp3(filePath: string, fileSize: number): Promise<Partial<ExtractedMetadata>> {
  const head = await readSlice(filePath, 0, 10);
  const result: Partial<ExtractedMetadata> = {};
  let audioStart = 0;

  if (head.length === 10 && head.subarray(0, 3).toString("ascii") === "ID3") {
    const version = head[3]!;
    const tagSize = readSynchsafeInt(head, 6);
    audioStart = 10 + tagSize;
    // Cap tag read to 6MB to protect RAM on low-end laptops
    const readLen = Math.min(audioStart + 16384, 6 * 1024 * 1024);
    const buf = await readSlice(filePath, 0, readLen);

    let offset = 10;
    const flags = head[5]!;
    if (flags & 0x40 && version >= 3 && offset + 4 <= buf.length) {
      // Extended header
      const extSize = version === 4 ? readSynchsafeInt(buf, offset) : buf.readUInt32BE(offset);
      offset += extSize + (version === 3 ? 4 : 0);
    }

    const endOffset = Math.min(10 + tagSize, buf.length);

    while (offset + (version === 2 ? 6 : 10) <= endOffset) {
      if (buf[offset] === 0) break;

      let frameId: string;
      let frameSize: number;
      let headerLen: number;

      if (version === 2) {
        frameId = buf.subarray(offset, offset + 3).toString("ascii");
        frameSize = (buf[offset + 3]! << 16) | (buf[offset + 4]! << 8) | buf[offset + 5]!;
        headerLen = 6;
      } else {
        frameId = buf.subarray(offset, offset + 4).toString("ascii");
        frameSize = version === 4 ? readSynchsafeInt(buf, offset + 4) : buf.readUInt32BE(offset + 4);
        headerLen = 10;
      }

      if (frameSize <= 0 || offset + headerLen + frameSize > endOffset) break;

      const data = buf.subarray(offset + headerLen, offset + headerLen + frameSize);

      if (frameId === "TIT2" || frameId === "TT2") {
        result.title = decodeId3Text(data.subarray(1), data[0]!);
      } else if (frameId === "TPE1" || frameId === "TP1") {
        result.artist = decodeId3Text(data.subarray(1), data[0]!);
      } else if (frameId === "TALB" || frameId === "TAL") {
        result.album = decodeId3Text(data.subarray(1), data[0]!);
      } else if (frameId === "TRCK" || frameId === "TRK") {
        const raw = decodeId3Text(data.subarray(1), data[0]!);
        const num = parseInt(raw.split("/")[0] || "", 10);
        if (!Number.isNaN(num)) result.track_number = num;
      } else if (frameId === "TYER" || frameId === "TDRC" || frameId === "TYE") {
        const raw = decodeId3Text(data.subarray(1), data[0]!);
        const num = parseInt(raw.slice(0, 4), 10);
        if (!Number.isNaN(num) && num > 1900 && num < 2100) result.year = num;
      } else if (frameId === "TCON" || frameId === "TCO") {
        result.genre = decodeId3Text(data.subarray(1), data[0]!).replace(/^\(\d+\)/, "").trim() || null;
      } else if ((frameId === "APIC" || frameId === "PIC") && !result.cover_key) {
        const encoding = data[0]!;
        let pos = 1;
        let mime = "image/jpeg";
        if (frameId === "APIC") {
          const mimeEnd = data.indexOf(0, pos);
          if (mimeEnd > pos) {
            mime = data.subarray(pos, mimeEnd).toString("latin1") || "image/jpeg";
            pos = mimeEnd + 1;
          }
        } else {
          const fmt = data.subarray(pos, pos + 3).toString("ascii").toLowerCase();
          mime = fmt === "png" ? "image/png" : "image/jpeg";
          pos += 3;
        }
        // picture type byte
        pos += 1;
        // description (null-terminated, 2 bytes for UTF-16)
        if (encoding === 1 || encoding === 2) {
          while (pos + 1 < data.length && !(data[pos] === 0 && data[pos + 1] === 0)) pos += 2;
          pos += 2;
        } else {
          const descEnd = data.indexOf(0, pos);
          pos = descEnd >= 0 ? descEnd + 1 : pos;
        }
        if (pos < data.length) {
          result.cover_key = saveCoverBuffer(data.subarray(pos), mime);
        }
      }

      offset += headerLen + frameSize;
    }

    result.duration = parseMp3Duration(buf, audioStart, fileSize);
  } else {
    const buf = await readSlice(filePath, 0, 32768);
    result.duration = parseMp3Duration(buf, 0, fileSize);
  }

  return result;
}

// ==================== FLAC PARSER ====================

async function parseFlac(filePath: string): Promise<Partial<ExtractedMetadata>> {
  const buf = await readSlice(filePath, 0, 4 * 1024 * 1024);
  const result: Partial<ExtractedMetadata> = {};
  if (buf.length < 4 || buf.subarray(0, 4).toString("ascii") !== "fLaC") return result;

  let offset = 4;
  while (offset + 4 <= buf.length) {
    const header = buf[offset]!;
    const isLast = (header & 0x80) !== 0;
    const blockType = header & 0x7f;
    const length = (buf[offset + 1]! << 16) | (buf[offset + 2]! << 8) | buf[offset + 3]!;
    offset += 4;
    if (offset + length > buf.length) break;

    const block = buf.subarray(offset, offset + length);

    if (blockType === 0 && block.length >= 18) {
      // STREAMINFO
      const sampleRate = (block[10]! << 12) | (block[11]! << 4) | (block[12]! >> 4);
      const totalSamplesHigh = block[13]! & 0x0f;
      const totalSamplesLow = block.readUInt32BE(14);
      const totalSamples = totalSamplesHigh * 2 ** 32 + totalSamplesLow;
      if (sampleRate > 0 && totalSamples > 0) {
        result.duration = totalSamples / sampleRate;
      }
    } else if (blockType === 4 && block.length >= 8) {
      // VORBIS_COMMENT
      let pos = 0;
      const vendorLen = block.readUInt32LE(pos);
      pos += 4 + vendorLen;
      if (pos + 4 <= block.length) {
        const count = block.readUInt32LE(pos);
        pos += 4;
        for (let i = 0; i < count && pos + 4 <= block.length; i++) {
          const len = block.readUInt32LE(pos);
          pos += 4;
          if (pos + len > block.length) break;
          const entry = block.subarray(pos, pos + len).toString("utf8");
          pos += len;
          const eq = entry.indexOf("=");
          if (eq <= 0) continue;
          const key = entry.slice(0, eq).toUpperCase();
          const val = entry.slice(eq + 1).trim();
          if (key === "TITLE") result.title = val;
          else if (key === "ARTIST") result.artist = val;
          else if (key === "ALBUM") result.album = val;
          else if (key === "TRACKNUMBER") {
            const n = parseInt(val.split("/")[0] || "", 10);
            if (!Number.isNaN(n)) result.track_number = n;
          } else if (key === "DATE" || key === "YEAR") {
            const y = parseInt(val.slice(0, 4), 10);
            if (!Number.isNaN(y) && y > 1900 && y < 2100) result.year = y;
          } else if (key === "GENRE") result.genre = val;
        }
      }
    } else if (blockType === 6 && !result.cover_key && block.length >= 32) {
      // PICTURE
      let pos = 4; // picture type
      const mimeLen = block.readUInt32BE(pos);
      pos += 4;
      const mime = block.subarray(pos, pos + mimeLen).toString("ascii");
      pos += mimeLen;
      const descLen = block.readUInt32BE(pos);
      pos += 4 + descLen;
      pos += 16; // width, height, depth, colors
      if (pos + 4 <= block.length) {
        const imgLen = block.readUInt32BE(pos);
        pos += 4;
        if (pos + imgLen <= block.length) {
          result.cover_key = saveCoverBuffer(block.subarray(pos, pos + imgLen), mime);
        }
      }
    }

    offset += length;
    if (isLast) break;
  }

  return result;
}

// ==================== WAV PARSER ====================

async function parseWav(filePath: string): Promise<Partial<ExtractedMetadata>> {
  const buf = await readSlice(filePath, 0, 65536);
  const result: Partial<ExtractedMetadata> = {};
  if (buf.length < 44) return result;
  if (buf.subarray(0, 4).toString("ascii") !== "RIFF" || buf.subarray(8, 12).toString("ascii") !== "WAVE") {
    return result;
  }

  let offset = 12;
  let byteRate = 0;
  let dataSize = 0;

  while (offset + 8 <= buf.length) {
    const chunkId = buf.subarray(offset, offset + 4).toString("ascii");
    const chunkSize = buf.readUInt32LE(offset + 4);
    if (chunkId === "fmt " && offset + 24 <= buf.length) {
      byteRate = buf.readUInt32LE(offset + 16);
    } else if (chunkId === "data") {
      dataSize = chunkSize;
      break;
    }
    offset += 8 + chunkSize + (chunkSize % 2);
  }

  if (byteRate > 0 && dataSize > 0) {
    result.duration = dataSize / byteRate;
  }
  return result;
}

// ==================== MP4 / M4A PARSER ====================

function parseMp4Atoms(
  buf: Buffer,
  start: number,
  end: number,
  result: Partial<ExtractedMetadata>
): void {
  let offset = start;
  while (offset + 8 <= end) {
    let size = buf.readUInt32BE(offset);
    const type = buf.subarray(offset + 4, offset + 8).toString("latin1");
    let headerSize = 8;
    if (size === 1 && offset + 16 <= end) {
      size = Number(buf.readBigUInt64BE(offset + 8));
      headerSize = 16;
    } else if (size === 0) {
      size = end - offset;
    }
    if (size < headerSize || offset + size > end) break;

    const bodyStart = offset + headerSize;
    const bodyEnd = offset + size;

    if (type === "moov" || type === "udta" || type === "ilst") {
      parseMp4Atoms(buf, bodyStart, bodyEnd, result);
    } else if (type === "meta") {
      parseMp4Atoms(buf, bodyStart + 4, bodyEnd, result);
    } else if (type === "mvhd" && bodyStart + 20 <= bodyEnd) {
      const version = buf[bodyStart]!;
      if (version === 0 && bodyStart + 20 <= bodyEnd) {
        const timescale = buf.readUInt32BE(bodyStart + 12);
        const duration = buf.readUInt32BE(bodyStart + 16);
        if (timescale > 0) result.duration = duration / timescale;
      } else if (version === 1 && bodyStart + 32 <= bodyEnd) {
        const timescale = buf.readUInt32BE(bodyStart + 20);
        const duration = Number(buf.readBigUInt64BE(bodyStart + 24));
        if (timescale > 0) result.duration = duration / timescale;
      }
    } else if (["\xA9nam", "\xA9ART", "\xA9alb", "\xA9day", "\xA9gen", "trkn", "covr"].includes(type)) {
      // Find nested "data" atom
      let pos = bodyStart;
      while (pos + 16 <= bodyEnd) {
        const subSize = buf.readUInt32BE(pos);
        const subType = buf.subarray(pos + 4, pos + 8).toString("ascii");
        if (subSize < 16 || pos + subSize > bodyEnd) break;
        if (subType === "data") {
          const dataType = buf.readUInt32BE(pos + 8);
          const payload = buf.subarray(pos + 16, pos + subSize);
          if (type === "\xA9nam") result.title = payload.toString("utf8").trim();
          else if (type === "\xA9ART") result.artist = payload.toString("utf8").trim();
          else if (type === "\xA9alb") result.album = payload.toString("utf8").trim();
          else if (type === "\xA9gen") result.genre = payload.toString("utf8").trim();
          else if (type === "\xA9day") {
            const y = parseInt(payload.toString("utf8").slice(0, 4), 10);
            if (!Number.isNaN(y)) result.year = y;
          } else if (type === "trkn" && payload.length >= 4) {
            result.track_number = payload.readUInt16BE(2);
          } else if (type === "covr" && !result.cover_key) {
            const mime = dataType === 14 ? "image/png" : "image/jpeg";
            result.cover_key = saveCoverBuffer(payload, mime);
          }
          break;
        }
        pos += subSize;
      }
    }

    offset += size;
  }
}

async function parseMp4(filePath: string, fileSize: number): Promise<Partial<ExtractedMetadata>> {
  const result: Partial<ExtractedMetadata> = {};
  // Check start of file first (faststart MP4)
  const head = await readSlice(filePath, 0, Math.min(fileSize, 3 * 1024 * 1024));
  parseMp4Atoms(head, 0, head.length, result);

  // If moov is at the tail (common for non-faststart m4a), inspect last 2MB
  if (!result.duration && fileSize > head.length) {
    const tailSize = Math.min(fileSize, 2 * 1024 * 1024);
    const tail = await readSlice(filePath, fileSize - tailSize, tailSize);
    const moovIdx = tail.indexOf(Buffer.from("moov"));
    if (moovIdx >= 4) {
      parseMp4Atoms(tail, moovIdx - 4, tail.length, result);
    }
  }
  return result;
}

// ==================== FFPROBE OPTIONAL FALLBACK ====================

async function probeWithFfprobe(filePath: string): Promise<Partial<ExtractedMetadata>> {
  if (!hasFfprobe()) return {};
  try {
    const proc = Bun.spawn(
      [
        "ffprobe",
        "-v",
        "quiet",
        "-print_format",
        "json",
        "-show_format",
        filePath,
      ],
      { stdout: "pipe", stderr: "ignore" }
    );
    const output = await new Response(proc.stdout).text();
    const exitCode = await proc.exited;
    if (exitCode !== 0 || !output.trim()) return {};
    const parsed = JSON.parse(output);
    const fmt = parsed?.format;
    if (!fmt) return {};
    const tags = fmt.tags || {};
    const getTag = (k: string) => tags[k] || tags[k.toUpperCase()] || tags[k.toLowerCase()];

    const res: Partial<ExtractedMetadata> = {};
    if (fmt.duration) res.duration = parseFloat(fmt.duration) || 0;
    if (getTag("title")) res.title = String(getTag("title")).trim();
    if (getTag("artist")) res.artist = String(getTag("artist")).trim();
    if (getTag("album")) res.album = String(getTag("album")).trim();
    if (getTag("genre")) res.genre = String(getTag("genre")).trim();
    const dateStr = getTag("date") || getTag("year");
    if (dateStr) {
      const y = parseInt(String(dateStr).slice(0, 4), 10);
      if (!Number.isNaN(y) && y > 1900 && y < 2100) res.year = y;
    }
    const trackStr = getTag("track");
    if (trackStr) {
      const n = parseInt(String(trackStr).split("/")[0] || "", 10);
      if (!Number.isNaN(n)) res.track_number = n;
    }
    return res;
  } catch {
    return {};
  }
}

// ==================== MAIN EXTRACTOR ====================

export async function extractMetadata(
  fullPath: string,
  relFolder: string,
  filename: string,
  fileSize: number,
  folderCoverKey: string | null
): Promise<ExtractedMetadata> {
  const ext = path.extname(filename).toLowerCase();
  let parsed: Partial<ExtractedMetadata> = {};

  try {
    if (ext === ".mp3") {
      parsed = await parseMp3(fullPath, fileSize);
    } else if (ext === ".flac") {
      parsed = await parseFlac(fullPath);
    } else if (ext === ".wav") {
      parsed = await parseWav(fullPath);
    } else if (ext === ".m4a" || ext === ".aac" || ext === ".mp4") {
      parsed = await parseMp4(fullPath, fileSize);
    }
  } catch {
    // Non-fatal: fall through to ffprobe / filename fallback
  }

  // Enrich with ffprobe if duration missing or format wasn't natively parsed (ogg/opus/wma/webm)
  if (!parsed.duration || (!parsed.title && [".ogg", ".opus", ".wma", ".webm"].includes(ext))) {
    const probed = await probeWithFfprobe(fullPath);
    parsed = {
      title: parsed.title || probed.title,
      artist: parsed.artist || probed.artist,
      album: parsed.album || probed.album,
      track_number: parsed.track_number ?? probed.track_number ?? null,
      year: parsed.year ?? probed.year ?? null,
      genre: parsed.genre ?? probed.genre ?? null,
      duration: parsed.duration || probed.duration || 0,
      cover_key: parsed.cover_key ?? null,
    };
  }

  const fallback = parseFilenameFallback(filename, relFolder);

  return {
    title: parsed.title?.trim() || fallback.title,
    artist: parsed.artist?.trim() || fallback.artist,
    album: parsed.album?.trim() || fallback.album,
    track_number: parsed.track_number ?? fallback.track_number,
    year: parsed.year ?? null,
    genre: parsed.genre?.trim() || null,
    duration: Number.isFinite(parsed.duration) && (parsed.duration ?? 0) > 0 ? Math.round(parsed.duration! * 10) / 10 : 0,
    cover_key: parsed.cover_key || folderCoverKey || null,
  };
}
