import fs from "fs";
import path from "path";
import { COVER_FILENAMES, SUPPORTED_AUDIO_EXTENSIONS, config } from "../config";
import { db } from "../db";
import type { Track } from "../types";
import { extractMetadata, saveFolderCoverFile } from "./metadata";

export interface ScanResult {
  scanned: number;
  addedOrUpdated: number;
  removed: number;
  skipped: number;
  durationMs: number;
  musicDirExists: boolean;
}

class MusicScanner {
  public scanning = false;
  public lastScan: ScanResult | null = null;
  private onLibraryChangedCallbacks = new Set<() => void>();

  onLibraryChanged(cb: () => void): () => void {
    this.onLibraryChangedCallbacks.add(cb);
    return () => this.onLibraryChangedCallbacks.delete(cb);
  }

  notifyLibraryChanged(): void {
    for (const cb of this.onLibraryChangedCallbacks) {
      try {
        cb();
      } catch {
        // ignore listener errors
      }
    }
  }

  resolveSafePath(relativePath: string): string {
    const normalized = relativePath.replace(/\\/g, "/").replace(/^\/+/, "");
    const resolved = path.resolve(config.musicDir, normalized);
    const rootWithSep = config.musicDir.endsWith(path.sep) ? config.musicDir : config.musicDir + path.sep;
    if (resolved !== config.musicDir && !resolved.startsWith(rootWithSep)) {
      throw new Error("Invalid path: outside MUSIC_DIR");
    }
    return resolved;
  }

  toRelativePath(fullPath: string): string {
    return path.relative(config.musicDir, fullPath).split(path.sep).join("/");
  }

  listSubdirectories(relativeFolder = ""): Array<{ name: string; path: string }> {
    if (!fs.existsSync(config.musicDir)) return [];
    const targetDir = this.resolveSafePath(relativeFolder);
    if (!fs.existsSync(targetDir)) return [];

    const dirs: Array<{ name: string; path: string }> = [];
    try {
      const entries = fs.readdirSync(targetDir, { withFileTypes: true });
      for (const entry of entries) {
        if (entry.name.startsWith(".")) continue;
        if (entry.isDirectory()) {
          const full = path.join(targetDir, entry.name);
          dirs.push({
            name: entry.name,
            path: this.toRelativePath(full),
          });
        }
      }
    } catch {
      // ignore permission errors on individual folders
    }
    return dirs.sort((a, b) => a.name.localeCompare(b.name));
  }

  async indexSingleFile(fullPath: string): Promise<Track | null> {
    const ext = path.extname(fullPath).toLowerCase();
    const mimeType = SUPPORTED_AUDIO_EXTENSIONS[ext];
    if (!mimeType) return null;

    const stat = fs.statSync(fullPath);
    const relPath = this.toRelativePath(fullPath);
    const dirName = path.dirname(relPath);
    const folder = dirName === "." ? "" : dirName;
    const filename = path.basename(fullPath);
    const folderCoverKey = this.findFolderCover(path.dirname(fullPath));

    const meta = await extractMetadata(fullPath, folder, filename, stat.size, folderCoverKey);
    const track = await db.upsertTrack({
      file_path: relPath,
      folder,
      filename,
      title: meta.title,
      artist: meta.artist,
      album: meta.album,
      track_number: meta.track_number,
      year: meta.year,
      genre: meta.genre,
      duration: meta.duration,
      file_size: stat.size,
      mime_type: mimeType,
      cover_key: meta.cover_key,
      mtime_ms: Math.floor(stat.mtimeMs),
    });
    return track;
  }

  private findFolderCover(dirPath: string): string | null {
    try {
      const entries = fs.readdirSync(dirPath);
      for (const name of entries) {
        if (COVER_FILENAMES.has(name.toLowerCase())) {
          return saveFolderCoverFile(path.join(dirPath, name));
        }
      }
    } catch {
      // ignore
    }
    return null;
  }

