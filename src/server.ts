import fs from "fs";
import path from "path";
import type { ServerWebSocket } from "bun";
import { SUPPORTED_AUDIO_EXTENSIONS, config } from "./config";
import { db } from "./db";
import { alsaPlayer } from "./services/alsaPlayer";
import { downloader } from "./services/downloader";
import { saveCoverBuffer } from "./services/metadata";
import { scanner } from "./services/scanner";
import { serveAudioRange, serveCover } from "./services/stream";
import type { NonstopSource, RepeatMode } from "./types";

const PUBLIC_DIR = path.resolve(import.meta.dir, "../public");

const STATIC_MIME: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".ico": "image/x-icon",
  ".webp": "image/webp",
};

interface ClientSessionInfo {
  sessionId: string;
  label: string;
  status: "stopped" | "playing" | "paused";
  trackTitle: string | null;
  trackArtist: string | null;
  playlistName: string | null;
  updatedAt: number;
}

const wsClients = new Set<ServerWebSocket<unknown>>();
const wsSessions = new Map<ServerWebSocket<unknown>, ClientSessionInfo>();

function broadcast(payload: unknown): void {
  const raw = JSON.stringify(payload);
  for (const ws of wsClients) {
    try {
      ws.send(raw);
    } catch {
      wsClients.delete(ws);
      wsSessions.delete(ws);
    }
  }
}

function getActiveSessionsList(): ClientSessionInfo[] {
  const byId = new Map<string, ClientSessionInfo>();
  for (const info of wsSessions.values()) {
    const prev = byId.get(info.sessionId);
    if (!prev || info.updatedAt >= prev.updatedAt) {
      byId.set(info.sessionId, info);
    }
  }
  return Array.from(byId.values());
}

function broadcastSessions(): void {
  broadcast({ type: "sessions_update", data: getActiveSessionsList() });
}

function json(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "Content-Type": "application/json; charset=utf-8" },
  });
}

function errorJson(message: string, status = 400): Response {
  return json({ error: message }, status);
}

