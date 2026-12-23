(() => {
  "use strict";

  const $ = (sel, root = document) => root.querySelector(sel);
  const $$ = (sel, root = document) => Array.from(root.querySelectorAll(sel));

  function getOrCreateSessionId() {
    let id = sessionStorage.getItem("sambafy_session_id");
    if (!id) {
      id = `s_${Math.random().toString(36).slice(2, 8)}${Date.now().toString(36).slice(-3)}`;
      sessionStorage.setItem("sambafy_session_id", id);
    }
    return id;
  }

  function detectDeviceLabel() {
    const ua = navigator.userAgent || "";
    if (/iPhone/i.test(ua)) return "iPhone";
    if (/iPad/i.test(ua)) return "iPad";
    if (/Android/i.test(ua)) return "HP Android";
    if (/Macintosh|Mac OS/i.test(ua)) return "Mac";
    if (/Windows/i.test(ua)) return "Windows";
    if (/Linux/i.test(ua)) return "Linux";
    return "Browser";
  }

  const SESSION_ID = getOrCreateSessionId();
  const DEVICE_LABEL = detectDeviceLabel();
  const SESSION_STORAGE_KEY = `sambafy_web_session_${SESSION_ID}`;
  const LATEST_SESSION_KEY = "sambafy_web_session_latest";

  // ==================== APP STATE ====================
  const state = {
    sessionId: SESSION_ID,
    deviceLabel: DEVICE_LABEL,
    otherSessions: [],
    view: "home",
    viewParam: "",
    searchQuery: "",
    sort: "artist",
    outputMode: sessionStorage.getItem("sambafy_output_tab") === "alsa"
      ? "alsa"
      : sessionStorage.getItem("sambafy_output_tab") === "web"
        ? "web"
        : localStorage.getItem("sambafy_output") === "alsa"
          ? "alsa"
          : "web",
    playlists: [],
    health: null,
    alsa: {
      available: false,
      device: "default",
      status: "stopped",
      currentTrack: null,
      queue: [],
      currentIndex: -1,
      position: 0,
      duration: 0,
      volume: 80,
      muted: false,
      shuffle: false,
      repeat: "off",
      autoNonstop: true,
      nonstopSource: "playlists",
      normalize: true,
      currentPlaylistId: null,
      currentPlaylistName: null,
      error: null,
    },
    alsaDevices: [],
    // Local Browser Player state
    web: {
      queue: [],
      currentIndex: -1,
      status: "stopped",
      position: 0,
      duration: 0,
      volume: Number(localStorage.getItem("sambafy_vol") ?? 80),
      muted: false,
      shuffle: false,
      repeat: "off",
      autoNonstop: localStorage.getItem("sambafy_nonstop") !== "false",
      nonstopSource: localStorage.getItem("sambafy_nonstop_source") || "playlists",
      currentPlaylistId: null,
      currentPlaylistName: null,
      currentSourceKey: null,
      playedIndices: new Set(),
      recentSourceKeys: [],
      consecutiveErrors: 0,
      userStopped: true,
      isTransitioning: false,
      retryTimer: null,
      retryAttempt: 0,
      stallTimer: null,
      wakeLock: null,
    },
    isSeeking: false,
    uploadFiles: [],
    allFolders: [""],
    currentViewTracks: [],
    downloadCaps: null,
    downloadJobs: [],
    downloadPreview: null,
    ws: null,
  };

  const audioEl = $("#web-audio");
  audioEl.volume = state.web.volume / 100;

  // ==================== UTILITIES ====================
  function escapeHtml(str) {
    return String(str ?? "")
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;")
      .replace(/'/g, "&#39;");
  }

  function shuffleArray(items) {
    const arr = items.slice();
    for (let i = arr.length - 1; i > 0; i--) {
      const j = Math.floor(Math.random() * (i + 1));
      const tmp = arr[i];
      arr[i] = arr[j];
      arr[j] = tmp;
    }
    return arr;
  }

  function rememberWebSourceKey(key) {
    if (!key) return;
    state.web.recentSourceKeys = state.web.recentSourceKeys.filter((k) => k !== key);
    state.web.recentSourceKeys.push(key);
    if (state.web.recentSourceKeys.length > 60) {
      state.web.recentSourceKeys = state.web.recentSourceKeys.slice(-60);
    }
  }

  function clearWebTimers() {
    if (state.web.retryTimer) {
      clearTimeout(state.web.retryTimer);
      state.web.retryTimer = null;
    }
    if (state.web.stallTimer) {
      clearTimeout(state.web.stallTimer);
      state.web.stallTimer = null;
    }
  }

  async function syncWakeLock(active) {
    if (!("wakeLock" in navigator)) return;
    try {
      if (active && state.web.autoNonstop && !state.web.userStopped) {
        if (!state.web.wakeLock) {
          state.web.wakeLock = await navigator.wakeLock.request("screen");
          state.web.wakeLock.addEventListener("release", () => {
            state.web.wakeLock = null;
          });
        }
      } else if (state.web.wakeLock) {
        await state.web.wakeLock.release();
        state.web.wakeLock = null;
      }
    } catch {
      // Ignore Wake Lock rejections (e.g. background tab or unsupported policy)
    }
  }

  let lastWebSessionSave = 0;
  function saveWebSessionState(force = false) {
    const now = Date.now();
    if (!force && now - lastWebSessionSave < 2500) return;
    lastWebSessionSave = now;
    try {
      const payload = {
        queueTrackIds: state.web.queue.map((t) => t.id).slice(0, 500),
        currentIndex: state.web.currentIndex,
        position: Math.floor(state.web.position || 0),
        currentPlaylistId: state.web.currentPlaylistId,
        currentPlaylistName: state.web.currentPlaylistName,
        shuffle: state.web.shuffle,
        repeat: state.web.repeat,
        autoNonstop: state.web.autoNonstop,
        nonstopSource: state.web.nonstopSource,
        volume: state.web.volume,
        muted: state.web.muted,
        recentSourceKeys: state.web.recentSourceKeys.slice(-40),
        savedAt: now,
      };
      const raw = JSON.stringify(payload);
      sessionStorage.setItem(SESSION_STORAGE_KEY, raw);
      localStorage.setItem(LATEST_SESSION_KEY, raw);
    } catch {
      // ignore storage quota errors
    }
  }

  async function restoreWebSessionState() {
    try {
      const raw = sessionStorage.getItem(SESSION_STORAGE_KEY) || localStorage.getItem(LATEST_SESSION_KEY);
      if (!raw) return;
      const saved = JSON.parse(raw);
      if (typeof saved.volume === "number" && Number.isFinite(saved.volume)) {
        state.web.volume = Math.max(0, Math.min(100, saved.volume));
        audioEl.volume = state.web.volume / 100;
      }
      if (typeof saved.muted === "boolean") {
        state.web.muted = saved.muted;
        audioEl.muted = saved.muted;
      }
      if (typeof saved.shuffle === "boolean") state.web.shuffle = saved.shuffle;
      if (saved.repeat === "off" || saved.repeat === "all" || saved.repeat === "one") {
        state.web.repeat = saved.repeat;
      }
      if (typeof saved.autoNonstop === "boolean") state.web.autoNonstop = saved.autoNonstop;
      if (["playlists", "folders", "liked", "all"].includes(saved.nonstopSource)) {
        state.web.nonstopSource = saved.nonstopSource;
      }
      if (Array.isArray(saved.recentSourceKeys)) {
        state.web.recentSourceKeys = saved.recentSourceKeys.filter((k) => typeof k === "string" && k.length > 0).slice(-40);
      } else if (Array.isArray(saved.recentPlaylistIds)) {
        state.web.recentSourceKeys = saved.recentPlaylistIds
          .map(Number)
          .filter(Number.isFinite)
          .map((id) => `pl:${id}`)
          .slice(-40);
      }

      if (Array.isArray(saved.queueTrackIds) && saved.queueTrackIds.length > 0) {
        const res = await api("/api/tracks/batch", {
          method: "POST",
          body: JSON.stringify({ trackIds: saved.queueTrackIds }),
        });
        if (Array.isArray(res.tracks) && res.tracks.length > 0) {
          state.web.queue = res.tracks;
          const idx = Math.max(0, Math.min(Number(saved.currentIndex) || 0, res.tracks.length - 1));
          state.web.currentIndex = idx;
          state.web.playedIndices = new Set([idx]);
          state.web.currentPlaylistId = saved.currentPlaylistId ?? null;
          state.web.currentPlaylistName = saved.currentPlaylistName ?? null;
          state.web.position = Math.max(0, Number(saved.position) || 0);
          state.web.duration = res.tracks[idx]?.duration || 0;
          state.web.status = "paused";
          state.web.userStopped = true;
        }
      }
    } catch {
      // ignore corrupted session storage
    }
  }

  let lastReportedSessionKey = "";
  function reportWebSessionToServer(force = false) {
    if (!state.ws || state.ws.readyState !== WebSocket.OPEN) return;
    const cur =
      state.web.currentIndex >= 0 && state.web.currentIndex < state.web.queue.length
        ? state.web.queue[state.web.currentIndex]
        : null;
    const payload = {
      type: "session_state",
      sessionId: state.sessionId,
      label: state.deviceLabel,
      status: state.web.status,
      trackTitle: cur?.title || null,
      trackArtist: cur?.artist || null,
      playlistName: state.web.currentPlaylistName || null,
    };
    const key = JSON.stringify(payload);
    if (!force && key === lastReportedSessionKey) return;
    lastReportedSessionKey = key;
    try {
      state.ws.send(key);
    } catch {}
  }

  function cleanMusicTitle(str) {
    return String(str ?? "")
      .replace(/^\s*(?:y2mate\.com|\d*\s*x2download\.app|downloadlagu\w*\.[a-z]+)\s*[-–—_:]+\s*/i, "")
      .replace(/\s*[\(\[\{]\s*\d{2,4}\s*k?bps\s*[\)\]\}]/gi, "")
      .replace(/\s*[\(\[\{]\s*(?:(?:official|music|musik|lyric|lyrics|lirik|fan|hd|hq|4k|full|live|audio|video|mv|m\/v|visualizer|clip|only|karaoke|ncs\s*release|remastered(?:\s*\d{4})?|prod\.?[^)\]\}]*)\s*)+[\)\]\}]/gi, "")
      .replace(/\s*[_|]\s*(official|music\s*video|lyrics?|lirik|audio|hd|4k).*$/i, "")
      .replace(/\s*-\s*(official\s*(music\s*)?(video|audio|lyric\s*video)|lyrics?|lirik)\s*$/i, "")
      .replace(/\s*[\(\[\{]\s*1\s*[\)\]\}](?=\s*$)/g, "")
      .replace(/[🎵🎶🎧]+/g, "")
      .replace(/\s{2,}/g, " ")
      .replace(/^[\s\-_|]+|[\s\-_|]+$/g, "")
      .trim();
  }

  function formatDuration(sec) {
    const s = Math.max(0, Math.floor(Number(sec) || 0));
    const h = Math.floor(s / 3600);
    const m = Math.floor((s % 3600) / 60);
    const rem = s % 60;
    if (h > 0) return `${h}:${String(m).padStart(2, "0")}:${String(rem).padStart(2, "0")}`;
    return `${m}:${String(rem).padStart(2, "0")}`;
  }

  function formatTotalDuration(sec) {
    const s = Math.max(0, Math.floor(Number(sec) || 0));
    const h = Math.floor(s / 3600);
    const m = Math.floor((s % 3600) / 60);
    if (h > 0) return `${h} jam ${m} mnt`;
    return `${m} menit`;
  }

  function formatBytes(bytes) {
    if (!bytes) return "0 B";
    const units = ["B", "KB", "MB", "GB"];
    let i = 0;
    let val = bytes;
    while (val >= 1024 && i < units.length - 1) {
      val /= 1024;
      i++;
    }
    return `${val.toFixed(i === 0 ? 0 : 1)} ${units[i]}`;
  }

  function coverImgHtml(coverKey, fallbackIcon = "music") {
    if (coverKey) {
      return `<img src="/api/covers/${encodeURIComponent(coverKey)}" alt="" loading="lazy" />`;
    }
    if (fallbackIcon === "folder") {
      return `<svg viewBox="0 0 24 24" width="38" height="38" fill="none" stroke="currentColor" stroke-width="1.6" style="color:#1db954"><path d="M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V7z"/></svg>`;
    }
    return `<svg viewBox="0 0 24 24" width="24" height="24" fill="currentColor" style="color:#777"><path d="M12 3v10.55c-.59-.34-1.27-.55-2-.55-2.21 0-4 1.79-4 4s1.79 4 4 4 4-1.79 4-4V7h4V3h-6z"/></svg>`;
  }

  function toast(message, type = "info") {
    const el = document.createElement("div");
    el.className = `toast ${type}`;
    el.textContent = message;
    $("#toast-container").appendChild(el);
    setTimeout(() => el.remove(), 3200);
  }

  async function api(url, options = {}) {
    const headers = options.body instanceof FormData ? {} : { "Content-Type": "application/json" };
    const res = await fetch(url, {
      ...options,
      headers: { ...headers, ...(options.headers || {}) },
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      throw new Error(data.error || `HTTP ${res.status}`);
    }
    return data;
  }

  // ==================== ACTIVE PLAYER HELPERS ====================
  function getActivePlayer() {
    if (state.outputMode === "alsa") {
      return {
        status: state.alsa.status,
        currentTrack: state.alsa.currentTrack,
        queue: state.alsa.queue || [],
        currentIndex: state.alsa.currentIndex ?? -1,
        position: state.alsa.position || 0,
        duration: state.alsa.duration || state.alsa.currentTrack?.duration || 0,
        volume: state.alsa.volume ?? 80,
        muted: Boolean(state.alsa.muted),
        shuffle: Boolean(state.alsa.shuffle),
        repeat: state.alsa.repeat || "off",
        autoNonstop: state.alsa.autoNonstop !== false,
        nonstopSource: state.alsa.nonstopSource || "playlists",
        normalize: state.alsa.normalize !== false,
        currentPlaylistId: state.alsa.currentPlaylistId ?? null,
        currentPlaylistName: state.alsa.currentPlaylistName ?? null,
        recovering: Boolean(state.alsa.recovering),
      };
    }
    const track =
      state.web.currentIndex >= 0 && state.web.currentIndex < state.web.queue.length
        ? state.web.queue[state.web.currentIndex]
        : null;
    return {
      status: state.web.status,
      currentTrack: track,
      queue: state.web.queue,
      currentIndex: state.web.currentIndex,
      position: state.web.position,
      duration: state.web.duration || track?.duration || 0,
      volume: state.web.volume,
      muted: state.web.muted,
      shuffle: state.web.shuffle,
      repeat: state.web.repeat,
      autoNonstop: state.web.autoNonstop,
      nonstopSource: state.web.nonstopSource || "playlists",
      normalize: false,
      currentPlaylistId: state.web.currentPlaylistId,
      currentPlaylistName: state.web.currentPlaylistName,
      recovering: Boolean(state.web.retryTimer),
    };
  }

  function renderPlayerBar() {
    const p = getActivePlayer();
    const track = p.currentTrack;

    $("#player-title").textContent = track ? track.title : "Belum ada lagu diputar";
    $("#player-artist").textContent = track
      ? `${track.artist}${track.album ? " • " + track.album : ""}`
      : "Pilih lagu dari library Samba";
    $("#player-cover").innerHTML = track ? coverImgHtml(track.cover_key) : coverImgHtml(null);

    const plBadge = $("#player-playlist-badge");
    if (plBadge) {
      if (p.recovering) {
        plBadge.textContent = "↻ 24/7 Nonstop: Memulihkan pemutaran otomatis...";
        plBadge.classList.remove("hidden");
      } else if (p.currentPlaylistName) {
        plBadge.textContent = `${p.autoNonstop ? "∞ " : ""}Playlist: ${p.currentPlaylistName}`;
        plBadge.classList.remove("hidden");
      } else {
        plBadge.textContent = "";
        plBadge.classList.add("hidden");
      }
    }

    const likeBtn = $("#btn-player-like");
    likeBtn.disabled = !track;
    likeBtn.classList.toggle("liked", Boolean(track?.is_liked));

    const isPlaying = p.status === "playing";
    $("#icon-play").classList.toggle("hidden", isPlaying);
    $("#icon-pause").classList.toggle("hidden", !isPlaying);

    const stopBtn = $("#btn-stop");
    if (stopBtn) {
      stopBtn.disabled = p.status === "stopped" && !track;
    }

    $("#btn-shuffle").classList.toggle("active", p.shuffle);
    $("#btn-repeat").classList.toggle("active", p.repeat !== "off");
    $("#btn-repeat").title = `Repeat: ${p.repeat}`;
    $("#repeat-one-badge").classList.toggle("hidden", p.repeat !== "one");
    const nonstopBtn = $("#btn-nonstop");
    if (nonstopBtn) {
      const overriddenByRepeat = Boolean(p.autoNonstop) && p.repeat !== "off";
      nonstopBtn.classList.toggle("active", Boolean(p.autoNonstop) && !overriddenByRepeat);
      nonstopBtn.classList.toggle("overridden", overriddenByRepeat);
      nonstopBtn.title = !p.autoNonstop
        ? "24/7 Nonstop NONAKTIF — berhenti saat antrean habis"
        : overriddenByRepeat
          ? `24/7 Nonstop aktif, tapi Repeat (${p.repeat}) sedang mengulang lagu/playlist saat ini. Matikan Repeat atau klik 24/7 untuk otomatis ganti random playlist.`
          : "24/7 Nonstop AKTIF — otomatis putar random playlist saat playlist habis sampai Anda menekan Stop";
    }

    if (!state.isSeeking) {
      const dur = p.duration || 0;
      const pos = Math.min(p.position || 0, dur || p.position || 0);
      $("#seek-slider").max = dur > 0 ? dur : 100;
      $("#seek-slider").value = dur > 0 ? pos : 0;
      $("#time-current").textContent = formatDuration(pos);
      $("#time-duration").textContent = formatDuration(dur);
    }

    $("#volume-slider").value = p.muted ? 0 : p.volume;
    $("#icon-vol-on").classList.toggle("hidden", p.muted || p.volume === 0);
    $("#icon-vol-off").classList.toggle("hidden", !(p.muted || p.volume === 0));

    // Output & dual-session indicators
    const isAlsa = state.outputMode === "alsa";
    const webTrack =
      state.web.currentIndex >= 0 && state.web.currentIndex < state.web.queue.length
        ? state.web.queue[state.web.currentIndex]
        : null;
    const alsaTrack = state.alsa.currentTrack;

    $("#btn-output-switcher").classList.toggle("alsa-active", isAlsa);
    $("#output-switch-label").textContent = isAlsa ? "DietPi ALSA" : state.deviceLabel;
    $("#topbar-output-pill").classList.toggle("alsa-active", isAlsa);
    $("#topbar-output-text").textContent = isAlsa
      ? `ALSA (${state.alsa.device})`
      : `${state.deviceLabel} (Web)`;

    // Show background live session pill when the OTHER session is playing in parallel
    const bgPill = $("#topbar-bg-session-pill");
    const bgText = $("#topbar-bg-session-text");
    if (bgPill && bgText) {
      if (!isAlsa && state.alsa.status === "playing") {
        bgPill.classList.remove("hidden");
        bgText.textContent = state.alsa.autoNonstop ? "ALSA 24/7 ▶" : "ALSA ▶";
        bgPill.title = `Speaker ALSA tetap jalan di latar belakang: ${alsaTrack?.title || "Playing"}${state.alsa.currentPlaylistName ? ` (${state.alsa.currentPlaylistName})` : ""}`;
      } else if (isAlsa && state.web.status === "playing") {
        bgPill.classList.remove("hidden");
        bgText.textContent = `${state.deviceLabel} ▶`;
        bgPill.title = `Session ${state.deviceLabel} tetap memutar: ${webTrack?.title || "Playing"}`;
      } else {
        bgPill.classList.add("hidden");
      }
    }

    // Sessions popover cards
    $("#session-card-web")?.classList.toggle("active", !isAlsa);
    $("#session-card-alsa")?.classList.toggle("active", isAlsa);
    $("#opt-output-web")?.classList.toggle("active", !isAlsa);
    $("#opt-output-alsa")?.classList.toggle("active", isAlsa);

    const webNameEl = $("#web-session-name");
    if (webNameEl) webNameEl.textContent = `${state.deviceLabel} (Browser Ini)`;
    const webTagEl = $("#web-session-tag");
    if (webTagEl) {
      webTagEl.textContent = state.web.status === "playing" ? "▶ Playing" : "Terpisah";
      webTagEl.classList.toggle("live", state.web.status === "playing");
    }
    const webStatusEl = $("#web-session-status");
    if (webStatusEl) {
      webStatusEl.textContent = webTrack
        ? `${state.web.status === "playing" ? "▶ " : state.web.status === "paused" ? "⏸ " : ""}${webTrack.title} — ${webTrack.artist}`
        : "Putar lagu terpisah di HP / browser ini";
    }
    const webMini = $("#web-mini-controls");
    if (webMini) {
      webMini.classList.toggle("hidden", !webTrack);
      const webToggleBtn = $("#mini-web-toggle");
      if (webToggleBtn) webToggleBtn.textContent = state.web.status === "playing" ? "⏸" : "▶";
    }

    const alsaBadgeEl = $("#alsa-live-badge");
    if (alsaBadgeEl) {
      alsaBadgeEl.textContent =
        state.alsa.status === "playing"
          ? state.alsa.autoNonstop
            ? "▶ 24/7 Live"
            : "▶ Playing"
          : state.alsa.autoNonstop
            ? "24/7 Siap"
            : "Server";
    }
    $("#alsa-device-status").textContent = !state.alsa.available
      ? state.alsa.error || "mpv belum terinstall di DietPi"
      : alsaTrack
        ? `${state.alsa.status === "playing" ? "▶ " : state.alsa.status === "paused" ? "⏸ " : "■ "}${alsaTrack.title}${state.alsa.currentPlaylistName ? ` • ${state.alsa.currentPlaylistName}` : ""}`
        : `Siap (${state.alsa.device}) — jalan 24/7 meski browser ditutup`;

    const alsaToggleBtn = $("#mini-alsa-toggle");
    if (alsaToggleBtn) alsaToggleBtn.textContent = state.alsa.status === "playing" ? "⏸" : "▶";
    const alsaNonstopBtn = $("#mini-alsa-nonstop");
    if (alsaNonstopBtn) alsaNonstopBtn.classList.toggle("active", state.alsa.autoNonstop !== false);
    const alsaNormBtn = $("#mini-alsa-normalize");
    if (alsaNormBtn) alsaNormBtn.classList.toggle("active", state.alsa.normalize !== false);
    const alsaSrcSel = $("#mini-alsa-source");
    if (alsaSrcSel) alsaSrcSel.value = state.alsa.nonstopSource || "playlists";
    const syncFromAlsaBtn = $("#btn-sync-from-alsa");
    if (syncFromAlsaBtn) syncFromAlsaBtn.classList.toggle("hidden", !alsaTrack);

    const alsaVolSlider = $("#mini-alsa-volume");
    const alsaVolLabel = $("#mini-alsa-vol-label");
    const alsaMuteBtn = $("#mini-alsa-mute");
    if (alsaVolSlider) alsaVolSlider.value = state.alsa.muted ? 0 : state.alsa.volume ?? 80;
    if (alsaVolLabel) alsaVolLabel.textContent = state.alsa.muted ? "Mute" : `${state.alsa.volume ?? 80}%`;
    if (alsaMuteBtn) alsaMuteBtn.textContent = state.alsa.muted || (state.alsa.volume ?? 80) === 0 ? "🔇" : "🔊";

    renderOtherSessionsList();

    // Sync Home source selector if currently visible
    const homeSourceSel = $("#home-radio-source");
    if (homeSourceSel) homeSourceSel.value = p.nonstopSource || "playlists";

    // Highlight active playing row in table
    const playingId = track ? String(track.id) : null;
    $$(".track-row").forEach((row) => {
      row.classList.toggle("playing", row.dataset.trackId === playingId);
    });

    if (!$("#queue-drawer").classList.contains("hidden")) {
      renderQueueDrawer();
    }

    if (!$("#now-playing-sheet").classList.contains("hidden")) {
      renderNowPlayingSheet();
    }

    reportWebSessionToServer();
    updateMediaSession(webTrack || track, state.web.status === "playing" || isPlaying);
  }

  function openNowPlaying() {
    const sheet = $("#now-playing-sheet");
    if (!sheet) return;
    sheet.classList.remove("hidden");
    sheet.setAttribute("aria-hidden", "false");
    renderNowPlayingSheet();
  }

  function closeNowPlaying() {
    const sheet = $("#now-playing-sheet");
    if (!sheet) return;
    sheet.classList.add("hidden");
    sheet.setAttribute("aria-hidden", "true");
  }

  function renderNowPlayingSheet() {
    const p = getActivePlayer();
    const track = p.currentTrack;
    const isAlsa = state.outputMode === "alsa";
    const isPlaying = p.status === "playing";

    const sessPill = $("#btn-np-session");
    if (sessPill) sessPill.classList.toggle("alsa-active", isAlsa);
    const sessText = $("#np-session-text");
    if (sessText) {
      sessText.textContent = isAlsa ? `DietPi ALSA (${state.alsa.device})` : `${state.deviceLabel} (Web)`;
    }

    const coverEl = $("#np-cover");
    if (coverEl) coverEl.innerHTML = track ? coverImgHtml(track.cover_key) : coverImgHtml(null);

    $("#np-title").textContent = track ? track.title : "Belum ada lagu diputar";
    $("#np-artist").textContent = track
      ? `${track.artist}${track.album ? " • " + track.album : ""}`
      : "Pilih lagu dari library atau mulai Radio 24/7";

    const badge = $("#np-playlist-badge");
    if (badge) {
      if (p.recovering) {
        badge.textContent = "↻ 24/7 Nonstop: Memulihkan pemutaran...";
        badge.classList.remove("hidden");
      } else if (p.currentPlaylistName) {
        badge.textContent = `${p.autoNonstop ? "∞ " : ""}${p.currentPlaylistName}`;
        badge.classList.remove("hidden");
      } else {
        badge.textContent = "";
        badge.classList.add("hidden");
      }
    }

    const likeBtn = $("#np-like");
    if (likeBtn) {
      likeBtn.disabled = !track;
      likeBtn.classList.toggle("liked", Boolean(track?.is_liked));
    }

    $("#np-icon-play").classList.toggle("hidden", isPlaying);
    $("#np-icon-pause").classList.toggle("hidden", !isPlaying);
    $("#np-stop").disabled = p.status === "stopped" && !track;
    $("#np-shuffle").classList.toggle("active", p.shuffle);
    $("#np-repeat").classList.toggle("active", p.repeat !== "off");
    $("#np-repeat-one-badge").classList.toggle("hidden", p.repeat !== "one");

    const overridden = Boolean(p.autoNonstop) && p.repeat !== "off";
    const npNonstop = $("#np-nonstop");
    if (npNonstop) {
      npNonstop.classList.toggle("active", Boolean(p.autoNonstop) && !overridden);
      npNonstop.classList.toggle("overridden", overridden);
    }

    const npSource = $("#np-source-select");
    if (npSource) npSource.value = p.nonstopSource || "playlists";

    if (!state.isSeeking) {
      const dur = p.duration || 0;
      const pos = Math.min(p.position || 0, dur || p.position || 0);
      $("#np-seek-slider").max = dur > 0 ? dur : 100;
      $("#np-seek-slider").value = dur > 0 ? pos : 0;
      $("#np-time-current").textContent = formatDuration(pos);
      $("#np-time-duration").textContent = formatDuration(dur);
    }

    $("#np-volume-slider").value = p.muted ? 0 : p.volume;
    $("#np-volume-label").textContent = p.muted ? "Mute" : `${Math.round(p.volume)}%`;
    $("#np-mute").textContent = p.muted || p.volume === 0 ? "🔇" : "🔊";

    const npNorm = $("#np-normalize");
    if (npNorm) {
      npNorm.classList.toggle("hidden", !isAlsa);
      npNorm.classList.toggle("active", Boolean(p.normalize));
    }
  }

  function renderOtherSessionsList() {
    const wrap = $("#other-sessions-wrap");
    const listEl = $("#other-sessions-list");
    if (!wrap || !listEl) return;
    const others = (state.otherSessions || []).filter((s) => s.sessionId !== state.sessionId);
    if (others.length === 0) {
      wrap.classList.add("hidden");
      return;
    }
    wrap.classList.remove("hidden");
    listEl.innerHTML = others
      .map((s) => {
        const icon = s.status === "playing" ? "▶" : s.status === "paused" ? "⏸" : "•";
        const detail = s.trackTitle ? `${s.trackTitle}${s.trackArtist ? ` — ${s.trackArtist}` : ""}` : "Standby";
        return `<div class="other-session-item">${icon} <strong>${escapeHtml(s.label)}</strong>: ${escapeHtml(detail)}</div>`;
      })
      .join("");
  }

  function updateMediaSession(track, isPlaying) {
    if (!("mediaSession" in navigator) || !track) return;
    try {
      navigator.mediaSession.metadata = new MediaMetadata({
        title: track.title,
        artist: track.artist,
        album: track.album,
        artwork: track.cover_key
          ? [{ src: `${location.origin}/api/covers/${encodeURIComponent(track.cover_key)}`, sizes: "512x512" }]
          : [],
      });
      navigator.mediaSession.playbackState = isPlaying ? "playing" : "paused";
      navigator.mediaSession.setActionHandler("play", () => playerTogglePlay());
      navigator.mediaSession.setActionHandler("pause", () => playerTogglePlay());
      navigator.mediaSession.setActionHandler("previoustrack", () => playerPrev());
      navigator.mediaSession.setActionHandler("nexttrack", () => playerNext());
    } catch {
      // ignore unsupported MediaSession handlers
    }
  }

  // ==================== PLAYBACK ENGINE (INDEPENDENT PER-SESSION WEB + 24/7 ALSA) ====================
  async function playAlsaTracks(tracks, startIndex = 0, startPosition = 0, meta = {}) {
    if (!tracks || tracks.length === 0) return false;
    if (!state.alsa.available) {
      toast("mpv belum terinstall di DietPi.", "error");
      return false;
    }
    try {
      const trackIds = tracks.map((t) => t.id);
      const res = await api("/api/alsa/play", {
        method: "POST",
        body: JSON.stringify({
          trackIds,
          startIndex,
          startPosition,
          playlistId: meta.playlistId ?? null,
          playlistName: meta.playlistName ?? null,
        }),
      });
      state.alsa = res;
      renderPlayerBar();
      return true;
    } catch (err) {
      toast(`ALSA error: ${err.message}`, "error");
      return false;
    }
  }

  async function playWebTracks(tracks, startIndex = 0, startPosition = 0, meta = {}) {
    if (!tracks || tracks.length === 0) return;
    clearWebTimers();
    state.web.userStopped = false;
    state.web.queue = tracks.slice();
    state.web.currentIndex = Math.max(0, Math.min(startIndex, tracks.length - 1));
    state.web.playedIndices = new Set([state.web.currentIndex]);
    state.web.consecutiveErrors = 0;
    state.web.retryAttempt = 0;
    state.web.currentPlaylistId = meta.playlistId ?? null;
    state.web.currentPlaylistName = meta.playlistName ?? null;
    state.web.currentSourceKey = meta.sourceKey ?? (meta.playlistId ? `pl:${meta.playlistId}` : null);
    if (state.web.currentSourceKey) {
      rememberWebSourceKey(state.web.currentSourceKey);
    }
    saveWebSessionState(true);
    await loadWebTrack(startPosition, true);
  }

  async function playTracks(tracks, startIndex = 0, startPosition = 0, meta = {}) {
    if (!tracks || tracks.length === 0) return;
    if (state.outputMode === "alsa") {
      if (!state.alsa.available) {
        toast("mpv belum terinstall di DietPi. Memutar di Web Browser...", "error");
        await switchOutputMode("web");
        await playWebTracks(tracks, startIndex, startPosition, meta);
        return;
      }
      await playAlsaTracks(tracks, startIndex, startPosition, meta);
      return;
    }
    await playWebTracks(tracks, startIndex, startPosition, meta);
  }

  function scheduleWebRecovery(reason) {
    if (!state.web.autoNonstop || state.web.userStopped) return;
    if (state.web.retryTimer) return;
    const delayMs = Math.min(30000, 2000 * Math.pow(2, Math.min(state.web.retryAttempt, 4)));
    state.web.retryAttempt++;
    console.warn(`[Web 24/7] ${reason} — coba pulih dalam ${Math.round(delayMs / 1000)}s`);
    state.web.retryTimer = setTimeout(async () => {
      state.web.retryTimer = null;
      if (!state.web.autoNonstop || state.web.userStopped) return;
      if (state.web.consecutiveErrors >= 3 || state.web.queue.length === 0) {
        await playWebRandomPlaylist();
      } else {
        await playWebNext();
      }
    }, delayMs);
  }

  async function playAlsaRandomPlaylist() {
    if (!state.alsa.available) {
      toast("Speaker ALSA belum tersedia (mpv belum terinstall)", "error");
      return;
    }
    try {
      const res = await api("/api/alsa/random-playlist", { method: "POST" });
      state.alsa = res;
      if (res.currentPlaylistName) {
        toast(`∞ 24/7 Nonstop (ALSA): Memutar "${res.currentPlaylistName}"`, "success");
      }
      renderPlayerBar();
    } catch (err) {
      toast(`Gagal memulai random playlist ALSA: ${err.message}`, "error");
    }
  }

  async function playWebRandomPlaylist() {
    if (state.web.isTransitioning) return;
    state.web.isTransitioning = true;
    clearWebTimers();
    state.web.userStopped = false;
    try {
      if (state.web.currentSourceKey) {
        rememberWebSourceKey(state.web.currentSourceKey);
      } else if (state.web.currentPlaylistId) {
        rememberWebSourceKey(`pl:${state.web.currentPlaylistId}`);
      }
      const params = new URLSearchParams();
      params.set("source", state.web.nonstopSource || "playlists");
      if (state.web.recentSourceKeys.length > 0) {
        params.set("excludeKeys", state.web.recentSourceKeys.join(","));
      }
      const picked = await api(`/api/playlists/random?${params.toString()}`);
      if (!picked.tracks || picked.tracks.length === 0) {
        state.web.status = "stopped";
        renderPlayerBar();
        toast("Belum ada lagu di library untuk diputar", "info");
        return;
      }
      if (picked.cycleReset) {
        state.web.recentSourceKeys = [];
      }
      if (picked.sourceKey) {
        rememberWebSourceKey(picked.sourceKey);
      }
      const list = state.web.shuffle ? shuffleArray(picked.tracks) : picked.tracks;
      const plName = picked.label || picked.playlist?.name || "Random Library Mix";
      toast(`∞ 24/7 (${state.deviceLabel}): Memutar "${plName}"`, "success");
      await playWebTracks(list, 0, 0, {
        playlistId: picked.playlist?.id ?? null,
        playlistName: plName,
        sourceKey: picked.sourceKey ?? null,
      });
    } catch (err) {
      toast(`Gagal memuat random playlist: ${err.message}`, "error");
      scheduleWebRecovery("Failed fetching random playlist");
    } finally {
      state.web.isTransitioning = false;
    }
  }

  async function playRandomPlaylist() {
    if (state.outputMode === "alsa") {
      await playAlsaRandomPlaylist();
      return;
    }
    await playWebRandomPlaylist();
  }

  async function alsaToggleNonstop() {
    const next = !state.alsa.autoNonstop || state.alsa.repeat !== "off";
    try {
      const hadRepeat = state.alsa.repeat !== "off";
      state.alsa = await api("/api/alsa/nonstop", {
        method: "POST",
        body: JSON.stringify({ enabled: next }),
      });
      toast(
        next
          ? hadRepeat
            ? "∞ Mode 24/7 Nonstop AKTIF (ALSA) — Repeat dimatikan agar ganti playlist otomatis"
            : "∞ Mode 24/7 Nonstop AKTIF (ALSA) — tetap jalan 24/7 meski browser ditutup"
          : "Mode 24/7 Nonstop ALSA dimatikan",
        "success"
      );
      renderPlayerBar();
    } catch (err) {
      toast(err.message, "error");
    }
  }

  async function playerToggleNonstop() {
    if (state.outputMode === "alsa") {
      await alsaToggleNonstop();
      return;
    }

    if (state.web.autoNonstop && state.web.repeat !== "off") {
      state.web.repeat = "off";
      saveWebSessionState(true);
      toast("∞ Mode 24/7 Nonstop AKTIF — Repeat dimatikan agar otomatis ganti random playlist", "success");
      renderPlayerBar();
      return;
    }

    state.web.autoNonstop = !state.web.autoNonstop;
    localStorage.setItem("sambafy_nonstop", String(state.web.autoNonstop));
    if (state.web.autoNonstop && state.web.repeat !== "off") {
      state.web.repeat = "off";
      toast("∞ Mode 24/7 Nonstop AKTIF — Repeat dimatikan agar otomatis ganti random playlist", "success");
    } else {
      toast(
        state.web.autoNonstop
          ? `∞ Mode 24/7 Nonstop AKTIF (${state.deviceLabel}) — otomatis lanjut ke random playlist`
          : `Mode 24/7 Nonstop (${state.deviceLabel}) dimatikan`,
        "success"
      );
    }
    saveWebSessionState(true);
    syncWakeLock(state.web.status === "playing");
    renderPlayerBar();
  }

  async function alsaStop() {
    try {
      state.alsa = await api("/api/alsa/stop", { method: "POST" });
      toast("Playback ALSA dihentikan", "info");
      renderPlayerBar();
    } catch (err) {
      toast(err.message, "error");
    }
  }

  function stopWeb() {
    clearWebTimers();
    state.web.userStopped = true;
    state.web.consecutiveErrors = 0;
    state.web.retryAttempt = 0;
    audioEl.pause();
    try {
      audioEl.currentTime = 0;
    } catch {}
    state.web.position = 0;
    state.web.status = "stopped";
    syncWakeLock(false);
    saveWebSessionState(true);
    toast(`Playback ${state.deviceLabel} dihentikan`, "info");
    renderPlayerBar();
  }

  async function playerStop() {
    if (state.outputMode === "alsa") {
      await alsaStop();
      return;
    }
    stopWeb();
  }

  async function loadWebTrack(startPosition = 0, autoPlay = true) {
    const track = state.web.queue[state.web.currentIndex];
    if (!track) return;
    clearWebTimers();
    state.web.position = startPosition;
    state.web.duration = track.duration || 0;
    audioEl.src = `/api/stream/${track.id}`;
    audioEl.currentTime = startPosition;
    if (autoPlay) {
      try {
        await audioEl.play();
        state.web.status = "playing";
        state.web.consecutiveErrors = 0;
        state.web.retryAttempt = 0;
        syncWakeLock(true);
        saveWebSessionState(true);
        api(`/api/tracks/${track.id}/played`, {
          method: "POST",
          body: JSON.stringify({ outputMode: "web" }),
        }).catch(() => {});
      } catch (err) {
        if (err && err.name === "NotAllowedError") {
          state.web.status = "paused";
          syncWakeLock(false);
          toast("Klik tombol Play untuk memulai audio di browser", "info");
        } else if (state.web.autoNonstop && !state.web.userStopped) {
          state.web.consecutiveErrors++;
          scheduleWebRecovery(`audio.play failed (${err?.message || "unknown"})`);
        } else {
          state.web.status = "paused";
          syncWakeLock(false);
        }
      }
    } else {
      state.web.status = "paused";
      syncWakeLock(false);
    }
    renderPlayerBar();
  }

  async function alsaTogglePlayPause() {
    try {
      state.alsa = await api("/api/alsa/toggle", { method: "POST" });
      renderPlayerBar();
    } catch (err) {
      toast(err.message, "error");
    }
  }

  async function toggleWebPlayPause() {
    if (state.web.queue.length === 0) {
      if (state.currentViewTracks.length > 0) {
        await playWebTracks(state.currentViewTracks, 0);
      } else if (state.web.autoNonstop) {
        await playWebRandomPlaylist();
      }
      return;
    }

    if (audioEl.paused) {
      state.web.userStopped = false;
      if (!audioEl.src) {
        await loadWebTrack(state.web.position || 0, true);
      } else {
        await audioEl.play().catch(() => {});
        state.web.status = "playing";
        syncWakeLock(true);
        saveWebSessionState(true);
      }
    } else {
      clearWebTimers();
      state.web.userStopped = true;
      audioEl.pause();
      state.web.status = "paused";
      syncWakeLock(false);
      saveWebSessionState(true);
    }
    renderPlayerBar();
  }

  async function playerTogglePlay() {
    if (state.outputMode === "alsa") {
      await alsaTogglePlayPause();
      return;
    }
    await toggleWebPlayPause();
  }

  async function alsaNext() {
    try {
      state.alsa = await api("/api/alsa/next", { method: "POST" });
      renderPlayerBar();
    } catch (err) {
      toast(err.message, "error");
    }
  }

  async function playWebNext() {
    const q = state.web.queue;
    if (q.length === 0) {
      if (state.web.autoNonstop) await playWebRandomPlaylist();
      return;
    }
    state.web.userStopped = false;
    if (state.web.shuffle && q.length > 1) {
      state.web.playedIndices.add(state.web.currentIndex);
      const unplayed = [];
      for (let i = 0; i < q.length; i++) {
        if (!state.web.playedIndices.has(i)) unplayed.push(i);
      }
      if (unplayed.length > 0) {
        state.web.currentIndex = unplayed[Math.floor(Math.random() * unplayed.length)];
        state.web.playedIndices.add(state.web.currentIndex);
        await loadWebTrack(0, true);
        return;
      }
      if (state.web.autoNonstop && state.web.repeat !== "all") {
        await playWebRandomPlaylist();
        return;
      }
      state.web.playedIndices.clear();
      let nextIdx = state.web.currentIndex;
      while (nextIdx === state.web.currentIndex) {
        nextIdx = Math.floor(Math.random() * q.length);
      }
      state.web.currentIndex = nextIdx;
    } else if (state.web.currentIndex + 1 < q.length) {
      state.web.currentIndex++;
    } else if (state.web.repeat === "all") {
      state.web.currentIndex = 0;
    } else if (state.web.autoNonstop) {
      await playWebRandomPlaylist();
      return;
    } else {
      state.web.currentIndex = 0;
    }
    state.web.playedIndices.add(state.web.currentIndex);
    await loadWebTrack(0, true);
  }

  async function playerNext() {
    if (state.outputMode === "alsa") {
      await alsaNext();
      return;
    }
    await playWebNext();
  }

  async function playerPrev() {
    if (state.outputMode === "alsa") {
      try {
        state.alsa = await api("/api/alsa/prev", { method: "POST" });
        renderPlayerBar();
      } catch (err) {
        toast(err.message, "error");
      }
      return;
    }

    if (audioEl.currentTime > 4) {
      audioEl.currentTime = 0;
      return;
    }
    const q = state.web.queue;
    if (q.length === 0) return;
    state.web.currentIndex = (state.web.currentIndex - 1 + q.length) % q.length;
    await loadWebTrack(0, true);
  }

  async function playerSeek(seconds) {
    if (state.outputMode === "alsa") {
      state.alsa.position = seconds;
      try {
        state.alsa = await api("/api/alsa/seek", {
          method: "POST",
          body: JSON.stringify({ position: seconds }),
        });
      } catch {}
      renderPlayerBar();
      return;
    }
    audioEl.currentTime = seconds;
    state.web.position = seconds;
    renderPlayerBar();
  }

  async function alsaSetVolume(vol) {
    const v = Math.max(0, Math.min(100, Number(vol)));
    state.alsa.volume = v;
    state.alsa.muted = v === 0;
    renderPlayerBar();
    api("/api/alsa/volume", { method: "POST", body: JSON.stringify({ volume: v }) }).catch(() => {});
  }

  async function alsaToggleMute() {
    const next = !state.alsa.muted;
    try {
      state.alsa = await api("/api/alsa/mute", { method: "POST", body: JSON.stringify({ muted: next }) });
      renderPlayerBar();
    } catch (err) {
      toast(err.message, "error");
    }
  }

  async function playerSetVolume(vol) {
    const v = Math.max(0, Math.min(100, Number(vol)));
    if (state.outputMode === "alsa") {
      await alsaSetVolume(v);
      return;
    }
    state.web.volume = v;
    state.web.muted = v === 0;
    audioEl.volume = v / 100;
    audioEl.muted = false;
    localStorage.setItem("sambafy_vol", String(v));
    saveWebSessionState(true);
    renderPlayerBar();
  }

  async function playerToggleMute() {
    if (state.outputMode === "alsa") {
      await alsaToggleMute();
      return;
    }
    state.web.muted = !state.web.muted;
    audioEl.muted = state.web.muted;
    saveWebSessionState(true);
    renderPlayerBar();
  }

  async function playerToggleShuffle() {
    if (state.outputMode === "alsa") {
      state.alsa = await api("/api/alsa/shuffle", {
        method: "POST",
        body: JSON.stringify({ enabled: !state.alsa.shuffle }),
      });
      renderPlayerBar();
      return;
    }
    state.web.shuffle = !state.web.shuffle;
    saveWebSessionState(true);
    renderPlayerBar();
  }

  async function playerCycleRepeat() {
    const order = ["off", "all", "one"];
    const cur = getActivePlayer().repeat;
    const next = order[(order.indexOf(cur) + 1) % order.length];
    if (state.outputMode === "alsa") {
      state.alsa = await api("/api/alsa/repeat", { method: "POST", body: JSON.stringify({ mode: next }) });
      renderPlayerBar();
      return;
    }
    state.web.repeat = next;
    saveWebSessionState(true);
    renderPlayerBar();
  }

  async function alsaSetNonstopSource(source) {
    try {
      state.alsa = await api("/api/alsa/nonstop-source", {
        method: "POST",
        body: JSON.stringify({ source }),
      });
      const labels = {
        playlists: "Custom Playlists",
        folders: "Samba Folders",
        liked: "Liked Songs",
        all: "Semua Lagu",
      };
      toast(`Sumber Radio 24/7 ALSA: ${labels[source] || source}`, "success");
      renderPlayerBar();
    } catch (err) {
      toast(err.message, "error");
    }
  }

  async function setNonstopSource(source) {
    if (state.outputMode === "alsa") {
      await alsaSetNonstopSource(source);
      return;
    }
    state.web.nonstopSource = source;
    state.web.recentSourceKeys = [];
    localStorage.setItem("sambafy_nonstop_source", source);
    saveWebSessionState(true);
    const labels = {
      playlists: "Custom Playlists",
      folders: "Samba Folders",
      liked: "Liked Songs",
      all: "Semua Lagu",
    };
    toast(`Sumber Radio 24/7 (${state.deviceLabel}): ${labels[source] || source}`, "success");
    renderPlayerBar();
  }

  async function alsaToggleNormalize() {
    const next = !(state.alsa.normalize !== false);
    try {
      state.alsa = await api("/api/alsa/normalize", {
        method: "POST",
        body: JSON.stringify({ enabled: next }),
      });
      toast(
        next
          ? "⚖ Auto-Level Volume (ALSA) AKTIF — volume antar lagu diseimbangkan otomatis"
          : "Auto-Level Volume (ALSA) dimatikan",
        "success"
      );
      renderPlayerBar();
    } catch (err) {
      toast(err.message, "error");
    }
  }

  async function addToQueue(track) {
    if (state.outputMode === "alsa") {
      try {
        state.alsa = await api("/api/alsa/queue/add", {
          method: "POST",
          body: JSON.stringify({ trackId: track.id }),
        });
        toast(`Ditambahkan ke antrean ALSA: ${track.title}`, "success");
        renderPlayerBar();
      } catch (err) {
        toast(err.message, "error");
      }
      return;
    }
    state.web.queue.push(track);
    saveWebSessionState(true);
    toast(`Ditambahkan ke antrean ${state.deviceLabel}: ${track.title}`, "success");
    if (state.web.currentIndex === -1) {
      state.web.currentIndex = 0;
      await loadWebTrack(0, true);
    } else {
      renderPlayerBar();
    }
  }

  async function playNextInQueue(track) {
    if (state.outputMode === "alsa") {
      try {
        state.alsa = await api("/api/alsa/queue/next", {
          method: "POST",
          body: JSON.stringify({ trackId: track.id }),
        });
        toast(`Diputar berikutnya di ALSA: ${track.title}`, "success");
        renderPlayerBar();
      } catch (err) {
        toast(err.message, "error");
      }
      return;
    }
    if (state.web.queue.length === 0 || state.web.currentIndex < 0) {
      await playWebTracks([track], 0);
      return;
    }
    const insertIdx = Math.min(state.web.currentIndex + 1, state.web.queue.length);
    state.web.queue.splice(insertIdx, 0, track);
    const rebuilt = new Set();
    for (const p of state.web.playedIndices) {
      rebuilt.add(p >= insertIdx ? p + 1 : p);
    }
    state.web.playedIndices = rebuilt;
    saveWebSessionState(true);
    toast(`Diputar berikutnya (${state.deviceLabel}): ${track.title}`, "success");
    renderPlayerBar();
  }

  async function removeFromQueueAt(index) {
    if (state.outputMode === "alsa") {
      try {
        state.alsa = await api(`/api/alsa/queue/${index}`, { method: "DELETE" });
        renderPlayerBar();
      } catch (err) {
        toast(err.message, "error");
      }
      return;
    }
    if (index < 0 || index >= state.web.queue.length) return;
    const wasCurrent = index === state.web.currentIndex;
    const wasPlaying = state.web.status === "playing";
    state.web.queue.splice(index, 1);
    const rebuilt = new Set();
    for (const p of state.web.playedIndices) {
      if (p < index) rebuilt.add(p);
      else if (p > index) rebuilt.add(p - 1);
    }
    state.web.playedIndices = rebuilt;
    if (state.web.queue.length === 0) {
      state.web.currentIndex = -1;
      stopWeb();
      return;
    }
    if (wasCurrent) {
      state.web.currentIndex = Math.min(state.web.currentIndex, state.web.queue.length - 1);
      if (wasPlaying) await loadWebTrack(0, true);
    } else if (index < state.web.currentIndex) {
      state.web.currentIndex--;
    }
    saveWebSessionState(true);
    renderPlayerBar();
  }

  async function clearUpcomingQueue() {
    if (state.outputMode === "alsa") {
      try {
        state.alsa = await api("/api/alsa/queue/clear", {
          method: "POST",
          body: JSON.stringify({ keepCurrent: true }),
        });
        toast("Antrean berikutnya (ALSA) dikosongkan", "info");
        renderPlayerBar();
      } catch (err) {
        toast(err.message, "error");
      }
      return;
    }
    if (state.web.currentIndex >= 0 && state.web.currentIndex < state.web.queue.length) {
      const cur = state.web.queue[state.web.currentIndex];
      state.web.queue = [cur];
      state.web.currentIndex = 0;
      state.web.playedIndices = new Set([0]);
      saveWebSessionState(true);
      toast(`Antrean berikutnya (${state.deviceLabel}) dikosongkan`, "info");
      renderPlayerBar();
    }
  }

  // Independent per-session switching: NEVER stops or overwrites the other session!
  async function switchOutputMode(newMode) {
    if (newMode === state.outputMode) return;

    if (newMode === "alsa" && !state.alsa.available) {
      toast(state.alsa.error || "ALSA player (mpv) belum tersedia di server", "error");
      return;
    }

    state.outputMode = newMode;
    sessionStorage.setItem("sambafy_output_tab", newMode);
    localStorage.setItem("sambafy_output", newMode);

    if (newMode === "alsa") {
      toast(
        state.web.status === "playing"
          ? `Remote Speaker ALSA — lagu di ${state.deviceLabel} tetap jalan terpisah`
          : "Kontrol aktif: DietPi Speaker (ALSA 24/7)",
        "success"
      );
    } else {
      toast(
        state.alsa.status === "playing"
          ? `Mode ${state.deviceLabel} (Terpisah) — Speaker ALSA tetap jalan 24/7`
          : `Kontrol aktif: ${state.deviceLabel} (Session Browser Ini)`,
        "success"
      );
    }

    renderPlayerBar();
  }

  // Explicit optional Cast: Web -> ALSA
  async function castWebToAlsa() {
    if (!state.alsa.available) {
      toast(state.alsa.error || "Speaker ALSA belum tersedia", "error");
      return;
    }
    if (state.web.queue.length === 0 || state.web.currentIndex < 0) {
      toast("Belum ada lagu di session browser ini", "info");
      return;
    }
    const ok = await playAlsaTracks(
      state.web.queue,
      state.web.currentIndex,
      audioEl.currentTime || state.web.position || 0,
      {
        playlistId: state.web.currentPlaylistId,
        playlistName: state.web.currentPlaylistName,
      }
    );
    if (ok) {
      toast("Lagu dari HP/browser dikirim ke Speaker ALSA!", "success");
    }
  }

  // Explicit optional Sync: ALSA -> Web (WITHOUT pausing ALSA!)
  async function syncAlsaToWeb() {
    const alsaQueue = (state.alsa.queue || []).slice();
    const alsaIdx = state.alsa.currentIndex ?? -1;
    if (alsaQueue.length === 0 || alsaIdx < 0) {
      toast("Speaker ALSA belum memutar lagu", "info");
      return;
    }
    await switchOutputMode("web");
    await playWebTracks(alsaQueue, alsaIdx, state.alsa.position || 0, {
      playlistId: state.alsa.currentPlaylistId ?? null,
      playlistName: state.alsa.currentPlaylistName ?? null,
    });
    toast(`Ikut memutar lagu ALSA di ${state.deviceLabel} (ALSA tetap berjalan)`, "success");
  }

  // HTML5 Audio Events (ALWAYS runs for local Web session, even while viewing ALSA remote!)
  audioEl.addEventListener("timeupdate", () => {
    state.web.position = audioEl.currentTime || 0;
    if (Number.isFinite(audioEl.duration) && audioEl.duration > 0) {
      state.web.duration = audioEl.duration;
    }
    saveWebSessionState(false);
    if (state.outputMode === "web") renderPlayerBar();
  });

  audioEl.addEventListener("loadedmetadata", () => {
    state.web.consecutiveErrors = 0;
    state.web.retryAttempt = 0;
    if (Number.isFinite(audioEl.duration)) {
      state.web.duration = audioEl.duration;
      if (state.outputMode === "web") renderPlayerBar();
    }
  });

  audioEl.addEventListener("playing", () => {
    if (state.web.stallTimer) {
      clearTimeout(state.web.stallTimer);
      state.web.stallTimer = null;
    }
    state.web.consecutiveErrors = 0;
    state.web.retryAttempt = 0;
  });

  audioEl.addEventListener("stalled", () => {
    if (!state.web.autoNonstop || state.web.userStopped) return;
    if (state.web.stallTimer) return;
    state.web.stallTimer = setTimeout(() => {
      state.web.stallTimer = null;
      if (state.web.autoNonstop && !state.web.userStopped && !audioEl.paused) {
        state.web.consecutiveErrors++;
        scheduleWebRecovery("Audio stream stalled");
      }
    }, 15000);
  });

  audioEl.addEventListener("error", () => {
    if (state.web.userStopped) return;
    state.web.consecutiveErrors++;
    if (state.web.autoNonstop) {
      scheduleWebRecovery("Audio playback error");
    }
  });

  audioEl.addEventListener("ended", async () => {
    if (state.web.userStopped) return;
    if (state.web.repeat === "one") {
      audioEl.currentTime = 0;
      await audioEl.play().catch(() => {});
      return;
    }
    if (state.web.shuffle && state.web.queue.length > 1) {
      await playWebNext();
      return;
    }
    if (state.web.currentIndex + 1 < state.web.queue.length) {
      state.web.currentIndex++;
      state.web.playedIndices.add(state.web.currentIndex);
      await loadWebTrack(0, true);
    } else if (state.web.repeat === "all" && state.web.queue.length > 0) {
      state.web.currentIndex = 0;
      state.web.playedIndices = new Set([0]);
      await loadWebTrack(0, true);
    } else if (state.web.autoNonstop) {
      await playWebRandomPlaylist();
    } else {
      state.web.status = "stopped";
      state.web.userStopped = true;
      syncWakeLock(false);
      saveWebSessionState(true);
      renderPlayerBar();
    }
  });

  window.addEventListener("online", () => {
    if (state.web.autoNonstop && !state.web.userStopped && audioEl.paused) {
      toast(`Koneksi kembali pulih — melanjutkan session ${state.deviceLabel}...`, "info");
      if (state.web.queue.length > 0) {
        void loadWebTrack(state.web.position || 0, true);
      } else {
        void playWebRandomPlaylist();
      }
    }
  });

  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "visible" && state.web.status === "playing") {
      syncWakeLock(true);
    }
  });

  // ==================== WEBSOCKET REALTIME SYNC ====================
  function connectWs() {
    const proto = location.protocol === "https:" ? "wss:" : "ws:";
    const ws = new WebSocket(`${proto}//${location.host}/ws`);
    state.ws = ws;

    ws.onopen = () => {
      reportWebSessionToServer(true);
    };

    ws.onmessage = (evt) => {
      try {
        const msg = JSON.parse(evt.data);
        if (msg.type === "alsa_state") {
          state.alsa = msg.data;
          renderPlayerBar();
        } else if (msg.type === "sessions_update") {
          state.otherSessions = Array.isArray(msg.data) ? msg.data : [];
          renderOtherSessionsList();
        } else if (msg.type === "library_updated") {
          refreshHealth();
          refreshPlaylists();
          if (state.view !== "upload" && state.view !== "download") renderCurrentView();
        } else if (msg.type === "playlists_updated") {
          refreshPlaylists();
          if (state.view === "playlist") renderCurrentView();
        } else if (msg.type === "track_updated") {
          syncUpdatedTrack(msg.data);
        } else if (msg.type === "download_jobs") {
          state.downloadJobs = Array.isArray(msg.data) ? msg.data : [];
          updateDownloadBadge();
          if (state.view === "download") renderDownloadJobsList();
        } else if (msg.type === "download_update") {
          upsertDownloadJob(msg.data);
          updateDownloadBadge();
          if (state.view === "download") renderDownloadJobsList();
        }
      } catch {
        // ignore malformed message
      }
    };

    ws.onclose = () => {
      setTimeout(connectWs, 2500);
    };
  }

  function syncUpdatedTrack(updated) {
    if (!updated) return;
    const patchList = (list) => {
      if (!Array.isArray(list)) return;
      for (let i = 0; i < list.length; i++) {
        if (list[i].id === updated.id) list[i] = { ...list[i], ...updated };
      }
    };
    patchList(state.web.queue);
    patchList(state.alsa.queue);
    patchList(state.currentViewTracks);
    if (state.alsa.currentTrack?.id === updated.id) {
      state.alsa.currentTrack = { ...state.alsa.currentTrack, ...updated };
    }
    const rowBtn = $(`.track-row[data-track-id="${updated.id}"] .like-btn`);
    if (rowBtn) rowBtn.classList.toggle("liked", Boolean(updated.is_liked));
    renderPlayerBar();
    refreshHealth();
  }

  // ==================== NAVIGATION & VIEWS ====================
  async function navigate(view, param = "") {
    state.view = view;
    state.viewParam = param;
    closeMobileSidebar();

    $$(".nav-item").forEach((el) => el.classList.toggle("active", el.dataset.nav === view));
    $$(".playlist-nav-item").forEach((el) =>
      el.classList.toggle("active", view === "playlist" && String(el.dataset.playlistId) === String(param))
    );

    await renderCurrentView();
  }

  async function renderCurrentView() {
    const container = $("#view-container");
    try {
      if (state.view === "home") await renderHomeView(container);
      else if (state.view === "search") await renderSearchView(container);
      else if (state.view === "songs") await renderAllSongsView(container);
      else if (state.view === "folders") await renderFoldersView(container, state.viewParam || "");
      else if (state.view === "liked") await renderLikedView(container);
      else if (state.view === "playlists") await renderPlaylistsOverview(container);
      else if (state.view === "playlist") await renderPlaylistView(container, Number(state.viewParam));
      else if (state.view === "upload") await renderUploadView(container, state.viewParam || "");
      else if (state.view === "download") await renderDownloadView(container, state.viewParam || "");
    } catch (err) {
      container.innerHTML = `<div class="empty-state"><h3>Gagal memuat tampilan</h3><p>${escapeHtml(err.message)}</p></div>`;
    }
  }

  function greetingText() {
    const h = new Date().getHours();
    if (h < 11) return "Selamat Pagi";
    if (h < 15) return "Selamat Siang";
    if (h < 19) return "Selamat Sore";
    return "Selamat Malam";
  }

  function renderTrackTableHtml(tracks, opts = {}) {
    if (!tracks || tracks.length === 0) {
      return `<div class="empty-state"><h3>Belum ada lagu di sini</h3><p>Tambahkan lagu ke folder Samba <code>${escapeHtml(state.health?.musicDir || "/root/iamraf_share/music")}</code> atau upload langsung lewat menu Upload.</p></div>`;
    }

    const playingId = getActivePlayer().currentTrack?.id;
    const isPlaylist = Boolean(opts.playlistId);
    const rows = tracks
      .map((t, idx) => {
        const isPlaying = t.id === playingId;
        return `
          <tr class="track-row ${isPlaying ? "playing" : ""}" data-track-id="${t.id}" data-index="${idx}" ${isPlaylist ? 'draggable="true"' : ""}>
            <td class="track-num-col">${idx + 1}</td>
            <td>
              <div class="track-main">
                <div class="track-thumb">${coverImgHtml(t.cover_key)}</div>
                <div class="track-title-wrap">
                  <div class="track-title-text">${escapeHtml(t.title)}</div>
                  <div class="track-artist-text">${escapeHtml(t.artist)}</div>
                </div>
              </div>
            </td>
            <td class="track-album-col">${escapeHtml(t.album)}</td>
            <td class="track-folder-col"><span class="folder-chip">${escapeHtml(t.folder || "/")}</span></td>
            <td class="track-actions-col">
              ${
                isPlaylist
                  ? `<span class="pl-reorder-btns">
                      <button class="pl-reorder-btn" data-action="move-up" data-index="${idx}" ${idx === 0 ? "disabled" : ""} title="Pindah ke atas">↑</button>
                      <button class="pl-reorder-btn" data-action="move-down" data-index="${idx}" ${idx === tracks.length - 1 ? "disabled" : ""} title="Pindah ke bawah">↓</button>
                    </span>`
                  : ""
              }
              <button class="icon-btn like-btn ${t.is_liked ? "liked" : ""}" data-action="like" data-id="${t.id}" title="Like">
                <svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2"><path d="M20.84 4.61a5.5 5.5 0 0 0-7.78 0L12 5.67l-1.06-1.06a5.5 5.5 0 0 0-7.78 7.78l1.06 1.06L12 21.23l7.78-7.78 1.06-1.06a5.5 5.5 0 0 0 0-7.78z"/></svg>
              </button>
              <button class="icon-btn" data-action="menu" data-id="${t.id}" title="Opsi lainnya">
                <svg viewBox="0 0 24 24" width="16" height="16" fill="currentColor"><circle cx="5" cy="12" r="2"/><circle cx="12" cy="12" r="2"/><circle cx="19" cy="12" r="2"/></svg>
              </button>
            </td>
            <td class="track-dur-col">${formatDuration(t.duration)}</td>
          </tr>
        `;
      })
      .join("");

    return `
      <table class="track-table" ${opts.playlistId ? `data-playlist-id="${opts.playlistId}"` : ""}>
        <thead>
          <tr>
            <th class="track-num-col">#</th>
            <th>Title</th>
            <th class="track-album-col">Album</th>
            <th class="track-folder-col">Folder</th>
            <th class="track-actions-col"></th>
            <th class="track-dur-col">⏱</th>
          </tr>
        </thead>
        <tbody>${rows}</tbody>
      </table>
    `;
  }

  function bindTrackTableEvents(container, tracks, opts = {}) {
    state.currentViewTracks = tracks;
    $$(".track-row", container).forEach((row) => {
      row.addEventListener("click", (e) => {
        if (e.target.closest("button")) return;
        const idx = Number(row.dataset.index);
        playTracks(tracks, idx, 0, {
          playlistId: opts.playlistId ?? null,
          playlistName: opts.playlistName ?? null,
        });
      });
    });

    $$('[data-action="like"]', container).forEach((btn) => {
      btn.addEventListener("click", async (e) => {
        e.stopPropagation();
        const id = Number(btn.dataset.id);
        await toggleLike(id);
      });
    });

    $$('[data-action="menu"]', container).forEach((btn) => {
      btn.addEventListener("click", (e) => {
        e.stopPropagation();
        const id = Number(btn.dataset.id);
        const track = tracks.find((t) => t.id === id);
        if (track) openTrackContextMenu(e, track, opts);
      });
    });

    if (opts.playlistId) {
      const reorderAndSave = async (fromIdx, toIdx) => {
        if (fromIdx === toIdx || toIdx < 0 || toIdx >= tracks.length) return;
        const copy = tracks.slice();
        const [moved] = copy.splice(fromIdx, 1);
        copy.splice(toIdx, 0, moved);
        await api(`/api/playlists/${opts.playlistId}/reorder`, {
          method: "PUT",
          body: JSON.stringify({ trackIds: copy.map((t) => t.id) }),
        });
        renderCurrentView();
      };

      $$('[data-action="move-up"]', container).forEach((btn) => {
        btn.addEventListener("click", (e) => {
          e.stopPropagation();
          const idx = Number(btn.dataset.index);
          reorderAndSave(idx, idx - 1);
        });
      });

      $$('[data-action="move-down"]', container).forEach((btn) => {
        btn.addEventListener("click", (e) => {
          e.stopPropagation();
          const idx = Number(btn.dataset.index);
          reorderAndSave(idx, idx + 1);
        });
      });

      let dragSrcIdx = -1;
      $$(".track-row[draggable='true']", container).forEach((row) => {
        row.addEventListener("dragstart", (e) => {
          dragSrcIdx = Number(row.dataset.index);
          row.classList.add("dragging");
          e.dataTransfer?.setData("text/plain", String(dragSrcIdx));
        });
        row.addEventListener("dragend", () => {
          row.classList.remove("dragging");
          $$(".track-row.drag-over", container).forEach((r) => r.classList.remove("drag-over"));
        });
        row.addEventListener("dragover", (e) => {
          e.preventDefault();
          row.classList.add("drag-over");
        });
        row.addEventListener("dragleave", () => row.classList.remove("drag-over"));
        row.addEventListener("drop", (e) => {
          e.preventDefault();
          row.classList.remove("drag-over");
          const targetIdx = Number(row.dataset.index);
          if (dragSrcIdx >= 0 && dragSrcIdx !== targetIdx) {
            reorderAndSave(dragSrcIdx, targetIdx);
          }
        });
      });
    }
  }

  async function renderHomeView(container) {
    const data = await api("/api/home");
    const missingBanner =
      state.health && !state.health.musicDirExists
        ? `<div class="notice-banner">Folder Samba <strong>${escapeHtml(state.health.musicDir)}</strong> belum ditemukan di server ini. Pastikan folder Samba sudah di-mount atau upload lagu untuk membuatnya otomatis.</div>`
        : "";

    const quickItems = [
      {
        title: "Liked Songs",
        art: `<div class="quick-card-art" style="background:linear-gradient(135deg,#450af5,#1db954);color:#fff">♥</div>`,
        onClick: "liked",
      },
      {
        title: `All Songs (${data.stats.total_tracks})`,
        art: `<div class="quick-card-art" style="background:linear-gradient(135deg,#1db954,#14532d);color:#000">♫</div>`,
        onClick: "songs",
      },
      ...data.playlists.slice(0, 4).map((pl) => ({
        title: pl.name,
        art: `<div class="quick-card-art">${coverImgHtml(pl.cover_key || pl.cover_keys?.[0])}</div>`,
        onClick: `playlist:${pl.id}`,
      })),
    ];

    const renderTrackCards = (list, sectionKey) =>
      `<div class="card-grid">
        ${list
          .map(
            (t, idx) => `
          <div class="media-card" data-play-section="${sectionKey}" data-idx="${idx}">
            <div class="media-card-art">
              ${coverImgHtml(t.cover_key)}
              <button class="card-play-fab" aria-label="Play">
                <svg viewBox="0 0 24 24" width="20" height="20" fill="currentColor"><path d="M8 5v14l11-7z"/></svg>
              </button>
            </div>
            <div class="media-card-title">${escapeHtml(t.title)}</div>
            <div class="media-card-sub">${escapeHtml(t.artist)}</div>
          </div>`
          )
          .join("")}
      </div>`;

    const folderCards =
      data.folders.length > 0
        ? `
      <div class="section-heading">
        <h2>Samba Folders</h2>
        <button class="btn-secondary" data-jump="folders">Lihat semua</button>
      </div>
      <div class="card-grid">
        ${data.folders
          .map(
            (f) => `
          <div class="media-card" data-open-folder="${escapeHtml(f.folder)}">
            <div class="media-card-art">
              ${coverImgHtml(f.cover_key, "folder")}
              <button class="card-play-fab" data-play-folder="${escapeHtml(f.folder)}" aria-label="Play Folder">
                <svg viewBox="0 0 24 24" width="20" height="20" fill="currentColor"><path d="M8 5v14l11-7z"/></svg>
              </button>
            </div>
            <div class="media-card-title">${escapeHtml(f.folder || "Root (music/)")}</div>
            <div class="media-card-sub">${f.track_count} lagu • ${formatTotalDuration(f.total_duration)}</div>
          </div>`
          )
          .join("")}
      </div>`
        : "";

    const activeSrc = getActivePlayer().nonstopSource || "playlists";
    container.innerHTML = `
      ${missingBanner}
      <div class="section-heading">
        <h2>${greetingText()}</h2>
        <div style="display:flex;align-items:center;gap:8px;flex-wrap:wrap">
          <button id="btn-home-radio" class="btn-primary" style="padding:7px 15px;font-size:12.5px">🎲 Radio 24/7 Nonstop</button>
          <select id="home-radio-source" class="compact-select" title="Pilih sumber lagu untuk Radio 24/7">
            <option value="playlists" ${activeSrc === "playlists" ? "selected" : ""}>Sumber: Playlists</option>
            <option value="folders" ${activeSrc === "folders" ? "selected" : ""}>Sumber: Folders</option>
            <option value="liked" ${activeSrc === "liked" ? "selected" : ""}>Sumber: Liked</option>
            <option value="all" ${activeSrc === "all" ? "selected" : ""}>Sumber: Semua Lagu</option>
          </select>
          <span style="color:var(--text-secondary);font-size:13px">${data.stats.total_tracks} lagu • ${formatTotalDuration(data.stats.total_duration)} • ${formatBytes(data.stats.total_size)}</span>
        </div>
      </div>

      <div class="quick-grid">
        ${quickItems
          .map(
            (item) => `
          <div class="quick-card" data-quick="${escapeHtml(item.onClick)}">
            ${item.art}
            <div class="quick-card-title">${escapeHtml(item.title)}</div>
          </div>`
          )
          .join("")}
      </div>

      ${
        data.recentlyPlayed.length > 0
          ? `<div class="section-heading"><h2>Baru Saja Diputar</h2></div>${renderTrackCards(data.recentlyPlayed, "recent")}`
          : ""
      }

      ${
        data.topPlayed.length > 0
          ? `<div class="section-heading"><h2>Sering Diputar</h2></div>${renderTrackCards(data.topPlayed, "top")}`
          : ""
      }

      ${folderCards}

      ${
        data.recentAdded.length > 0
          ? `<div class="section-heading"><h2>Baru Ditambahkan</h2><button class="btn-secondary" data-jump="songs">Lihat semua</button></div>${renderTrackCards(data.recentAdded, "added")}`
          : `<div class="empty-state"><h3>Library masih kosong</h3><p>Masukkan file MP3/FLAC/M4A/WAV ke <code>${escapeHtml(state.health?.musicDir || "/root/iamraf_share/music")}</code> lalu klik <strong>Rescan Library</strong>, atau upload langsung lewat menu Upload.</p><div style="margin-top:16px"><button class="btn-primary" data-jump="upload">Upload Musik Sekarang</button></div></div>`
      }
    `;

    const sections = {
      recent: data.recentlyPlayed,
      top: data.topPlayed,
      added: data.recentAdded,
    };

    $("#btn-home-radio", container)?.addEventListener("click", () => playRandomPlaylist());
    $("#home-radio-source", container)?.addEventListener("change", (e) => setNonstopSource(e.target.value));

    $$("[data-quick]", container).forEach((el) => {
      el.addEventListener("click", () => {
        const target = el.dataset.quick;
        if (target.startsWith("playlist:")) navigate("playlist", target.split(":")[1]);
        else navigate(target);
      });
    });

    $$("[data-jump]", container).forEach((el) => {
      el.addEventListener("click", () => navigate(el.dataset.jump));
    });

    $$("[data-play-section]", container).forEach((el) => {
      el.addEventListener("click", () => {
        const list = sections[el.dataset.playSection] || [];
        playTracks(list, Number(el.dataset.idx));
      });
    });

    $$("[data-open-folder]", container).forEach((el) => {
      el.addEventListener("click", (e) => {
        const playBtn = e.target.closest("[data-play-folder]");
        const folderPath = el.dataset.openFolder;
        if (playBtn) {
          e.stopPropagation();
          playFolder(folderPath);
        } else {
          navigate("folders", folderPath);
        }
      });
    });
  }

  async function playFolder(folderPath, shuffle = false) {
    const res = await api(`/api/tracks?folder=${encodeURIComponent(folderPath)}&recursive=true&sort=folder`);
    if (res.tracks.length === 0) {
      toast("Tidak ada lagu di folder ini", "info");
      return;
    }
    let list = res.tracks;
    if (shuffle) list = shuffleArray(list);
    await playTracks(list, 0);
  }

  async function renderSearchView(container) {
    const q = state.searchQuery.trim();
    const res = q
      ? await api(`/api/tracks?search=${encodeURIComponent(q)}&limit=300`)
      : { tracks: [], total: 0 };

    container.innerHTML = `
      <div class="section-heading">
        <h2>${q ? `Hasil pencarian "${escapeHtml(q)}" (${res.total})` : "Cari Musik di Samba"}</h2>
      </div>
      ${
        !q
          ? `<div class="empty-state"><h3>Ketik judul lagu, artis, album, atau nama folder</h3><p>Gunakan kotak pencarian di atas (shortcut keyboard: <code>/</code>)</p></div>`
          : renderTrackTableHtml(res.tracks)
      }
    `;
    if (q) bindTrackTableEvents(container, res.tracks);
  }

  async function renderAllSongsView(container) {
    const res = await api(`/api/tracks?sort=${encodeURIComponent(state.sort)}&limit=1000`);
    const totalDur = res.tracks.reduce((sum, t) => sum + (t.duration || 0), 0);

    container.innerHTML = `
      <div class="hero-header">
        <div class="hero-art">
          <svg viewBox="0 0 24 24" width="68" height="68" fill="#000"><path d="M12 3v10.55c-.59-.34-1.27-.55-2-.55-2.21 0-4 1.79-4 4s1.79 4 4 4 4-1.79 4-4V7h4V3h-6z"/></svg>
        </div>
        <div class="hero-info">
          <div class="hero-type">Library</div>
          <h1 class="hero-title">All Songs</h1>
          <div class="hero-meta">${res.total} lagu • ${formatTotalDuration(totalDur)}</div>
        </div>
      </div>

      <div class="action-bar">
        <button id="btn-play-all" class="btn-primary">▶ Play All</button>
        <button id="btn-shuffle-all" class="btn-secondary">🔀 Shuffle</button>
        <select id="songs-sort" class="select-input songs-sort-select">
          <option value="artist" ${state.sort === "artist" ? "selected" : ""}>Urutkan: Artis & Album</option>
          <option value="title" ${state.sort === "title" ? "selected" : ""}>Urutkan: Judul A-Z</option>
          <option value="recent" ${state.sort === "recent" ? "selected" : ""}>Urutkan: Terbaru</option>
          <option value="played" ${state.sort === "played" ? "selected" : ""}>Urutkan: Sering Diputar</option>
          <option value="folder" ${state.sort === "folder" ? "selected" : ""}>Urutkan: Folder Samba</option>
        </select>
      </div>

      ${renderTrackTableHtml(res.tracks)}
    `;

    bindTrackTableEvents(container, res.tracks);
    $("#btn-play-all", container)?.addEventListener("click", () => playTracks(res.tracks, 0));
    $("#btn-shuffle-all", container)?.addEventListener("click", () => {
      playTracks(shuffleArray(res.tracks), 0);
    });
    $("#songs-sort", container)?.addEventListener("change", (e) => {
      state.sort = e.target.value;
      renderAllSongsView(container);
    });
  }

  async function renderFoldersView(container, currentPath) {
    const data = await api(`/api/folders?path=${encodeURIComponent(currentPath)}`);
    state.allFolders = data.allFolders || [""];

    const breadcrumbHtml = data.breadcrumbs
      .map(
        (b, i) => `
        ${i > 0 ? `<span style="color:var(--text-muted)">/</span>` : ""}
        <button class="breadcrumb-item ${i === data.breadcrumbs.length - 1 ? "current" : ""}" data-crumb="${escapeHtml(b.path)}">
          ${escapeHtml(b.name)}
        </button>`
      )
      .join("");

    const subfoldersHtml =
      data.subfolders.length > 0
        ? `
      <div class="section-heading"><h2>Subfolders</h2></div>
      <div class="card-grid" style="margin-bottom:24px">
        ${data.subfolders
          .map(
            (sf) => `
          <div class="media-card" data-open-folder="${escapeHtml(sf.path)}">
            <div class="media-card-art">
              ${coverImgHtml(sf.cover_key, "folder")}
              <button class="card-play-fab" data-play-folder="${escapeHtml(sf.path)}" aria-label="Play Folder">
                <svg viewBox="0 0 24 24" width="20" height="20" fill="currentColor"><path d="M8 5v14l11-7z"/></svg>
              </button>
            </div>
            <div class="media-card-title">${escapeHtml(sf.name)}</div>
            <div class="media-card-sub">${sf.track_count} lagu</div>
          </div>`
          )
          .join("")}
      </div>`
        : "";

    container.innerHTML = `
      <div class="section-heading">
        <h2>Samba Folder Browser</h2>
      </div>
      <div class="breadcrumbs">${breadcrumbHtml}</div>

      <div class="action-bar">
        <button id="btn-play-folder" class="btn-primary" ${data.recursiveTrackCount === 0 ? "disabled" : ""}>
          ▶ Play Folder (${data.recursiveTrackCount})
        </button>
        <button id="btn-shuffle-folder" class="btn-secondary" ${data.recursiveTrackCount === 0 ? "disabled" : ""}>
          🔀 Shuffle Folder
        </button>
        <button id="btn-save-folder-pl" class="btn-secondary" ${data.recursiveTrackCount === 0 ? "disabled" : ""}>
          ＋ Simpan ke Playlist
        </button>
        <button id="btn-new-folder" class="btn-secondary">+ Folder Baru</button>
        <button id="btn-upload-here" class="btn-secondary">⬆ Upload ke Folder Ini</button>
      </div>

      ${subfoldersHtml}

      <div class="section-heading"><h2>Lagu di Folder Ini (${data.tracks.length})</h2></div>
      ${renderTrackTableHtml(data.tracks)}
    `;

    bindTrackTableEvents(container, data.tracks);

    $$("[data-crumb]", container).forEach((el) => {
      el.addEventListener("click", () => navigate("folders", el.dataset.crumb));
    });

    $$("[data-open-folder]", container).forEach((el) => {
      el.addEventListener("click", (e) => {
        const playBtn = e.target.closest("[data-play-folder]");
        const fp = el.dataset.openFolder;
        if (playBtn) {
          e.stopPropagation();
          playFolder(fp);
        } else {
          navigate("folders", fp);
        }
      });
    });

    $("#btn-play-folder", container)?.addEventListener("click", () => playFolder(currentPath, false));
    $("#btn-shuffle-folder", container)?.addEventListener("click", () => playFolder(currentPath, true));
    $("#btn-save-folder-pl", container)?.addEventListener("click", () => openSaveFolderToPlaylistModal(currentPath));
    $("#btn-upload-here", container)?.addEventListener("click", () => navigate("upload", currentPath));
    $("#btn-new-folder", container)?.addEventListener("click", () => openCreateFolderModal(currentPath));
  }

  async function renderLikedView(container) {
    const res = await api("/api/tracks?liked=true&sort=liked");
    const totalDur = res.tracks.reduce((sum, t) => sum + (t.duration || 0), 0);

    container.innerHTML = `
      <div class="hero-header">
        <div class="hero-art liked-art">
          <svg viewBox="0 0 24 24" width="68" height="68" fill="#fff"><path d="M12 21.35l-1.45-1.32C5.4 15.36 2 12.28 2 8.5 2 5.42 4.42 3 7.5 3c1.74 0 3.41.81 4.5 2.09C13.09 3.81 14.76 3 16.5 3 19.58 3 22 5.42 22 8.5c0 3.78-3.4 6.86-8.55 11.54L12 21.35z"/></svg>
        </div>
        <div class="hero-info">
          <div class="hero-type">Playlist</div>
          <h1 class="hero-title">Liked Songs</h1>
          <div class="hero-meta">${res.total} lagu disukai • ${formatTotalDuration(totalDur)}</div>
        </div>
      </div>
      <div class="action-bar">
        <button id="btn-play-liked" class="btn-primary" ${res.tracks.length === 0 ? "disabled" : ""}>▶ Play</button>
        <button id="btn-shuffle-liked" class="btn-secondary" ${res.tracks.length === 0 ? "disabled" : ""}>🔀 Shuffle</button>
      </div>
      ${renderTrackTableHtml(res.tracks)}
    `;

    bindTrackTableEvents(container, res.tracks);
    $("#btn-play-liked", container)?.addEventListener("click", () => playTracks(res.tracks, 0));
    $("#btn-shuffle-liked", container)?.addEventListener("click", () => {
      playTracks(shuffleArray(res.tracks), 0);
    });
  }

  function playlistCardArtHtml(pl) {
    if (pl.cover_key) {
      return `<img src="/api/covers/${encodeURIComponent(pl.cover_key)}" alt="" loading="lazy" />`;
    }
    const covers = pl.cover_keys || [];
    if (covers.length >= 4) {
      return `<div class="mosaic-sm">${covers.slice(0, 4).map((k) => `<img src="/api/covers/${encodeURIComponent(k)}" alt="" loading="lazy" />`).join("")}</div>`;
    }
    if (covers.length >= 1) {
      return `<img src="/api/covers/${encodeURIComponent(covers[0])}" alt="" loading="lazy" />`;
    }
    return `<svg viewBox="0 0 24 24" width="44" height="44" fill="currentColor" style="color:#1db954"><path d="M15 6H3v2h12V6zm0 4H3v2h12v-2zM3 16h8v-2H3v2zM17 6v8.18c-.31-.11-.65-.18-1-.18-1.66 0-3 1.34-3 3s1.34 3 3 3 3-1.34 3-3V8h3V6h-5z"/></svg>`;
  }

  async function renderPlaylistsOverview(container) {
    const playlists = await api("/api/playlists");
    state.playlists = playlists;

    container.innerHTML = `
      <div class="section-heading">
        <h2>Custom Playlists (${playlists.length})</h2>
        <div style="display:flex;gap:8px;flex-wrap:wrap">
          <button id="btn-overview-radio" class="btn-secondary">🎲 Putar Random 24/7</button>
          <button id="btn-overview-new-pl" class="btn-primary">＋ Buat Playlist Baru</button>
        </div>
      </div>
      ${
        playlists.length === 0
          ? `<div class="empty-state">
              <h3>Belum ada custom playlist</h3>
              <p>Buat playlist pilihanmu sendiri (misal: Santai Malam, Kerja Fokus, Roadtrip) lalu pilih lagu-lagu favoritmu sekaligus.</p>
              <div style="margin-top:18px"><button id="btn-empty-new-pl" class="btn-primary">＋ Buat Playlist Pertama</button></div>
            </div>`
          : `<div class="card-grid">
              ${playlists
                .map(
                  (pl) => `
                <div class="media-card" data-open-pl="${pl.id}">
                  <div class="media-card-art">
                    ${playlistCardArtHtml(pl)}
                    <button class="card-play-fab" data-play-pl="${pl.id}" aria-label="Play Playlist">
                      <svg viewBox="0 0 24 24" width="20" height="20" fill="currentColor"><path d="M8 5v14l11-7z"/></svg>
                    </button>
                  </div>
                  <div class="media-card-title">${escapeHtml(pl.name)}</div>
                  <div class="media-card-sub">${pl.track_count || 0} lagu • ${formatTotalDuration(pl.total_duration)}</div>
                </div>`
                )
                .join("")}
            </div>`
      }
    `;

    $("#btn-overview-radio", container)?.addEventListener("click", () => playRandomPlaylist());
    $("#btn-overview-new-pl", container)?.addEventListener("click", () => openPlaylistModal());
    $("#btn-empty-new-pl", container)?.addEventListener("click", () => openPlaylistModal());

    $$("[data-open-pl]", container).forEach((card) => {
      card.addEventListener("click", async (e) => {
        const playBtn = e.target.closest("[data-play-pl]");
        const plId = Number(card.dataset.openPl);
        if (playBtn) {
          e.stopPropagation();
          const detail = await api(`/api/playlists/${plId}`);
          if (detail.tracks?.length) {
            playTracks(detail.tracks, 0, 0, { playlistId: detail.id, playlistName: detail.name });
          } else {
            toast("Playlist ini masih kosong", "info");
          }
        } else {
          navigate("playlist", String(plId));
        }
      });
    });
  }

  async function renderPlaylistView(container, playlistId) {
    const pl = await api(`/api/playlists/${playlistId}`);
    const covers = pl.cover_keys || [];
    let artHtml = `<svg viewBox="0 0 24 24" width="64" height="64" fill="#000"><path d="M15 6H3v2h12V6zm0 4H3v2h12v-2zM3 16h8v-2H3v2zM17 6v8.18c-.31-.11-.65-.18-1-.18-1.66 0-3 1.34-3 3s1.34 3 3 3 3-1.34 3-3V8h3V6h-5z"/></svg>`;
    let artClass = "hero-art hero-art-editable";
    if (pl.cover_key) {
      artHtml = `<img src="/api/covers/${encodeURIComponent(pl.cover_key)}" style="width:100%;height:100%;object-fit:cover" alt="" />`;
    } else if (covers.length >= 4) {
      artClass = "hero-art hero-art-editable mosaic";
      artHtml = covers.slice(0, 4).map((k) => `<img src="/api/covers/${encodeURIComponent(k)}" alt="" />`).join("");
    } else if (covers.length >= 1) {
      artHtml = `<img src="/api/covers/${encodeURIComponent(covers[0])}" style="width:100%;height:100%;object-fit:cover" alt="" />`;
    }

    container.innerHTML = `
      <div class="hero-header">
        <div id="pl-cover-trigger" class="${artClass}" title="Klik untuk ganti cover custom playlist">
          ${artHtml}
          <div class="hero-art-overlay">
            <span>🖼 Ganti Cover</span>
          </div>
          <input id="pl-cover-input" type="file" accept="image/jpeg,image/png,image/webp" class="hidden" />
        </div>
        <div class="hero-info">
          <div class="hero-type">Custom Playlist</div>
          <h1 class="hero-title">${escapeHtml(pl.name)}</h1>
          ${pl.description ? `<p style="color:var(--text-secondary);margin-bottom:6px">${escapeHtml(pl.description)}</p>` : ""}
          <div class="hero-meta">${pl.tracks.length} lagu • ${formatTotalDuration(pl.total_duration)}</div>
        </div>
      </div>
      <div class="action-bar">
        <button id="btn-play-pl" class="btn-primary" ${pl.tracks.length === 0 ? "disabled" : ""}>▶ Play</button>
        <button id="btn-add-tracks-pl" class="btn-primary" style="background:#fff;color:#000">＋ Tambah Lagu</button>
        <button id="btn-shuffle-pl" class="btn-secondary" ${pl.tracks.length === 0 ? "disabled" : ""}>🔀 Shuffle</button>
        <button id="btn-edit-pl" class="btn-secondary">✏️ Edit Info</button>
        ${pl.cover_key ? `<button id="btn-reset-cover-pl" class="btn-secondary">Reset Cover</button>` : ""}
        <button id="btn-del-pl" class="btn-danger">Hapus Playlist</button>
      </div>
      ${
        pl.tracks.length === 0
          ? `<div class="empty-state">
              <h3>Playlist ini masih kosong</h3>
              <p>Klik tombol <strong>＋ Tambah Lagu</strong> di atas untuk mencari dan memilih banyak lagu sekaligus dari library Samba.</p>
            </div>`
          : renderTrackTableHtml(pl.tracks, { playlistId: pl.id })
      }
    `;

    if (pl.tracks.length > 0) {
      bindTrackTableEvents(container, pl.tracks, { playlistId: pl.id, playlistName: pl.name });
    }
    $("#btn-play-pl", container)?.addEventListener("click", () =>
      playTracks(pl.tracks, 0, 0, { playlistId: pl.id, playlistName: pl.name })
    );
    $("#btn-add-tracks-pl", container)?.addEventListener("click", () => openAddTracksToPlaylistModal(pl));
    $("#btn-shuffle-pl", container)?.addEventListener("click", () => {
      playTracks(shuffleArray(pl.tracks), 0, 0, {
        playlistId: pl.id,
        playlistName: pl.name,
      });
    });
    $("#btn-edit-pl", container)?.addEventListener("click", () => openPlaylistModal(pl));
    $("#btn-reset-cover-pl", container)?.addEventListener("click", async () => {
      await api(`/api/playlists/${pl.id}/cover`, { method: "DELETE" });
      toast("Cover playlist dikembalikan ke otomatis", "success");
      refreshPlaylists();
      renderCurrentView();
    });
    $("#btn-del-pl", container)?.addEventListener("click", async () => {
      if (!confirm(`Hapus playlist "${pl.name}"? (File lagu di Samba tidak ikut terhapus)`)) return;
      await api(`/api/playlists/${pl.id}`, { method: "DELETE" });
      toast("Playlist dihapus", "success");
      await refreshPlaylists();
      navigate("playlists");
    });

    const coverTrigger = $("#pl-cover-trigger", container);
    const coverInput = $("#pl-cover-input", container);
    coverTrigger.addEventListener("click", () => coverInput.click());
    coverInput.addEventListener("change", async () => {
      const file = coverInput.files?.[0];
      if (!file) return;
      const fd = new FormData();
      fd.append("cover", file);
      try {
        await api(`/api/playlists/${pl.id}/cover`, { method: "POST", body: fd });
        toast("Cover playlist diperbarui!", "success");
        await refreshPlaylists();
        renderCurrentView();
      } catch (err) {
        toast(`Gagal upload cover: ${err.message}`, "error");
      }
    });
  }

  async function renderUploadView(container, initialFolder = "") {
    const folderData = await api("/api/folders").catch(() => ({ allFolders: [""] }));
    state.allFolders = folderData.allFolders || [""];
    state.uploadFiles = [];

    container.innerHTML = `
      <div class="upload-panel">
        <div class="section-heading">
          <h2>Upload Musik ke Folder Samba</h2>
        </div>
        <p style="color:var(--text-secondary);margin-bottom:18px">
          File akan disimpan langsung ke <code>${escapeHtml(state.health?.musicDir || "/root/iamraf_share/music")}</code> dan otomatis di-index metadata + cover art-nya.
        </p>

        <div id="upload-dropzone" class="dropzone">
          <svg viewBox="0 0 24 24" width="44" height="44" fill="none" stroke="currentColor" stroke-width="1.6" style="color:var(--accent);margin-bottom:10px"><path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/><polyline points="17 8 12 3 7 8"/><line x1="12" y1="3" x2="12" y2="15"/></svg>
          <h3>Tarik & lepas file musik di sini</h3>
          <p style="color:var(--text-secondary);margin-top:6px">atau klik untuk memilih file (MP3, FLAC, WAV, M4A, OGG, OPUS, AAC)</p>
          <input id="upload-input" type="file" multiple accept="audio/*,.mp3,.flac,.wav,.ogg,.opus,.m4a,.aac,.wma" class="hidden" />
        </div>

        <div class="form-field">
          <label for="upload-folder-input">Folder Tujuan (kosongkan untuk root / ketik subfolder baru seperti <code>Pop/Indonesia</code>)</label>
          <input id="upload-folder-input" class="text-input" list="folder-suggestions" value="${escapeHtml(initialFolder)}" placeholder="Contoh: Rock/Classic atau kosong untuk root" />
          <datalist id="folder-suggestions">
            ${state.allFolders.map((f) => `<option value="${escapeHtml(f)}"></option>`).join("")}
          </datalist>
        </div>

        <div id="upload-file-list" class="upload-file-list"></div>

        <div class="action-bar" style="margin-top:20px">
          <button id="btn-start-upload" class="btn-primary" disabled>Upload File</button>
          <button id="btn-clear-upload" class="btn-secondary">Reset</button>
          <span id="upload-status" style="color:var(--text-secondary);font-size:13px"></span>
        </div>
      </div>
    `;

    const dropzone = $("#upload-dropzone", container);
    const input = $("#upload-input", container);
    const listEl = $("#upload-file-list", container);
    const startBtn = $("#btn-start-upload", container);
    const statusEl = $("#upload-status", container);

    const renderSelectedFiles = () => {
      startBtn.disabled = state.uploadFiles.length === 0;
      startBtn.textContent = state.uploadFiles.length > 0 ? `Upload ${state.uploadFiles.length} File` : "Upload File";
      listEl.innerHTML = state.uploadFiles
        .map(
          (f) => `<div class="upload-file-item"><span>${escapeHtml(f.name)}</span><span style="color:var(--text-secondary)">${formatBytes(f.size)}</span></div>`
        )
        .join("");
    };

    dropzone.addEventListener("click", () => input.click());
    input.addEventListener("change", () => {
      state.uploadFiles = [...state.uploadFiles, ...Array.from(input.files || [])];
      input.value = "";
      renderSelectedFiles();
    });

    dropzone.addEventListener("dragover", (e) => {
      e.preventDefault();
      dropzone.classList.add("dragover");
    });
    dropzone.addEventListener("dragleave", () => dropzone.classList.remove("dragover"));
    dropzone.addEventListener("drop", (e) => {
      e.preventDefault();
      dropzone.classList.remove("dragover");
      state.uploadFiles = [...state.uploadFiles, ...Array.from(e.dataTransfer?.files || [])];
      renderSelectedFiles();
    });

    $("#btn-clear-upload", container).addEventListener("click", () => {
      state.uploadFiles = [];
      statusEl.textContent = "";
      renderSelectedFiles();
    });

    startBtn.addEventListener("click", async () => {
      if (state.uploadFiles.length === 0) return;
      startBtn.disabled = true;
      statusEl.textContent = "Mengupload dan mengekstrak metadata...";
      const fd = new FormData();
      fd.append("folder", $("#upload-folder-input", container).value.trim());
      for (const f of state.uploadFiles) {
        fd.append("files", f);
      }
      try {
        const res = await api("/api/tracks/upload", { method: "POST", body: fd });
        toast(`Berhasil upload ${res.count} lagu!`, "success");
        if (res.errors?.length) {
          toast(`Sebagian gagal: ${res.errors[0]}`, "error");
        }
        state.uploadFiles = [];
        renderSelectedFiles();
        statusEl.textContent = `Selesai! ${res.count} lagu ditambahkan ke library.`;
        refreshHealth();
      } catch (err) {
        toast(`Upload gagal: ${err.message}`, "error");
        statusEl.textContent = `Error: ${err.message}`;
        startBtn.disabled = false;
      }
    });
  }

  // ==================== YOUTUBE DOWNLOAD VIEW ====================
  function upsertDownloadJob(job) {
    if (!job || !job.id) return;
    const prev = state.downloadJobs.find((j) => j.id === job.id);
    if (prev && prev.status !== "completed" && job.status === "completed") {
      toast(`Download selesai: ${job.title}`, "success");
    } else if (prev && prev.status !== "failed" && job.status === "failed") {
      toast(`Download gagal: ${job.error || job.title}`, "error");
    }
    const idx = state.downloadJobs.findIndex((j) => j.id === job.id);
    if (idx >= 0) state.downloadJobs[idx] = job;
    else state.downloadJobs.unshift(job);
  }

  function updateDownloadBadge() {
    const activeCount = state.downloadJobs.filter((j) =>
      ["queued", "downloading", "converting", "indexing"].includes(j.status)
    ).length;
    const badge = $("#sidebar-dl-count");
    if (!badge) return;
    badge.textContent = String(activeCount);
    badge.classList.toggle("hidden", activeCount === 0);
  }

  function renderDownloadJobsList() {
    const host = $("#dl-jobs-list");
    if (!host) return;

    const activeCount = state.downloadJobs.filter((j) =>
      ["queued", "downloading", "converting", "indexing"].includes(j.status)
    ).length;
    const doneCount = state.downloadJobs.filter((j) => j.status === "completed").length;
    const failCount = state.downloadJobs.filter((j) => j.status === "failed").length;

    const statsEl = $("#dl-jobs-stats");
    if (statsEl) {
      statsEl.textContent =
        state.downloadJobs.length > 0
          ? `Aktif: ${activeCount} • Selesai: ${doneCount}${failCount ? ` • Gagal: ${failCount}` : ""}`
          : "";
    }
    const cancelAllBtn = $("#btn-dl-cancel-all");
    if (cancelAllBtn) cancelAllBtn.classList.toggle("hidden", activeCount === 0);
    const clearDoneBtn = $("#btn-dl-clear-done");
    if (clearDoneBtn) clearDoneBtn.classList.toggle("hidden", doneCount + failCount === 0 && state.downloadJobs.every((j) => j.status !== "cancelled"));

    if (!state.downloadJobs || state.downloadJobs.length === 0) {
      host.innerHTML = `<div class="empty-state" style="padding:36px 16px"><p>Belum ada riwayat download YouTube di sesi ini.</p></div>`;
      return;
    }

    host.innerHTML = state.downloadJobs
      .map((job) => {
        const isActive = ["queued", "downloading", "converting", "indexing"].includes(job.status);
        const canPlay = job.status === "completed" && Array.isArray(job.tracks) && job.tracks.length > 0;
        const pct = Math.max(0, Math.min(100, Number(job.progress || 0)));
        return `
          <div class="dl-job-card" data-job-id="${escapeHtml(job.id)}">
            <div class="dl-job-top">
              <div class="dl-job-info">
                <div class="dl-job-title">${job.isSearchQuery ? "🔎 " : ""}${escapeHtml(job.title)}</div>
                <div class="dl-job-sub">
                  ${job.artist ? `${escapeHtml(job.artist)} • ` : ""}
                  Folder: <strong>${escapeHtml(job.folder || "/")}</strong> • ${escapeHtml(job.format.toUpperCase())}
                  ${job.categoryLabel ? `<span class="dl-cat-pill">✨ ${escapeHtml(job.categoryLabel)}</span>` : ""}
                </div>
              </div>
              <div class="dl-job-actions">
                <span class="dl-status-badge ${escapeHtml(job.status)}">${escapeHtml(job.status)}</span>
                ${canPlay ? `<button class="btn-primary" style="padding:6px 13px;font-size:12px" data-dl-play="${escapeHtml(job.id)}">▶ Putar</button>` : ""}
                ${isActive ? `<button class="btn-danger" style="padding:5px 11px;font-size:12px" data-dl-cancel="${escapeHtml(job.id)}">Batal</button>` : `<button class="icon-btn-sm" data-dl-remove="${escapeHtml(job.id)}" title="Hapus dari daftar">✕</button>`}
              </div>
            </div>
            <div class="dl-progress-track">
              <div class="dl-progress-fill ${job.status === "failed" ? "failed" : ""}" style="width:${pct}%"></div>
            </div>
            <div class="dl-job-sub">
              ${escapeHtml(job.error || job.message || "")}
            </div>
          </div>
        `;
      })
      .join("");

    $$("[data-dl-play]", host).forEach((btn) => {
      btn.addEventListener("click", () => {
        const job = state.downloadJobs.find((j) => j.id === btn.dataset.dlPlay);
        if (job?.tracks?.length) playTracks(job.tracks, 0);
      });
    });

    $$("[data-dl-cancel]", host).forEach((btn) => {
      btn.addEventListener("click", async () => {
        await api(`/api/yt/jobs/${encodeURIComponent(btn.dataset.dlCancel)}/cancel`, { method: "POST" }).catch(() => {});
      });
    });

    $$("[data-dl-remove]", host).forEach((btn) => {
      btn.addEventListener("click", async () => {
        await api(`/api/yt/jobs/${encodeURIComponent(btn.dataset.dlRemove)}`, { method: "DELETE" }).catch(() => {});
      });
    });
  }

  async function renderDownloadView(container, initialFolder = "") {
    const [statusRes, folderData] = await Promise.all([
      api("/api/yt/status"),
      api("/api/folders").catch(() => ({ allFolders: [""] })),
    ]);
    state.downloadCaps = statusRes;
    state.downloadJobs = statusRes.jobs || [];
    state.allFolders = folderData.allFolders || [""];
    state.downloadPreview = null;
    updateDownloadBadge();

    const defaultFolder = initialFolder || "YouTube";
    const playlistOptionsHtml = `
      <option value="">Otomatis sesuai kategori saja</option>
      ${state.playlists.map((p) => `<option value="${p.id}">+ ${escapeHtml(p.name)} (${p.track_count || 0})</option>`).join("")}
    `;
    const missingBanner = !statusRes.available
      ? `
        <div class="notice-banner">
          <strong>Tool download belum lengkap di server (${escapeHtml(statusRes.missingTools.join(", "))}).</strong>
          Jalankan perintah ini di terminal DietPi agar fitur YouTube Download aktif:
          <div class="dl-code-box">${escapeHtml(statusRes.installHint)}</div>
        </div>`
      : "";

    container.innerHTML = `
      <div class="dl-panel">
        <div class="section-heading">
          <h2>Download &amp; Bulk Import Musik</h2>
        </div>

        <div class="dl-tool-pills">
          <span class="tool-pill ${statusRes.ytdlp ? "ok" : "missing"}">yt-dlp: ${statusRes.ytdlp ? "Siap" : "Belum terinstall"}</span>
          <span class="tool-pill ${statusRes.ffmpeg ? "ok" : "missing"}">ffmpeg: ${statusRes.ffmpeg ? "Siap" : "Belum terinstall"}</span>
        </div>

        ${missingBanner}

        <div class="dl-card">
          <div class="dl-tabs">
            <button type="button" id="tab-dl-bulk" class="dl-tab-btn active">📦 Bulk / Banyak Lagu</button>
            <button type="button" id="tab-dl-single" class="dl-tab-btn">🎵 Single Link + Cek Info</button>
          </div>

          <!-- BULK DOWNLOAD FORM -->
          <form id="yt-batch-form">
            <div class="form-field" style="margin-top:0">
              <label for="yt-batch-input">Paste Banyak Link YouTube, Link Playlist, ATAU Daftar Judul Lagu (1 baris = 1 item)</label>
              <textarea
                id="yt-batch-input"
                class="text-input dl-batch-textarea"
                placeholder="Contoh (boleh campur link playlist, link video, dan judul lagu):&#10;https://www.youtube.com/playlist?list=...&#10;https://www.youtube.com/watch?v=...&#10;Sheila On 7 - Dan&#10;Tulus - Hati-Hati di Jalan&#10;Denny Caknan - Cundamani"
              ></textarea>
              <div class="dl-batch-hint">
                <span>Link playlist otomatis mengunduh semua isinya • Judul teks otomatis dicari di YouTube</span>
                <span id="yt-batch-count" class="dl-count-badge">0 item</span>
              </div>
            </div>

            <div class="dl-options-grid">
              <div class="form-field" style="margin-top:0">
                <label for="yt-batch-playlist">Juga Masukkan ke Playlist</label>
                <select id="yt-batch-playlist" class="select-input">
                  ${playlistOptionsHtml}
                </select>
              </div>

              <div class="form-field" style="margin-top:0">
                <label for="yt-batch-format">Format Audio</label>
                <select id="yt-batch-format" class="select-input">
                  <option value="mp3" selected>MP3 (Paling Kompatibel)</option>
                  <option value="m4a">M4A / AAC</option>
                  <option value="opus">OPUS (Ukuran Kecil)</option>
                  <option value="flac">FLAC (Lossless)</option>
                </select>
              </div>

              <div class="form-field" style="margin-top:0">
                <label for="yt-batch-quality">Kualitas Audio</label>
                <select id="yt-batch-quality" class="select-input">
                  <option value="0" selected>Terbaik (~320 kbps)</option>
                  <option value="192K">Tinggi (192 kbps)</option>
                  <option value="128K">Hemat (128 kbps)</option>
                </select>
              </div>

              <div class="form-field" style="margin-top:0">
                <label for="yt-batch-folder">Folder Default (jika Auto-Kategori off)</label>
                <input id="yt-batch-folder" class="text-input" list="yt-folder-list" value="${escapeHtml(defaultFolder)}" placeholder="Contoh: YouTube" />
              </div>
            </div>

            <label class="dl-checkbox-row">
              <input id="yt-batch-autocat" type="checkbox" checked />
              <span>✨ <strong>Auto-Kategorisasi &amp; Rapikan</strong> — otomatis bersihkan nama file/judul, pindah ke folder kategori (Pop, Dangdut, Barat, Indie, Old, dll.), &amp; masukkan ke Custom Playlist kategori</span>
            </label>

            <label class="dl-checkbox-row">
              <input id="yt-batch-skip" type="checkbox" checked />
              <span>Lewati otomatis video/lagu yang sudah pernah diunduh sebelumnya (anti-duplikat)</span>
            </label>

            <div class="action-bar" style="margin-top:18px;margin-bottom:0">
              <button type="submit" id="btn-yt-batch-start" class="btn-primary">⬇ Mulai Bulk Download</button>
              <button type="button" id="btn-yt-batch-clear" class="btn-secondary">Bersihkan Teks</button>
            </div>
          </form>

          <!-- SINGLE DOWNLOAD FORM -->
          <form id="yt-download-form" class="hidden">
            <div class="form-field" style="margin-top:0">
              <label for="yt-url-input">Link YouTube / YouTube Music atau Judul Lagu</label>
              <div class="dl-url-row">
                <input id="yt-url-input" class="text-input" type="text" required placeholder="https://www.youtube.com/watch?v=... atau ketik Artis - Judul" />
                <button type="button" id="btn-yt-preview" class="btn-secondary">Cek Info</button>
              </div>
            </div>

            <div id="yt-preview-box" class="hidden"></div>

            <div class="form-field">
              <label for="yt-filename-input">Nama File / Judul Custom (opsional — kosongkan untuk pakai judul asli YouTube)</label>
              <div class="dl-url-row">
                <input id="yt-filename-input" class="text-input" placeholder="Contoh: Sheila On 7 - Dan (tanpa ekstensi .mp3)" />
                <button type="button" id="btn-yt-clean-name" class="btn-secondary" title="Hapus embel-embel seperti (Official Video), (Lyrics), dll.">✨ Bersihkan</button>
              </div>
            </div>

            <div class="dl-options-grid">
              <div class="form-field" style="margin-top:0">
                <label for="yt-folder-input">Simpan ke Folder Samba</label>
                <input id="yt-folder-input" class="text-input" list="yt-folder-list" value="${escapeHtml(defaultFolder)}" placeholder="Contoh: YouTube atau kosong (root)" />
                <datalist id="yt-folder-list">
                  <option value="YouTube"></option>
                  ${state.allFolders.map((f) => `<option value="${escapeHtml(f)}"></option>`).join("")}
                </datalist>
              </div>

              <div class="form-field" style="margin-top:0">
                <label for="yt-single-playlist">Juga Masukkan ke Playlist</label>
                <select id="yt-single-playlist" class="select-input">
                  ${playlistOptionsHtml}
                </select>
              </div>

              <div class="form-field" style="margin-top:0">
                <label for="yt-format-select">Format Audio</label>
                <select id="yt-format-select" class="select-input">
                  <option value="mp3" selected>MP3 (Paling Kompatibel)</option>
                  <option value="m4a">M4A / AAC</option>
                  <option value="opus">OPUS (Ukuran Kecil)</option>
                  <option value="flac">FLAC (Lossless)</option>
                </select>
              </div>

              <div class="form-field" style="margin-top:0">
                <label for="yt-quality-select">Kualitas Audio</label>
                <select id="yt-quality-select" class="select-input">
                  <option value="0" selected>Terbaik (~320 kbps)</option>
                  <option value="192K">Tinggi (192 kbps)</option>
                  <option value="128K">Hemat (128 kbps)</option>
                </select>
              </div>
            </div>

            <label class="dl-checkbox-row">
              <input id="yt-playlist-check" type="checkbox" />
              <span>Download seluruh isi playlist jika link berupa YouTube Playlist</span>
            </label>

            <label class="dl-checkbox-row">
              <input id="yt-single-autocat" type="checkbox" checked />
              <span>✨ Auto-Kategorisasi &amp; rapikan ke folder + playlist kategori</span>
            </label>

            <label class="dl-checkbox-row">
              <input id="yt-single-skip" type="checkbox" checked />
              <span>Lewati otomatis jika sudah pernah diunduh sebelumnya</span>
            </label>

            <div class="action-bar" style="margin-top:18px;margin-bottom:0">
              <button type="submit" id="btn-yt-start" class="btn-primary">⬇ Download ke Folder Samba</button>
              <span style="font-size:12px;color:var(--text-secondary)">Otomatis ekstrak cover art &amp; metadata via ffmpeg lalu masuk library</span>
            </div>
          </form>
        </div>

        <div class="section-heading">
          <div>
            <h2>Antrean &amp; Riwayat Download</h2>
            <div id="dl-jobs-stats" style="font-size:12px;color:var(--text-secondary);margin-top:2px"></div>
          </div>
          <div class="dl-jobs-header-actions">
            <button type="button" id="btn-dl-cancel-all" class="btn-danger hidden" style="padding:6px 12px;font-size:12px">Batalkan Semua</button>
            <button type="button" id="btn-dl-clear-done" class="btn-secondary hidden" style="padding:6px 12px;font-size:12px">Bersihkan Selesai</button>
          </div>
        </div>
        <div id="dl-jobs-list" class="dl-jobs-list"></div>
      </div>
    `;

    renderDownloadJobsList();

    // Tab switching
    const tabBulk = $("#tab-dl-bulk", container);
    const tabSingle = $("#tab-dl-single", container);
    const batchForm = $("#yt-batch-form", container);
    const singleForm = $("#yt-download-form", container);

    tabBulk.addEventListener("click", () => {
      tabBulk.classList.add("active");
      tabSingle.classList.remove("active");
      batchForm.classList.remove("hidden");
      singleForm.classList.add("hidden");
    });
    tabSingle.addEventListener("click", () => {
      tabSingle.classList.add("active");
      tabBulk.classList.remove("active");
      singleForm.classList.remove("hidden");
      batchForm.classList.add("hidden");
    });

    // Batch input counter
    const batchInput = $("#yt-batch-input", container);
    const batchCount = $("#yt-batch-count", container);
    const batchStartBtn = $("#btn-yt-batch-start", container);
    const countBatchLines = () => {
      const lines = batchInput.value
        .split(/\r?\n/)
        .map((l) => l.trim())
        .filter((l) => l.length >= 2 && !l.startsWith("#"));
      const unique = new Set(lines.map((l) => l.toLowerCase())).size;
      batchCount.textContent = `${unique} item`;
      batchStartBtn.textContent = unique > 0 ? `⬇ Mulai Bulk Download (${unique} Item)` : "⬇ Mulai Bulk Download";
      return unique;
    };
    batchInput.addEventListener("input", countBatchLines);
    $("#btn-yt-batch-clear", container).addEventListener("click", () => {
      batchInput.value = "";
      countBatchLines();
    });

    batchForm.addEventListener("submit", async (e) => {
      e.preventDefault();
      const raw = batchInput.value.trim();
      if (!raw) {
        toast("Paste minimal 1 link atau judul lagu terlebih dahulu", "info");
        return;
      }
      batchStartBtn.disabled = true;
      try {
        const plVal = $("#yt-batch-playlist", container).value;
        const res = await api("/api/yt/batch", {
          method: "POST",
          body: JSON.stringify({
            items: raw,
            folder: $("#yt-batch-folder", container).value.trim(),
            format: $("#yt-batch-format", container).value,
            quality: $("#yt-batch-quality", container).value,
            autoCategorize: $("#yt-batch-autocat", container).checked,
            targetPlaylistId: plVal ? Number(plVal) : null,
            skipExisting: $("#yt-batch-skip", container).checked,
          }),
        });
        for (const job of res.jobs || []) {
          upsertDownloadJob(job);
        }
        updateDownloadBadge();
        renderDownloadJobsList();
        toast(`${res.count} item dimasukkan ke antrean download!`, "success");
        batchInput.value = "";
        countBatchLines();
      } catch (err) {
        toast(err.message, "error");
      } finally {
        batchStartBtn.disabled = false;
      }
    });

    // Clear finished / Cancel all jobs
    $("#btn-dl-clear-done", container).addEventListener("click", async () => {
      const res = await api("/api/yt/jobs/clear", { method: "POST" }).catch(() => null);
      if (res) {
        state.downloadJobs = res.jobs || [];
        updateDownloadBadge();
        renderDownloadJobsList();
        toast(`${res.removed} riwayat dibersihkan`, "info");
      }
    });
    $("#btn-dl-cancel-all", container).addEventListener("click", async () => {
      if (!confirm("Batalkan semua antrean download yang sedang berjalan/menunggu?")) return;
      const res = await api("/api/yt/jobs/cancel-all", { method: "POST" }).catch(() => null);
      if (res) {
        state.downloadJobs = res.jobs || [];
        updateDownloadBadge();
        renderDownloadJobsList();
        toast(`${res.cancelled} antrean dibatalkan`, "info");
      }
    });

    const urlInput = $("#yt-url-input", container);
    const filenameInput = $("#yt-filename-input", container);
    const previewBtn = $("#btn-yt-preview", container);
    const previewBox = $("#yt-preview-box", container);

    $("#btn-yt-clean-name", container).addEventListener("click", () => {
      if (!filenameInput.value.trim()) return;
      filenameInput.value = cleanMusicTitle(filenameInput.value);
    });

    previewBtn.addEventListener("click", async () => {
      const url = urlInput.value.trim();
      if (!url || !/^https?:\/\//i.test(url)) {
        toast("Cek Info hanya untuk link URL https://... (judul teks bisa langsung klik Download)", "info");
        return;
      }
      previewBtn.disabled = true;
      previewBtn.textContent = "Memeriksa...";
      try {
        const info = await api("/api/yt/info", {
          method: "POST",
          body: JSON.stringify({ url }),
        });
        state.downloadPreview = info;
        previewBox.classList.remove("hidden");
        previewBox.innerHTML = `
          <div class="dl-preview">
            ${info.thumbnail ? `<img class="dl-preview-thumb" src="${escapeHtml(info.thumbnail)}" alt="" />` : ""}
            <div class="dl-preview-meta">
              <div class="dl-preview-title">${escapeHtml(info.title)}</div>
              <div class="dl-preview-sub">
                ${escapeHtml(info.channel)}
                ${info.isPlaylist ? ` • Playlist (${info.entryCount} item)` : info.duration ? ` • ${formatDuration(info.duration)}` : ""}
              </div>
            </div>
          </div>
        `;
        if (!info.isPlaylist) {
          filenameInput.value = cleanMusicTitle(info.title) || info.title;
        } else {
          filenameInput.value = "";
          $("#yt-playlist-check", container).checked = true;
        }
      } catch (err) {
        toast(`Gagal cek info: ${err.message}`, "error");
      } finally {
        previewBtn.disabled = false;
        previewBtn.textContent = "Cek Info";
      }
    });

    singleForm.addEventListener("submit", async (e) => {
      e.preventDefault();
      const url = urlInput.value.trim();
      if (!url) return;
      const startBtn = $("#btn-yt-start", container);
      startBtn.disabled = true;
      try {
        const plVal = $("#yt-single-playlist", container).value;
        const job = await api("/api/yt/download", {
          method: "POST",
          body: JSON.stringify({
            url,
            folder: $("#yt-folder-input", container).value.trim(),
            format: $("#yt-format-select", container).value,
            quality: $("#yt-quality-select", container).value,
            allowPlaylist: $("#yt-playlist-check", container).checked,
            autoCategorize: $("#yt-single-autocat", container).checked,
            targetPlaylistId: plVal ? Number(plVal) : null,
            skipExisting: $("#yt-single-skip", container).checked,
            customFilename: filenameInput.value.trim() || undefined,
            title: state.downloadPreview?.webpageUrl === url ? state.downloadPreview.title : undefined,
            artist: state.downloadPreview?.webpageUrl === url ? state.downloadPreview.channel : undefined,
            thumbnail: state.downloadPreview?.webpageUrl === url ? state.downloadPreview.thumbnail : undefined,
          }),
        });
        upsertDownloadJob(job);
        updateDownloadBadge();
        renderDownloadJobsList();
        toast("Download dimasukkan ke antrean!", "success");
        urlInput.value = "";
        filenameInput.value = "";
        previewBox.classList.add("hidden");
        previewBox.innerHTML = "";
        state.downloadPreview = null;
      } catch (err) {
        toast(err.message, "error");
      } finally {
        startBtn.disabled = false;
      }
    });
  }

  // ==================== QUEUE DRAWER ====================
  function renderQueueDrawer() {
    const p = getActivePlayer();
    const el = $("#queue-content");
    const src = p.nonstopSource || "playlists";

    const headerControls = `
      <div style="font-size:12px;color:var(--text-secondary);padding:0 4px 10px;display:flex;flex-direction:column;gap:8px">
        <div>
          Output: <strong style="color:${state.outputMode === "alsa" ? "var(--accent)" : "#fff"}">${state.outputMode === "alsa" ? "DietPi Speaker (ALSA)" : `${escapeHtml(state.deviceLabel)} (Web)`}</strong>
          ${p.autoNonstop ? ` • <strong style="color:var(--accent)">∞ 24/7 Nonstop</strong>` : ""}
        </div>
        ${p.currentPlaylistName ? `<div>Sumber aktif: <strong style="color:#fff">${escapeHtml(p.currentPlaylistName)}</strong></div>` : ""}
        <div class="queue-controls-row">
          <select id="queue-source-select" class="compact-select" title="Sumber Radio 24/7">
            <option value="playlists" ${src === "playlists" ? "selected" : ""}>Playlists</option>
            <option value="folders" ${src === "folders" ? "selected" : ""}>Folders</option>
            <option value="liked" ${src === "liked" ? "selected" : ""}>Liked</option>
            <option value="all" ${src === "all" ? "selected" : ""}>Semua</option>
          </select>
          <button id="btn-queue-random-pl" class="btn-secondary" style="padding:6px 11px;font-size:12px">🎲 Random</button>
          ${p.queue && p.queue.length > 1 ? `<button id="btn-queue-clear" class="btn-danger" style="padding:6px 11px;font-size:12px">🗑 Kosongkan</button>` : ""}
        </div>
      </div>
    `;

    if (!p.queue || p.queue.length === 0) {
      el.innerHTML = `${headerControls}<div class="empty-state" style="padding:26px 10px"><p>Antrean kosong</p></div>`;
      $("#btn-queue-random-pl", el)?.addEventListener("click", () => playRandomPlaylist());
      $("#queue-source-select", el)?.addEventListener("change", (e) => setNonstopSource(e.target.value));
      return;
    }

    const cur = p.currentTrack;
    const afterCurrent = [];
    const beforeCurrent = [];
    for (let idx = 0; idx < p.queue.length; idx++) {
      if (idx === p.currentIndex) continue;
      if (idx > p.currentIndex) afterCurrent.push({ t: p.queue[idx], idx });
      else beforeCurrent.push({ t: p.queue[idx], idx });
    }
    const upcoming = [...afterCurrent, ...beforeCurrent];

    el.innerHTML = `
      ${headerControls}
      ${
        cur
          ? `<div class="queue-section-label">Now Playing</div>
             <div class="queue-item active">
               <div class="track-thumb">${coverImgHtml(cur.cover_key)}</div>
               <div class="track-title-wrap">
                 <div class="track-title-text">${escapeHtml(cur.title)}</div>
                 <div class="track-artist-text">${escapeHtml(cur.artist)}</div>
               </div>
             </div>`
          : ""
      }
      <div class="queue-section-label">Next in Queue (${upcoming.length})</div>
      ${upcoming
        .map(
          ({ t, idx }) => `
        <div class="queue-item" data-queue-idx="${idx}">
          <div class="track-thumb">${coverImgHtml(t.cover_key)}</div>
          <div class="track-title-wrap">
            <div class="track-title-text">${escapeHtml(t.title)}</div>
            <div class="track-artist-text">${escapeHtml(t.artist)}</div>
          </div>
          <button class="queue-remove-btn" type="button" data-queue-remove="${idx}" title="Hapus dari antrean">✕</button>
        </div>`
        )
        .join("")}
    `;

    $("#btn-queue-random-pl", el)?.addEventListener("click", () => playRandomPlaylist());
    $("#queue-source-select", el)?.addEventListener("change", (e) => setNonstopSource(e.target.value));
    $("#btn-queue-clear", el)?.addEventListener("click", () => clearUpcomingQueue());

    $$("[data-queue-remove]", el).forEach((btn) => {
      btn.addEventListener("click", (e) => {
        e.stopPropagation();
        removeFromQueueAt(Number(btn.dataset.queueRemove));
      });
    });

    $$("[data-queue-idx]", el).forEach((row) => {
      row.addEventListener("click", (e) => {
        if (e.target.closest("[data-queue-remove]")) return;
        const idx = Number(row.dataset.queueIdx);
        playTracks(p.queue, idx, 0, {
          playlistId: p.currentPlaylistId,
          playlistName: p.currentPlaylistName,
        });
      });
    });
  }

  // ==================== ACTIONS & MODALS ====================
  async function toggleLike(trackId) {
    try {
      const updated = await api(`/api/tracks/${trackId}/like`, { method: "POST" });
      syncUpdatedTrack(updated);
      if (state.view === "liked") renderCurrentView();
    } catch (err) {
      toast(err.message, "error");
    }
  }

  function openTrackContextMenu(evt, track, opts = {}) {
    const menu = $("#context-menu");
    const playlistItems =
      state.playlists.length > 0
        ? state.playlists
            .map(
              (pl) => `<button class="ctx-item" data-ctx="add-pl" data-pl-id="${pl.id}">+ ${escapeHtml(pl.name)}</button>`
            )
            .join("")
        : `<div style="padding:6px 12px;font-size:12px;color:var(--text-muted)">Belum ada playlist</div>`;

    menu.innerHTML = `
      <button class="ctx-item" data-ctx="play-now">▶ Putar Sekarang</button>
      <button class="ctx-item" data-ctx="play-next">⏭ Putar Berikutnya (Play Next)</button>
      ${
        state.outputMode === "alsa"
          ? `<button class="ctx-item" data-ctx="play-web">📱 Putar di ${escapeHtml(state.deviceLabel)} (Terpisah)</button>`
          : state.alsa.available
            ? `<button class="ctx-item" data-ctx="play-alsa">🔊 Putar di Speaker ALSA</button>`
            : ""
      }
      <button class="ctx-item" data-ctx="queue">＋ Tambah ke Antrean</button>
      <button class="ctx-item" data-ctx="like">${track.is_liked ? "💔 Hapus dari Liked" : "💚 Tambah ke Liked"}</button>
      <button class="ctx-item" data-ctx="rename">✏️ Rename / Edit Info</button>
      ${opts.playlistId ? `<button class="ctx-item" data-ctx="remove-pl">✕ Hapus dari Playlist Ini</button>` : ""}
      <div class="ctx-divider"></div>
      <div class="ctx-sublabel">Tambah ke Playlist</div>
      ${playlistItems}
      <div class="ctx-divider"></div>
      <a class="ctx-item" href="/api/download/${track.id}" download style="text-decoration:none;color:inherit">⬇ Download File</a>
      <button class="ctx-item danger" data-ctx="delete">🗑 Hapus File dari Samba</button>
    `;

    menu.classList.remove("hidden");
    const mw = menu.offsetWidth || 220;
    const mh = menu.offsetHeight || 280;
    const x = Math.min(evt.clientX, window.innerWidth - mw - 12);
    const y = Math.min(evt.clientY, window.innerHeight - mh - 12);
    menu.style.left = `${Math.max(8, x)}px`;
    menu.style.top = `${Math.max(8, y)}px`;

    menu.onclick = async (e) => {
      const btn = e.target.closest("[data-ctx]");
      if (!btn) return;
      const action = btn.dataset.ctx;
      closeContextMenu();

      if (action === "play-now") {
        const idx = state.currentViewTracks.findIndex((t) => t.id === track.id);
        await playTracks(
          state.currentViewTracks.length ? state.currentViewTracks : [track],
          Math.max(0, idx),
          0,
          { playlistId: opts.playlistId ?? null, playlistName: opts.playlistName ?? null }
        );
      } else if (action === "play-next") {
        await playNextInQueue(track);
      } else if (action === "play-web") {
        const idx = state.currentViewTracks.findIndex((t) => t.id === track.id);
        await switchOutputMode("web");
        await playWebTracks(
          state.currentViewTracks.length ? state.currentViewTracks : [track],
          Math.max(0, idx),
          0,
          { playlistId: opts.playlistId ?? null, playlistName: opts.playlistName ?? null }
        );
      } else if (action === "play-alsa") {
        const idx = state.currentViewTracks.findIndex((t) => t.id === track.id);
        const ok = await playAlsaTracks(
          state.currentViewTracks.length ? state.currentViewTracks : [track],
          Math.max(0, idx),
          0,
          { playlistId: opts.playlistId ?? null, playlistName: opts.playlistName ?? null }
        );
        if (ok) toast(`Diputar di Speaker ALSA: ${track.title}`, "success");
      } else if (action === "queue") {
        await addToQueue(track);
      } else if (action === "like") {
        await toggleLike(track.id);
      } else if (action === "rename") {
        openRenameTrackModal(track);
      } else if (action === "add-pl") {
        const plId = Number(btn.dataset.plId);
        await api(`/api/playlists/${plId}/tracks`, {
          method: "POST",
          body: JSON.stringify({ trackId: track.id }),
        });
        toast("Ditambahkan ke playlist", "success");
        refreshPlaylists();
      } else if (action === "remove-pl" && opts.playlistId) {
        await api(`/api/playlists/${opts.playlistId}/tracks/${track.id}`, { method: "DELETE" });
        toast("Dihapus dari playlist", "success");
        refreshPlaylists();
        renderCurrentView();
      } else if (action === "delete") {
        if (!confirm(`Hapus permanen file "${track.filename}" dari folder Samba?\n\nFile di disk akan ikut terhapus!`)) {
          return;
        }
        try {
          await api(`/api/tracks/${track.id}`, { method: "DELETE" });
          toast(`File dihapus: ${track.filename}`, "success");
          refreshHealth();
          renderCurrentView();
        } catch (err) {
          toast(`Gagal menghapus: ${err.message}`, "error");
        }
      }
    };
  }

  function closeContextMenu() {
    $("#context-menu").classList.add("hidden");
  }

  function openModal(html, wide = false) {
    const box = $("#modal-box");
    box.classList.toggle("modal-wide", wide);
    box.innerHTML = html;
    $("#modal-overlay").classList.remove("hidden");
  }

  function closeModal() {
    $("#modal-overlay").classList.add("hidden");
  }

  async function openAddTracksToPlaylistModal(playlist) {
    const existingIds = new Set((playlist.tracks || []).map((t) => t.id));
    const selectedIds = new Set();
    const folderData = await api("/api/folders").catch(() => ({ allFolders: [""] }));
    const folders = folderData.allFolders || [""];

    openModal(
      `
      <div class="modal-title">Tambah Lagu ke "${escapeHtml(playlist.name)}"</div>
      <div class="picker-toolbar">
        <input id="picker-search" class="text-input" type="search" placeholder="Cari judul, artis, album..." autocomplete="off" />
        <select id="picker-folder" class="select-input">
          <option value="__ALL__">Semua Folder</option>
          ${folders.map((f) => `<option value="${escapeHtml(f)}">${escapeHtml(f || "/ (Root)")}</option>`).join("")}
        </select>
      </div>
      <div id="picker-list" class="picker-list"><div class="loading-state" style="padding:30px">Memuat daftar lagu...</div></div>
      <div class="picker-footer">
        <button type="button" id="picker-select-all" class="btn-secondary">Pilih Semua yang Tampil</button>
        <div style="display:flex;gap:8px;margin-left:auto">
          <button type="button" id="modal-cancel" class="btn-secondary">Batal</button>
          <button type="button" id="picker-save" class="btn-primary" disabled>Tambahkan (0)</button>
        </div>
      </div>
    `,
      true
    );

    const listEl = $("#picker-list");
    const searchEl = $("#picker-search");
    const folderEl = $("#picker-folder");
    const saveBtn = $("#picker-save");
    let visibleTracks = [];

    $("#modal-cancel").onclick = closeModal;
    searchEl.focus();

    const updateSaveBtn = () => {
      saveBtn.disabled = selectedIds.size === 0;
      saveBtn.textContent = `Tambahkan (${selectedIds.size})`;
    };

    const loadList = async () => {
      const q = searchEl.value.trim();
      const folder = folderEl.value;
      const params = new URLSearchParams({ limit: "250" });
      if (q) params.set("search", q);
      if (folder !== "__ALL__") {
        params.set("folder", folder);
        params.set("recursive", "true");
      }
      const res = await api(`/api/tracks?${params.toString()}`);
      visibleTracks = res.tracks || [];

      if (visibleTracks.length === 0) {
        listEl.innerHTML = `<div class="empty-state" style="padding:28px"><p>Tidak ada lagu yang cocok</p></div>`;
        return;
      }

      listEl.innerHTML = visibleTracks
        .map((t) => {
          const already = existingIds.has(t.id);
          const checked = already || selectedIds.has(t.id);
          return `
            <label class="picker-row ${already ? "already" : ""}" data-tid="${t.id}">
              <input type="checkbox" ${checked ? "checked" : ""} ${already ? "disabled" : ""} data-pick-id="${t.id}" />
              <div class="track-thumb" style="width:34px;height:34px">${coverImgHtml(t.cover_key)}</div>
              <div class="picker-row-meta">
                <div class="picker-row-title">${escapeHtml(t.title)}</div>
                <div class="picker-row-sub">${escapeHtml(t.artist)} • ${escapeHtml(t.folder || "/")}</div>
              </div>
              <span style="font-size:12px;color:${already ? "var(--accent)" : "var(--text-muted)"}">
                ${already ? "✓ Sudah ada" : formatDuration(t.duration)}
              </span>
            </label>
          `;
        })
        .join("");

      $$("[data-pick-id]", listEl).forEach((cb) => {
        cb.addEventListener("change", () => {
          const id = Number(cb.dataset.pickId);
          if (cb.checked) selectedIds.add(id);
          else selectedIds.delete(id);
          updateSaveBtn();
        });
      });
    };

    let timer = null;
    searchEl.addEventListener("input", () => {
      clearTimeout(timer);
      timer = setTimeout(loadList, 180);
    });
    folderEl.addEventListener("change", loadList);

    $("#picker-select-all").addEventListener("click", () => {
      for (const t of visibleTracks) {
        if (!existingIds.has(t.id)) selectedIds.add(t.id);
      }
      $$("[data-pick-id]:not(:disabled)", listEl).forEach((cb) => {
        cb.checked = true;
      });
      updateSaveBtn();
    });

    saveBtn.addEventListener("click", async () => {
      if (selectedIds.size === 0) return;
      saveBtn.disabled = true;
      saveBtn.textContent = "Menyimpan...";
      try {
        await api(`/api/playlists/${playlist.id}/tracks`, {
          method: "POST",
          body: JSON.stringify({ trackIds: Array.from(selectedIds) }),
        });
        toast(`${selectedIds.size} lagu ditambahkan ke "${playlist.name}"`, "success");
        closeModal();
        await refreshPlaylists();
        renderCurrentView();
      } catch (err) {
        toast(err.message, "error");
        updateSaveBtn();
      }
    });

    await loadList();
  }

  async function openSaveFolderToPlaylistModal(folderPath) {
    const res = await api(`/api/tracks?folder=${encodeURIComponent(folderPath)}&recursive=true&sort=folder&limit=2000`);
    if (!res.tracks?.length) {
      toast("Folder ini tidak memiliki lagu", "info");
      return;
    }
    const defaultName = folderPath ? folderPath.split("/").pop() : "All Music";
    openModal(`
      <div class="modal-title">Simpan Folder ke Custom Playlist</div>
      <p style="font-size:13px;color:var(--text-secondary);margin-bottom:14px">
        ${res.tracks.length} lagu dari <code>${escapeHtml(folderPath || "music/")}</code> akan dimasukkan ke playlist.
      </p>
      <form id="folder-to-pl-form">
        <div class="form-field">
          <label for="fpl-target">Pilih Playlist Tujuan</label>
          <select id="fpl-target" class="select-input">
            <option value="__NEW__">+ Buat Playlist Baru</option>
            ${state.playlists.map((p) => `<option value="${p.id}">${escapeHtml(p.name)} (${p.track_count || 0} lagu)</option>`).join("")}
          </select>
        </div>
        <div id="fpl-new-name-wrap" class="form-field">
          <label for="fpl-new-name">Nama Playlist Baru</label>
          <input id="fpl-new-name" class="text-input" value="${escapeHtml(defaultName)}" required />
        </div>
        <div class="modal-actions">
          <button type="button" class="btn-secondary" id="modal-cancel">Batal</button>
          <button type="submit" class="btn-primary">Simpan ${res.tracks.length} Lagu</button>
        </div>
      </form>
    `);

    const targetSel = $("#fpl-target");
    const newWrap = $("#fpl-new-name-wrap");
    const newNameInput = $("#fpl-new-name");
    $("#modal-cancel").onclick = closeModal;

    targetSel.onchange = () => {
      const isNew = targetSel.value === "__NEW__";
      newWrap.classList.toggle("hidden", !isNew);
      newNameInput.required = isNew;
    };

    $("#folder-to-pl-form").onsubmit = async (e) => {
      e.preventDefault();
      try {
        let plId = targetSel.value;
        if (plId === "__NEW__") {
          const created = await api("/api/playlists", {
            method: "POST",
            body: JSON.stringify({ name: newNameInput.value.trim(), description: `Dari folder ${folderPath || "/"}` }),
          });
          plId = String(created.id);
        }
        await api(`/api/playlists/${plId}/tracks`, {
          method: "POST",
          body: JSON.stringify({ trackIds: res.tracks.map((t) => t.id) }),
        });
        toast(`${res.tracks.length} lagu berhasil disimpan ke playlist!`, "success");
        closeModal();
        await refreshPlaylists();
        navigate("playlist", plId);
      } catch (err) {
        toast(err.message, "error");
      }
    };
  }

  function openRenameTrackModal(track) {
    const dotIdx = track.filename.lastIndexOf(".");
    const ext = dotIdx > 0 ? track.filename.slice(dotIdx) : "";
    const baseName = dotIdx > 0 ? track.filename.slice(0, dotIdx) : track.filename;

    openModal(`
      <div class="modal-title" style="display:flex;align-items:center;justify-content:space-between;gap:8px">
        <span>Rename / Edit Lagu</span>
        <button type="button" id="btn-clean-track-meta" class="btn-secondary" style="padding:5px 11px;font-size:12px" title="Hapus embel-embel seperti (Official Video), (Lyrics), dll.">✨ Bersihkan</button>
      </div>
      <form id="rename-track-form">
        <div class="form-field">
          <label for="rn-title">Judul Lagu</label>
          <input id="rn-title" class="text-input" required value="${escapeHtml(track.title)}" />
        </div>
        <div class="form-field">
          <label for="rn-artist">Artis</label>
          <input id="rn-artist" class="text-input" value="${escapeHtml(track.artist)}" />
        </div>
        <div class="form-field">
          <label for="rn-album">Album</label>
          <input id="rn-album" class="text-input" value="${escapeHtml(track.album)}" />
        </div>
        <div class="form-field">
          <label for="rn-filename">Nama File di Folder Samba <span style="color:var(--text-muted)">(${escapeHtml(ext || "tanpa ekstensi")})</span></label>
          <div class="dl-url-row">
            <input id="rn-filename" class="text-input" value="${escapeHtml(baseName)}" />
            <button type="button" id="btn-sync-filename" class="btn-secondary" style="white-space:nowrap;font-size:12px;padding:8px 11px" title="Isi otomatis dari Artis - Judul">Dari Judul</button>
          </div>
        </div>
        <label class="dl-checkbox-row">
          <input id="rn-rename-file" type="checkbox" checked />
          <span>Ikut rename file asli di disk (<code>${escapeHtml(track.folder || "music/")}</code>)</span>
        </label>
        <div class="modal-actions">
          <button type="button" class="btn-secondary" id="modal-cancel">Batal</button>
          <button type="submit" class="btn-primary">Simpan Perubahan</button>
        </div>
      </form>
    `);

    const titleEl = $("#rn-title");
    const artistEl = $("#rn-artist");
    const albumEl = $("#rn-album");
    const fileEl = $("#rn-filename");
    const renameCheck = $("#rn-rename-file");

    $("#modal-cancel").onclick = closeModal;
    titleEl.focus();
    titleEl.select();

    $("#btn-clean-track-meta").onclick = () => {
      titleEl.value = cleanMusicTitle(titleEl.value) || titleEl.value;
      fileEl.value = cleanMusicTitle(fileEl.value) || fileEl.value;
    };

    $("#btn-sync-filename").onclick = () => {
      const a = artistEl.value.trim();
      const t = titleEl.value.trim();
      fileEl.value = a && a !== "Unknown Artist" ? `${a} - ${t}` : t;
    };

    renameCheck.onchange = () => {
      fileEl.disabled = !renameCheck.checked;
    };

    $("#rename-track-form").onsubmit = async (e) => {
      e.preventDefault();
      try {
        const updated = await api(`/api/tracks/${track.id}`, {
          method: "PATCH",
          body: JSON.stringify({
            title: titleEl.value.trim(),
            artist: artistEl.value.trim(),
            album: albumEl.value.trim(),
            filename: fileEl.value.trim(),
            renameFile: renameCheck.checked,
          }),
        });
        syncUpdatedTrack(updated);
        toast(`Berhasil diperbarui: ${updated.title}`, "success");
        closeModal();
        renderCurrentView();
      } catch (err) {
        toast(`Gagal rename: ${err.message}`, "error");
      }
    };
  }

  function openPlaylistModal(existing = null) {
    openModal(`
      <div class="modal-title">${existing ? "Edit Playlist" : "Buat Playlist Baru"}</div>
      <form id="playlist-form">
        <div class="form-field">
          <label for="pl-name">Nama Playlist</label>
          <input id="pl-name" class="text-input" required placeholder="Misal: Santai Malam, Kerja Fokus..." value="${escapeHtml(existing?.name || "")}" />
        </div>
        <div class="form-field">
          <label for="pl-desc">Deskripsi (opsional)</label>
          <textarea id="pl-desc" class="text-input" rows="3" placeholder="Keterangan singkat...">${escapeHtml(existing?.description || "")}</textarea>
        </div>
        <div class="modal-actions">
          <button type="button" class="btn-secondary" id="modal-cancel">Batal</button>
          <button type="submit" class="btn-primary">${existing ? "Simpan" : "Buat Playlist"}</button>
        </div>
      </form>
    `);

    $("#modal-cancel").onclick = closeModal;
    $("#pl-name").focus();
    $("#playlist-form").onsubmit = async (e) => {
      e.preventDefault();
      const name = $("#pl-name").value.trim();
      const description = $("#pl-desc").value.trim();
      if (!name) return;
      try {
        if (existing) {
          await api(`/api/playlists/${existing.id}`, {
            method: "PATCH",
            body: JSON.stringify({ name, description }),
          });
          toast("Playlist diperbarui", "success");
          closeModal();
          await refreshPlaylists();
          if (state.view === "playlist") renderCurrentView();
        } else {
          const created = await api("/api/playlists", {
            method: "POST",
            body: JSON.stringify({ name, description }),
          });
          toast(`Playlist "${created.name}" dibuat`, "success");
          closeModal();
          await refreshPlaylists();
          navigate("playlist", String(created.id));
        }
      } catch (err) {
        toast(err.message, "error");
      }
    };
  }

  function openCreateFolderModal(parentPath) {
    openModal(`
      <div class="modal-title">Buat Folder Baru di Samba</div>
      <form id="folder-form">
        <div class="form-field">
          <label for="folder-name">Nama Folder (di dalam <code>music/${escapeHtml(parentPath)}</code>)</label>
          <input id="folder-name" class="text-input" required placeholder="Misal: Jazz atau 90s/Indo" />
        </div>
        <div class="modal-actions">
          <button type="button" class="btn-secondary" id="modal-cancel">Batal</button>
          <button type="submit" class="btn-primary">Buat Folder</button>
        </div>
      </form>
    `);
    $("#modal-cancel").onclick = closeModal;
    $("#folder-name").focus();
    $("#folder-form").onsubmit = async (e) => {
      e.preventDefault();
      const name = $("#folder-name").value.trim();
      if (!name) return;
      const fullRel = parentPath ? `${parentPath}/${name}` : name;
      try {
        await api("/api/folders", { method: "POST", body: JSON.stringify({ path: fullRel }) });
        toast(`Folder dibuat: ${fullRel}`, "success");
        closeModal();
        renderCurrentView();
      } catch (err) {
        toast(err.message, "error");
      }
    };
  }

  // ==================== DATA REFRESHERS ====================
  async function refreshHealth() {
    try {
      const h = await api("/api/health");
      state.health = h;
      $("#sidebar-samba-path").textContent = h.musicDir;
      $("#sidebar-samba-path").title =
        h.autoScanMinutes > 0
          ? `${h.musicDir} (Auto-scan otomatis tiap ${h.autoScanMinutes} menit)`
          : h.musicDir;
      $("#sidebar-liked-count").textContent = String(h.stats?.liked_count ?? 0);
      $("#topbar-db-badge").textContent = h.dbDialect === "postgres" ? "PostgreSQL" : "SQLite";
    } catch {}
  }

  async function refreshPlaylists() {
    try {
      state.playlists = await api("/api/playlists");
      const plBadge = $("#sidebar-pl-count");
      if (plBadge) plBadge.textContent = String(state.playlists.length);
      const listEl = $("#sidebar-playlists");
      if (state.playlists.length === 0) {
        listEl.innerHTML = `<div style="padding:8px 12px;font-size:12px;color:var(--text-muted)">Belum ada playlist</div>`;
        return;
      }
      listEl.innerHTML = state.playlists
        .map(
          (pl) => `
          <button class="playlist-nav-item ${state.view === "playlist" && String(state.viewParam) === String(pl.id) ? "active" : ""}" data-playlist-id="${pl.id}">
            <span class="playlist-nav-name">${escapeHtml(pl.name)}</span>
            <span class="playlist-nav-count">${pl.track_count || 0}</span>
          </button>`
        )
        .join("");

      $$(".playlist-nav-item", listEl).forEach((btn) => {
        btn.addEventListener("click", () => navigate("playlist", btn.dataset.playlistId));
      });
    } catch {}
  }

  async function refreshAlsaDevices() {
    try {
      const res = await api("/api/alsa/devices");
      state.alsaDevices = res.devices || [];
      const sel = $("#alsa-device-select");
      sel.innerHTML = state.alsaDevices
        .map(
          (d) => `<option value="${escapeHtml(d.id)}" ${d.id === res.current ? "selected" : ""}>${escapeHtml(d.label)}</option>`
        )
        .join("");
    } catch {}
  }

  function closeMobileSidebar() {
    $("#sidebar").classList.remove("open");
    $("#sidebar-backdrop").classList.add("hidden");
  }

  // ==================== EVENT LISTENERS ====================
  function bindGlobalEvents() {
    document.addEventListener("click", (e) => {
      const navEl = e.target.closest("[data-nav]");
      if (navEl && navEl.dataset.nav) {
        navigate(navEl.dataset.nav);
      }
    });

    $("#btn-mobile-menu").addEventListener("click", () => {
      $("#sidebar").classList.toggle("open");
      $("#sidebar-backdrop").classList.toggle("hidden");
    });
    $("#sidebar-backdrop").addEventListener("click", closeMobileSidebar);

    $("#btn-new-playlist").addEventListener("click", () => openPlaylistModal());
    $("#btn-sidebar-create-pl")?.addEventListener("click", () => openPlaylistModal());

    // Rescan library
    $("#btn-rescan").addEventListener("click", async () => {
      const lbl = $("#btn-rescan-label");
      lbl.textContent = "Scanning...";
      try {
        const res = await api("/api/scan", { method: "POST" });
        toast(`Scan selesai: ${res.scanned} file (${res.addedOrUpdated} baru/update)`, "success");
        await refreshHealth();
        await renderCurrentView();
      } catch (err) {
        toast(`Scan gagal: ${err.message}`, "error");
      } finally {
        lbl.textContent = "Rescan Library";
      }
    });

    // Quick search
    let searchTimer = null;
    $("#quick-search-input").addEventListener("input", (e) => {
      state.searchQuery = e.target.value;
      clearTimeout(searchTimer);
      searchTimer = setTimeout(() => {
        if (state.view !== "search") navigate("search");
        else renderCurrentView();
      }, 220);
    });

    // Player controls
    $("#btn-play-pause").addEventListener("click", playerTogglePlay);
    $("#btn-stop").addEventListener("click", playerStop);
    $("#btn-next").addEventListener("click", playerNext);
    $("#btn-prev").addEventListener("click", playerPrev);
    $("#btn-shuffle").addEventListener("click", playerToggleShuffle);
    $("#btn-repeat").addEventListener("click", playerCycleRepeat);
    $("#btn-nonstop").addEventListener("click", playerToggleNonstop);
    $("#btn-mute").addEventListener("click", playerToggleMute);

    $("#btn-player-like").addEventListener("click", () => {
      const cur = getActivePlayer().currentTrack;
      if (cur) toggleLike(cur.id);
    });

    // Seek bar
    const seek = $("#seek-slider");
    seek.addEventListener("input", () => {
      state.isSeeking = true;
      $("#time-current").textContent = formatDuration(Number(seek.value));
    });
    seek.addEventListener("change", () => {
      state.isSeeking = false;
      playerSeek(Number(seek.value));
    });

    // Volume slider
    $("#volume-slider").addEventListener("input", (e) => {
      playerSetVolume(Number(e.target.value));
    });

    // Fullscreen Now Playing sheet bindings
    $("#player-expand-trigger")?.addEventListener("click", openNowPlaying);
    $("#btn-np-close")?.addEventListener("click", closeNowPlaying);
    $("#btn-np-queue")?.addEventListener("click", () => {
      closeNowPlaying();
      const drawer = $("#queue-drawer");
      drawer.classList.remove("hidden");
      renderQueueDrawer();
    });
    $("#np-like")?.addEventListener("click", () => {
      const cur = getActivePlayer().currentTrack;
      if (cur) toggleLike(cur.id);
    });
    $("#np-play-pause")?.addEventListener("click", playerTogglePlay);
    $("#np-stop")?.addEventListener("click", playerStop);
    $("#np-next")?.addEventListener("click", playerNext);
    $("#np-prev")?.addEventListener("click", playerPrev);
    $("#np-shuffle")?.addEventListener("click", playerToggleShuffle);
    $("#np-repeat")?.addEventListener("click", playerCycleRepeat);
    $("#np-nonstop")?.addEventListener("click", playerToggleNonstop);
    $("#np-random")?.addEventListener("click", playRandomPlaylist);
    $("#np-source-select")?.addEventListener("change", (e) => setNonstopSource(e.target.value));
    $("#np-mute")?.addEventListener("click", playerToggleMute);
    $("#np-volume-slider")?.addEventListener("input", (e) => playerSetVolume(Number(e.target.value)));
    $("#np-normalize")?.addEventListener("click", alsaToggleNormalize);

    const npSeek = $("#np-seek-slider");
    npSeek?.addEventListener("input", () => {
      state.isSeeking = true;
      $("#np-time-current").textContent = formatDuration(Number(npSeek.value));
    });
    npSeek?.addEventListener("change", () => {
      state.isSeeking = false;
      playerSeek(Number(npSeek.value));
    });

    // Output & Sessions popover
    const togglePopover = (e) => {
      e.stopPropagation();
      const pop = $("#output-popover");
      const opening = pop.classList.contains("hidden");
      pop.classList.toggle("hidden");
      if (opening) refreshAlsaDevices();
    };
    $("#btn-output-switcher").addEventListener("click", togglePopover);
    $("#topbar-output-pill").addEventListener("click", togglePopover);
    $("#topbar-bg-session-pill")?.addEventListener("click", togglePopover);
    $("#btn-np-session")?.addEventListener("click", togglePopover);

    $("#opt-output-web").addEventListener("click", async () => {
      $("#output-popover").classList.add("hidden");
      await switchOutputMode("web");
    });

    $("#opt-output-alsa").addEventListener("click", async () => {
      $("#output-popover").classList.add("hidden");
      await switchOutputMode("alsa");
    });

    // Inline independent mini-controls inside Sessions popover
    $("#mini-web-toggle")?.addEventListener("click", (e) => {
      e.stopPropagation();
      toggleWebPlayPause();
    });
    $("#mini-web-next")?.addEventListener("click", (e) => {
      e.stopPropagation();
      playWebNext();
    });
    $("#mini-web-stop")?.addEventListener("click", (e) => {
      e.stopPropagation();
      stopWeb();
    });
    $("#btn-cast-to-alsa")?.addEventListener("click", (e) => {
      e.stopPropagation();
      castWebToAlsa();
    });

    $("#mini-alsa-toggle")?.addEventListener("click", (e) => {
      e.stopPropagation();
      alsaTogglePlayPause();
    });
    $("#mini-alsa-next")?.addEventListener("click", (e) => {
      e.stopPropagation();
      alsaNext();
    });
    $("#mini-alsa-stop")?.addEventListener("click", (e) => {
      e.stopPropagation();
      alsaStop();
    });
    $("#mini-alsa-random")?.addEventListener("click", (e) => {
      e.stopPropagation();
      playAlsaRandomPlaylist();
    });
    $("#mini-alsa-nonstop")?.addEventListener("click", (e) => {
      e.stopPropagation();
      alsaToggleNonstop();
    });
    $("#mini-alsa-normalize")?.addEventListener("click", (e) => {
      e.stopPropagation();
      alsaToggleNormalize();
    });
    $("#mini-alsa-source")?.addEventListener("change", (e) => {
      e.stopPropagation();
      alsaSetNonstopSource(e.target.value);
    });
    $("#btn-sync-from-alsa")?.addEventListener("click", (e) => {
      e.stopPropagation();
      syncAlsaToWeb();
    });
    $("#mini-alsa-mute")?.addEventListener("click", (e) => {
      e.stopPropagation();
      alsaToggleMute();
    });
    $("#mini-alsa-volume")?.addEventListener("input", (e) => {
      e.stopPropagation();
      alsaSetVolume(Number(e.target.value));
    });

    $("#alsa-device-select").addEventListener("change", async (e) => {
      try {
        state.alsa = await api("/api/alsa/device", {
          method: "POST",
          body: JSON.stringify({ device: e.target.value }),
        });
        toast(`ALSA device diubah ke ${state.alsa.device}`, "success");
        renderPlayerBar();
      } catch (err) {
        toast(err.message, "error");
      }
    });

    // Queue Drawer
    $("#btn-queue").addEventListener("click", () => {
      const drawer = $("#queue-drawer");
      drawer.classList.toggle("hidden");
      if (!drawer.classList.contains("hidden")) renderQueueDrawer();
    });
    $("#btn-close-queue").addEventListener("click", () => $("#queue-drawer").classList.add("hidden"));

    // Dismiss popups on outside click
    document.addEventListener("click", (e) => {
      if (!e.target.closest("#context-menu")) closeContextMenu();
      if (
        !e.target.closest("#output-popover") &&
        !e.target.closest(".output-switcher-wrap") &&
        !e.target.closest("#topbar-output-pill") &&
        !e.target.closest("#topbar-bg-session-pill") &&
        !e.target.closest("#btn-np-session")
      ) {
        $("#output-popover").classList.add("hidden");
      }
    });

    $("#modal-overlay").addEventListener("click", (e) => {
      if (e.target === $("#modal-overlay")) closeModal();
    });

    // Keyboard shortcuts
    document.addEventListener("keydown", (e) => {
      if (["INPUT", "TEXTAREA", "SELECT"].includes(document.activeElement?.tagName)) {
        if (e.key === "Escape") document.activeElement.blur();
        return;
      }
      if (e.code === "Space") {
        e.preventDefault();
        playerTogglePlay();
      } else if (e.key === "/") {
        e.preventDefault();
        $("#quick-search-input").focus();
      } else if (e.key === "n" || e.key === "N") {
        playerNext();
      } else if (e.key === "p" || e.key === "P") {
        playerPrev();
      } else if (e.key === "s" || e.key === "S") {
        playerStop();
      } else if (e.key === "m" || e.key === "M") {
        playerToggleMute();
      } else if (e.key === "ArrowRight") {
        playerSeek((getActivePlayer().position || 0) + 5);
      } else if (e.key === "ArrowLeft") {
        playerSeek(Math.max(0, (getActivePlayer().position || 0) - 5));
      } else if (e.key === "Escape") {
        closeModal();
        closeContextMenu();
        closeNowPlaying();
        $("#output-popover").classList.add("hidden");
      }
    });
  }

  // ==================== BOOTSTRAP ====================
  async function init() {
    bindGlobalEvents();
    connectWs();
    await Promise.all([
      refreshHealth(),
      refreshPlaylists(),
      restoreWebSessionState(),
      api("/api/alsa/state")
        .then((s) => {
          state.alsa = s;
          if (state.outputMode === "alsa" && !s.available) {
            state.outputMode = "web";
          }
        })
        .catch(() => {}),
      refreshAlsaDevices(),
    ]);
    renderPlayerBar();
    await navigate("home");
  }

  init();
})();