  async scanAll(force = false): Promise<ScanResult> {
    if (this.scanning) {
      return (
        this.lastScan || {
          scanned: 0,
          addedOrUpdated: 0,
          removed: 0,
          skipped: 0,
          durationMs: 0,
          musicDirExists: fs.existsSync(config.musicDir),
        }
      );
    }

    this.scanning = true;
    const started = Date.now();
    let scanned = 0;
    let addedOrUpdated = 0;
    let skipped = 0;
    let removed = 0;

    try {
      if (!fs.existsSync(config.musicDir)) {
        console.warn(`[Scanner] MUSIC_DIR does not exist yet: ${config.musicDir}`);
        this.lastScan = {
          scanned: 0,
          addedOrUpdated: 0,
          removed: 0,
          skipped: 0,
          durationMs: Date.now() - started,
          musicDirExists: false,
        };
        return this.lastScan;
      }

      const existingMap = await db.getTrackMapByPath();
      const seenPaths = new Set<string>();
      const folderCoverCache = new Map<string, string | null>();

      const walk = async (dirPath: string) => {
        let entries: fs.Dirent[];
        try {
          entries = fs.readdirSync(dirPath, { withFileTypes: true });
        } catch (err) {
          console.warn(`[Scanner] Cannot read directory ${dirPath}:`, err instanceof Error ? err.message : err);
          return;
        }

        // First look for folder cover in this directory
        let folderCover: string | null = null;
        if (folderCoverCache.has(dirPath)) {
          folderCover = folderCoverCache.get(dirPath)!;
        } else {
          for (const entry of entries) {
            if (entry.isFile() && COVER_FILENAMES.has(entry.name.toLowerCase())) {
              folderCover = saveFolderCoverFile(path.join(dirPath, entry.name));
              break;
            }
          }
          folderCoverCache.set(dirPath, folderCover);
        }

        for (const entry of entries) {
          if (entry.name.startsWith(".")) continue;
          const fullPath = path.join(dirPath, entry.name);

          if (entry.isDirectory()) {
            await walk(fullPath);
            continue;
          }
          if (!entry.isFile()) continue;

          const ext = path.extname(entry.name).toLowerCase();
          const mimeType = SUPPORTED_AUDIO_EXTENSIONS[ext];
          if (!mimeType) continue;

          scanned++;
          const relPath = this.toRelativePath(fullPath);
          seenPaths.add(relPath);

          let stat: fs.Stats;
          try {
            stat = fs.statSync(fullPath);
          } catch {
            continue;
          }

          const mtimeMs = Math.floor(stat.mtimeMs);
          const prev = existingMap.get(relPath);
          if (!force && prev && prev.mtime_ms === mtimeMs && prev.file_size === stat.size) {
            skipped++;
            continue;
          }

          const dirName = path.dirname(relPath);
          const folder = dirName === "." ? "" : dirName;
          const meta = await extractMetadata(fullPath, folder, entry.name, stat.size, folderCover);

          await db.upsertTrack({
            file_path: relPath,
            folder,
            filename: entry.name,
            title: meta.title,
            artist: meta.artist,
            album: meta.album,
            track_number: meta.track_number,
            year: meta.year,
            genre: meta.genre,
            duration: meta.duration,
            file_size: stat.size,
            mime_type: mimeType,
            cover_key: meta.cover_key,
            mtime_ms: mtimeMs,
          });
          addedOrUpdated++;
        }
      };

      await walk(config.musicDir);

      // Remove tracks whose files no longer exist in Samba folder
      const missingIds: number[] = [];
      for (const [relPath, info] of existingMap.entries()) {
        if (!seenPaths.has(relPath)) {
          missingIds.push(info.id);
        }
      }
      if (missingIds.length > 0) {
        await db.deleteTracksByIds(missingIds);
        removed = missingIds.length;
      }

      const result: ScanResult = {
        scanned,
        addedOrUpdated,
        removed,
        skipped,
        durationMs: Date.now() - started,
        musicDirExists: true,
      };
      this.lastScan = result;

      console.log(
        `[Scanner] Done in ${result.durationMs}ms: ${scanned} files (${addedOrUpdated} updated, ${skipped} unchanged, ${removed} removed)`
      );
      if (addedOrUpdated > 0 || removed > 0) {
        this.notifyLibraryChanged();
      }
      return result;
    } finally {
      this.scanning = false;
    }
  }
}

export const scanner = new MusicScanner();
