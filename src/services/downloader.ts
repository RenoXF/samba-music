import crypto from "crypto";
import fs from "fs";
import path from "path";
import { config } from "../config";
import { db } from "../db";
import type {
  DownloadFormat,
  DownloadJob,
  DownloadQuality,
  Track,
  YoutubePreviewInfo,
} from "../types";
import { autoOrganizeSingleTrack } from "./organizer";
import { scanner } from "./scanner";

type JobListener = (job: DownloadJob) => void;
type PlaylistsChangedListener = () => void;

const ALLOWED_FORMATS = new Set<DownloadFormat>(["mp3", "m4a", "opus", "flac"]);
const ALLOWED_QUALITIES = new Set<DownloadQuality>(["0", "192K", "128K"]);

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

class YoutubeDownloader {
  private jobs = new Map<string, DownloadJob>();
  private queue: string[] = [];
  private activeProc: { jobId: string; proc: ReturnType<typeof Bun.spawn> } | null = null;
  private listeners = new Set<JobListener>();
  private playlistsChangedListeners = new Set<PlaylistsChangedListener>();
  private lastEmitAt = new Map<string, number>();

  onPlaylistsChanged(cb: PlaylistsChangedListener): () => void {
    this.playlistsChangedListeners.add(cb);
    return () => this.playlistsChangedListeners.delete(cb);
  }

  private notifyPlaylistsChanged(): void {
    for (const cb of this.playlistsChangedListeners) {
      try {
        cb();
      } catch {}
    }
  }

  private getArchivePath(): string {
    const dir = path.resolve(config.coverCacheDir, "..");
    fs.mkdirSync(dir, { recursive: true });
    return path.join(dir, "yt-download-archive.txt");
  }

  private getYtdlpBin(): string | null {
    if (process.env.YTDLP_BIN && fs.existsSync(process.env.YTDLP_BIN)) {
      return process.env.YTDLP_BIN;
    }
    return Bun.which("yt-dlp");
  }

  private getFfmpegBin(): string | null {
    if (process.env.FFMPEG_BIN && fs.existsSync(process.env.FFMPEG_BIN)) {
      return process.env.FFMPEG_BIN;
    }
    return Bun.which("ffmpeg");
  }

  private getJsRuntimeArgs(): string[] {
    const args: string[] = [];
    const seen = new Set<string>();

    const add = (runtime: string, binPath: string | null | undefined) => {
      if (!binPath || !fs.existsSync(binPath)) return;
      const key = `${runtime}:${binPath}`;
      if (seen.has(key)) return;
      seen.add(key);
      args.push("--js-runtimes", key);
    };

    // Prefer deno or node first (officially supported by yt-dlp EJS), then bun as fallback
    add("deno", Bun.which("deno") || (fs.existsSync("/root/.deno/bin/deno") ? "/root/.deno/bin/deno" : null));

    let nodeBin = Bun.which("node");
    if (!nodeBin) {
      // Systemd PATH often omits nvm installations; scan common nvm locations
      const nvmDir = path.join(process.env.HOME || "/root", ".nvm", "versions", "node");
      if (fs.existsSync(nvmDir)) {
        try {
          const versions = fs.readdirSync(nvmDir).sort().reverse();
          for (const v of versions) {
            const candidate = path.join(nvmDir, v, "bin", "node");
            if (fs.existsSync(candidate)) {
              nodeBin = candidate;
              break;
            }
          }
        } catch {
          // ignore
        }
      }
    }
    add("node", nodeBin);

    const bunBin =
      (process.execPath && path.basename(process.execPath).startsWith("bun") ? process.execPath : null) ||
      Bun.which("bun") ||
      (fs.existsSync("/root/.bun/bin/bun") ? "/root/.bun/bin/bun" : null);
    add("bun", bunBin);

    return args;
  }

  getCapabilities(): {
    available: boolean;
    ytdlp: string | null;
    ffmpeg: string | null;
    missingTools: string[];
    installHint: string;
  } {
    const ytdlp = this.getYtdlpBin();
    const ffmpeg = this.getFfmpegBin();
    const missing: string[] = [];
    if (!ytdlp) missing.push("yt-dlp");
    if (!ffmpeg) missing.push("ffmpeg");
    return {
      available: Boolean(ytdlp && ffmpeg),
      ytdlp,
      ffmpeg,
      missingTools: missing,
      installHint:
        "sudo apt update && sudo apt install -y ffmpeg && sudo curl -L https://github.com/yt-dlp/yt-dlp/releases/latest/download/yt-dlp -o /usr/local/bin/yt-dlp && sudo chmod a+rx /usr/local/bin/yt-dlp",
    };
  }

