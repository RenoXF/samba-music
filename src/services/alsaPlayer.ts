import fs from "fs";
import { config } from "../config";
import { db } from "../db";
import type { AlsaDeviceInfo, AlsaPlayerState, NonstopSource, RepeatMode, Track } from "../types";
import { scanner } from "./scanner";

type StateListener = (state: AlsaPlayerState) => void;

interface PersistedAlsaState {
  autoNonstop: boolean;
  nonstopSource: NonstopSource;
  normalize: boolean;
  shouldKeepPlaying: boolean;
  device: string;
  volume: number;
  muted: boolean;
  shuffle: boolean;
  repeat: RepeatMode;
  recentSourceKeys: string[];
}

const SETTINGS_KEY = "alsa_player_state";
const NORMALIZE_AF = "lavfi=[dynaudnorm=f=150:g=15:p=0.92]";

function shuffleArray<T>(items: T[]): T[] {
  const arr = items.slice();
  for (let i = arr.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    const tmp = arr[i]!;
    arr[i] = arr[j]!;
    arr[j] = tmp;
  }
  return arr;
}

class AlsaPlayer {
  private proc: ReturnType<typeof Bun.spawn> | null = null;
  private socket: any = null;
  private socketBuffer = "";
  private connecting = false;
  private listeners = new Set<StateListener>();
  private lastPositionBroadcast = 0;
  private pendingStartSeek: number | null = null;
  private ignoreNextEof = false;

  private playerBinary: string | null = null;
  private device: string = config.alsaDevice;
  private error: string | null = null;
  private status: "stopped" | "playing" | "paused" = "stopped";
  private queue: Track[] = [];
  private currentIndex = -1;
  private position = 0;
  private duration = 0;
  private volume = 80;
  private muted = false;
  private shuffle = false;
  private repeat: RepeatMode = "off";
  private autoNonstop = true;
  private nonstopSource: NonstopSource = "playlists";
  private normalize = true;
  private currentPlaylistId: number | null = null;
  private currentPlaylistName: string | null = null;
  private currentSourceKey: string | null = null;
  private playedIndicesInQueue = new Set<number>();
  private recentSourceKeys: string[] = [];
  private consecutiveErrors = 0;

  // 24/7 nonstop resilience state
  private userStopped = true;
  private advancing = false;
  private shuttingDown = false;
  private recovering = false;
  private retryAttempt = 0;
  private retryTimer: ReturnType<typeof setTimeout> | null = null;
  private watchdogTimer: ReturnType<typeof setInterval> | null = null;
  private lastProgressAt = 0;
  private lastObservedPosition = -1;
  private initialized = false;

  constructor() {
    this.detectPlayer();
  }

  async init(): Promise<void> {
    if (this.initialized) return;
    this.initialized = true;

    const saved = await db.getSetting<Partial<PersistedAlsaState> & { recentPlaylistIds?: number[] }>(SETTINGS_KEY);
    if (saved) {
      if (typeof saved.autoNonstop === "boolean") this.autoNonstop = saved.autoNonstop;
      if (
        saved.nonstopSource === "playlists" ||
        saved.nonstopSource === "folders" ||
        saved.nonstopSource === "liked" ||
        saved.nonstopSource === "all"
      ) {
        this.nonstopSource = saved.nonstopSource;
      }
      if (typeof saved.normalize === "boolean") this.normalize = saved.normalize;
      if (typeof saved.device === "string" && saved.device.trim()) this.device = saved.device.trim();
      if (typeof saved.volume === "number" && Number.isFinite(saved.volume)) {
        this.volume = Math.max(0, Math.min(100, Math.round(saved.volume)));
      }
      if (typeof saved.muted === "boolean") this.muted = saved.muted;
      if (typeof saved.shuffle === "boolean") this.shuffle = saved.shuffle;
      if (saved.repeat === "off" || saved.repeat === "all" || saved.repeat === "one") {
        this.repeat = saved.repeat;
      }
      if (Array.isArray(saved.recentSourceKeys)) {
        this.recentSourceKeys = saved.recentSourceKeys.filter((k) => typeof k === "string" && k.length > 0).slice(-60);
      } else if (Array.isArray(saved.recentPlaylistIds)) {
        this.recentSourceKeys = saved.recentPlaylistIds
          .map(Number)
          .filter((id) => Number.isFinite(id))
          .map((id) => `pl:${id}`)
          .slice(-60);
      }
      this.userStopped = !saved.shouldKeepPlaying;
    }

    this.startWatchdog();
    this.emit(true);

    // If ALSA was playing 24/7 nonstop before server reboot/restart, auto-resume!
    if (this.autoNonstop && !this.userStopped && this.playerBinary) {
      console.log("[ALSA 24/7] Auto-resuming nonstop playback after server startup...");
      void this.playRandomPlaylist().catch((err) => {
        console.warn("[ALSA 24/7] Startup resume failed, scheduling retry:", err instanceof Error ? err.message : err);
        this.scheduleRecovery("Startup resume failed");
      });
    }
  }

