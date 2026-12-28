(() => {
  "use strict";

  const $ = (id) => document.getElementById(id);
  const DB = window.HJSStore;
  const GAME_STORE = "games";
  const SAVE_STORE = "saves";
  const SETTING_STORE = "settings";
  const MAX_ROM_BYTES = 4 * 1024 * 1024;
  const SETTINGS_KEY = "prefs";
  const DEFAULTS = { crt: false, muted: false, turbo: false, swapAB: false, mirrorLR: false, stretch: false, padsHidden: false, floatingPad: false, keepAwake: true, speedIdx: 0, padSizeIdx: 1, padAlphaIdx: 1, theme: "blue" };

  let games = [];
  let currentGame = null;
  let nes = null;
  let rafId = null;
  let currentModalGame = null;
  let audioContext = null;
  let audioGain = null;
  let audioWorklet = null;
  let audioFallback = null;
  let usingWorklet = false;
  let audioBatchL = [];
  let audioBatchR = [];
  let fallbackL = new Float32Array(32768);
  let fallbackR = new Float32Array(32768);
  let fallbackRead = 0;
  let fallbackWrite = 0;
  let savedSettings = { ...DEFAULTS };
  let turboTimer = null;
  let turboBit = false;
  let prevGamepad = {};
  let rememberedGamepad = null;
  let activeTouchButtons = new Map();
  let toastTimer = null;
  let wakeLock = null;
  const SPEEDS = [1, 1.5, 2, 3];
  const PAD_SIZES = [0.8, 1, 1.25];
  const PAD_ALPHAS = [0.35, 0.62, 0.85];
  const THEMES = ["blue", "purple", "green", "red", "orange"];
  const THEME_NAMES = { blue: "أزرق", purple: "بنفسجي", green: "أخضر", red: "أحمر", orange: "برتقالي" };

  function showToast(message) {
    const el = $("toast");
    el.textContent = message;
    el.classList.remove("hidden");
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => el.classList.add("hidden"), 2800);
  }

  function showPlayerToast(message) {
    const el = $("playerToast");
    el.textContent = message;
    el.classList.remove("hidden");
    clearTimeout(showPlayerToast.timer);
    showPlayerToast.timer = setTimeout(() => el.classList.add("hidden"), 2300);
  }

  function prettySize(bytes) {
    if (bytes < 1024 * 1024) return `${Math.max(1, Math.round(bytes / 1024))} KB`;
    return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
  }

  function gameKey(game) { return `game:${game.id}`; }
  function stateKey(game) { return `state:${game.id}`; }
  function sramKey(game) { return `sram:${game.id}`; }
  function bundledCover(game) {
    if (game.cover) return game.cover;
    const m = /^bundled:(game\d+)$/.exec(game.id || "");
    return m ? `./covers/cover${m[1].slice(4)}.png` : null;
  }
  function gameRegion(game) { return game.region || (String(game.id || "").startsWith("bundled:") ? "NTSC" : "NES"); }

  async function seedBundledGames() {
    let catalog;
    try {
      const response = await fetch("./games/catalog.json", { cache: "no-store" });
      if (!response.ok) throw new Error(`Catalog request failed (${response.status})`);
      catalog = await response.json();
    } catch (error) {
      console.info("Bundled game catalog is not available yet.", error);
      return;
    }

    if (!catalog || !Array.isArray(catalog.games)) return;
    const existingGames = new Map((await DB.all(GAME_STORE)).map(game => [game.id, game]));
    for (const entry of catalog.games) {
      if (!entry || !/^[a-z0-9-]+$/.test(entry.id || "") ||
          typeof entry.title !== "string" || !entry.title.trim() || entry.title.length > 80 ||
          entry.filename !== `${entry.id}.nes` || entry.url !== `./games/${entry.filename}` ||
          !Number.isInteger(entry.size) || entry.size < 16 || entry.size > MAX_ROM_BYTES ||
          !/^[a-f0-9]{64}$/.test(entry.sha256 || "")) continue;

      const id = `bundled:${entry.id}`;
      const previous = existingGames.get(id);
      if (previous?.bundledSha256 === entry.sha256 && previous.rom && previous.size === entry.size) {
        // Older local copies may lack cover/region metadata (added later): patch in place, keep ROM and saves.
        if (previous.cover !== (entry.cover || null) || previous.region !== (entry.region || "NTSC")) {
          previous.cover = entry.cover || null; previous.region = entry.region || "NTSC";
          await DB.set(GAME_STORE, gameKey(previous), previous).catch(() => {});
          existingGames.set(id, previous);
        }
        continue;
      }

      try {
        const response = await fetch(entry.url, { cache: "no-store" });
        if (!response.ok) throw new Error(`ROM request failed (${response.status})`);
        const bytes = await response.arrayBuffer();
        if (bytes.byteLength !== entry.size) throw new Error("Bundled ROM size does not match its catalog entry.");
        const header = new Uint8Array(bytes, 0, 4);
        if (header[0] !== 0x4e || header[1] !== 0x45 || header[2] !== 0x53 || header[3] !== 0x1a) {
          throw new Error("Bundled file is not a valid iNES ROM.");
        }
        if (window.crypto?.subtle) {
          const digest = await window.crypto.subtle.digest("SHA-256", bytes);
          const hash = Array.from(new Uint8Array(digest), value => value.toString(16).padStart(2, "0")).join("");
          if (hash !== entry.sha256) throw new Error("Bundled ROM checksum does not match its catalog entry.");
        }

        if (previous) {
          await DB.del(SAVE_STORE, stateKey(previous));
          await DB.del(SAVE_STORE, sramKey(previous));
        }
        // Store ROM bytes as a plain number array: iOS Safari's IndexedDB
        // cannot reliably persist Blob/File objects, which left the library empty.
        const record = {
          id, title: previous?.title || entry.title, filename: entry.filename,
          rom: Array.from(new Uint8Array(bytes)), size: bytes.byteLength,
          addedAt: previous?.addedAt || Date.now(), bundled: true, bundledSha256: entry.sha256, cover: entry.cover || null, region: entry.region || "NTSC"
        };
        await DB.set(GAME_STORE, gameKey(record), record);
        existingGames.set(id, record);
      } catch (error) {
        console.warn(`Could not add bundled game ${entry.id}.`, error);
      }
    }
  }

  function clampIdx(v, len) { return Math.min(Math.max(parseInt(v, 10) || 0, 0), len - 1); }

  function applyPadAndTheme() {
    document.documentElement.style.setProperty("--pad-scale", PAD_SIZES[clampIdx(savedSettings.padSizeIdx, PAD_SIZES.length)]);
    document.documentElement.style.setProperty("--pad-opacity", PAD_ALPHAS[clampIdx(savedSettings.padAlphaIdx, PAD_ALPHAS.length)]);
    document.body.dataset.theme = THEMES.includes(savedSettings.theme) ? savedSettings.theme : "blue";
  }

  // شاشات ضعيفة (سيارة/هواتف قديمة): إلغاء الزجاجيات تلقائياً كما في تطبيق Android
  function autoLightGfx() {
    try {
      const small = Math.min(screen.width || 9999, screen.height || 9999) < 500;
      const fewCores = (navigator.hardwareConcurrency || 8) <= 2;
      const lowMem = (navigator.deviceMemory || 8) <= 2;
      if (small || fewCores || lowMem) document.body.classList.add("lightgfx");
    } catch (_) {}
  }

  async function getPrefs() {
    const prefs = await DB.get(SETTING_STORE, SETTINGS_KEY).catch(() => null);
    savedSettings = { ...DEFAULTS, ...(prefs || {}) };
    updateSettingsLabels();
  }

  async function setPref(key, value) {
    savedSettings[key] = value;
    await DB.set(SETTING_STORE, SETTINGS_KEY, savedSettings).catch(() => {});
    updateSettingsLabels();
  }

  function updateSettingsLabels() {
    const values = {
      crtValue: savedSettings.crt ? "تشغيل" : "إيقاف",
      muteValue: savedSettings.muted ? "كتم" : "تشغيل",
      turboValue: savedSettings.turbo ? "تشغيل" : "إيقاف",
      swapValue: savedSettings.swapAB ? "تبديل" : "إيقاف",
      mirrorValue: savedSettings.mirrorLR ? "معكوس" : "إيقاف",
      wakeValue: savedSettings.keepAwake ? "تشغيل" : "إيقاف",
      speedValue: SPEEDS[clampIdx(savedSettings.speedIdx, SPEEDS.length)] + "x",
      padSizeValue: Math.round(PAD_SIZES[clampIdx(savedSettings.padSizeIdx, PAD_SIZES.length)] * 100) + "%",
      padAlphaValue: Math.round(PAD_ALPHAS[clampIdx(savedSettings.padAlphaIdx, PAD_ALPHAS.length)] * 100) + "%",
      themeValue: THEME_NAMES[savedSettings.theme] || "أزرق"
    };
    Object.entries(values).forEach(([id, value]) => { if ($(id)) $(id).textContent = value; });
    $("crtLayer").classList.toggle("hidden", !savedSettings.crt);
    $("screen").classList.toggle("crt", savedSettings.crt);
    $("screen").classList.toggle("stretched", savedSettings.stretch);
    applyPadAndTheme();
    $("touchControls").classList.toggle("controls-hidden", savedSettings.padsHidden && !savedSettings.floatingPad);
    $("floatingPad").classList.toggle("hidden", !savedSettings.floatingPad || savedSettings.padsHidden);
    $("dpad").style.visibility = savedSettings.floatingPad && !savedSettings.padsHidden ? "hidden" : "";
  }

  async function refreshGames() {
    try {
      games = await DB.all(GAME_STORE);
      games.sort((a, b) => (b.addedAt || 0) - (a.addedAt || 0));
      await renderGames();
    } catch (error) {
      showToast(error.message || "تعذر قراءة مكتبتك المحلية.");
    }
  }

  async function renderGames() {
    const grid = $("gameGrid");
    const query = $("searchInput").value.trim().toLocaleLowerCase("ar");
    const filtered = games.filter(game => (game.title || "").toLocaleLowerCase("ar").includes(query));
    grid.replaceChildren();
    $("gameCount").textContent = String(games.length);
    $("emptyState").classList.toggle("hidden", games.length > 0);
    $("emptySearch").classList.toggle("hidden", games.length === 0 || filtered.length !== 0 || !query);
    grid.classList.toggle("hidden", filtered.length === 0);

    const saves = await Promise.all(filtered.map(async game => ({
      game,
      state: await DB.get(SAVE_STORE, stateKey(game)).catch(() => null),
      sram: await DB.get(SAVE_STORE, sramKey(game)).catch(() => null)
    })));

    for (const { game, state, sram } of saves) {
      const button = document.createElement("button");
      button.className = "game-card";
      button.type = "button";
      button.setAttribute("aria-label", `${game.title}، ${state || sram ? "يوجد حفظ" : "بدون حفظ"}`);
      const art = document.createElement("span");
      art.className = "card-pixel-art";
      const glyph = document.createElement("b");
      glyph.className = "card-glyph";
      glyph.textContent = (game.title || "NES").trim().slice(0, 3).toUpperCase();
      const type = document.createElement("span");
      type.className = "card-game-type";
      type.textContent = gameRegion(game);
      art.append(type, glyph);
      const coverUrl = bundledCover(game);
      if (coverUrl) {
        const img = document.createElement("img");
        img.src = coverUrl; img.alt = game.title || ""; img.loading = "lazy";
        img.addEventListener("error", () => img.remove());
        img.addEventListener("load", () => art.classList.add("has-cover"));
        art.prepend(img);
      }
      if (state || sram) {
        const save = document.createElement("span");
        save.className = "card-save";
        save.textContent = "SAVE ✓";
        art.append(save);
      }
      const details = document.createElement("span");
      details.className = "card-details";
      const title = document.createElement("b");
      title.className = "game-title";
      title.textContent = game.title || "لعبة NES";
      const subtitle = document.createElement("small");
      subtitle.className = "game-subtitle";
      subtitle.textContent = `${prettySize(game.size || 0)}  ·  ${new Date(game.addedAt || Date.now()).toLocaleDateString("ar")}`;
      details.append(title, subtitle);
      button.append(art, details);
      button.addEventListener("click", () => openGameModal(game));
      grid.append(button);
    }
  }

  // Manual "download games" button: re-runs seeding on demand (useful on iOS
  // when the first automatic pass stored nothing) and reports the result.
  async function downloadBundledGames() {
    showToast("جارٍ تحميل الألعاب إلى هذا الجهاز…");
    try {
      await seedBundledGames();
      const stored = await DB.all(GAME_STORE).catch(() => []);
      const bundled = stored.filter(g => String(g.id || "").startsWith("bundled:")).length;
      await refreshGames();
      showToast(bundled > 0
        ? `تم تحميل ${bundled} لعبة إلى هذا الجهاز ✓`
        : "تعذر تحميل الألعاب: تحقق من الإنترنت ثم حاول مرة أخرى.");
    } catch (error) {
      showToast("تعذر تحميل الألعاب: " + (error?.message || error));
    }
  }

  async function importRomFiles(fileList) {
    const files = Array.from(fileList || []);
    if (!files.length) return;
    const candidates = files.filter(file => file.name.toLowerCase().endsWith(".nes") || file.type === "application/octet-stream");
    if (candidates.length === 0) {
      showToast("اختر ملف لعبة بامتداد .nes فقط.");
      return;
    }
    let added = 0;
    for (const file of candidates) {
      if (file.size < 16 || file.size > MAX_ROM_BYTES) {
        showToast(`${file.name}: حجم الملف غير صالح أو أكبر من 4 MB.`);
        continue;
      }
      const header = new Uint8Array(await file.slice(0, 4).arrayBuffer());
      if (header[0] !== 0x4e || header[1] !== 0x45 || header[2] !== 0x53 || header[3] !== 0x1a) {
        showToast(`${file.name}: ليس ملف NES صالحاً (ترويسة iNES مفقودة).`);
        continue;
      }
      const id = crypto.randomUUID ? crypto.randomUUID() : `${Date.now()}-${Math.random().toString(36).slice(2)}`;
      const record = { id, title: file.name.replace(/\.nes$/i, ""), filename: file.name, rom: Array.from(new Uint8Array(await file.arrayBuffer())), size: file.size, addedAt: Date.now() };
      await DB.set(GAME_STORE, gameKey(record), record);
      added++;
    }
    if (added) {
      showToast(`أضيفت ${added} ${added === 1 ? "لعبة" : "ألعاب"} إلى جهازك فقط.`);
      await refreshGames();
    }
  }

  function openGameModal(game) {
    currentModalGame = game;
    $("modalTitle").textContent = game.title;
    const coverImg = $("modalCoverImg"), coverBox = $("modalCover");
    const modalCoverUrl = bundledCover(game);
    if (modalCoverUrl) { coverImg.hidden = false; coverImg.src = modalCoverUrl; coverImg.alt = game.title || ""; coverBox.classList.add("has-cover"); }
    else { coverImg.hidden = true; coverImg.removeAttribute("src"); coverBox.classList.remove("has-cover"); }
    $("modalMeta").textContent = game.bundled
      ? `NES 8-BIT  ·  ${prettySize(game.size || 0)}  ·  ${gameRegion(game)}  ·  مضمّنة بالرابط ومحفوظة محلياً`
      : `NES 8-BIT  ·  ${prettySize(game.size || 0)}  ·  محفوظة على هذا الجهاز`;
    $("deleteGameBtn").classList.toggle("hidden", Boolean(game.bundled));
    $("gameModal").classList.remove("hidden");
    Promise.all([DB.get(SAVE_STORE, stateKey(game)), DB.get(SAVE_STORE, sramKey(game))]).then(([state, sram]) => {
      $("resumeBtn").disabled = !state && !sram;
      $("resumeBtn").style.opacity = state || sram ? "1" : ".48";
      $("resumeBtn").textContent = state ? "↻ استئناف الحفظ" : sram ? "↻ استئناف SRAM" : "↻ لا يوجد حفظ بعد";
      if (state?.when) $("modalMeta").textContent += `  ·  حفظ سريع: ${new Date(state.when).toLocaleString("ar")}`;
      else if (sram) $("modalMeta").textContent += "  ·  تقدم محفوظ داخل اللعبة ✓";
    });
  }

  function closeGameModal() {
    $("gameModal").classList.add("hidden");
    currentModalGame = null;
  }

  function bytesToBinary(buffer) {
    const bytes = new Uint8Array(buffer);
    let binary = "";
    const chunk = 0x8000;
    for (let i = 0; i < bytes.length; i += chunk) {
      binary += String.fromCharCode(...bytes.subarray(i, Math.min(i + chunk, bytes.length)));
    }
    return binary;
  }

  // ROMs are stored as plain number arrays (iOS-safe); older records may hold a Blob/File.
  async function romBytes(game) {
    const rom = game?.rom;
    if (!rom) return null;
    if (Array.isArray(rom)) return new Uint8Array(rom);
    if (rom instanceof ArrayBuffer) return new Uint8Array(rom);
    if (ArrayBuffer.isView(rom)) return new Uint8Array(rom.buffer, rom.byteOffset, rom.byteLength);
    if (typeof rom.arrayBuffer === "function") return new Uint8Array(await rom.arrayBuffer());
    return null;
  }

  async function loadRom(game, resume) {
    if (!window.jsnes || typeof window.jsnes.NES !== "function") throw new Error("لم يتم تحميل محرك NES. تحقق من اتصال الإنترنت ثم أعد فتح التطبيق.");
    const romData = await romBytes(game);
    if (!romData || !romData.length) throw new Error("ملف اللعبة غير موجود في تخزين الجهاز.");
    const binary = bytesToBinary(romData.buffer.slice(romData.byteOffset, romData.byteOffset + romData.byteLength));
    const image = $("screen");
    const context = image.getContext("2d", { alpha: false });
    const frame = context.createImageData(256, 240);
    const frameBuffer = new ArrayBuffer(frame.data.length);
    const pixels32 = new Uint32Array(frameBuffer);
    const pixels8 = new Uint8ClampedArray(frameBuffer);

    nes = new window.jsnes.NES({
      sampleRate: audioContext ? audioContext.sampleRate : 44100,
      onFrame: (frameBuffer32) => {
        for (let i = 0; i < 256 * 240; i++) pixels32[i] = 0xff000000 | frameBuffer32[i];
        frame.data.set(pixels8);
        context.putImageData(frame, 0, 0);
      },
      onAudioSample: queueAudioSample
    });
    nes.loadROM(binary);

    const savedSram = await DB.get(SAVE_STORE, sramKey(game)).catch(() => null);
    if (savedSram && Array.isArray(savedSram.data) && savedSram.data.length === 8192 && nes.cpu?.mem) {
      nes.cpu.mem.set(savedSram.data, 0x6000);
    }

    if (resume) {
      const savedState = await DB.get(SAVE_STORE, stateKey(game)).catch(() => null);
      if (savedState?.state && typeof nes.fromJSON === "function") {
        try { nes.fromJSON(savedState.state); }
        catch (error) { showPlayerToast("تعذر فتح الحفظ؛ بدأنا اللعبة من آخر SRAM محفوظة."); }
      }
    }
    runFrames();
  }

  function runFrames() {
    if (rafId) cancelAnimationFrame(rafId);
    const interval = 1000 / 60.0988;
    let lastTime = performance.now();
    let accumulator = 0;
    const tick = (now) => {
      if (!nes) return;
      const spd = SPEEDS[clampIdx(savedSettings.speedIdx, SPEEDS.length)];
      const delta = Math.min(now - lastTime, 40 * spd);
      lastTime = now;
      accumulator += delta * spd;
      pollGamepad();
      let frames = 0;
      while (accumulator >= interval && frames < 4) {
        try { nes.frame(); } catch (error) { showPlayerToast(`توقفت اللعبة: ${error.message || error}`); nes = null; return; }
        accumulator -= interval;
        frames++;
      }
      if (accumulator >= interval) accumulator = 0;
      rafId = requestAnimationFrame(tick);
    };
    rafId = requestAnimationFrame(tick);
  }

  async function acquireWakeLock() {
    if (!savedSettings.keepAwake || wakeLock || !navigator.wakeLock) return;
    try { wakeLock = await navigator.wakeLock.request("screen"); wakeLock.addEventListener?.("release", () => { wakeLock = null; }); } catch (_) {}
  }
  function releaseWakeLock() { try { wakeLock?.release(); } catch (_) {} wakeLock = null; }

  async function startGame(game, resume = false) {
    currentGame = game;
    closeGameModal();
    $("nowPlayingTitle").textContent = game.title;
    $("player").classList.remove("hidden");
    try { history.pushState({ hjsPlayer: true }, ""); } catch (_) {}
    $("loadingGame").classList.remove("hidden");
    $("playerSheet").classList.add("hidden");
    updateSettingsLabels();
    acquireWakeLock();
    try {
      initializeAudio().catch(error => console.warn("Audio initialization deferred", error));
      await loadRom(game, resume);
      $("loadingGame").classList.add("hidden");
      if (resume) showPlayerToast("تم استئناف اللعبة من الحفظ المحلي.");
    } catch (error) {
      $("loadingGame").classList.add("hidden");
      showPlayerToast(error.message || "تعذر تشغيل اللعبة.");
    }
  }

  async function saveSRAM() {
    if (!nes || !currentGame || !nes.cpu?.mem) return;
    try {
      const data = Array.from(nes.cpu.mem.slice(0x6000, 0x8000));
      if (data.some(value => value !== 0)) {
        await DB.set(SAVE_STORE, sramKey(currentGame), { data, when: Date.now() });
      }
    } catch (_) {}
  }

  async function quickSave() {
    if (!nes || !currentGame) { showPlayerToast("ابدأ لعبة أولاً."); return; }
    try {
      if (typeof nes.toJSON !== "function") throw new Error("هذه النسخة من المحرك لا تدعم حفظ الحالة.");
      const state = nes.toJSON();
      await DB.set(SAVE_STORE, stateKey(currentGame), { state, when: Date.now() });
      await saveSRAM();
      showPlayerToast("تم الحفظ على هذا الجهاز ✓");
      await refreshGames();
    } catch (error) { showPlayerToast(`تعذر الحفظ: ${error.message || error}`); }
  }

  async function quickLoad() {
    if (!nes || !currentGame) { showPlayerToast("ابدأ لعبة أولاً."); return; }
    const saved = await DB.get(SAVE_STORE, stateKey(currentGame)).catch(() => null);
    if (!saved?.state) { showPlayerToast("لا يوجد حفظ سريع لهذه اللعبة."); return; }
    try {
      nes.fromJSON(saved.state);
      showPlayerToast("تم استئناف آخر حفظ ✓");
    } catch (error) { showPlayerToast(`تعذر تحميل الحفظ: ${error.message || error}`); }
  }

  function makeBackup(game, state, sram) {
    const payload = {
      app: "HJS-Arcade", version: 1, kind: "local-save-backup",
      game: { id: game.id, title: game.title, filename: game.filename },
      exportedAt: new Date().toISOString(),
      state: state || null,
      sram: sram || null
    };
    const blob = new Blob([JSON.stringify(payload)], { type: "application/json" });
    const url = URL.createObjectURL(blob);
    const link = document.createElement("a");
    link.href = url;
    link.download = `hjs-save-${(game.title || "nes").replace(/[^\p{L}\p{N}-]+/gu, "-").slice(0, 40)}.json`;
    document.body.append(link); link.click(); link.remove();
    setTimeout(() => URL.revokeObjectURL(url), 5000);
  }

  async function exportSave(game) {
    if (game === currentGame && nes) await saveSRAM();
    const [state, sram] = await Promise.all([
      DB.get(SAVE_STORE, stateKey(game)).catch(() => null),
      DB.get(SAVE_STORE, sramKey(game)).catch(() => null)
    ]);
    if (!state && !sram && !(game === currentGame && nes)) { showToast("لا يوجد حفظ لتصديره بعد."); return; }
    const current = game === currentGame && nes && typeof nes.toJSON === "function" ? { state: nes.toJSON(), when: Date.now() } : state;
    makeBackup(game, current, sram);
    showToast("تم تنزيل نسخة احتياطية للحفظ.");
  }

  async function importBackup(file) {
    try {
      const backup = JSON.parse(await file.text());
      const isWeb = backup && backup.app === "HJS-Arcade" && backup.kind === "local-save-backup";
      const isAndroid = backup && backup.app === "HJS-NES" && backup.kind === "save-backup";
      if (!backup || (!isWeb && !isAndroid) || !backup.game) throw new Error("صيغة النسخة الاحتياطية غير معروفة.");
      const gid = typeof backup.game === "string" ? backup.game : backup.game.id;
      const gtitle = typeof backup.game === "string" ? backup.title : backup.game.title;
      let game = games.find(item => item.id === gid || item.id === `bundled:${gid}` || item.filename === `${gid}.nes`);
      if (!game && gtitle) game = games.find(item => item.title === gtitle);
      if (!game) throw new Error("أضف اللعبة نفسها إلى مكتبتك أولاً، ثم استورد حفظها.");
      if (backup.state) await DB.set(SAVE_STORE, stateKey(game), backup.state);
      if (backup.sram) await DB.set(SAVE_STORE, sramKey(game), backup.sram);
      showToast(`تم استيراد الحفظ للعبة ${game.title}.`);
      await refreshGames();
    } catch (error) { showToast(error.message || "تعذر قراءة النسخة الاحتياطية."); }
  }

  async function stopGame() {
    if (!nes) {
      $("player").classList.add("hidden");
      return;
    }
    await quickSave();
    await saveSRAM();
    if (rafId) cancelAnimationFrame(rafId);
    rafId = null;
    nes = null;
    if (turboTimer) clearInterval(turboTimer);
    turboTimer = null;
    turboHeld.clear();
    activeTouchButtons.clear();
    releaseWakeLock();
    $("player").classList.add("hidden");
    await refreshGames();
  }

  async function initializeAudio() {
    if (!audioContext) {
      const AudioCtx = window.AudioContext || window.webkitAudioContext;
      if (!AudioCtx) return;
      audioContext = new AudioCtx({ sampleRate: 44100 });
      audioGain = audioContext.createGain();
      audioGain.gain.value = savedSettings.muted ? 0 : 0.65;
      audioGain.connect(audioContext.destination);
    }

    // Call resume before the first await so a real iOS tap can authorize audio playback.
    let resumePromise = Promise.resolve();
    if (audioContext.state === "suspended") {
      try { resumePromise = audioContext.resume().catch(() => {}); } catch (_) {}
    }

    if (!usingWorklet && audioContext.audioWorklet && window.AudioWorkletNode && window.isSecureContext) {
      try {
        await audioContext.audioWorklet.addModule("./audio-worklet.js");
        audioWorklet = new AudioWorkletNode(audioContext, "hjs-arcade-audio", { numberOfOutputs: 1, outputChannelCount: [2] });
        audioWorklet.connect(audioGain);
        usingWorklet = true;
      } catch (_) { createScriptProcessorFallback(); }
    } else if (!usingWorklet && !audioFallback) createScriptProcessorFallback();

    await resumePromise;
  }

  function createScriptProcessorFallback() {
    if (!audioContext || !audioContext.createScriptProcessor) return;
    usingWorklet = false;
    audioFallback = audioContext.createScriptProcessor(2048, 0, 2);
    audioFallback.onaudioprocess = event => {
      const left = event.outputBuffer.getChannelData(0);
      const right = event.outputBuffer.getChannelData(1);
      for (let i = 0; i < left.length; i++) {
        if (fallbackRead !== fallbackWrite) {
          left[i] = fallbackL[fallbackRead]; right[i] = fallbackR[fallbackRead];
          fallbackRead = (fallbackRead + 1) % fallbackL.length;
        } else { left[i] = 0; right[i] = 0; }
      }
    };
    audioFallback.connect(audioGain);
  }

  function queueAudioSample(left, right) {
    if (!audioContext || savedSettings.muted || audioContext.state !== "running") return;
    if (usingWorklet && audioWorklet) {
      audioBatchL.push(left); audioBatchR.push(right);
      if (audioBatchL.length >= 512) {
        audioWorklet.port.postMessage({ type: "samples", left: Float32Array.from(audioBatchL), right: Float32Array.from(audioBatchR) });
        audioBatchL.length = 0; audioBatchR.length = 0;
      }
      return;
    }
    const next = (fallbackWrite + 1) % fallbackL.length;
    if (next === fallbackRead) fallbackRead = (fallbackRead + 512) % fallbackL.length;
    fallbackL[fallbackWrite] = Math.max(-1, Math.min(1, left));
    fallbackR[fallbackWrite] = Math.max(-1, Math.min(1, right));
    fallbackWrite = next;
  }

  function mapButton(name) {
    const c = window.jsnes.Controller;
    const buttons = { up: c.BUTTON_UP, down: c.BUTTON_DOWN, left: c.BUTTON_LEFT, right: c.BUTTON_RIGHT, select: c.BUTTON_SELECT, start: c.BUTTON_START };
    if (name === "a") return savedSettings.swapAB ? c.BUTTON_B : c.BUTTON_A;
    if (name === "b") return savedSettings.swapAB ? c.BUTTON_A : c.BUTTON_B;
    if (name in buttons) return buttons[name];
    return null;
  }

  function pressControl(source, name, down) {
    const btn = mapButton(name);
    if (btn === null || !nes) return;
    const key = `${source}:${name}`;
    if (down) {
      if (activeTouchButtons.has(key)) return;
      activeTouchButtons.set(key, btn);
      if (savedSettings.turbo && (name === "a" || name === "b")) startTurbo(btn);
      else nes.buttonDown(1, btn);
    } else {
      if (!activeTouchButtons.has(key)) return;
      activeTouchButtons.delete(key);
      if (savedSettings.turbo && (name === "a" || name === "b")) stopTurbo(btn);
      else nes.buttonUp(1, btn);
    }
  }

  function bindTouchControls() {
    document.querySelectorAll("[data-direction]").forEach(button => {
      const name = button.dataset.direction;
      bindPressable(button, name);
    });
    document.querySelectorAll("[data-action]").forEach(button => {
      const name = button.dataset.action;
      bindPressable(button, name);
    });
  }

  function bindPressable(element, name) {
    let pointer = null;
    const down = event => {
      event.preventDefault();
      pointer = event.pointerId;
      try { element.setPointerCapture(pointer); } catch (_) {}
      element.classList.add("pressed");
      initializeAudio().catch(() => {});
      pressControl(`pointer-${pointer}`, name, true);
    };
    const up = event => {
      if (pointer !== null && event.pointerId !== pointer) return;
      if (pointer !== null) pressControl(`pointer-${pointer}`, name, false);
      pointer = null;
      element.classList.remove("pressed");
    };
    element.addEventListener("pointerdown", down);
    element.addEventListener("pointerup", up);
    element.addEventListener("pointercancel", up);
    element.addEventListener("lostpointercapture", up);
  }

  function initFloatingPad() {
    const zone = $("floatingPad"), knob = $("floatingKnob");
    let activePointer = null, currentDirection = null;
    const geom = () => {
      const scale = PAD_SIZES[clampIdx(savedSettings.padSizeIdx, PAD_SIZES.length)];
      const size = zone.offsetWidth || 142;
      return { center: size / 2, radius: (size / 2) * 0.59, knobRadius: (28 * scale) || 28 };
    };
    const reset = () => {
      if (currentDirection) pressControl("floating", currentDirection, false);
      currentDirection = null; activePointer = null;
      const g = geom();
      knob.style.left = `${g.center - g.knobRadius}px`; knob.style.top = `${g.center - g.knobRadius}px`;
    };
    zone.addEventListener("pointerdown", event => {
      event.preventDefault(); activePointer = event.pointerId;
      try { zone.setPointerCapture(activePointer); } catch (_) {}
      initializeAudio().catch(() => {}); move(event);
    });
    zone.addEventListener("pointermove", event => { if (event.pointerId === activePointer) move(event); });
    zone.addEventListener("pointerup", event => { if (event.pointerId === activePointer) reset(); });
    zone.addEventListener("pointercancel", reset);
    function move(event) {
      const rect = zone.getBoundingClientRect();
      const g = geom();
      const dx = event.clientX - rect.left - g.center;
      const dy = event.clientY - rect.top - g.center;
      const length = Math.hypot(dx, dy) || 1;
      const magnitude = Math.min(g.radius, length);
      const nx = dx / length, ny = dy / length;
      knob.style.left = `${g.center - g.knobRadius + nx * magnitude}px`;
      knob.style.top = `${g.center - g.knobRadius + ny * magnitude}px`;
      let next = null;
      if (length > 13) next = Math.abs(dx) > Math.abs(dy) ? (dx > 0 ? "right" : "left") : (dy > 0 ? "down" : "up");
      if (savedSettings.mirrorLR && (next === "left" || next === "right")) next = next === "left" ? "right" : "left";
      if (currentDirection !== next) {
        if (currentDirection) pressControl("floating", currentDirection, false);
        currentDirection = next;
        if (currentDirection) pressControl("floating", currentDirection, true);
      }
    }
  }

  function pollGamepad() {
    if (!nes || !navigator.getGamepads) return;
    let pads;
    try { pads = navigator.getGamepads(); } catch (_) { return; }
    const pad = Array.from(pads || []).find(item => item && item.connected);
    if (!pad) {
      if (rememberedGamepad) { rememberedGamepad = null; showPlayerToast("تم فصل يد التحكم."); }
      prevGamepad = {};
      return;
    }
    if (rememberedGamepad !== pad.id) {
      rememberedGamepad = pad.id;
      showPlayerToast("تم توصيل يد التحكم.");
    }
    const c = window.jsnes.Controller;
    const axes = pad.axes || [];
    const buttons = pad.buttons || [];
    const get = index => !!(buttons[index] && buttons[index].pressed);
    const ax = axes[0] || 0, ay = axes[1] || 0;
    const raw = {
      [c.BUTTON_UP]: get(12) || ay < -0.55,
      [c.BUTTON_DOWN]: get(13) || ay > 0.55,
      [c.BUTTON_LEFT]: get(14) || ax < -0.55,
      [c.BUTTON_RIGHT]: get(15) || ax > 0.55,
      [c.BUTTON_A]: get(0), [c.BUTTON_B]: get(1),
      [c.BUTTON_SELECT]: get(8), [c.BUTTON_START]: get(9)
    };
    let states = {};
    Object.keys(raw).forEach(key => {
      let code = Number(key);
      if (savedSettings.swapAB && code === c.BUTTON_A) code = c.BUTTON_B;
      else if (savedSettings.swapAB && code === c.BUTTON_B) code = c.BUTTON_A;
      states[code] = raw[key];
    });
    if (savedSettings.mirrorLR) {
      const left = states[c.BUTTON_LEFT]; states[c.BUTTON_LEFT] = states[c.BUTTON_RIGHT]; states[c.BUTTON_RIGHT] = left;
    }
    Object.entries(states).forEach(([code, pressed]) => {
      if (prevGamepad[code] === pressed) return;
      prevGamepad[code] = pressed;
      const n = Number(code);
      if (n === c.BUTTON_A || n === c.BUTTON_B) {
        if (savedSettings.turbo && pressed) startTurbo(n);
        else if (savedSettings.turbo && !pressed) stopTurbo(n);
        else if (pressed) nes?.buttonDown(1, n);
        else nes?.buttonUp(1, n);
      } else if (pressed) nes?.buttonDown(1, n);
      else nes?.buttonUp(1, n);
    });
    // Shoulder buttons: L1/R1 quick save/load (edge-triggered).
    if (get(4) && !prevGamepad.quickSave) quickSave();
    if (get(5) && !prevGamepad.quickLoad) quickLoad();
    prevGamepad.quickSave = get(4); prevGamepad.quickLoad = get(5);
  }

  const turboHeld = new Set();
  function startTurbo(code) {
    if (turboHeld.has(code)) return;
    turboHeld.add(code);
    nes?.buttonDown(1, code);
    if (turboTimer) return;
    turboTimer = setInterval(() => {
      turboBit = !turboBit;
      const c = window.jsnes.Controller;
      turboHeld.forEach(button => { if (turboBit) nes?.buttonDown(1, button); else nes?.buttonUp(1, button); });
    }, 72);
  }
  function stopTurbo(code) {
    turboHeld.delete(code);
    if (turboHeld.size === 0 && turboTimer) { clearInterval(turboTimer); turboTimer = null; }
    nes?.buttonUp(1, code);
  }

  async function toggleSetting(setting) {
    const keys = { crt: "crt", mute: "muted", turbo: "turbo", swap: "swapAB", mirror: "mirrorLR", pads: "padsHidden", float: "floatingPad", stretch: "stretch", wake: "keepAwake", speed: "speedIdx", padsize: "padSizeIdx", padalpha: "padAlphaIdx", theme: "theme" };
    const key = keys[setting];
    if (!key) return;
    if (key === "speedIdx") { await setPref(key, (clampIdx(savedSettings[key], SPEEDS.length) + 1) % SPEEDS.length); showPlayerToast("سرعة اللعبة: " + SPEEDS[savedSettings.speedIdx] + "x"); return; }
    if (key === "padSizeIdx") { await setPref(key, (clampIdx(savedSettings[key], PAD_SIZES.length) + 1) % PAD_SIZES.length); showPlayerToast("حجم الأزرار: " + Math.round(PAD_SIZES[savedSettings.padSizeIdx] * 100) + "%"); return; }
    if (key === "padAlphaIdx") { await setPref(key, (clampIdx(savedSettings[key], PAD_ALPHAS.length) + 1) % PAD_ALPHAS.length); showPlayerToast("شفافية الأزرار: " + Math.round(PAD_ALPHAS[savedSettings.padAlphaIdx] * 100) + "%"); return; }
    if (key === "theme") { const next = THEMES[(THEMES.indexOf(savedSettings.theme) + 1) % THEMES.length]; await setPref(key, next); showPlayerToast("الثيم: " + THEME_NAMES[next]); return; }
    await setPref(key, !savedSettings[key]);
    if (key === "muted" && audioGain && audioContext) audioGain.gain.setTargetAtTime(savedSettings.muted ? 0 : 0.65, audioContext.currentTime, 0.035);
    if (key === "keepAwake") { if (savedSettings.keepAwake) acquireWakeLock(); else releaseWakeLock(); }
    if (key === "turbo" && !savedSettings.turbo) {
      if (turboTimer) clearInterval(turboTimer);
      turboTimer = null;
      turboHeld.forEach(button => nes?.buttonUp(1, button));
      turboHeld.clear();
    }
    showPlayerToast(`${setting === "crt" ? "CRT" : setting === "mute" ? "الصوت" : setting === "turbo" ? "Turbo" : setting === "swap" ? "A/B" : setting === "mirror" ? "الاتجاه" : setting === "pads" ? "الأزرار" : setting === "float" ? "العصا" : setting === "wake" ? "الشاشة المضيئة" : "الشاشة"}: ${savedSettings[key] ? "تشغيل" : "إيقاف"}`);
  }

  async function registerServiceWorker() {
    if (!("serviceWorker" in navigator) || !window.isSecureContext) return;
    try {
      const registration = await navigator.serviceWorker.register("./sw.js");
      registration.update().catch(() => {});
    } catch (error) { console.warn("Service worker registration failed", error); }
  }

  function setupInstallPrompt() {
    let deferredPrompt = null;
    window.addEventListener("beforeinstallprompt", event => { event.preventDefault(); deferredPrompt = event; });
    const isApple = /iphone|ipad|ipod/i.test(navigator.userAgent);
    const isStandalone = window.matchMedia("(display-mode: standalone)").matches || window.navigator.standalone === true;
    const btn = $("installHint");
    if (isStandalone) { btn.textContent = "✓ مثبت"; btn.title = "التطبيق مثبت على الشاشة الرئيسية"; }
    btn.addEventListener("click", async () => {
      // Android/Chrome: تثبيت حقيقي بضغطة واحدة عند توفر حدث المتصفح
      if (deferredPrompt && !isApple) {
        try { deferredPrompt.prompt(); await deferredPrompt.userChoice; } catch {}
        deferredPrompt = null;
        return;
      }
      // تعليمات الآيفون تظهر دائماً أولاً، وتعليمات أندرويد تحتها — لا إخفاء حسب كشف الجهاز
      $("installStepsIos").classList.remove("hidden");
      $("installStepsAndroid").classList.remove("hidden");
      $("installAlready").classList.toggle("hidden", !isStandalone);
      $("installModal").classList.remove("hidden");
    });
    $("closeInstall").addEventListener("click", () => $("installModal").classList.add("hidden"));
    $("installModal").addEventListener("click", event => { if (event.target === $("installModal")) $("installModal").classList.add("hidden"); });
  }

  function setupFileInputs() {
    const pick = () => $("romPicker").click();
    ["addGamesBtn", "heroAddBtn", "emptyAddBtn"].forEach(id => $(id).addEventListener("click", pick));
    ["downloadGamesBtn", "emptyDownloadBtn"].forEach(id => $(id)?.addEventListener("click", downloadBundledGames));
    $("romPicker").addEventListener("change", async event => {
      await importRomFiles(event.target.files);
      event.target.value = "";
    });
    $("backupPicker").addEventListener("change", async event => {
      if (event.target.files?.[0]) await importBackup(event.target.files[0]);
      event.target.value = "";
    });
    $("importBackupBtn").addEventListener("click", () => $("backupPicker").click());
    $("searchInput").addEventListener("input", renderGames);

    document.addEventListener("dragover", event => { event.preventDefault(); });
    document.addEventListener("drop", async event => {
      event.preventDefault();
      const files = Array.from(event.dataTransfer?.files || []).filter(file => file.name.toLowerCase().endsWith(".nes"));
      if (files.length) await importRomFiles(files);
    });
  }

  function setupControls() {
    bindTouchControls();
    initFloatingPad();
    $("backBtn").addEventListener("click", stopGame);
    $("quickSaveBtn").addEventListener("click", quickSave);
    $("quickLoadBtn").addEventListener("click", quickLoad);
    $("playerMenuBtn").addEventListener("click", () => $("playerSheet").classList.toggle("hidden"));
    $("playerSheet").addEventListener("click", event => {
      const setting = event.target.closest("[data-setting]")?.dataset.setting;
      if (setting) toggleSetting(setting);
    });

    $("screen").addEventListener("pointerdown", () => { initializeAudio().catch(() => {}); }, { passive: true });
    document.addEventListener("keydown", event => {
      if ($("player").classList.contains("hidden") || !nes) return;
      const map = { ArrowUp: "up", ArrowDown: "down", ArrowLeft: "left", ArrowRight: "right", z: "a", Z: "a", x: "b", X: "b", Enter: "start", Shift: "select" };
      if (map[event.key]) {
        event.preventDefault();
        pressControl("keyboard", map[event.key], true);
      }
      if (event.key === "F5") { event.preventDefault(); quickSave(); }
      if (event.key === "F9") { event.preventDefault(); quickLoad(); }
      if (event.key === "Escape" || event.key === "Backspace") { event.preventDefault(); stopGame(); }
    });
    document.addEventListener("keyup", event => {
      const map = { ArrowUp: "up", ArrowDown: "down", ArrowLeft: "left", ArrowRight: "right", z: "a", Z: "a", x: "b", X: "b", Enter: "start", Shift: "select" };
      if (map[event.key]) pressControl("keyboard", map[event.key], false);
    });
    window.addEventListener("gamepadconnected", () => showPlayerToast("تم توصيل يد التحكم."));
    window.addEventListener("gamepaddisconnected", () => showPlayerToast("تم فصل يد التحكم."));
  }

  function setupModal() {
    // زر مشاركة الرابط: قائمة المشاركة الأصلية (واتساب، سناب، تيليغرام...) أو نسخ الرابط
    $("shareBtn")?.addEventListener("click", async () => {
      const shareData = { title: "H.J.S Arcade", text: "🎮 أركيدك في جيبك — ذكريات لا تنتهي واللعب مستمر!", url: window.location.href };
      try {
        if (navigator.share) { await navigator.share(shareData); return; }
        throw new Error("no native share");
      } catch (error) {
        if (error && error.name === "AbortError") return; // المستخدم أغلق قائمة المشاركة
        try {
          await navigator.clipboard.writeText(window.location.href);
          showToast("تم نسخ الرابط 📋 الصقه في واتساب أو سناب أو أي مكان");
        } catch {
          window.prompt("انسخ رابط الموقع وشاركه:", window.location.href);
        }
      }
    });
    $("closeModal").addEventListener("click", closeGameModal);
    $("gameModal").addEventListener("click", event => { if (event.target === $("gameModal")) closeGameModal(); });
    $("playBtn").addEventListener("click", () => currentModalGame && startGame(currentModalGame, false));
    $("resumeBtn").addEventListener("click", () => currentModalGame && startGame(currentModalGame, true));
    $("exportSaveBtn").addEventListener("click", () => currentModalGame && exportSave(currentModalGame));
    $("renameBtn").addEventListener("click", async () => {
      if (!currentModalGame) return;
      const title = window.prompt("اكتب اسماً للعبة:", currentModalGame.title);
      if (!title?.trim()) return;
      currentModalGame.title = title.trim().slice(0, 80);
      await DB.set(GAME_STORE, gameKey(currentModalGame), currentModalGame);
      $("modalTitle").textContent = currentModalGame.title;
      await refreshGames();
    });
    $("deleteGameBtn").addEventListener("click", async () => {
      if (!currentModalGame || currentModalGame.bundled) return;
      if (!window.confirm(`حذف ${currentModalGame.title} من مكتبة هذا الجهاز؟`)) return;
      await DB.del(GAME_STORE, gameKey(currentModalGame));
      await DB.del(SAVE_STORE, stateKey(currentModalGame));
      await DB.del(SAVE_STORE, sramKey(currentModalGame));
      closeGameModal(); await refreshGames(); showToast("حُذفت اللعبة وحفظها من هذا الجهاز.");
    });
  }

  function setupVisibilityAutosave() {
    setInterval(() => { if (nes && currentGame) saveSRAM(); }, 12000);
    setInterval(() => { if (nes && currentGame) quickSave(); }, 45000);
    document.addEventListener("visibilitychange", () => { if (document.hidden && nes) { quickSave(); saveSRAM(); } else if (!document.hidden && nes) acquireWakeLock(); });
    window.addEventListener("pagehide", () => { if (nes) { quickSave(); saveSRAM(); } });
    window.addEventListener("beforeunload", () => { if (nes) { quickSave(); saveSRAM(); } });
    window.addEventListener("keydown", event => {
      if (event.key === "Escape" && !$("gameModal").classList.contains("hidden")) closeGameModal();
    });
    window.addEventListener("popstate", () => {
      if (!$("player").classList.contains("hidden")) stopGame();
      else if (!$("gameModal").classList.contains("hidden")) closeGameModal();
    });
  }

  async function init() {
    await getPrefs();
    autoLightGfx();
    // منع قائمة النسخ/اللصق والتحديد عند الضغط المطول على عناصر التحكم
    document.addEventListener("contextmenu", (event) => {
      if (event.target.closest && event.target.closest("#player, .touch-controls, canvas, .player-sheet")) event.preventDefault();
    });
    setupFileInputs();
    setupControls();
    setupModal();
    setupInstallPrompt();
    setupVisibilityAutosave();
    await seedBundledGames();
    await refreshGames();
    registerServiceWorker();
    if (!window.isSecureContext) showToast("للتثبيت والصوت الكامل، افتح الموقع عبر HTTPS.");
  }

  init().catch(error => {
    console.error(error);
    showToast(`تعذر تهيئة المكتبة: ${error.message || error}`);
  });
})();