function sanitizeSegment(seg: string): string {
  return seg
    .replace(/[<>:"|?*\x00-\x1f]/g, "_")
    .replace(/\.{2,}/g, ".")
    .trim();
}

function sanitizeFolderPath(folderPath: string): string {
  return folderPath
    .replace(/\\/g, "/")
    .split("/")
    .map((s) => sanitizeSegment(s))
    .filter((s) => s && s !== "." && s !== "..")
    .join("/");
}

async function parseBody<T = any>(req: Request): Promise<T> {
  try {
    return (await req.json()) as T;
  } catch {
    return {} as T;
  }
}

async function handleApi(req: Request, url: URL): Promise<Response> {
  const method = req.method;
  const pathname = url.pathname;

  try {
    // Health & System info
    if (pathname === "/api/health" && method === "GET") {
      const stats = await db.getLibraryStats();
      return json({
        ok: true,
        musicDir: config.musicDir,
        musicDirExists: fs.existsSync(config.musicDir),
        dbDialect: db.dialect,
        scanning: scanner.scanning,
        lastScan: scanner.lastScan,
        autoScanMinutes: config.autoScanMinutes,
        stats,
        alsa: {
          available: alsaPlayer.getState().available,
          device: alsaPlayer.getState().device,
          status: alsaPlayer.getState().status,
          error: alsaPlayer.getState().error,
        },
        downloader: downloader.getCapabilities(),
      });
    }

    // Home dashboard data
    if (pathname === "/api/home" && method === "GET") {
      const [recentlyPlayed, topPlayed, albums, folderSummaries, stats, playlists] = await Promise.all([
        db.getRecentlyPlayed(12),
        db.getTopPlayed(12),
        db.getAlbums(16),
        db.getFolderSummaries(),
        db.getLibraryStats(),
        db.getAllPlaylists(),
      ]);
      const recentAdded = (await db.listTracks({ sort: "recent", limit: 12 })).tracks;
      return json({
        recentlyPlayed,
        topPlayed,
        recentAdded,
        albums,
        folders: folderSummaries.slice(0, 16),
        playlists,
        stats,
      });
    }

    // Scan Samba music directory
    if (pathname === "/api/scan" && method === "POST") {
      const force = url.searchParams.get("force") === "true";
      const result = await scanner.scanAll(force);
      broadcast({ type: "library_updated" });
      return json(result);
    }

    // List / Search tracks
    if (pathname === "/api/tracks" && method === "GET") {
      const search = url.searchParams.get("search") || undefined;
      const folderParam = url.searchParams.get("folder");
      const recursive = url.searchParams.get("recursive") === "true";
      const liked = url.searchParams.get("liked") === "true";
      const sort = url.searchParams.get("sort") || undefined;
      const limit = url.searchParams.get("limit") ? Number(url.searchParams.get("limit")) : 500;
      const offset = url.searchParams.get("offset") ? Number(url.searchParams.get("offset")) : 0;

      const result = await db.listTracks({
        search,
        folder: folderParam !== null ? folderParam : undefined,
        recursive,
        liked,
        sort,
        limit,
        offset,
      });
      return json(result);
    }

    // Hydrate tracks by IDs (for independent browser session restore)
    if (pathname === "/api/tracks/batch" && method === "POST") {
      const body = await parseBody<{ trackIds?: number[] }>(req);
      const ids = Array.isArray(body.trackIds)
        ? body.trackIds.map(Number).filter((n) => Number.isFinite(n)).slice(0, 500)
        : [];
      const tracks = await db.getTracksByIds(ids);
      return json({ tracks });
    }

    // Upload audio files
    if (pathname === "/api/tracks/upload" && method === "POST") {
      if (!fs.existsSync(config.musicDir)) {
        fs.mkdirSync(config.musicDir, { recursive: true });
      }
      const formData = await req.formData();
      const rawFolder = String(formData.get("folder") || "");
      const safeFolder = sanitizeFolderPath(rawFolder);
      const targetDir = scanner.resolveSafePath(safeFolder);
      fs.mkdirSync(targetDir, { recursive: true });

      const files = formData.getAll("files");
      if (files.length === 0) {
        return errorJson("Tidak ada file yang diupload", 400);
      }

      const uploaded: any[] = [];
      const errors: string[] = [];

      for (const entry of files) {
        if (!(entry instanceof File)) continue;
        const origName = path.basename(entry.name);
        const safeName = sanitizeSegment(origName);
        const ext = path.extname(safeName).toLowerCase();

        if (!SUPPORTED_AUDIO_EXTENSIONS[ext]) {
          errors.push(`${origName}: format tidak didukung`);
          continue;
        }
        if (entry.size > config.maxUploadBytes) {
          errors.push(`${origName}: melebihi batas ukuran (${Math.round(config.maxUploadBytes / 1024 / 1024)} MB)`);
          continue;
        }

        let destPath = path.join(targetDir, safeName);
        if (fs.existsSync(destPath)) {
          const base = path.basename(safeName, ext);
          destPath = path.join(targetDir, `${base}_${Date.now()}${ext}`);
        }

        const buffer = await entry.arrayBuffer();
        await Bun.write(destPath, buffer);
        const track = await scanner.indexSingleFile(destPath);
        if (track) uploaded.push(track);
      }

      if (uploaded.length > 0) {
        broadcast({ type: "library_updated" });
      }
      return json({ uploaded, errors, count: uploaded.length }, uploaded.length > 0 ? 201 : 400);
    }

    // Track-specific routes: /api/tracks/:id[/like|/played]
    const trackMatch = /^\/api\/tracks\/(\d+)(?:\/(like|played))?$/.exec(pathname);
    if (trackMatch) {
      const trackId = Number(trackMatch[1]);
      const subAction = trackMatch[2];

      if (!subAction && method === "GET") {
        const track = await db.getTrackById(trackId);
        return track ? json(track) : errorJson("Lagu tidak ditemukan", 404);
      }

      if (subAction === "like" && method === "POST") {
        const updated = await db.toggleLike(trackId);
        if (!updated) return errorJson("Lagu tidak ditemukan", 404);
        broadcast({ type: "track_updated", data: updated });
        return json(updated);
      }

      if (subAction === "played" && method === "POST") {
        const body = await parseBody<{ outputMode?: "web" | "alsa" }>(req);
        await db.recordPlay(trackId, body.outputMode === "alsa" ? "alsa" : "web");
        return json({ ok: true });
      }

      if (!subAction && method === "PATCH") {
        const track = await db.getTrackById(trackId);
        if (!track) return errorJson("Lagu tidak ditemukan", 404);

        const body = await parseBody<{
          title?: string;
          artist?: string;
          album?: string;
          filename?: string;
          renameFile?: boolean;
        }>(req);

        const newTitle = (body.title ?? track.title).trim();
        const newArtist = (body.artist ?? track.artist).trim() || "Unknown Artist";
        const newAlbum = (body.album ?? track.album).trim() || "Unknown Album";
        if (!newTitle) return errorJson("Judul lagu tidak boleh kosong", 400);

        let nextFilename = track.filename;
        let nextRelPath = track.file_path;
        let nextMtimeMs = track.mtime_ms;

        if (body.renameFile !== false && typeof body.filename === "string" && body.filename.trim()) {
          const origExt = path.extname(track.filename);
          let rawBase = body.filename.trim();
          if (origExt && rawBase.toLowerCase().endsWith(origExt.toLowerCase())) {
            rawBase = rawBase.slice(0, -origExt.length);
          }
          const cleanBase = sanitizeSegment(rawBase.replace(/[/\\]+/g, " ").trim());
          if (!cleanBase || cleanBase === "." || cleanBase === "..") {
            return errorJson("Nama file tidak valid", 400);
          }

          const candidateFilename = `${cleanBase}${origExt}`;
          if (candidateFilename !== track.filename) {
            const oldFullPath = scanner.resolveSafePath(track.file_path);
            const candidateRelPath = track.folder ? `${track.folder}/${candidateFilename}` : candidateFilename;
            const newFullPath = scanner.resolveSafePath(candidateRelPath);

            if (!fs.existsSync(oldFullPath)) {
              return errorJson("File asli tidak ditemukan di folder Samba", 404);
            }
            if (fs.existsSync(newFullPath)) {
              return errorJson(`File "${candidateFilename}" sudah ada di folder ini`, 409);
            }

            fs.renameSync(oldFullPath, newFullPath);
            nextFilename = candidateFilename;
            nextRelPath = candidateRelPath;
            try {
              nextMtimeMs = Math.floor(fs.statSync(newFullPath).mtimeMs);
            } catch {}
          }
        }

        const updated = await db.updateTrackMeta(trackId, {
          title: newTitle,
          artist: newArtist,
          album: newAlbum,
          filename: nextFilename,
          file_path: nextRelPath,
          mtime_ms: nextMtimeMs,
        });
        if (!updated) return errorJson("Gagal memperbarui lagu", 500);

        alsaPlayer.handleTrackUpdated(updated);
        broadcast({ type: "track_updated", data: updated });
        broadcast({ type: "library_updated" });
        return json(updated);
      }

      if (!subAction && method === "DELETE") {
        const track = await db.getTrackById(trackId);
        if (!track) return errorJson("Lagu tidak ditemukan", 404);

        const fullPath = scanner.resolveSafePath(track.file_path);
        if (fs.existsSync(fullPath)) {
          fs.unlinkSync(fullPath);
        }
        await alsaPlayer.handleTrackDeleted(trackId);
        await db.deleteTrack(trackId);
        broadcast({ type: "library_updated" });
        return json({ deleted: true, track });
      }
    }

    // Folders browser
    if (pathname === "/api/folders" && method === "GET") {
      const currentPath = sanitizeFolderPath(url.searchParams.get("path") || "");
      const subdirs = scanner.listSubdirectories(currentPath);
      const summaries = await db.getFolderSummaries();

      const folderMeta = new Map<string, { track_count: number; total_duration: number; cover_key: string | null }>();
      for (const s of summaries) {
        folderMeta.set(s.folder, s);
      }

      const subfolders = subdirs.map((d) => {
        let recursiveCount = 0;
        let recursiveDuration = 0;
        let coverKey: string | null = null;
        for (const s of summaries) {
          if (s.folder === d.path || s.folder.startsWith(`${d.path}/`)) {
            recursiveCount += s.track_count;
            recursiveDuration += s.total_duration;
            if (!coverKey && s.cover_key) coverKey = s.cover_key;
          }
        }
        return {
          name: d.name,
          path: d.path,
          track_count: recursiveCount,
          total_duration: recursiveDuration,
          cover_key: coverKey,
        };
      });

      const directTracks = (await db.listTracks({ folder: currentPath, recursive: false, sort: "folder" })).tracks;
      const recursiveTracks = (await db.listTracks({ folder: currentPath, recursive: true, sort: "folder" })).tracks;

      const parts = currentPath ? currentPath.split("/") : [];
      const breadcrumbs = [{ name: "music", path: "" }];
      let acc = "";
      for (const p of parts) {
        acc = acc ? `${acc}/${p}` : p;
        breadcrumbs.push({ name: p, path: acc });
      }

      const allFolders = Array.from(new Set(["", ...summaries.map((s) => s.folder)])).sort();

      return json({
        currentPath,
        breadcrumbs,
        subfolders,
        tracks: directTracks,
        recursiveTrackCount: recursiveTracks.length,
        allFolders,
      });
    }

    if (pathname === "/api/folders" && method === "POST") {
      const body = await parseBody<{ path?: string }>(req);
      const safe = sanitizeFolderPath(body.path || "");
      if (!safe) return errorJson("Nama folder tidak valid", 400);
      const full = scanner.resolveSafePath(safe);
      fs.mkdirSync(full, { recursive: true });
      broadcast({ type: "library_updated" });
      return json({ created: true, path: safe }, 201);
    }

    // Playlists
    if (pathname === "/api/playlists" && method === "GET") {
      return json(await db.getAllPlaylists());
    }

    if (pathname === "/api/playlists" && method === "POST") {
      const body = await parseBody<{ name?: string; description?: string }>(req);
      if (!body.name || !body.name.trim()) {
        return errorJson("Nama playlist wajib diisi", 400);
      }
      const pl = await db.createPlaylist(body.name, body.description || "");
      broadcast({ type: "playlists_updated" });
      return json(pl, 201);
    }

    if (pathname === "/api/playlists/random" && method === "GET") {
      const sourceParam = url.searchParams.get("source");
      const source: NonstopSource =
        sourceParam === "folders" || sourceParam === "liked" || sourceParam === "all"
          ? sourceParam
          : "playlists";
      const excludeKeysParam = url.searchParams.get("excludeKeys");
      const excludeIdsParam = url.searchParams.get("excludeIds");
      const excludeParam = url.searchParams.get("excludeId");
      let excludeKeys: string[] = [];
      if (excludeKeysParam) {
        excludeKeys = excludeKeysParam
          .split(",")
          .map((s) => s.trim())
          .filter(Boolean);
      } else if (excludeIdsParam) {
        excludeKeys = excludeIdsParam
          .split(",")
          .map((s) => Number(s.trim()))
          .filter((n) => Number.isFinite(n))
          .map((n) => `pl:${n}`);
      } else if (excludeParam) {
        const single = Number(excludeParam);
        if (Number.isFinite(single)) excludeKeys = [`pl:${single}`];
      }
      const picked = await db.getRandomNonstopTracks(source, excludeKeys);
      return json(picked);
    }

    const playlistReorderMatch = /^\/api\/playlists\/(\d+)\/reorder$/.exec(pathname);
    if (playlistReorderMatch && method === "PUT") {
      const playlistId = Number(playlistReorderMatch[1]);
      const body = await parseBody<{ trackIds?: number[] }>(req);
      if (!Array.isArray(body.trackIds)) return errorJson("trackIds wajib berupa array", 400);
      const tracks = await db.reorderPlaylistTracks(playlistId, body.trackIds.map(Number));
      broadcast({ type: "playlists_updated" });
      return json({ ok: true, tracks });
    }

    const playlistCoverMatch = /^\/api\/playlists\/(\d+)\/cover$/.exec(pathname);
    if (playlistCoverMatch) {
      const playlistId = Number(playlistCoverMatch[1]);
      if (method === "POST") {
        const formData = await req.formData();
        const file = formData.get("cover");
        if (!(file instanceof File)) return errorJson("File gambar cover wajib diupload", 400);
        if (file.size > 10 * 1024 * 1024) return errorJson("Ukuran gambar maksimal 10 MB", 400);
        const buf = Buffer.from(await file.arrayBuffer());
        const key = saveCoverBuffer(buf, file.type || "image/jpeg");
        if (!key) return errorJson("Format gambar tidak valid", 400);
        const updated = await db.setPlaylistCover(playlistId, key);
        if (!updated) return errorJson("Playlist tidak ditemukan", 404);
        broadcast({ type: "playlists_updated" });
        return json(updated);
      }
      if (method === "DELETE") {
        const updated = await db.setPlaylistCover(playlistId, null);
        if (!updated) return errorJson("Playlist tidak ditemukan", 404);
        broadcast({ type: "playlists_updated" });
        return json(updated);
      }
    }

    const playlistMatch = /^\/api\/playlists\/(\d+)(?:\/tracks(?:\/(\d+))?)?$/.exec(pathname);
    if (playlistMatch) {
      const playlistId = Number(playlistMatch[1]);
      const isTracksSub = pathname.includes("/tracks");
      const removeTrackId = playlistMatch[2] ? Number(playlistMatch[2]) : null;

      if (!isTracksSub && method === "GET") {
        const playlist = await db.getPlaylistById(playlistId);
        if (!playlist) return errorJson("Playlist tidak ditemukan", 404);
        const tracks = await db.getPlaylistTracks(playlistId);
        return json({ ...playlist, tracks });
      }

      if (!isTracksSub && method === "PATCH") {
        const body = await parseBody<{ name?: string; description?: string }>(req);
        if (!body.name || !body.name.trim()) return errorJson("Nama playlist wajib diisi", 400);
        const updated = await db.updatePlaylist(playlistId, body.name, body.description || "");
        if (!updated) return errorJson("Playlist tidak ditemukan", 404);
        broadcast({ type: "playlists_updated" });
        return json(updated);
      }

      if (!isTracksSub && method === "DELETE") {
        const deleted = await db.deletePlaylist(playlistId);
        if (!deleted) return errorJson("Playlist tidak ditemukan", 404);
        broadcast({ type: "playlists_updated" });
        return json({ deleted: true });
      }

      if (isTracksSub && !removeTrackId && method === "POST") {
        const body = await parseBody<{ trackId?: number; trackIds?: number[] }>(req);
        const ids = body.trackIds ?? (body.trackId ? [body.trackId] : []);
        if (ids.length === 0) return errorJson("trackId wajib diisi", 400);
        for (const tid of ids) {
          await db.addTrackToPlaylist(playlistId, Number(tid));
        }
        broadcast({ type: "playlists_updated" });
        const tracks = await db.getPlaylistTracks(playlistId);
        return json({ ok: true, tracks });
      }

      if (isTracksSub && removeTrackId && method === "DELETE") {
        await db.removeTrackFromPlaylist(playlistId, removeTrackId);
        broadcast({ type: "playlists_updated" });
        return json({ ok: true });
      }
    }

    // Streaming & Download & Cover Art
    const streamMatch = /^\/api\/stream\/(\d+)$/.exec(pathname);
    if (streamMatch && method === "GET") {
      const track = await db.getTrackById(Number(streamMatch[1]));
      if (!track) return new Response("Track not found", { status: 404 });
      return serveAudioRange(req, track);
    }

    const downloadMatch = /^\/api\/download\/(\d+)$/.exec(pathname);
    if (downloadMatch && method === "GET") {
      const track = await db.getTrackById(Number(downloadMatch[1]));
      if (!track) return new Response("Track not found", { status: 404 });
      const fullPath = scanner.resolveSafePath(track.file_path);
      if (!fs.existsSync(fullPath)) return new Response("File missing", { status: 404 });
      return new Response(Bun.file(fullPath), {
        headers: {
          "Content-Type": track.mime_type || "application/octet-stream",
          "Content-Disposition": `attachment; filename="${encodeURIComponent(track.filename)}"`,
        },
      });
    }

    const coverMatch = /^\/api\/covers\/([^/]+)$/.exec(pathname);
    if (coverMatch && method === "GET") {
      return serveCover(decodeURIComponent(coverMatch[1]!));
    }

    // ==================== ALSA SPEAKER ROUTES ====================
    if (pathname === "/api/alsa/state" && method === "GET") {
      return json(alsaPlayer.getState());
    }

    if (pathname === "/api/alsa/devices" && method === "GET") {
      const devices = await alsaPlayer.listDevices();
      return json({ current: alsaPlayer.getState().device, devices });
    }

    if (pathname === "/api/alsa/device" && method === "POST") {
      const body = await parseBody<{ device?: string }>(req);
      return json(await alsaPlayer.setDevice(body.device || "default"));
    }

    if (pathname === "/api/alsa/play" && method === "POST") {
      const body = await parseBody<{
        trackIds?: number[];
        startIndex?: number;
        startPosition?: number;
        playlistId?: number | null;
        playlistName?: string | null;
      }>(req);
      if (!Array.isArray(body.trackIds) || body.trackIds.length === 0) {
        return errorJson("trackIds wajib diisi", 400);
      }
      return json(
        await alsaPlayer.playQueue(body.trackIds, body.startIndex ?? 0, body.startPosition ?? 0, {
          playlistId: body.playlistId ?? null,
          playlistName: body.playlistName ?? null,
        })
      );
    }

    if (pathname === "/api/alsa/random-playlist" && method === "POST") {
      return json(await alsaPlayer.playRandomPlaylist());
    }

    if (pathname === "/api/alsa/nonstop" && method === "POST") {
      const body = await parseBody<{ enabled?: boolean }>(req);
      return json(alsaPlayer.setAutoNonstop(Boolean(body.enabled)));
    }

    if (pathname === "/api/alsa/nonstop-source" && method === "POST") {
      const body = await parseBody<{ source?: NonstopSource }>(req);
      const src: NonstopSource =
        body.source === "folders" || body.source === "liked" || body.source === "all"
          ? body.source
          : "playlists";
      return json(alsaPlayer.setNonstopSource(src));
    }

    if (pathname === "/api/alsa/normalize" && method === "POST") {
      const body = await parseBody<{ enabled?: boolean }>(req);
      return json(alsaPlayer.setNormalize(Boolean(body.enabled)));
    }

    if (pathname === "/api/alsa/queue/add" && method === "POST") {
      const body = await parseBody<{ trackId?: number }>(req);
      if (!body.trackId) return errorJson("trackId wajib diisi", 400);
      return json(await alsaPlayer.appendToQueue(Number(body.trackId)));
    }

    if (pathname === "/api/alsa/queue/next" && method === "POST") {
      const body = await parseBody<{ trackId?: number }>(req);
      if (!body.trackId) return errorJson("trackId wajib diisi", 400);
      return json(await alsaPlayer.insertNextInQueue(Number(body.trackId)));
    }

    if (pathname === "/api/alsa/queue/clear" && method === "POST") {
      const body = await parseBody<{ keepCurrent?: boolean }>(req);
      return json(await alsaPlayer.clearQueue(body.keepCurrent !== false));
    }

    const alsaQueueItemMatch = /^\/api\/alsa\/queue\/(\d+)$/.exec(pathname);
    if (alsaQueueItemMatch && method === "DELETE") {
      const idx = Number(alsaQueueItemMatch[1]);
      return json(await alsaPlayer.removeFromQueue(idx));
    }

    if (pathname === "/api/alsa/pause" && method === "POST") {
      return json(await alsaPlayer.pause());
    }
    if (pathname === "/api/alsa/resume" && method === "POST") {
      return json(await alsaPlayer.resume());
    }
    if (pathname === "/api/alsa/toggle" && method === "POST") {
      return json(await alsaPlayer.togglePlayPause());
    }
    if (pathname === "/api/alsa/stop" && method === "POST") {
      return json(await alsaPlayer.stop());
    }
    if (pathname === "/api/alsa/next" && method === "POST") {
      return json(await alsaPlayer.next());
    }
    if (pathname === "/api/alsa/prev" && method === "POST") {
      return json(await alsaPlayer.prev());
    }
    if (pathname === "/api/alsa/seek" && method === "POST") {
      const body = await parseBody<{ position?: number }>(req);
      return json(await alsaPlayer.seek(Number(body.position ?? 0)));
    }
    if (pathname === "/api/alsa/volume" && method === "POST") {
      const body = await parseBody<{ volume?: number }>(req);
      return json(await alsaPlayer.setVolume(Number(body.volume ?? 80)));
    }
    if (pathname === "/api/alsa/mute" && method === "POST") {
      const body = await parseBody<{ muted?: boolean }>(req);
      return json(await alsaPlayer.setMute(Boolean(body.muted)));
    }
    if (pathname === "/api/alsa/shuffle" && method === "POST") {
      const body = await parseBody<{ enabled?: boolean }>(req);
      return json(alsaPlayer.setShuffle(Boolean(body.enabled)));
    }
    if (pathname === "/api/alsa/repeat" && method === "POST") {
      const body = await parseBody<{ mode?: RepeatMode }>(req);
      const mode: RepeatMode = body.mode === "one" || body.mode === "all" ? body.mode : "off";
      return json(alsaPlayer.setRepeat(mode));
    }

    // ==================== YOUTUBE DOWNLOADER ROUTES ====================
    if (pathname === "/api/yt/status" && method === "GET") {
      return json({
        ...downloader.getCapabilities(),
        jobs: downloader.listJobs(),
      });
    }

    if (pathname === "/api/yt/info" && method === "POST") {
      const body = await parseBody<{ url?: string }>(req);
      const info = await downloader.fetchInfo(body.url || "");
      return json(info);
    }

    if (pathname === "/api/yt/download" && method === "POST") {
      const body = await parseBody<{
        url?: string;
        folder?: string;
        format?: string;
        quality?: string;
        allowPlaylist?: boolean;
        autoCategorize?: boolean;
        targetPlaylistId?: number | null;
        skipExisting?: boolean;
        customFilename?: string;
        title?: string;
        artist?: string | null;
        thumbnail?: string | null;
      }>(req);
      const job = downloader.enqueue({
        url: body.url || "",
        folder: body.folder,
        format: body.format,
        quality: body.quality,
        allowPlaylist: body.allowPlaylist,
        autoCategorize: body.autoCategorize,
        targetPlaylistId: body.targetPlaylistId,
        skipExisting: body.skipExisting,
        customFilename: body.customFilename,
        title: body.title,
        artist: body.artist,
        thumbnail: body.thumbnail,
      });
      return json(job, 202);
    }

    if (pathname === "/api/yt/batch" && method === "POST") {
      const body = await parseBody<{
        items?: string | string[];
        folder?: string;
        format?: string;
        quality?: string;
        allowPlaylist?: boolean;
        autoCategorize?: boolean;
        targetPlaylistId?: number | null;
        skipExisting?: boolean;
      }>(req);
      const result = downloader.enqueueBatch({
        items: body.items ?? "",
        folder: body.folder,
        format: body.format,
        quality: body.quality,
        allowPlaylist: body.allowPlaylist,
        autoCategorize: body.autoCategorize,
        targetPlaylistId: body.targetPlaylistId,
        skipExisting: body.skipExisting,
      });
      return json(result, 202);
    }

    if (pathname === "/api/yt/jobs/clear" && method === "POST") {
      const removed = downloader.clearFinishedJobs();
      broadcast({ type: "download_jobs", data: downloader.listJobs() });
      return json({ removed, jobs: downloader.listJobs() });
    }

    if (pathname === "/api/yt/jobs/cancel-all" && method === "POST") {
      const cancelled = downloader.cancelAllJobs();
      broadcast({ type: "download_jobs", data: downloader.listJobs() });
      return json({ cancelled, jobs: downloader.listJobs() });
    }

    const ytJobMatch = /^\/api\/yt\/jobs\/([a-zA-Z0-9_-]+)(?:\/(cancel))?$/.exec(pathname);
    if (ytJobMatch) {
      const jobId = ytJobMatch[1]!;
      const action = ytJobMatch[2];
      if (action === "cancel" && method === "POST") {
        const job = downloader.cancelJob(jobId);
        return job ? json(job) : errorJson("Download job tidak ditemukan", 404);
      }
      if (!action && method === "DELETE") {
        const ok = downloader.removeJob(jobId);
        if (ok) broadcast({ type: "download_jobs", data: downloader.listJobs() });
        return ok ? json({ deleted: true }) : errorJson("Download job tidak ditemukan", 404);
      }
    }

    return errorJson("API endpoint tidak ditemukan", 404);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    console.error(`[API Error] ${method} ${pathname}:`, message);
    return errorJson(message, 500);
  }
}

function serveStatic(pathname: string): Response {
  const rel = pathname === "/" ? "index.html" : pathname.replace(/^\/+/, "");
  const fullPath = path.resolve(PUBLIC_DIR, rel);

  if (!fullPath.startsWith(PUBLIC_DIR)) {
    return new Response("Forbidden", { status: 403 });
  }

  if (fs.existsSync(fullPath) && fs.statSync(fullPath).isFile()) {
    const ext = path.extname(fullPath).toLowerCase();
    const noCache = ext === ".html" || ext === ".js" || ext === ".css";
    return new Response(Bun.file(fullPath), {
      headers: {
        "Content-Type": STATIC_MIME[ext] || "application/octet-stream",
        "Cache-Control": noCache ? "no-cache, no-store, must-revalidate" : "public, max-age=3600",
      },
    });
  }

  // SPA fallback
  const indexPath = path.join(PUBLIC_DIR, "index.html");
  if (fs.existsSync(indexPath)) {
    return new Response(Bun.file(indexPath), {
      headers: { "Content-Type": "text/html; charset=utf-8" },
    });
  }
  return new Response("Not Found", { status: 404 });
}

async function main() {
  await db.init();

  // Subscribe to ALSA state, scanner, & downloader updates for real-time WebSocket sync
  alsaPlayer.subscribe((state) => {
    broadcast({ type: "alsa_state", data: state });
  });
  downloader.subscribe((job) => {
    broadcast({ type: "download_update", data: job });
  });
  downloader.onPlaylistsChanged(() => {
    broadcast({ type: "playlists_updated" });
  });
  scanner.onLibraryChanged(() => {
    broadcast({ type: "library_updated" });
  });

  // Restore persisted ALSA settings & auto-resume 24/7 nonstop if active before restart
  await alsaPlayer.init();

  // Initial background scan
  void scanner.scanAll(false);

  // Periodic lightweight incremental Samba auto-scan
  let autoScanTimer: ReturnType<typeof setInterval> | null = null;
  if (config.autoScanMinutes > 0) {
    autoScanTimer = setInterval(() => {
      if (!scanner.scanning) {
        void scanner.scanAll(false).catch((err) => {
          console.warn("[AutoScan] Failed:", err instanceof Error ? err.message : err);
        });
      }
    }, config.autoScanMinutes * 60_000);
  }

  const server = Bun.serve({
    hostname: config.host,
    port: config.port,
    idleTimeout: 120,
    maxRequestBodySize: config.maxUploadBytes + 10 * 1024 * 1024,
    fetch(req, srv) {
      const url = new URL(req.url);

      if (url.pathname === "/ws") {
        if (srv.upgrade(req)) return undefined;
        return new Response("WebSocket upgrade failed", { status: 400 });
      }

      if (url.pathname.startsWith("/api/")) {
        return handleApi(req, url);
      }

      return serveStatic(url.pathname);
    },
    websocket: {
      open(ws) {
        wsClients.add(ws);
        ws.send(JSON.stringify({ type: "alsa_state", data: alsaPlayer.getState() }));
        ws.send(JSON.stringify({ type: "download_jobs", data: downloader.listJobs() }));
        ws.send(JSON.stringify({ type: "sessions_update", data: getActiveSessionsList() }));
      },
      close(ws) {
        wsClients.delete(ws);
        if (wsSessions.delete(ws)) {
          broadcastSessions();
        }
      },
      message(ws, raw) {
        try {
          const msg = JSON.parse(typeof raw === "string" ? raw : Buffer.from(raw).toString("utf8"));
          if (msg && msg.type === "session_state" && typeof msg.sessionId === "string" && msg.sessionId.trim()) {
            wsSessions.set(ws, {
              sessionId: msg.sessionId.trim().slice(0, 40),
              label: String(msg.label || "Browser").slice(0, 48),
              status: msg.status === "playing" || msg.status === "paused" ? msg.status : "stopped",
              trackTitle: typeof msg.trackTitle === "string" ? msg.trackTitle.slice(0, 140) : null,
              trackArtist: typeof msg.trackArtist === "string" ? msg.trackArtist.slice(0, 100) : null,
              playlistName: typeof msg.playlistName === "string" ? msg.playlistName.slice(0, 100) : null,
              updatedAt: Date.now(),
            });
            broadcastSessions();
          }
        } catch {
          // ignore malformed messages
        }
      },
    },
  });

  console.log(`\n🎵 SambaFy Music Player running at http://${server.hostname}:${server.port}`);
  console.log(`📁 Samba Music Dir : ${config.musicDir}${config.autoScanMinutes > 0 ? ` (auto-scan tiap ${config.autoScanMinutes} mnt)` : ""}`);
  console.log(`🗄️  Database        : ${db.dialect} (${db.connectionLabel})`);
  console.log(
    `🔊 ALSA Speaker    : ${
      alsaPlayer.getState().available ? `READY (mpv -> ${config.alsaDevice})` : "mpv not installed (Web streaming still works)"
    }\n`
  );

  const shutdown = async () => {
    console.log("\n[Server] Shutting down...");
    if (autoScanTimer) clearInterval(autoScanTimer);
    downloader.shutdown();
    await alsaPlayer.shutdownProcess(true);
    server.stop(true);
    process.exit(0);
  };

  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
}

main().catch((err) => {
  console.error("[Fatal]", err);
  process.exit(1);
});