  private persistState(): void {
    const payload: PersistedAlsaState = {
      autoNonstop: this.autoNonstop,
      nonstopSource: this.nonstopSource,
      normalize: this.normalize,
      shouldKeepPlaying: !this.userStopped && this.status === "playing",
      device: this.device,
      volume: Math.round(this.volume),
      muted: this.muted,
      shuffle: this.shuffle,
      repeat: this.repeat,
      recentSourceKeys: this.recentSourceKeys.slice(-60),
    };
    void db.setSetting(SETTINGS_KEY, payload).catch(() => {});
  }

  private detectPlayer(): void {
    const mpv = Bun.which("mpv");
    if (mpv) {
      this.playerBinary = mpv;
      this.error = null;
    } else {
      this.playerBinary = null;
      this.error = "mpv tidak ditemukan. Install di DietPi: sudo apt update && sudo apt install -y mpv alsa-utils";
    }
  }

  getState(): AlsaPlayerState {
    return {
      available: Boolean(this.playerBinary),
      playerBinary: this.playerBinary,
      error: this.error,
      device: this.device,
      status: this.status,
      currentTrack: this.currentIndex >= 0 && this.currentIndex < this.queue.length ? this.queue[this.currentIndex]! : null,
      queue: this.queue,
      currentIndex: this.currentIndex,
      position: Math.round(this.position * 10) / 10,
      duration: Math.round(this.duration * 10) / 10,
      volume: Math.round(this.volume),
      muted: this.muted,
      shuffle: this.shuffle,
      repeat: this.repeat,
      autoNonstop: this.autoNonstop,
      nonstopSource: this.nonstopSource,
      normalize: this.normalize,
      currentPlaylistId: this.currentPlaylistId,
      currentPlaylistName: this.currentPlaylistName,
      recovering: this.recovering,
    };
  }

  subscribe(listener: StateListener): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  private emit(force = true): void {
    const now = Date.now();
    if (!force && now - this.lastPositionBroadcast < 500) return;
    this.lastPositionBroadcast = now;
    const state = this.getState();
    for (const listener of this.listeners) {
      try {
        listener(state);
      } catch {
        // ignore listener errors
      }
    }
  }

  private clearRetryTimer(): void {
    if (this.retryTimer) {
      clearTimeout(this.retryTimer);
      this.retryTimer = null;
    }
    this.recovering = false;
  }

  private startWatchdog(): void {
    if (this.watchdogTimer) clearInterval(this.watchdogTimer);
    this.watchdogTimer = setInterval(() => {
      if (this.shuttingDown || !this.autoNonstop || this.userStopped) return;
      if (this.status !== "playing" || this.advancing || this.connecting || this.retryTimer) return;

      // Case 1: mpv or IPC socket died silently while status is playing
      if (!this.proc || !this.socket) {
        console.warn("[ALSA 24/7 Watchdog] mpv/socket hilang saat status playing, memulihkan...");
        this.scheduleRecovery("mpv/socket disconnected");
        return;
      }

      // Case 2: playback stuck on same timestamp for > 60s
      if (this.lastProgressAt > 0 && Date.now() - this.lastProgressAt > 60_000) {
        console.warn("[ALSA 24/7 Watchdog] Playback macet >60 detik, melompat ke lagu berikutnya...");
        this.lastProgressAt = Date.now();
        void this.handleTrackEnded();
      }
    }, 25_000);
  }

  private scheduleRecovery(reason: string): void {
    if (this.shuttingDown || !this.autoNonstop || this.userStopped) return;
    if (this.retryTimer) return;

    this.recovering = true;
    const delayMs = Math.min(30_000, 2000 * Math.pow(2, Math.min(this.retryAttempt, 4)));
    this.retryAttempt++;
    console.warn(`[ALSA 24/7] ${reason} — mencoba pemulihan otomatis dalam ${Math.round(delayMs / 1000)}s (percobaan #${this.retryAttempt})`);
    this.emit(true);

    this.retryTimer = setTimeout(() => {
      this.retryTimer = null;
      if (this.shuttingDown || !this.autoNonstop || this.userStopped) {
        this.recovering = false;
        this.emit(true);
        return;
      }
      void (async () => {
        try {
          if (this.queue.length > 0 && this.consecutiveErrors < 3) {
            await this.handleTrackEnded();
          } else {
            this.consecutiveErrors = 0;
            if (!this.advancing) {
              this.advancing = true;
              try {
                await this.playRandomPlaylistInternal();
              } finally {
                this.advancing = false;
              }
            }
          }
        } catch (err) {
          this.error = err instanceof Error ? err.message : String(err);
          this.scheduleRecovery("Recovery retry failed");
        }
      })();
    }, delayMs);
  }

