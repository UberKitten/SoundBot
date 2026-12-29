/**
 * Authenticated clip player.
 *
 * The first video-enabled sound click opens this persistent, movable, resizable
 * viewer. Soundboard audio remains owned by the normal Single/Chaos playback
 * engine; this element is muted and only displays the selected clip. While
 * visible, later video-enabled clicks retarget the same viewer. Hiding or
 * closing suppresses automatic reopening for the rest of the page session;
 * the explicit Show video control restores the most recently selected clip.
 *
 * The video streams from GET /api/admin/sounds/{name}/video (same-origin
 * cookies). The first request per sound may take a few seconds while the
 * server transcodes, so a spinner overlays the stage until `canplay`.
 *
 * Drag (title bar) and resize (bottom grip strip) both use pointer events with
 * pointer capture. Geometry is clamped to keep the title bar reachable and is
 * retained in sessionStorage.
 *
 * Layering: z-index 90 — above page content, below context menus and modals.
 */

import { soundVideoUrl } from "admin-api";
import type { AudioPlayback, Sound } from "audio";
import { isAdmin, onAuthChange } from "auth";

const MIN_WIDTH = 240;
const MIN_HEIGHT = 180;
const DEFAULT_WIDTH = 420;
const MARGIN = 16;
/** Minimum sliver of the title bar that must stay visible horizontally. */
const HEADER_VISIBLE_X_PX = 60;
/** Minimum height of the title bar that must stay visible vertically. */
const HEADER_VISIBLE_Y_PX = 40;
const RECT_STORAGE_KEY = "soundbot-video-player-rect";

interface PlayerRect {
  left: number;
  top: number;
  width: number;
  height: number;
}

interface Player {
  wrap: HTMLElement;
  titleEl: HTMLElement;
  errorEl: HTMLElement;
  video: HTMLVideoElement;
  rect: PlayerRect;
  currentName: string | null;
  playback: AudioPlayback | undefined;
  animationId: number | null;
  playRequested: boolean;
  onWindowResize: () => void;
}

/** Single player instance — everything retargets this. */
let player: Player | null = null;
let videoControl: HTMLButtonElement | null = null;
let lastVideoName: string | null = null;
let lastVideoPlayback: AudioPlayback | undefined;
let automaticOpeningSuppressed = false;

function ensureVideoControl(): HTMLButtonElement {
  if (videoControl && document.body.contains(videoControl)) return videoControl;

  const btn = document.createElement("button");
  btn.type = "button";
  btn.id = "admin-video-toggle";
  btn.className = "admin-video-btn";
  btn.addEventListener("click", () => {
    if (player) {
      hidePlayer(true);
    } else {
      showLastVideo();
    }
  });

  const header = document.querySelector("header");
  const authControls = document.querySelector("#auth-controls");
  if (header) {
    if (authControls) header.insertBefore(btn, authControls);
    else header.appendChild(btn);
  } else {
    document.body.appendChild(btn);
  }

  videoControl = btn;
  updateVideoControl();
  return btn;
}

function updateVideoControl(): void {
  if (!videoControl) return;
  const visible = player !== null;
  const label = visible ? "Hide video" : "Show video";
  videoControl.textContent = label;
  videoControl.title = label;
  videoControl.setAttribute("aria-label", label);
  videoControl.setAttribute("aria-pressed", visible ? "true" : "false");
  videoControl.disabled = !visible && lastVideoName === null;
}

/**
 * Install the authenticated Show video / Hide video control.
 */
export function initVideoControl(): void {
  onAuthChange((state) => {
    const btn = ensureVideoControl();
    const allowed = state.authenticated && state.can_admin;
    btn.hidden = !allowed;
    if (!allowed) {
      hidePlayer(false);
      lastVideoName = null;
      lastVideoPlayback = undefined;
      automaticOpeningSuppressed = false;
    }
    updateVideoControl();
  });
}

/**
 * Select and display a video-enabled sound without taking ownership of audio.
 *
 * Sound buttons always use the canonical Single/Chaos audio engine. Keeping
 * this one viewer muted prevents duplicate clip audio, while retargeting it
 * cannot cancel any overlapping Chaos voices.
 */