  validateUrl(rawUrl: string): string {
    const trimmed = (rawUrl || "").trim();
    if (!trimmed) throw new Error("Link YouTube tidak boleh kosong");
    if (trimmed.startsWith("-")) throw new Error("Link tidak valid");
    let parsed: URL;
    try {
      parsed = new URL(trimmed);
    } catch {
      throw new Error("Format URL tidak valid. Pastikan diawali https://");
    }
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      throw new Error("URL harus menggunakan http:// atau https://");
    }
    return parsed.toString();
  }

  normalizeTarget(rawInput: string): { target: string; isSearchQuery: boolean; isPlaylistUrl: boolean; displayTitle: string } {
    const trimmed = (rawInput || "").trim();
    if (!trimmed) throw new Error("Input link atau judul lagu tidak boleh kosong");

    if (/^https?:\/\//i.test(trimmed)) {
      const url = this.validateUrl(trimmed);
      const parsed = new URL(url);
      const isPlaylistUrl =
        parsed.searchParams.has("list") ||
        parsed.pathname.includes("/playlist") ||
        parsed.pathname.includes("/album");
      return { target: url, isSearchQuery: false, isPlaylistUrl, displayTitle: url };
    }

    // Plain song title / search query line -> safe ytsearch1:<query>
    const cleanQuery = trimmed.replace(/^[-]+/, "").replace(/[\x00-\x1f]/g, " ").trim();
    if (cleanQuery.length < 2) {
      throw new Error("Judul lagu terlalu pendek");
    }
    return {
      target: `ytsearch1:${cleanQuery}`,
      isSearchQuery: true,
      isPlaylistUrl: false,
      displayTitle: cleanQuery,
    };
  }

  parseBatchText(raw: string | string[]): string[] {
    const lines = Array.isArray(raw) ? raw : String(raw || "").split(/\r?\n/);
    const seen = new Set<string>();
    const results: string[] = [];
    for (const line of lines) {
      // Strip common bullet / numbering prefixes like "1. ", "- ", "• " (only for non-URLs)
      let trimmed = String(line || "").trim();
      if (!trimmed || trimmed.startsWith("#")) continue;
      if (!/^https?:\/\//i.test(trimmed)) {
        trimmed = trimmed.replace(/^(?:\d+[.)]\s*|[-•*]\s+)/, "").trim();
      }
      if (!trimmed || trimmed.length < 2) continue;
      const key = trimmed.toLowerCase();
      if (seen.has(key)) continue;
      seen.add(key);
      results.push(trimmed);
    }
    return results;
  }

  subscribe(listener: JobListener): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  private emit(job: DownloadJob, force = true): void {
    const now = Date.now();
    const prev = this.lastEmitAt.get(job.id) || 0;
    if (!force && now - prev < 350) return;
    this.lastEmitAt.set(job.id, now);
    const snapshot: DownloadJob = { ...job, trackIds: [...job.trackIds], tracks: [...job.tracks] };
    for (const cb of this.listeners) {
      try {
        cb(snapshot);
      } catch {
        // ignore listener errors
      }
    }
  }

  listJobs(): DownloadJob[] {
    return Array.from(this.jobs.values()).sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  }

  async fetchInfo(rawUrl: string): Promise<YoutubePreviewInfo> {
    const url = this.validateUrl(rawUrl);
    const ytdlp = this.getYtdlpBin();
    if (!ytdlp) {
      throw new Error("yt-dlp belum terinstall di DietPi.");
    }

    const proc = Bun.spawn(
      [
        ytdlp,
        "--dump-single-json",
        "--no-warnings",
        "--flat-playlist",
        "--skip-download",
        ...this.getJsRuntimeArgs(),
        "--",
        url,
      ],
      { stdout: "pipe", stderr: "pipe" }
    );

    const [stdout, stderr] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
    ]);
    const code = await proc.exited;
    if (code !== 0 || !stdout.trim()) {
      const errMsg = stderr.trim().split("\n").pop() || "Gagal mengambil info video dari YouTube";
      throw new Error(errMsg);
    }

    const data = JSON.parse(stdout);
    const isPlaylist = data._type === "playlist" || Array.isArray(data.entries);
    const entries = Array.isArray(data.entries) ? data.entries : [];
    const firstThumb =
      data.thumbnail ||
      (Array.isArray(data.thumbnails) && data.thumbnails.length > 0
        ? data.thumbnails[data.thumbnails.length - 1]?.url
        : null) ||
      entries[0]?.thumbnails?.[0]?.url ||
      null;

    return {
      title: String(data.title || "Untitled YouTube Audio"),
      channel: String(data.uploader || data.channel || data.playlist_uploader || "YouTube"),
      duration: Number(data.duration || 0),
      thumbnail: firstThumb,
      isPlaylist,
      entryCount: isPlaylist ? entries.length : 1,
      webpageUrl: String(data.webpage_url || url),
    };
  }

  enqueue(input: {
    url: string;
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
  }): DownloadJob {
    const caps = this.getCapabilities();
    if (!caps.available) {
      throw new Error(`Tool belum lengkap di server (${caps.missingTools.join(", ")}). Jalankan instalasi di DietPi.`);
    }

    const normalized = this.normalizeTarget(input.url);
    const folder = sanitizeFolderPath(input.folder ?? "YouTube");
    const format: DownloadFormat = ALLOWED_FORMATS.has(input.format as DownloadFormat)
      ? (input.format as DownloadFormat)
      : "mp3";
    const quality: DownloadQuality = ALLOWED_QUALITIES.has(input.quality as DownloadQuality)
      ? (input.quality as DownloadQuality)
      : "0";
    const rawCustom = (input.customFilename || "").replace(/[/\\]+/g, " ").trim();
    const cleanedCustom = rawCustom ? sanitizeSegment(rawCustom.replace(/\.(mp3|m4a|opus|flac|wav|ogg)$/i, "")) : "";
    const customFilename = cleanedCustom && cleanedCustom !== "." && cleanedCustom !== ".." ? cleanedCustom : null;
    const allowPlaylist = normalized.isSearchQuery
      ? false
      : input.allowPlaylist !== undefined
        ? Boolean(input.allowPlaylist)
        : normalized.isPlaylistUrl;
    const targetPlaylistId =
      input.targetPlaylistId && Number.isFinite(Number(input.targetPlaylistId))
        ? Number(input.targetPlaylistId)
        : null;

    const id = crypto.randomBytes(6).toString("hex");
    const job: DownloadJob = {
      id,
      url: normalized.target,
      title: customFilename || input.title?.trim() || normalized.displayTitle,
      artist: input.artist ?? null,
      thumbnail: input.thumbnail ?? null,
      folder,
      format,
      quality,
      allowPlaylist,
      autoCategorize: input.autoCategorize !== false,
      targetPlaylistId,
      skipExisting: input.skipExisting !== false,
      isSearchQuery: normalized.isSearchQuery,
      categoryLabel: null,
      customFilename,
      status: "queued",
      progress: 0,
      speed: null,
      eta: null,
      currentItem: 1,
      totalItems: 1,
      message: normalized.isSearchQuery
        ? `Menunggu antrean pencarian "${normalized.displayTitle}"...`
        : "Menunggu giliran antrean...",
      error: null,
      trackIds: [],
      tracks: [],
      createdAt: new Date().toISOString(),
      finishedAt: null,
    };

    this.jobs.set(id, job);
    this.queue.push(id);
    this.trimHistory();
    this.emit(job, true);
    void this.processNext();
    return job;
  }

  enqueueBatch(input: {
    items: string | string[];
    folder?: string;
    format?: string;
    quality?: string;
    allowPlaylist?: boolean;
    autoCategorize?: boolean;
    targetPlaylistId?: number | null;
    skipExisting?: boolean;
  }): { jobs: DownloadJob[]; count: number; skippedLines: string[] } {
    const caps = this.getCapabilities();
    if (!caps.available) {
      throw new Error(`Tool belum lengkap di server (${caps.missingTools.join(", ")}). Jalankan instalasi di DietPi.`);
    }

    const parsed = this.parseBatchText(input.items).slice(0, 200);
    if (parsed.length === 0) {
      throw new Error("Masukkan minimal 1 link YouTube, link playlist, atau judul lagu");
    }

    const jobs: DownloadJob[] = [];
    const skippedLines: string[] = [];

    for (const entry of parsed) {
      try {
        const isUrl = /^https?:\/\//i.test(entry);
        const isPlaylistLink = isUrl && /[?&]list=|\/playlist|\/album/i.test(entry);
        const job = this.enqueue({
          url: entry,
          folder: input.folder,
          format: input.format,
          quality: input.quality,
          allowPlaylist: input.allowPlaylist !== undefined ? Boolean(input.allowPlaylist) || isPlaylistLink : isPlaylistLink,
          autoCategorize: input.autoCategorize !== false,
          targetPlaylistId: input.targetPlaylistId ?? null,
          skipExisting: input.skipExisting !== false,
        });
        jobs.push(job);
      } catch {
        skippedLines.push(entry);
      }
    }

    return { jobs, count: jobs.length, skippedLines };
  }

  clearFinishedJobs(): number {
    let removed = 0;
    for (const [id, job] of this.jobs.entries()) {
      if (["completed", "failed", "cancelled"].includes(job.status)) {
        this.jobs.delete(id);
        this.lastEmitAt.delete(id);
        removed++;
      }
    }
    return removed;
  }

  cancelAllJobs(): number {
    let cancelled = 0;
    for (const job of this.jobs.values()) {
      if (["queued", "downloading", "converting", "indexing"].includes(job.status)) {
        this.cancelJob(job.id);
        cancelled++;
      }
    }
    return cancelled;
  }

  cancelJob(jobId: string): DownloadJob | null {
    const job = this.jobs.get(jobId);
    if (!job) return null;

    if (job.status === "queued") {
      this.queue = this.queue.filter((id) => id !== jobId);
      job.status = "cancelled";
      job.message = "Dibatalkan";
      job.finishedAt = new Date().toISOString();
      this.emit(job, true);
      return job;
    }

    if (this.activeProc && this.activeProc.jobId === jobId) {
      job.status = "cancelled";
      job.message = "Membatalkan proses...";
      try {
        this.activeProc.proc.kill();
      } catch {
        // ignore
      }
      this.emit(job, true);
    }
    return job;
  }

  removeJob(jobId: string): boolean {
    const job = this.jobs.get(jobId);
    if (!job) return false;
    if (this.activeProc?.jobId === jobId) {
      this.cancelJob(jobId);
    }
    this.queue = this.queue.filter((id) => id !== jobId);
    this.jobs.delete(jobId);
    this.lastEmitAt.delete(jobId);
    return true;
  }

  private trimHistory(): void {
    const all = this.listJobs();
    if (all.length <= 150) return;
    for (const old of all.slice(150)) {
      if (["completed", "failed", "cancelled"].includes(old.status)) {
        this.jobs.delete(old.id);
        this.lastEmitAt.delete(old.id);
      }
    }
  }

  private async processNext(): Promise<void> {
    if (this.activeProc || this.queue.length === 0) return;
    const nextId = this.queue.shift()!;
    const job = this.jobs.get(nextId);
    if (!job || job.status === "cancelled") {
      void this.processNext();
      return;
    }

    try {
      await this.runJob(job);
    } catch (err) {
      if (job.status !== "cancelled") {
        job.status = "failed";
        job.error = err instanceof Error ? err.message : String(err);
        job.message = "Download gagal";
        job.finishedAt = new Date().toISOString();
        this.emit(job, true);
      }
    } finally {
      this.activeProc = null;
      void this.processNext();
    }
  }

  private async runJob(job: DownloadJob): Promise<void> {
    const ytdlp = this.getYtdlpBin();
    const ffmpeg = this.getFfmpegBin();
    if (!ytdlp || !ffmpeg) {
      throw new Error("yt-dlp atau ffmpeg tidak tersedia di server");
    }

    const targetDir = scanner.resolveSafePath(job.folder);
    fs.mkdirSync(targetDir, { recursive: true });

    job.status = "downloading";
    job.message = "Menghubungi YouTube...";
    this.emit(job, true);

    const outputTemplate =
      job.customFilename && !job.allowPlaylist
        ? path.join(targetDir, `${job.customFilename.replace(/%/g, "%%")}.%(ext)s`)
        : path.join(targetDir, "%(title).180B.%(ext)s");
    const args: string[] = [
      ytdlp,
      "--newline",
      "--progress",
      "--no-warnings",
      "--ignore-errors",
      ...this.getJsRuntimeArgs(),
      "--ffmpeg-location",
      path.dirname(ffmpeg),
      "-f",
      "bestaudio/best",
      "--extract-audio",
      "--audio-format",
      job.format,
      "--audio-quality",
      job.quality,
      "--add-metadata",
      "--embed-thumbnail",
      "--convert-thumbnails",
      "jpg",
      "--output",
      outputTemplate,
      "--print",
      "before_dl:__META__%(title)s|||%(uploader)s",
      "--print",
      "after_move:__FILE__%(filepath)s",
      job.allowPlaylist ? "--yes-playlist" : "--no-playlist",
    ];
    if (job.skipExisting) {
      args.push("--download-archive", this.getArchivePath());
    }
    args.push("--", job.url);

    const proc = Bun.spawn(args, { stdout: "pipe", stderr: "pipe" });
    this.activeProc = { jobId: job.id, proc };

    const producedFiles: string[] = [];
    const stderrLines: string[] = [];

    const readStream = async (
      stream: ReadableStream<Uint8Array> | null,
      isStderr: boolean
    ) => {
      if (!stream) return;
      const reader = stream.getReader();
      const decoder = new TextDecoder();
      let buf = "";

      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        buf += decoder.decode(value, { stream: true });
        const lines = buf.split(/\r?\n/);
        buf = lines.pop() || "";
        for (const rawLine of lines) {
          const line = rawLine.trim();
          if (!line) continue;
          if (isStderr) {
            stderrLines.push(line);
          }
          this.parseOutputLine(job, line, producedFiles);
        }
      }
      if (buf.trim()) {
        if (isStderr) stderrLines.push(buf.trim());
        this.parseOutputLine(job, buf.trim(), producedFiles);
      }
    };

    await Promise.all([readStream(proc.stdout, false), readStream(proc.stderr, true)]);
    const exitCode = await proc.exited;

    if (job.status === "cancelled") {
      job.finishedAt = new Date().toISOString();
      this.emit(job, true);
      return;
    }

    // Index & optionally auto-categorize downloaded files immediately
    const indexedTracks: Track[] = [];
    const categoriesHit = new Set<string>();
    let playlistTouched = false;
    if (producedFiles.length > 0) {
      job.status = "indexing";
      job.progress = 98;
      job.message = job.autoCategorize
        ? `Mengindeks & merapikan kategori ${producedFiles.length} lagu...`
        : `Mengindeks ${producedFiles.length} lagu ke library Samba...`;
      this.emit(job, true);

      for (const filePath of producedFiles) {
        try {
          if (fs.existsSync(filePath)) {
            let track = await scanner.indexSingleFile(filePath);
            if (track && job.customFilename && producedFiles.length === 1) {
              const dashIdx = job.customFilename.indexOf(" - ");
              const customArtist = dashIdx > 0 ? job.customFilename.slice(0, dashIdx).trim() : track.artist;
              const customTitle = dashIdx > 0 ? job.customFilename.slice(dashIdx + 3).trim() : job.customFilename;
              const updated = await db.updateTrackMeta(track.id, {
                title: customTitle || track.title,
                artist: customArtist || track.artist,
                album: track.album,
                filename: track.filename,
                file_path: track.file_path,
                mtime_ms: track.mtime_ms,
              });
              if (updated) track = updated;
            }
            if (track && job.autoCategorize) {
              const organized = await autoOrganizeSingleTrack(track, {
                moveToCategoryFolder: true,
                addToCategoryPlaylist: true,
                targetPlaylistId: job.targetPlaylistId,
              });
              track = organized.track;
              categoriesHit.add(organized.category);
              if (organized.playlistName) playlistTouched = true;
            } else if (track && job.targetPlaylistId) {
              await db.addTrackToPlaylist(job.targetPlaylistId, track.id);
              playlistTouched = true;
            }
            if (track) indexedTracks.push(track);
          }
        } catch (err) {
          console.warn("[Downloader] Failed indexing file:", filePath, err);
        }
      }
    }

    if (exitCode !== 0 && indexedTracks.length === 0) {
      const lastErr =
        stderrLines.reverse().find((l) => l.toLowerCase().includes("error")) ||
        stderrLines[0] ||
        `yt-dlp keluar dengan kode ${exitCode}`;
      throw new Error(lastErr);
    }

    // Fallback scan if yt-dlp succeeded without printing filepath
    if (indexedTracks.length === 0) {
      await scanner.scanAll(false);
    } else {
      scanner.notifyLibraryChanged();
    }
    if (playlistTouched) {
      this.notifyPlaylistsChanged();
    }

    job.tracks = indexedTracks;
    job.trackIds = indexedTracks.map((t) => t.id);
    if (categoriesHit.size > 0) {
      job.categoryLabel = Array.from(categoriesHit).slice(0, 3).join(", ");
    }
    if (indexedTracks.length === 1 && indexedTracks[0]) {
      job.title = indexedTracks[0].title;
      job.artist = indexedTracks[0].artist;
      job.folder = indexedTracks[0].folder;
    }
    job.status = "completed";
    job.progress = 100;
    job.speed = null;
    job.eta = null;
    if (indexedTracks.length === 0 && job.skipExisting) {
      job.message = "Sudah pernah diunduh sebelumnya (dilewati otomatis)";
    } else if (indexedTracks.length > 1) {
      job.message = `Selesai! ${indexedTracks.length} lagu tersimpan${job.categoryLabel ? ` (${job.categoryLabel})` : ` ke ${job.folder || "music/"}`}`;
    } else {
      job.message = `Selesai tersimpan${job.categoryLabel ? ` ke ${job.categoryLabel}` : ` ke ${job.folder || "music/"}`}`;
    }
    job.finishedAt = new Date().toISOString();
    this.emit(job, true);
  }

  private parseOutputLine(job: DownloadJob, line: string, producedFiles: string[]): void {
    if (job.status === "cancelled") return;

    if (line.startsWith("__META__")) {
      const parts = line.slice("__META__".length).split("|||");
      const title = parts[0]?.trim();
      const artist = parts[1]?.trim();
      if (title && title !== "NA") job.title = title;
      if (artist && artist !== "NA") job.artist = artist;
      this.emit(job, true);
      return;
    }

    if (line.startsWith("__FILE__")) {
      const fp = line.slice("__FILE__".length).trim();
      if (fp && !producedFiles.includes(fp)) {
        producedFiles.push(fp);
      }
      return;
    }

    // Playlist item counter: "[download] Downloading item 2 of 15"
    const itemMatch = /Downloading item (\d+) of (\d+)/i.exec(line);
    if (itemMatch) {
      job.currentItem = parseInt(itemMatch[1]!, 10);
      job.totalItems = parseInt(itemMatch[2]!, 10);
      job.message = `Mengunduh item ${job.currentItem} dari ${job.totalItems}...`;
      this.emit(job, true);
      return;
    }

    // Progress line: "[download]  45.2% of ~  5.20MiB at  1.50MiB/s ETA 00:02"
    const progMatch = /\[download\]\s+(\d+(?:\.\d+)?)%(?:.*?at\s+(\S+))?(?:.*?ETA\s+(\S+))?/i.exec(line);
    if (progMatch) {
      const pct = Math.min(99, Math.max(0, parseFloat(progMatch[1]!)));
      job.status = "downloading";
      job.progress = Math.round(pct * 10) / 10;
      job.speed = progMatch[2] && progMatch[2] !== "Unknown" ? progMatch[2] : job.speed;
      job.eta = progMatch[3] && progMatch[3] !== "Unknown" ? progMatch[3] : job.eta;
      const itemPrefix = job.totalItems > 1 ? `(${job.currentItem}/${job.totalItems}) ` : "";
      job.message = `${itemPrefix}Mengunduh ${Math.round(pct)}%${job.speed ? ` • ${job.speed}` : ""}${job.eta ? ` • ETA ${job.eta}` : ""}`;
      this.emit(job, false);
      return;
    }

    if (line.startsWith("[ExtractAudio]") || line.startsWith("[ffmpeg]")) {
      job.status = "converting";
      job.progress = Math.max(job.progress, 92);
      job.message = `Konversi audio ke ${job.format.toUpperCase()} via ffmpeg...`;
      this.emit(job, true);
      return;
    }

    if (line.startsWith("[EmbedThumbnail]") || line.startsWith("[Metadata]")) {
      job.status = "converting";
      job.progress = Math.max(job.progress, 96);
      job.message = "Menyematkan metadata & cover art...";
      this.emit(job, true);
    }
  }

  shutdown(): void {
    if (this.activeProc) {
      try {
        this.activeProc.proc.kill();
      } catch {
        // ignore
      }
      this.activeProc = null;
    }
  }
}

export const downloader = new YoutubeDownloader();