  private rememberSourceKey(key: string | null): void {
    if (!key) return;
    this.recentSourceKeys = this.recentSourceKeys.filter((k) => k !== key);
    this.recentSourceKeys.push(key);
    if (this.recentSourceKeys.length > 60) {
      this.recentSourceKeys = this.recentSourceKeys.slice(-60);
    }
  }

  private applyAudioFilters(): void {
    if (!this.socket) return;
    this.sendCommand(["set_property", "replaygain", this.normalize ? "track" : "no"]);
    this.sendCommand(["set_property", "af", this.normalize ? NORMALIZE_AF : ""]);
  }

  async listDevices(): Promise<AlsaDeviceInfo[]> {
    const devices: AlsaDeviceInfo[] = [
      { id: "default", label: "ALSA Default Output (default)", card: -1, device: -1 },
    ];

    const aplay = Bun.which("aplay");
    if (!aplay) return devices;

    try {
      const proc = Bun.spawn([aplay, "-l"], { stdout: "pipe", stderr: "ignore" });
      const text = await new Response(proc.stdout).text();
      await proc.exited;

      // Example line: "card 0: PCH [HDA Intel PCH], device 0: ALC269VC Analog [ALC269VC Analog]"
      const regex = /^card\s+(\d+):\s+([^\[]+)\[([^\]]+)\],\s+device\s+(\d+):\s+([^\[]+)\[([^\]]+)\]/gm;
      let match: RegExpExecArray | null;
      while ((match = regex.exec(text)) !== null) {
        const card = parseInt(match[1]!, 10);
        const cardName = match[3]!.trim();
        const dev = parseInt(match[4]!, 10);
        const devName = match[6]!.trim();
        devices.push({
          id: `plughw:${card},${dev}`,
          label: `Card ${card}: ${cardName} — ${devName} (plughw:${card},${dev})`,
          card,
          device: dev,
        });
      }
    } catch {
      // ignore if aplay fails
    }

    return devices;
  }

  async setDevice(newDevice: string): Promise<AlsaPlayerState> {
    const cleaned = (newDevice || "default").trim();
    if (cleaned === this.device) return this.getState();

    const wasPlaying = this.status === "playing";
    const wasPaused = this.status === "paused";
    const resumeTrack = this.getState().currentTrack;
    const resumePos = this.position;

    this.device = cleaned;
    this.persistState();
    await this.shutdownProcess(false);

    if (resumeTrack && (wasPlaying || wasPaused)) {
      await this.loadCurrentTrack(resumePos, wasPaused);
    } else {
      this.emit(true);
    }
    return this.getState();
  }

  private async ensureMpvRunning(): Promise<void> {
    this.detectPlayer();
    if (!this.playerBinary) {
      throw new Error(this.error || "mpv is not installed");
    }

    if (this.proc && this.socket) return;
    if (this.connecting) {
      for (let i = 0; i < 40 && this.connecting; i++) {
        await Bun.sleep(50);
      }
      if (this.socket) return;
    }

    this.connecting = true;
    try {
      await this.shutdownProcess(false);

      try {
        if (fs.existsSync(config.mpvSocketPath)) {
          fs.unlinkSync(config.mpvSocketPath);
        }
      } catch {
        // ignore
      }

      const args = [
        this.playerBinary,
        "--no-video",
        "--idle=yes",
        "--really-quiet",
        "--audio-display=no",
        "--ao=alsa",
        `--volume=${Math.round(this.volume)}`,
        `--mute=${this.muted ? "yes" : "no"}`,
        `--input-ipc-server=${config.mpvSocketPath}`,
      ];

      if (this.device && this.device !== "default") {
        args.push(`--audio-device=alsa/${this.device}`);
      }

      this.proc = Bun.spawn(args, {
        stdout: "ignore",
        stderr: "pipe",
        onExit: (_proc, exitCode) => {
          this.proc = null;
          this.socket = null;
          if (this.shuttingDown) return;
          if (exitCode !== 0 && this.status === "playing") {
            this.error = `mpv keluar dengan kode ${exitCode}. Cek konfigurasi ALSA device (${this.device}).`;
            if (this.autoNonstop && !this.userStopped) {
              this.scheduleRecovery(`mpv exited (${exitCode})`);
            } else {
              this.status = "stopped";
              this.emit(true);
            }
          }
        },
      });

      // Wait for UNIX socket file to appear
      let ready = false;
      for (let i = 0; i < 50; i++) {
        if (fs.existsSync(config.mpvSocketPath)) {
          ready = true;
          break;
        }
        await Bun.sleep(50);
      }

      if (!ready) {
        throw new Error("Gagal memulai mpv IPC socket. Pastikan ALSA & mpv berjalan normal.");
      }

      await this.connectSocket();
      this.error = null;
    } finally {
      this.connecting = false;
    }
  }