export function showClipForSoundClick(
  sound: Sound,
  playback: AudioPlayback | undefined
): void {
  if (!sound.has_video || !isAdmin()) return;

  lastVideoName = sound.name;
  lastVideoPlayback = playback;
  updateVideoControl();

  if (player) {
    loadSound(player, sound.name, playback);
    return;
  }
  if (automaticOpeningSuppressed) return;

  loadSound(ensurePlayer(), sound.name, playback);
}

function showLastVideo(): void {
  if (!lastVideoName || !isAdmin()) return;
  automaticOpeningSuppressed = false;
  loadSound(ensurePlayer(), lastVideoName, lastVideoPlayback);
}

/* ---- loading / retargeting ---- */

function loadSound(
  p: Player,
  name: string,
  playback: AudioPlayback | undefined
): void {
  p.playback = playback;
  p.playRequested = false;
  p.video.pause();
  try {
    p.video.currentTime = 0;
  } catch {
    /* not seekable yet */
  }
  if (
    p.currentName === name &&
    p.video.getAttribute("src") &&
    !p.wrap.classList.contains("video-error")
  ) {
    // Restart the selected request's clock, not an older overlapping voice.
    syncPlayback(p);
    return;
  }

  p.currentName = name;
  p.titleEl.textContent = name;
  p.wrap.setAttribute("aria-label", `Video clip: ${name}`);

  // Fresh load state: spinner visible, video hidden, error cleared. Rapid
  // retargets are last-wins by construction: swapping `src` aborts the
  // previous fetch, and the single persistent canplay/error listeners always
  // refer to the element's CURRENT resource — nothing stale stacks up.
  p.wrap.classList.remove("video-ready", "video-error");
  p.video.pause();
  p.video.src = soundVideoUrl(name);
  p.video.load();
  syncPlayback(p);
}

/** Keep this muted visual stream on the exact selected canonical audio clock. */
function syncPlayback(p: Player): void {
  if (p.animationId !== null) cancelAnimationFrame(p.animationId);
  p.animationId = null;
  const state = p.playback?.state ?? "stopped";
  if (state !== "playing") {
    p.video.pause();
    p.playRequested = false;
  }

  // Reassigning currentTime before seeked can restart the same seek every frame.
  if (p.video.seeking) {
    p.animationId = requestAnimationFrame(() => syncPlayback(p));
    return;
  }

  if (state === "stopped") {
    try {
      if (p.video.currentTime !== 0) p.video.currentTime = 0;
    } catch {
      /* not seekable yet */
    }
    return;
  }

  if (p.video.readyState >= 3) {
    const elapsed = p.playback?.currentTime ?? 0;
    const target = Number.isFinite(p.video.duration)
      ? Math.min(elapsed, p.video.duration)
      : elapsed;
    // Re-seek after buffering or readiness delays; don't seek every frame.
    if (
      (p.video.paused && p.video.currentTime !== target) ||
      Math.abs(p.video.currentTime - target) > 0.1
    ) {
      p.video.currentTime = target;
    }
    if (
      state === "playing" && p.video.paused && !p.playRequested &&
      target < p.video.duration
    ) {
      p.playRequested = true;
      p.video.play().catch(() => {
        /* autoplay guards — leave the muted viewer paused */
      });
    }
  }
  p.animationId = requestAnimationFrame(() => syncPlayback(p));
}

/* ---- construction ---- */

