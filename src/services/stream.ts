import fs from "fs";
import path from "path";
import { config } from "../config";
import type { Track } from "../types";
import { scanner } from "./scanner";

export function serveAudioRange(req: Request, track: Track): Response {
  let fullPath: string;
  try {
    fullPath = scanner.resolveSafePath(track.file_path);
  } catch {
    return new Response("Forbidden", { status: 403 });
  }

  if (!fs.existsSync(fullPath)) {
    return new Response("Audio file not found on disk", { status: 404 });
  }

  const file = Bun.file(fullPath);
  const fileSize = file.size;
  const contentType = track.mime_type || "audio/mpeg";
  const rangeHeader = req.headers.get("range");

  if (!rangeHeader) {
    return new Response(file, {
      status: 200,
      headers: {
        "Content-Type": contentType,
        "Content-Length": String(fileSize),
        "Accept-Ranges": "bytes",
        "Cache-Control": "no-cache",
      },
    });
  }

  const match = /^bytes=(\d*)-(\d*)$/.exec(rangeHeader.trim());
  if (!match) {
    return new Response("Invalid Range", {
      status: 416,
      headers: { "Content-Range": `bytes */${fileSize}` },
    });
  }

  let start = match[1] ? parseInt(match[1], 10) : 0;
  let end = match[2] ? parseInt(match[2], 10) : fileSize - 1;

  if (!match[1] && match[2]) {
    // Suffix range: bytes=-500
    const suffix = parseInt(match[2], 10);
    start = Math.max(0, fileSize - suffix);
    end = fileSize - 1;
  }

  if (Number.isNaN(start) || Number.isNaN(end) || start > end || start >= fileSize) {
    return new Response("Range Not Satisfiable", {
      status: 416,
      headers: { "Content-Range": `bytes */${fileSize}` },
    });
  }

  end = Math.min(end, fileSize - 1);
  const chunkSize = end - start + 1;

  return new Response(file.slice(start, end + 1), {
    status: 206,
    headers: {
      "Content-Type": contentType,
      "Content-Length": String(chunkSize),
      "Content-Range": `bytes ${start}-${end}/${fileSize}`,
      "Accept-Ranges": "bytes",
      "Cache-Control": "no-cache",
    },
  });
}

export function serveCover(coverKey: string): Response {
  const safeKey = path.basename(coverKey);
  if (!safeKey || safeKey !== coverKey || safeKey.includes("..")) {
    return new Response("Invalid cover key", { status: 400 });
  }
  const fullPath = path.join(config.coverCacheDir, safeKey);
  if (!fs.existsSync(fullPath)) {
    return new Response("Cover not found", { status: 404 });
  }
  const ext = path.extname(safeKey).toLowerCase();
  const mime = ext === ".png" ? "image/png" : ext === ".webp" ? "image/webp" : "image/jpeg";
  return new Response(Bun.file(fullPath), {
    status: 200,
    headers: {
      "Content-Type": mime,
      "Cache-Control": "public, max-age=31536000, immutable",
    },
  });
}