  private async connectSocket(): Promise<void> {
    this.socketBuffer = "";
    const self = this;
    this.socket = await Bun.connect({
      unix: config.mpvSocketPath,
      socket: {
        data(_sock, chunk) {
          self.socketBuffer += Buffer.from(chunk).toString("utf8");
          let nlIdx: number;
          while ((nlIdx = self.socketBuffer.indexOf("\n")) !== -1) {
            const line = self.socketBuffer.slice(0, nlIdx).trim();
            self.socketBuffer = self.socketBuffer.slice(nlIdx + 1);
            if (line) self.handleMpvMessage(line);
          }
        },
        close() {
          self.socket = null;
        },
        error(_sock, err) {
          console.warn("[ALSA/mpv] socket error:", err.message);
        },
      },
    });

    this.sendCommand(["observe_property", 1, "time-pos"]);
    this.sendCommand(["observe_property", 2, "duration"]);
    this.sendCommand(["observe_property", 3, "pause"]);
    this.sendCommand(["observe_property", 4, "volume"]);
    this.sendCommand(["observe_property", 5, "mute"]);
    this.applyAudioFilters();
  }

  private sendCommand(command: any[]): void {
    if (!this.socket) return;
    try {
      this.socket.write(JSON.stringify({ command }) + "\n");
    } catch (err) {
      console.warn("[ALSA/mpv] failed sending IPC command:", err);
    }
  }

  private handleMpvMessage(line: string): void {
    let msg: any;
    try {
      msg = JSON.parse(line);
    } catch {
      return;
    }

    if (msg.event === "property-change") {
      if (msg.name === "time-pos" && typeof msg.data === "number") {
        this.position = msg.data;
        if (Math.abs(msg.data - this.lastObservedPosition) >= 0.25) {
          this.lastObservedPosition = msg.data;
          this.lastProgressAt = Date.now();
        }
        this.emit(false);
      } else if (msg.name === "duration" && typeof msg.data === "number") {
        this.duration = msg.data;
        this.emit(true);
      } else if (msg.name === "pause" && typeof msg.data === "boolean") {
        if (this.status !== "stopped") {
          this.status = msg.data ? "paused" : "playing";
          if (!msg.data) this.lastProgressAt = Date.now();
          this.emit(true);
        }
      } else if (msg.name === "volume" && typeof msg.data === "number") {
        this.volume = Math.max(0, Math.min(100, msg.data));
        this.emit(true);
      } else if (msg.name === "mute" && typeof msg.data === "boolean") {
        this.muted = msg.data;
        this.emit(true);
      }
    } else if (msg.event === "file-loaded") {
      this.consecutiveErrors = 0;
      this.retryAttempt = 0;
      this.recovering = false;
      this.lastProgressAt = Date.now();
      this.lastObservedPosition = -1;
      if (this.pendingStartSeek !== null && this.pendingStartSeek > 0) {
        this.sendCommand(["seek", this.pendingStartSeek, "absolute"]);
        this.pendingStartSeek = null;
      }
      this.emit(true);
    } else if (msg.event === "end-file") {
      if (this.ignoreNextEof) {
        this.ignoreNextEof = false;
        return;
      }
      if (msg.reason === "eof") {
        void this.handleTrackEnded();
      } else if (msg.reason === "error") {
        this.consecutiveErrors++;
        if (this.autoNonstop && !this.userStopped) {
          if (this.consecutiveErrors <= 3) {
            console.warn(`[ALSA 24/7] Melewati lagu error (${this.consecutiveErrors}/3)`);
            void this.handleTrackEnded();
          } else {
            console.warn(`[ALSA 24/7] Beberapa lagu gagal diputar (${this.consecutiveErrors}), ganti playlist dengan jeda...`);
            this.scheduleRecovery("Multiple unreadable tracks");
          }
        } else {
          this.error = "Gagal memutar file di ALSA speaker.";
          this.status = "stopped";
          this.emit(true);
        }
      }
    }
  }