function ensurePlayer(): Player {
  if (player) return player;

  const wrap = document.createElement("div");
  wrap.className = "video-player";
  wrap.setAttribute("role", "dialog");
  wrap.tabIndex = -1;

  const header = document.createElement("div");
  header.className = "video-player-header";

  const titleEl = document.createElement("span");
  titleEl.className = "video-player-title";

  const closeBtn = document.createElement("button");
  closeBtn.type = "button";
  closeBtn.className = "video-player-close";
  closeBtn.setAttribute("aria-label", "Close");
  closeBtn.textContent = "×";

  header.appendChild(titleEl);
  header.appendChild(closeBtn);

  const stage = document.createElement("div");
  stage.className = "video-player-stage";

  const spinner = document.createElement("div");
  spinner.className = "video-player-loading";
  spinner.innerHTML =
    '<span class="admin-spinner" aria-hidden="true"></span>preparing clip…';

  const video = document.createElement("video");
  video.className = "video-player-video";
  video.controls = true;
  video.autoplay = false;
  video.defaultMuted = true;
  video.muted = true;
  video.playsInline = true;
  video.preload = "auto";

  const errorEl = document.createElement("div");
  errorEl.className = "video-player-error";

  stage.appendChild(video);
  stage.appendChild(spinner);
  stage.appendChild(errorEl);

  const footer = document.createElement("div");
  footer.className = "video-player-footer";
  footer.setAttribute("aria-hidden", "true");

  wrap.appendChild(header);
  wrap.appendChild(stage);
  wrap.appendChild(footer);

  const p: Player = {
    wrap,
    titleEl,
    errorEl,
    video,
    rect: { left: 0, top: 0, width: DEFAULT_WIDTH, height: MIN_HEIGHT },
    currentName: null,
    playback: undefined,
    animationId: null,
    playRequested: false,
    onWindowResize: () => {
      p.rect = clampRect(p.rect);
      applyRect(p);
    },
  };

  closeBtn.addEventListener("click", () => hidePlayer(true));

  // Escape closes only when focus is within the player (no document listener).
  wrap.addEventListener("keydown", (e: KeyboardEvent) => {
    if (e.key === "Escape") {
      e.stopPropagation();
      hidePlayer(true);
    }
  });

  // One persistent pair of media listeners; both refer to the element's
  // current resource, so retargets never leave stale handlers behind.
  video.addEventListener("canplay", () => {
    if (!video.getAttribute("src")) return;
    wrap.classList.remove("video-error");
    wrap.classList.add("video-ready");
    p.playRequested = false;
    syncPlayback(p);
  });
  video.addEventListener("error", () => {
    // Ignore the synthetic error from unloading src on close, and stale
    // events from a resource that a retarget's load() already replaced
    // (load() clears video.error for the new resource).
    if (!video.getAttribute("src") || !video.error) return;
    errorEl.textContent = `Couldn't load the video for "${p.currentName ?? "this sound"}".`;
    wrap.classList.remove("video-ready");
    wrap.classList.add("video-error");
  });

  attachDrag(p, header);
  attachResize(p, footer);

  document.body.appendChild(wrap);

  // Geometry: last session rect if any, else default size at bottom-right.
  const saved = loadSavedRect();
  if (saved) {
    p.rect = clampRect(saved);
  } else {
    const width = Math.min(
      Math.max(DEFAULT_WIDTH, MIN_WIDTH),
      Math.max(MIN_WIDTH, window.innerWidth * 0.95)
    );
    wrap.style.width = `${width}px`;
    // Natural height = header + 16:9 stage + footer (stage has a CSS
    // aspect-ratio until the height is frozen here).
    const height = wrap.offsetHeight;
    p.rect = clampRect({
      left: window.innerWidth - width - MARGIN,
      top: window.innerHeight - height - MARGIN,
      width,
      height,
    });
  }
  applyRect(p);

  window.addEventListener("resize", p.onWindowResize);

  player = p;
  updateVideoControl();
  return p;
}

function hidePlayer(suppressAutomaticOpening: boolean): void {
  if (suppressAutomaticOpening) automaticOpeningSuppressed = true;
  if (!player) {
    updateVideoControl();
    return;
  }
  const p = player;
  player = null;
  if (p.animationId !== null) cancelAnimationFrame(p.animationId);
  window.removeEventListener("resize", p.onWindowResize);
  // Pause + unload the muted visual stream while hidden.
  try {
    p.video.pause();
    p.video.removeAttribute("src");
    p.video.load();
  } catch {
    /* ignore */
  }
  p.wrap.remove();
  updateVideoControl();
}

/* ---- drag / resize (pointer events with capture: mouse + touch) ---- */