  private async handleTrackEnded(): Promise<void> {
    if (this.advancing || this.userStopped) return;
    this.advancing = true;
    try {
      if (this.queue.length === 0) {
        if (this.autoNonstop) {
          await this.playRandomPlaylistInternal();
          return;
        }
        this.status = "stopped";
        this.position = 0;
        this.emit(true);
        return;
      }

      if (this.repeat === "one") {
        await this.loadCurrentTrack(0, false);
        return;
      }

      if (this.shuffle && this.queue.length > 1) {
        this.playedIndicesInQueue.add(this.currentIndex);
        const unplayed: number[] = [];
        for (let i = 0; i < this.queue.length; i++) {
          if (!this.playedIndicesInQueue.has(i)) unplayed.push(i);
        }
        if (unplayed.length > 0) {
          this.currentIndex = unplayed[Math.floor(Math.random() * unplayed.length)]!;
          this.playedIndicesInQueue.add(this.currentIndex);
          await this.loadCurrentTrack(0, false);
          return;
        }
        // Entire current playlist has been played in shuffle mode
        if (this.autoNonstop && this.repeat !== "all") {
          await this.playRandomPlaylistInternal();
          return;
        }
        this.playedIndicesInQueue.clear();
        let nextIdx = this.currentIndex;
        while (nextIdx === this.currentIndex) {
          nextIdx = Math.floor(Math.random() * this.queue.length);
        }
        this.currentIndex = nextIdx;
        this.playedIndicesInQueue.add(this.currentIndex);
        await this.loadCurrentTrack(0, false);
        return;
      }

      if (this.currentIndex + 1 < this.queue.length) {
        this.currentIndex++;
        this.playedIndicesInQueue.add(this.currentIndex);
        await this.loadCurrentTrack(0, false);
      } else if (this.repeat === "all") {
        this.currentIndex = 0;
        this.playedIndicesInQueue = new Set([0]);
        await this.loadCurrentTrack(0, false);
      } else if (this.autoNonstop) {
        await this.playRandomPlaylistInternal();
      } else {
        this.status = "stopped";
        this.position = 0;
        this.userStopped = true;
        this.persistState();
        this.emit(true);
      }
    } finally {
      this.advancing = false;
    }
  }

  private async playRandomPlaylistInternal(): Promise<void> {
    if (this.currentSourceKey) {
      this.rememberSourceKey(this.currentSourceKey);
    } else if (this.currentPlaylistId !== null) {
      this.rememberSourceKey(`pl:${this.currentPlaylistId}`);
    }

    const picked = await db.getRandomNonstopTracks(this.nonstopSource, this.recentSourceKeys);
    if (picked.tracks.length === 0) {
      if (this.autoNonstop && !this.userStopped) {
        this.error = "Belum ada lagu di library. Menunggu scan ulang otomatis...";
        this.scheduleRecovery("Empty library");
      } else {
        this.status = "stopped";
        this.position = 0;
        this.emit(true);
      }
      return;
    }

    if (picked.cycleReset) {
      this.recentSourceKeys = [];
    }
    if (picked.sourceKey) {
      this.rememberSourceKey(picked.sourceKey);
    }

    const list = this.shuffle ? shuffleArray(picked.tracks) : picked.tracks;
    this.queue = list;
    this.currentIndex = 0;
    this.playedIndicesInQueue = new Set([0]);
    this.currentPlaylistId = picked.playlist?.id ?? null;
    this.currentPlaylistName = picked.label;
    this.currentSourceKey = picked.sourceKey;
    this.userStopped = false;
    this.persistState();
    console.log(
      `[ALSA 24/7] Switching [${this.nonstopSource}] -> "${this.currentPlaylistName}" (${list.length} tracks)`
    );
    await this.loadCurrentTrack(0, false);
  }

  async playRandomPlaylist(): Promise<AlsaPlayerState> {
    this.clearRetryTimer();
    this.userStopped = false;
    this.consecutiveErrors = 0;
    this.retryAttempt = 0;
    if (this.advancing) return this.getState();
    this.advancing = true;
    try {
      await this.playRandomPlaylistInternal();
    } finally {
      this.advancing = false;
    }
    return this.getState();
  }

  private async loadCurrentTrack(startPosition = 0, startPaused = false): Promise<void> {
    const track = this.queue[this.currentIndex];
    if (!track) return;

    const fullPath = scanner.resolveSafePath(track.file_path);
    if (!fs.existsSync(fullPath)) {
      this.error = `File tidak ditemukan: ${track.file_path}`;
      this.consecutiveErrors++;
      this.emit(true);
      if (this.autoNonstop && !this.userStopped && !startPaused) {
        console.warn(`[ALSA 24/7] File hilang (${track.file_path}), melompat otomatis...`);
        if (this.consecutiveErrors <= 3) {
          // Defer slightly to avoid deep recursion
          setTimeout(() => {
            void this.handleTrackEnded();
          }, 250);
        } else {
          this.scheduleRecovery("Multiple missing audio files");
        }
      }
      return;
    }

    try {
      await this.ensureMpvRunning();
    } catch (err) {
      this.error = err instanceof Error ? err.message : String(err);
      if (this.autoNonstop && !this.userStopped && !startPaused) {
        this.scheduleRecovery("Failed starting mpv");
      } else {
        this.status = "stopped";
        this.emit(true);
      }
      return;
    }

    this.position = startPosition;
    this.duration = track.duration || 0;
    this.pendingStartSeek = startPosition > 0 ? startPosition : null;
    this.status = startPaused ? "paused" : "playing";
    this.lastProgressAt = Date.now();
    this.lastObservedPosition = startPosition;
    this.error = null;

    this.sendCommand(["loadfile", fullPath, "replace"]);
    this.sendCommand(["set_property", "pause", startPaused]);
    this.sendCommand(["set_property", "volume", this.volume]);
    this.sendCommand(["set_property", "mute", this.muted]);

    this.persistState();
    await db.recordPlay(track.id, "alsa").catch(() => {});
    this.emit(true);
  }

  async playQueue(
    trackIds: number[],
    startIndex = 0,
    startPosition = 0,
    meta?: { playlistId?: number | null; playlistName?: string | null }
  ): Promise<AlsaPlayerState> {
    const tracks = await db.getTracksByIds(trackIds);
    if (tracks.length === 0) {
      throw new Error("Antrean lagu kosong");
    }
    this.clearRetryTimer();
    this.userStopped = false;
    this.queue = tracks;
    this.currentIndex = Math.max(0, Math.min(startIndex, tracks.length - 1));
    this.playedIndicesInQueue = new Set([this.currentIndex]);
    this.consecutiveErrors = 0;
    this.retryAttempt = 0;
    this.currentPlaylistId = meta?.playlistId ?? null;
    this.currentPlaylistName = meta?.playlistName ?? null;
    this.currentSourceKey = this.currentPlaylistId ? `pl:${this.currentPlaylistId}` : null;
    if (this.currentSourceKey) {
      this.rememberSourceKey(this.currentSourceKey);
    }
    await this.loadCurrentTrack(startPosition, false);
    return this.getState();
  }

  async appendToQueue(trackId: number): Promise<AlsaPlayerState> {
    const track = await db.getTrackById(trackId);
    if (!track) throw new Error("Lagu tidak ditemukan");
    this.queue.push(track);
    if (this.currentIndex === -1) {
      this.userStopped = false;
      this.currentIndex = 0;
      this.playedIndicesInQueue = new Set([0]);
      await this.loadCurrentTrack(0, false);
    } else {
      this.emit(true);
    }
    return this.getState();
  }

  async insertNextInQueue(trackId: number): Promise<AlsaPlayerState> {
    const track = await db.getTrackById(trackId);
    if (!track) throw new Error("Lagu tidak ditemukan");
    if (this.queue.length === 0 || this.currentIndex < 0) {
      this.userStopped = false;
      this.queue = [track];
      this.currentIndex = 0;
      this.playedIndicesInQueue = new Set([0]);
      await this.loadCurrentTrack(0, false);
      return this.getState();
    }
    const insertIdx = Math.min(this.currentIndex + 1, this.queue.length);
    this.queue.splice(insertIdx, 0, track);
    const rebuilt = new Set<number>();
    for (const p of this.playedIndicesInQueue) {
      rebuilt.add(p >= insertIdx ? p + 1 : p);
    }
    this.playedIndicesInQueue = rebuilt;
    this.emit(true);
    return this.getState();
  }

  async removeFromQueue(index: number): Promise<AlsaPlayerState> {
    if (index < 0 || index >= this.queue.length) return this.getState();
    const wasCurrent = index === this.currentIndex;
    const wasPlaying = this.status === "playing";
    this.queue.splice(index, 1);

    const rebuilt = new Set<number>();
    for (const p of this.playedIndicesInQueue) {
      if (p < index) rebuilt.add(p);
      else if (p > index) rebuilt.add(p - 1);
    }
    this.playedIndicesInQueue = rebuilt;

    if (this.queue.length === 0) {
      this.currentIndex = -1;
      await this.stop();
    } else if (wasCurrent) {
      this.currentIndex = Math.min(this.currentIndex, this.queue.length - 1);
      if (wasPlaying) {
        await this.loadCurrentTrack(0, false);
      } else {
        this.emit(true);
      }
    } else if (index < this.currentIndex) {
      this.currentIndex--;
      this.emit(true);
    } else {
      this.emit(true);
    }
    return this.getState();
  }