function attachDrag(p: Player, header: HTMLElement): void {
  header.addEventListener("pointerdown", (e: PointerEvent) => {
    // The ✕ is inside the header; don't turn its press into a drag.
    if ((e.target as HTMLElement).closest(".video-player-close")) return;
    e.preventDefault();
    p.wrap.focus();
    trackPointer(p, header, e, (dx, dy, start) => {
      p.rect = clampRect({
        ...p.rect,
        left: start.left + dx,
        top: start.top + dy,
      });
      applyRect(p);
    });
  });
}

function attachResize(p: Player, grip: HTMLElement): void {
  grip.addEventListener("pointerdown", (e: PointerEvent) => {
    e.preventDefault();
    trackPointer(p, grip, e, (dx, dy, start) => {
      p.rect = clampRect({
        ...p.rect,
        width: start.width + dx,
        height: start.height + dy,
      });
      applyRect(p);
    });
  });
}

/**
 * Capture a pointer on `el` and report movement deltas (viewport client
 * coordinates — the player is a fixed-position child of <body>, untransformed,
 * so client deltas map 1:1 onto left/top/width/height). Listeners live on the
 * captured element and are removed on pointerup/cancel; the final rect is
 * persisted for the session.
 */
function trackPointer(
  p: Player,
  el: HTMLElement,
  down: PointerEvent,
  onDelta: (dx: number, dy: number, start: PlayerRect) => void
): void {
  const start = { ...p.rect };
  const startX = down.clientX;
  const startY = down.clientY;

  try {
    el.setPointerCapture(down.pointerId);
  } catch {
    /* capture can fail if the pointer is already gone — move events just
       won't be retargeted, which degrades gracefully */
  }

  const onMove = (e: PointerEvent) => {
    if (e.pointerId !== down.pointerId) return;
    onDelta(e.clientX - startX, e.clientY - startY, start);
  };
  const onEnd = (e: PointerEvent) => {
    if (e.pointerId !== down.pointerId) return;
    el.removeEventListener("pointermove", onMove);
    el.removeEventListener("pointerup", onEnd);
    el.removeEventListener("pointercancel", onEnd);
    saveRect(p.rect);
  };
  el.addEventListener("pointermove", onMove);
  el.addEventListener("pointerup", onEnd);
  el.addEventListener("pointercancel", onEnd);
}

/* ---- geometry ---- */

function clampRect(r: PlayerRect): PlayerRect {
  const maxW = Math.max(MIN_WIDTH, window.innerWidth * 0.95);
  const maxH = Math.max(MIN_HEIGHT, window.innerHeight * 0.7);
  const width = Math.min(Math.max(r.width, MIN_WIDTH), maxW);
  const height = Math.min(Math.max(r.height, MIN_HEIGHT), maxH);

  // Keep a grabbable sliver of the title bar on-screen in both axes.
  const minLeft = -(width - HEADER_VISIBLE_X_PX);
  const maxLeft = window.innerWidth - HEADER_VISIBLE_X_PX;
  const left = Math.min(Math.max(r.left, minLeft), maxLeft);
  const maxTop = Math.max(0, window.innerHeight - HEADER_VISIBLE_Y_PX);
  const top = Math.min(Math.max(r.top, 0), maxTop);

  return { left, top, width, height };
}

function applyRect(p: Player): void {
  p.wrap.style.left = `${p.rect.left}px`;
  p.wrap.style.top = `${p.rect.top}px`;
  p.wrap.style.width = `${p.rect.width}px`;
  p.wrap.style.height = `${p.rect.height}px`;
}

/* ---- session persistence ---- */

function saveRect(rect: PlayerRect): void {
  try {
    sessionStorage.setItem(RECT_STORAGE_KEY, JSON.stringify(rect));
  } catch {
    /* storage unavailable — position just won't persist */
  }
}

function loadSavedRect(): PlayerRect | null {
  try {
    const raw = sessionStorage.getItem(RECT_STORAGE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<Record<keyof PlayerRect, unknown>>;
    const nums = [parsed.left, parsed.top, parsed.width, parsed.height];
    if (nums.some((n) => typeof n !== "number" || !isFinite(n))) return null;
    return {
      left: parsed.left as number,
      top: parsed.top as number,
      width: parsed.width as number,
      height: parsed.height as number,
    };
  } catch {
    return null;
  }
}