  async clearQueue(keepCurrent = true): Promise<AlsaPlayerState> {
    if (keepCurrent && this.currentIndex >= 0 && this.currentIndex < this.queue.length) {
      const cur = this.queue[this.currentIndex]!;
      this.queue = [cur];
      this.currentIndex = 0;
      this.playedIndicesInQueue = new Set([0]);
      this.emit(true);
      return this.getState();
    }
    this.queue = [];
    this.currentIndex = -1;
    this.playedIndicesInQueue.clear();
    return this.stop();
  }

  async pause(): Promise<AlsaPlayerState> {
    this.clearRetryTimer();
    this.userStopped = true;
    if (!this.socket || this.status === "stopped") {
      this.persistState();
      return this.getState();
    }
    this.sendCommand(["set_property", "pause", true]);
    this.status = "paused";
    this.persistState();
    this.emit(true);
    return this.getState();
  }

  async resume(): Promise<AlsaPlayerState> {
    this.clearRetryTimer();
    this.userStopped = false;
    if (this.queue.length === 0) {
      if (this.autoNonstop) {
        return this.playRandomPlaylist();
      }
      return this.getState();
    }
    if (this.status === "stopped" || !this.socket) {
      if (this.currentIndex < 0) this.currentIndex = 0;
      await this.loadCurrentTrack(this.position, false);
      return this.getState();
    }
    this.sendCommand(["set_property", "pause", false]);
    this.status = "playing";
    this.lastProgressAt = Date.now();
    this.persistState();
    this.emit(true);
    return this.getState();
  }

  async togglePlayPause(): Promise<AlsaPlayerState> {
    if (this.status === "playing") return this.pause();
    return this.resume();
  }

  async stop(): Promise<AlsaPlayerState> {
    this.clearRetryTimer();
    this.userStopped = true;
    this.consecutiveErrors = 0;
    this.retryAttempt = 0;
    if (this.socket) {
      this.ignoreNextEof = true;
      this.sendCommand(["stop"]);
    }
    this.status = "stopped";
    this.position = 0;
    this.persistState();
    this.emit(true);
    return this.getState();
  }

  async next(): Promise<AlsaPlayerState> {
    this.clearRetryTimer();
    this.userStopped = false;
    if (this.queue.length === 0) {
      if (this.autoNonstop) return this.playRandomPlaylist();
      return this.getState();
    }

    if (this.shuffle && this.queue.length > 1) {
      this.playedIndicesInQueue.add(this.currentIndex);
      const unplayed: number[] = [];
      for (let i = 0; i < this.queue.length; i++) {
        if (!this.playedIndicesInQueue.has(i)) unplayed.push(i);
      }
      if (unplayed.length > 0) {
        this.currentIndex = unplayed[Math.floor(Math.random() * unplayed.length)]!;
        this.playedIndicesInQueue.add(this.currentIndex);
        await this.loadCurrentTrack(0, false);
        return this.getState();
      }
      if (this.autoNonstop && this.repeat !== "all") {
        return this.playRandomPlaylist();
      }
      this.playedIndicesInQueue.clear();
      let nextIdx = this.currentIndex;
      while (nextIdx === this.currentIndex) {
        nextIdx = Math.floor(Math.random() * this.queue.length);
      }
      this.currentIndex = nextIdx;
      this.playedIndicesInQueue.add(this.currentIndex);
      await this.loadCurrentTrack(0, false);
      return this.getState();
    }

    if (this.currentIndex + 1 < this.queue.length) {
      this.currentIndex++;
      this.playedIndicesInQueue.add(this.currentIndex);
      await this.loadCurrentTrack(0, false);
      return this.getState();
    }

    if (this.repeat === "all") {
      this.currentIndex = 0;
      this.playedIndicesInQueue = new Set([0]);
      await this.loadCurrentTrack(0, false);
      return this.getState();
    }

    if (this.autoNonstop) {
      return this.playRandomPlaylist();
    }

    this.currentIndex = 0;
    this.playedIndicesInQueue = new Set([0]);
    await this.loadCurrentTrack(0, false);
    return this.getState();
  }

  async prev(): Promise<AlsaPlayerState> {
    if (this.queue.length === 0) return this.getState();
    if (this.position > 4) {
      await this.seek(0);
      return this.getState();
    }
    this.userStopped = false;
    this.currentIndex = (this.currentIndex - 1 + this.queue.length) % this.queue.length;
    this.playedIndicesInQueue.add(this.currentIndex);
    await this.loadCurrentTrack(0, false);
    return this.getState();
  }

  async seek(seconds: number): Promise<AlsaPlayerState> {
    const clamped = Math.max(0, Math.min(seconds, this.duration || seconds));
    this.position = clamped;
    if (this.socket) {
      this.sendCommand(["seek", clamped, "absolute"]);
    }
    this.emit(true);
    return this.getState();
  }

  async setVolume(vol: number): Promise<AlsaPlayerState> {
    this.volume = Math.max(0, Math.min(100, Math.round(vol)));
    if (this.volume > 0 && this.muted) {
      this.muted = false;
      if (this.socket) this.sendCommand(["set_property", "mute", false]);
    }
    if (this.socket) {
      this.sendCommand(["set_property", "volume", this.volume]);
    }
    this.persistState();
    this.emit(true);
    return this.getState();
  }

  async setMute(muted: boolean): Promise<AlsaPlayerState> {
    this.muted = muted;
    if (this.socket) {
      this.sendCommand(["set_property", "mute", muted]);
    }
    this.persistState();
    this.emit(true);
    return this.getState();
  }

  setShuffle(enabled: boolean): AlsaPlayerState {
    this.shuffle = enabled;
    this.persistState();
    this.emit(true);
    return this.getState();
  }

  setRepeat(mode: RepeatMode): AlsaPlayerState {
    this.repeat = mode;
    this.persistState();
    this.emit(true);
    return this.getState();
  }

  setAutoNonstop(enabled: boolean): AlsaPlayerState {
    this.autoNonstop = enabled;
    if (enabled && this.repeat !== "off") {
      // Ensure random playlist auto-switch can trigger when current playlist ends
      this.repeat = "off";
    }
    if (!enabled) {
      this.clearRetryTimer();
    }
    this.persistState();
    this.emit(true);
    return this.getState();
  }

  setNonstopSource(source: NonstopSource): AlsaPlayerState {
    if (source !== "playlists" && source !== "folders" && source !== "liked" && source !== "all") {
      return this.getState();
    }
    this.nonstopSource = source;
    this.recentSourceKeys = [];
    this.persistState();
    this.emit(true);
    return this.getState();
  }

  setNormalize(enabled: boolean): AlsaPlayerState {
    this.normalize = enabled;
    this.applyAudioFilters();
    this.persistState();
    this.emit(true);
    return this.getState();
  }

  handleTrackUpdated(updated: Track): void {
    let changed = false;
    for (let i = 0; i < this.queue.length; i++) {
      if (this.queue[i]!.id === updated.id) {
        this.queue[i] = updated;
        changed = true;
      }
    }
    if (changed) this.emit(true);
  }

  async handleTrackDeleted(trackId: number): Promise<void> {
    const idx = this.queue.findIndex((t) => t.id === trackId);
    if (idx === -1) return;
    const wasCurrent = idx === this.currentIndex;
    const wasPlaying = this.status === "playing";
    this.queue.splice(idx, 1);

    // Rebuild playedIndicesInQueue after splice
    const rebuilt = new Set<number>();
    for (const p of this.playedIndicesInQueue) {
      if (p < idx) rebuilt.add(p);
      else if (p > idx) rebuilt.add(p - 1);
    }
    this.playedIndicesInQueue = rebuilt;

    if (this.queue.length === 0) {
      this.currentIndex = -1;
      if (wasPlaying && this.autoNonstop && !this.userStopped) {
        await this.playRandomPlaylist();
      } else {
        await this.stop();
      }
    } else if (wasCurrent) {
      this.currentIndex = Math.min(this.currentIndex, this.queue.length - 1);
      if (wasPlaying) {
        await this.loadCurrentTrack(0, false);
      } else {
        await this.stop();
      }
    } else if (idx < this.currentIndex) {
      this.currentIndex--;
      this.emit(true);
    } else {
      this.emit(true);
    }
  }

  async shutdownProcess(isServerShutdown = true): Promise<void> {
    if (isServerShutdown) {
      this.shuttingDown = true;
      this.clearRetryTimer();
      if (this.watchdogTimer) {
        clearInterval(this.watchdogTimer);
        this.watchdogTimer = null;
      }
    }
    if (this.socket) {
      try {
        this.socket.end();
      } catch {
        // ignore
      }
      this.socket = null;
    }
    if (this.proc) {
      try {
        this.proc.kill();
      } catch {
        // ignore
      }
      this.proc = null;
    }
    try {
      if (fs.existsSync(config.mpvSocketPath)) {
        fs.unlinkSync(config.mpvSocketPath);
      }
    } catch {
      // ignore
    }
  }
}

export const alsaPlayer = new AlsaPlayer();
