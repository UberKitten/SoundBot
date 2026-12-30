/**
 * Shared waveform-editor core used by both the existing-sound trim editor
 * (trim-editor.ts) and the draft add-sound editor (draft-editor.ts).
 *
 * Owns the WaveSurfer instance, the single draggable/resizable trim region,
 * the transport buttons, timestamp edge inputs with nudges, zoom + preview
 * volume controls, and the keyboard shortcuts (space / s / e / l / , / .).
 * Mode-specific chrome — banner, footer buttons, save behavior, dismissal
 * side effects — is injected by the callers.
 */

import { ApiError } from "admin-api";
import { openModal, ModalController } from "modal";
import { showToast } from "toast";
import WaveSurfer from "wavesurfer";
import RegionsPlugin, { Region } from "wavesurfer-regions";
import {
  computeZoomScroll,
  decideWheelZoom,
  formatTimestamp,
  frameSelection,
  normalizeZoom,
  parseTimestamp,
  retainPendingZoomFocus,
  shouldFocusSelection,
  stepZoom,
  zoomLimit,
  ZoomFrame,
  WAVEFORM_ZOOM_MIN,
} from "waveform-controls";
import { bindWaveformTouch, guardEditorZoom } from "waveform-touch";
import {
  createWaveformPreviewPlayback,
  selectWaveformPlaybackBackend,
  WaveformPreviewPlayback,
} from "waveform-playback";

const EDGE_PREVIEW_SECONDS = 1.5;
export const MIN_REGION_LENGTH = 0.05;
const PREVIEW_VOLUME_MIN = 0;
const PREVIEW_VOLUME_MAX = 200;
/** Pointer travel below this (px) between down/up counts as a click, not a drag. */
const CLICK_MOVE_TOLERANCE = 5;
/** Playhead within this many seconds of the region end → play the full region. */
const PLAYHEAD_END_EPSILON = 0.05;

/** Audio + trim metadata the editor operates on (WaveformInfo-compatible). */
export interface EditorInfo {
  audio_url: string;
  duration: number;
  start: number | null;
  end: number | null;
  source_title: string | null;
  source_url: string | null;
}

/** Snapshot of the current trim selection. */
export interface TrimState {
  duration: number;
  start: number;
  end: number;
}

export interface WaveformEditorCore {
  modal: ModalController;
  getState(): TrimState;
  /** True when trim bounds differ from their initial values (or extraDirty). */
  isDirty(): boolean;
  isBusy(): boolean;
  /** Toggle the saving/busy state (blocks close + pointer events). */
  setBusy(busy: boolean): void;
  stopPlayback(): void;
  /** Re-fetch info and rebuild the waveform UI (used after redownload). */
  reload(load: () => Promise<EditorInfo>): Promise<void>;
  /** Close without guards or the onDismissed callback (after a save). */
  complete(): void;
  /** Toast an ApiError message (or a generic fallback). */
  handleError(e: unknown): void;
}

export interface WaveformEditorOptions {
  title: string | HTMLElement;
  className?: string;
  /** Banner text rendered at the top of the body (draft mode). */
  banner?: string;
  /** Confirm prompt shown when dismissing with unsaved changes. */
  confirmDismissMessage?: string;
  /** Fetch the audio + trim metadata to edit. */
  load: () => Promise<EditorInfo>;
  /** Build the mode-specific footer (name field / save / cancel etc.). */
  buildFooter: (core: WaveformEditorCore) => HTMLElement;
  /** Additional dirty state beyond the region (e.g. a typed name). */
  extraDirty?: () => boolean;
  /** Fires when the editor closes without complete() (cancel/Esc/backdrop). */
  onDismissed?: () => void;
  /** Draft-only mobile progression; desktop keeps the complete editor visible. */
  mobileDraftFlow?: {
    sourceUrl: string;
    sourceTitle: string | null;
  };
}

interface EditorState {
  duration: number;
  start: number;
  end: number;
  initialStart: number;
  initialEnd: number;
}

function clamp(v: number, lo: number, hi: number): number {
  return Math.max(lo, Math.min(hi, v));
}


function svgIcon(paths: string): string {
  return `<svg class="icon" aria-hidden="true" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">${paths}</svg>`;
}

const ICON_PLAY = svgIcon('<polygon points="6 3 20 12 6 21 6 3"/>');
const ICON_PAUSE = svgIcon(
  '<rect x="6" y="4" width="4" height="16" rx="1"/><rect x="14" y="4" width="4" height="16" rx="1"/>'
);
const ICON_LOOP = svgIcon(
  '<path d="m17 2 4 4-4 4"/><path d="M3 11v-1a4 4 0 0 1 4-4h14"/><path d="m7 22-4-4 4-4"/><path d="M21 13v1a4 4 0 0 1-4 4H3"/>'
);

export function openWaveformEditor(
  opts: WaveformEditorOptions
): WaveformEditorCore {
  let wavesurfer: WaveSurfer | null = null;
  let region: Region | null = null;
  let regions: RegionsPlugin | null = null;
  let previewPlayback: WaveformPreviewPlayback | null = null;
  let loop = false;
  let busy = false;
  let destroyed = false;
  let completed = false;
  // Guards the region<->input sync loop against feedback.
  let syncing = false;
  // When set, playback auto-stops once currentTime passes this point.
  let playStopAt: number | null = null;
  // True once the regions plugin reports a drag/resize during the current
  // pointer press — used to tell region drags apart from plain clicks.
  let regionMovedDuringPointer = false;
  // Preview gain is deliberately ephemeral: it is not part of trim state,
  // dirty checks, reload metadata, or save requests.
  let previewVolumePercent = 100;
  let interactionCleanup: (() => void) | null = null;

  const state: EditorState = {
    duration: 0,
    start: 0,
    end: 0,
    initialStart: 0,
    initialEnd: 0,
  };

  const isDirty = (): boolean =>
    state.start !== state.initialStart ||
    state.end !== state.initialEnd ||
    (opts.extraDirty?.() ?? false);

  const modal: ModalController = openModal({
    title: opts.title,
    className: opts.className ?? "trim-editor",
    beforeClose: () => {
      if (busy) return false;
      if (isDirty()) {
        return window.confirm(
          opts.confirmDismissMessage ?? "Discard unsaved changes?"
        );
      }
      return true;
    },
    onClosed: () => {
      destroyed = true;
      releaseZoomGuard();
      document.removeEventListener("keydown", onKeydown, true);
      destroyWavesurfer();
      if (!completed) opts.onDismissed?.();
    },
  });

  const releaseZoomGuard = guardEditorZoom(modal.overlay);

  // ---- initial "loading" body ----
  const loading = document.createElement("div");
  loading.className = "trim-loading";
  loading.textContent = "preparing waveform…";
  modal.body.appendChild(loading);

  // ---- keyboard shortcuts (ignored while typing in inputs) ----
  const onKeydown = (e: KeyboardEvent) => {
    if (destroyed || busy) return;
    const target = e.target as HTMLElement | null;
    const typing =
      target &&
      (target.tagName === "INPUT" ||
        target.tagName === "TEXTAREA" ||
        target.tagName === "SELECT");
    if (typing) return;
    if (e.metaKey || e.ctrlKey || e.altKey) return;

    switch (e.key) {
      case " ":
        e.preventDefault();
        togglePlayRegion();
        break;
      case "s":
      case "S":
        e.preventDefault();
        playEdge("start");
        break;
      case "e":
      case "E":
        e.preventDefault();
        playEdge("end");
        break;
      case "l":
      case "L":
        e.preventDefault();
        toggleLoop();
        break;
      case ",":
        e.preventDefault();
        nudgeNearest(-0.05);
        break;
      case ".":
        e.preventDefault();
        nudgeNearest(0.05);
        break;
      default:
        break;
    }
  };
  document.addEventListener("keydown", onKeydown, true);

  // Placeholders assigned once the UI is built.
  let startInput: HTMLInputElement | null = null;
  let endInput: HTMLInputElement | null = null;
  let playBtn: HTMLButtonElement | null = null;
  let loopBtn: HTMLButtonElement | null = null;
  let playheadReadout: HTMLOutputElement | null = null;
  let regionReadout: HTMLOutputElement | null = null;
  let mobileStep: "source" | "trim" | "name" = "trim";

  function setMobileStep(step: "source" | "trim" | "name"): void {
    if (mobileStep === "trim" && step !== "trim") stopPlayback();
    mobileStep = step;
    modal.modal.dataset.mobileStep = step;
    modal.body
      .querySelectorAll<HTMLButtonElement>("[data-mobile-step-target]")
      .forEach((button) => {
        const current = button.dataset.mobileStepTarget === step;
        button.classList.toggle("current", current);
        if (current) button.setAttribute("aria-current", "step");
        else button.removeAttribute("aria-current");
      });
    modal.body.scrollTop = 0;
    window.setTimeout(() => {
      const target =
        step === "name"
          ? modal.body.querySelector<HTMLInputElement>(".draft-name-field input")
          : modal.body.querySelector<HTMLButtonElement>(
              `[data-mobile-step-target="${step}"]`
            );
      target?.focus();
    }, 0);
  }

  function updatePlayheadReadout(t: number): void {
    if (playheadReadout) {
      playheadReadout.value = formatTimestamp(Math.max(0, t));
    }
  }

  function updateRegionReadout(): void {
    if (!regionReadout) return;
    regionReadout.value = formatTimestamp(
      Math.max(0, state.end - state.start)
    );
  }

  function destroyWavesurfer(): void {
    interactionCleanup?.();
    interactionCleanup = null;
    if (wavesurfer) {
      try {
        wavesurfer.destroy();
      } catch {
        /* ignore */
      }
      wavesurfer = null;
      region = null;
      regions = null;
    }
    previewPlayback?.destroy();
    previewPlayback = null;
  }

  function applyRegionToState(): void {
    if (!region) return;
    const start = clamp(region.start, 0, state.duration);
    let end = clamp(region.end, 0, state.duration);
    if (end - start < MIN_REGION_LENGTH) {
      end = clamp(start + MIN_REGION_LENGTH, 0, state.duration);
    }
    state.start = start;
    state.end = end;
    syncInputs();
  }

  function syncInputs(): void {
    if (startInput) startInput.value = formatTimestamp(state.start);
    if (endInput) endInput.value = formatTimestamp(state.end);
    updateRegionReadout();
  }

  function setRegionBounds(start: number, end: number): void {
    // Keep start within [0, duration - MIN] so a valid-length region always fits.
    const maxStart = Math.max(0, state.duration - MIN_REGION_LENGTH);
    const s = clamp(start, 0, maxStart);
    let e = clamp(end, s + MIN_REGION_LENGTH, state.duration);
    if (e - s < MIN_REGION_LENGTH) {
      e = clamp(s + MIN_REGION_LENGTH, 0, state.duration);
    }
    state.start = s;
    state.end = e;
    syncing = true;
    region?.setOptions({ start: s, end: e });
    syncing = false;
    syncInputs();
  }

  function stopPlayback(): void {
    playStopAt = null;
    previewPlayback?.pause();
    updatePlayButton();
  }

  function updatePlayButton(): void {
    if (!playBtn) return;
    const playing = !!wavesurfer && wavesurfer.isPlaying();
    playBtn.innerHTML = playing
      ? `${ICON_PAUSE}<span>Pause selection</span>`
      : `${ICON_PLAY}<span>Play selection</span>`;
    playBtn.setAttribute("aria-pressed", playing ? "true" : "false");
  }

  function togglePlayRegion(): void {
    if (!wavesurfer) return;
    if (wavesurfer.isPlaying()) {
      stopPlayback();
      return;
    }
    // If the playhead sits inside the region (and not right at its end),
    // audition from there to the region end; otherwise play the full region.
    const t = wavesurfer.getCurrentTime();
    if (t >= state.start && t < state.end - PLAYHEAD_END_EPSILON) {
      playRange(t, state.end);
    } else {
      playRange(state.start, state.end);
    }
  }

  function playRange(from: number, to: number): void {
    if (!wavesurfer || state.duration <= 0) return;
    const start = clamp(from, 0, state.duration);
    const end = clamp(to, start + 0.001, state.duration);
    playStopAt = end;
    const playback = previewPlayback;
    void playback?.play(start).catch(() => {
      if (previewPlayback === playback) stopPlayback();
    });
    updatePlayButton();
  }


  function playEdge(edge: "start" | "end"): void {
    if (edge === "start") {
      // Play from the region start through to the region end — auditioning the
      // start shouldn't cut off mid-sound. Stop manually (Space) when satisfied.
      playRange(state.start, state.end);
    } else {
      const from = Math.max(state.end - EDGE_PREVIEW_SECONDS, state.start);
      playRange(from, state.end);
    }
  }

  function toggleLoop(): void {
    loop = !loop;
    if (loopBtn) {
      loopBtn.classList.toggle("active", loop);
      loopBtn.setAttribute("aria-pressed", loop ? "true" : "false");
    }
  }

  function nudge(edge: "start" | "end", delta: number): void {
    if (edge === "start") {
      setRegionBounds(state.start + delta, state.end);
    } else {
      setRegionBounds(state.start, state.end + delta);
    }
  }

  function nudgeNearest(delta: number): void {
    // Nudge whichever edge is closer to the current playhead (fallback: end).
    const t = wavesurfer?.getCurrentTime() ?? state.end;
    const nearStart = Math.abs(t - state.start) <= Math.abs(t - state.end);
    nudge(nearStart ? "start" : "end", delta);
  }

  function onTimeupdate(currentTime: number): void {
    updatePlayheadReadout(currentTime);
    if (playStopAt === null || !wavesurfer?.isPlaying()) return;
    if (currentTime >= playStopAt) {
      if (loop) {
        // Loop region playback: jump back to region start.
        wavesurfer?.setTime(state.start);
        playStopAt = state.end;
      } else {
        stopPlayback();
      }
    }
  }

  function buildUI(info: EditorInfo): void {
    modal.body.innerHTML = "";
    if (opts.mobileDraftFlow) {
      const progress = document.createElement("nav");
      progress.className = "draft-progress";
      progress.setAttribute("aria-label", "Add sound progress");
      const labels: Array<["source" | "trim" | "name", string]> = [
        ["source", "Source"],
        ["trim", "Trim"],
        ["name", "Name & save"],
      ];
      labels.forEach(([step, label], index) => {
        const button = document.createElement("button");
        button.type = "button";
        button.dataset.mobileStepTarget = step;
        button.innerHTML = `<span>${index + 1}</span>${label}`;
        button.addEventListener("click", () => setMobileStep(step));
        progress.appendChild(button);
      });
      modal.body.appendChild(progress);
    }

    // -- draft/banner note --
    if (opts.banner) {
      const banner = document.createElement("div");
      banner.className = "draft-banner";
      banner.textContent = opts.banner;
      modal.body.appendChild(banner);
    }

    // -- source summary (also the first mobile step for a new draft) --
    const sourceUrl = info.source_url || opts.mobileDraftFlow?.sourceUrl || null;
    const sourceTitle = info.source_title || opts.mobileDraftFlow?.sourceTitle;
    if (sourceTitle || sourceUrl) {
      const meta = document.createElement("section");
      meta.className = "trim-source draft-source-step";
      if (opts.mobileDraftFlow) {
        const eyebrow = document.createElement("div");
        eyebrow.className = "draft-source-status";
        eyebrow.textContent = "Source ready";
        meta.appendChild(eyebrow);
      }
      if (sourceUrl) {
        const a = document.createElement("a");
        a.href = sourceUrl;
        a.target = "_blank";
        a.rel = "noopener noreferrer";
        a.textContent = sourceTitle || sourceUrl;
        meta.appendChild(a);
        if (sourceTitle) {
          const address = document.createElement("div");
          address.className = "draft-source-url";
          address.textContent = sourceUrl;
          meta.appendChild(address);
        }
      } else if (sourceTitle) {
        meta.append(sourceTitle);
      }
      if (opts.mobileDraftFlow) {
        const sourceActions = document.createElement("div");
        sourceActions.className = "mobile-step-actions";
        const next = document.createElement("button");
        next.type = "button";
        next.className = "trim-btn trim-btn-primary";
        next.textContent = "Continue to trim";
        next.addEventListener("click", () => setMobileStep("trim"));
        sourceActions.appendChild(next);
        meta.appendChild(sourceActions);
      }
      modal.body.appendChild(meta);
    }

    // -- waveform container --
    const waveContainer = document.createElement("div");
    waveContainer.className = "trim-waveform draft-trim-step";
    modal.body.appendChild(waveContainer);

    // ---- click-to-seek + hover time tooltip ------------------------------
    //
    // The regions plugin's drag helper stopPropagation()s pointerdown on the
    // region element (and the trim region spans the full source by default),
    // so wavesurfer's own click→seek never sees interactions there. We listen
    // on the waveform container in the CAPTURE phase — ancestors' capture
    // listeners run before the region's target-phase stopPropagation — and
    // seek on plain clicks ourselves.
    //
    // Pointer state machine:
    //   pointerdown  → remember pointer id + position, clear "region moved"
    //   region-update (plugin) → flag "region moved" (body drag OR handle
    //                  resize; the plugin only emits this from real pointer
    //                  drags — programmatic setOptions never emits it)
    //   pointerup    → same pointer, moved < CLICK_MOVE_TOLERANCE px, and no
    //                  region-update in between ⇒ it was a click ⇒ setTime()
    //   pointercancel / pointermove with no buttons ⇒ reset stale state
    //
    // x→time uses the wrapper's bounding rect: the wrapper is the full-width
    // waveform element (wavesurfer sets its width to duration·pxPerSec under
    // zoom), so rect.left already accounts for horizontal scroll and
    // (clientX − rect.left) / rect.width is the fraction of the duration —
    // the exact math wavesurfer's own renderer click handler uses.

    /**
     * Time under a viewport point, or null before the waveform is ready or
     * when the point is vertically outside the waveform (e.g. the horizontal
     * scrollbar under a zoomed waveform — seeking from there would be wrong).
     */
    function timeAtClientPoint(clientX: number, clientY: number): number | null {
      if (!wavesurfer || state.duration <= 0) return null;
      const rect = wavesurfer.getWrapper().getBoundingClientRect();
      if (rect.width <= 0) return null;
      if (clientY < rect.top || clientY > rect.bottom) return null;
      const frac = clamp((clientX - rect.left) / rect.width, 0, 1);
      return frac * state.duration;
    }

    let pointerDown: { id: number; x: number; y: number } | null = null;
    regionMovedDuringPointer = false;

    const tooltip = document.createElement("div");
    tooltip.className = "trim-hover-time";
    tooltip.hidden = true;
    waveContainer.appendChild(tooltip);

    function hideTooltip(): void {
      tooltip.hidden = true;
    }

    waveContainer.addEventListener(
      "pointerdown",
      (e: PointerEvent) => {
        if (e.pointerType === "touch") {
          // Neither WaveSurfer drag helper tracks pointer IDs. Keep touch
          // presses out of both before they install document listeners.
          pointerDown = null;
          e.stopPropagation();
          return;
        }
        if (e.button !== 0) return;
        pointerDown = { id: e.pointerId, x: e.clientX, y: e.clientY };
        regionMovedDuringPointer = false;
        hideTooltip();
      },
      true
    );

    waveContainer.addEventListener(
      "pointerup",
      (e: PointerEvent) => {
        const down = pointerDown;
        pointerDown = null;
        if (!down || down.id !== e.pointerId) return;
        if (regionMovedDuringPointer) return;
        const moved = Math.hypot(e.clientX - down.x, e.clientY - down.y);
        if (moved >= CLICK_MOVE_TOLERANCE) return;
        const t = timeAtClientPoint(e.clientX, e.clientY);
        if (t === null) return;
        // setTime also emits "timeupdate", which refreshes the readout.
        wavesurfer?.setTime(t);
      },
      true
    );

    waveContainer.addEventListener(
      "pointercancel",
      () => {
        pointerDown = null;
      },
      true
    );

    // Hover tooltip: mouse only (no hover on touch), hidden while a pointer
    // is down (dragging a region edge/body), rAF-throttled.
    let hoverX = 0;
    let hoverY = 0;
    let tooltipRaf = 0;
    waveContainer.addEventListener("pointermove", (e: PointerEvent) => {
      // A pointerup outside the container leaves stale down-state; a
      // buttonless move means that press ended elsewhere.
      if (pointerDown && e.buttons === 0) pointerDown = null;
      if (e.pointerType !== "mouse" || pointerDown) return;
      hoverX = e.clientX;
      hoverY = e.clientY;
      if (tooltipRaf) return;
      tooltipRaf = requestAnimationFrame(() => {
        tooltipRaf = 0;
        if (destroyed) return;
        const t = timeAtClientPoint(hoverX, hoverY);
        if (t === null) {
          hideTooltip();
          return;
        }
        const rect = waveContainer.getBoundingClientRect();
        // Keep the (centered) label inside the container at the edges.
        const x = clamp(hoverX - rect.left, 28, Math.max(28, rect.width - 28));
        tooltip.textContent = formatTimestamp(Math.max(0, t));
        tooltip.style.left = `${x}px`;
        tooltip.hidden = false;
      });
    });
    waveContainer.addEventListener("pointerleave", hideTooltip);

    // Pointer release already handles seeking. Never let a compatibility
    // click (including one synthesized after a pinch) seek a second time.
    waveContainer.addEventListener("click", (e) => e.stopPropagation(), true);

    const zoomBar = document.createElement("div");
    zoomBar.className = "trim-zoom-bar draft-trim-step";
    zoomBar.setAttribute("role", "group");
    zoomBar.setAttribute("aria-label", "Waveform zoom controls");
    const zoomLabel = document.createElement("span");
    zoomLabel.textContent = "Zoom";
    zoomBar.appendChild(zoomLabel);

    function zoomButton(label: string, content: string, action: () => void) {
      const button = document.createElement("button");
      button.type = "button";
      button.className = "trim-btn";
      button.title = label;
      button.setAttribute("aria-label", label);
      button.innerHTML = content;
      button.disabled = true;
      button.addEventListener("click", action);
      zoomBar.appendChild(button);
      return button;
    }

    const zoomOut = zoomButton("Zoom out", svgIcon('<path d="M5 12h14"/>'), () =>
      zoomAtCenter(stepZoom(view(), currentZoom, "out"))
    );
    const zoomIn = zoomButton("Zoom in", svgIcon('<path d="M5 12h14M12 5v14"/>'), () =>
      zoomAtCenter(stepZoom(view(), currentZoom, "in"))
    );
    zoomButton("Zoom to selection start", "Start", () => focusOn("start"));
    zoomButton("Zoom to selection end", "End", () => focusOn("end"));
    zoomButton("Zoom to selection", "Selection", () => focusOn("selection"));
    const zoomAll = zoomButton("Zoom out to full waveform", "All", () =>
      zoomAtCenter(WAVEFORM_ZOOM_MIN)
    );
    modal.body.appendChild(zoomBar);

    // -- primary transport row --
    const transport = document.createElement("div");
    transport.className = "trim-transport draft-trim-step";

    playBtn = document.createElement("button");
    playBtn.type = "button";
    playBtn.className = "trim-btn trim-btn-primary trim-play-selection";
    playBtn.title =
      "Play selection (Space) — starts from the playhead when it is inside the selection";
    playBtn.addEventListener("click", togglePlayRegion);

    const startEdgeBtn = document.createElement("button");
    startEdgeBtn.type = "button";
    startEdgeBtn.className = "trim-btn";
    startEdgeBtn.title = "Play from region start (s)";
    startEdgeBtn.innerHTML = `${ICON_PLAY}<span>Start</span>`;
    startEdgeBtn.addEventListener("click", () => playEdge("start"));

    const endEdgeBtn = document.createElement("button");
    endEdgeBtn.type = "button";
    endEdgeBtn.className = "trim-btn";
    endEdgeBtn.title = "Play last 1.5s of region (e)";
    endEdgeBtn.innerHTML = `${ICON_PLAY}<span>End</span>`;
    endEdgeBtn.addEventListener("click", () => playEdge("end"));

    loopBtn = document.createElement("button");
    loopBtn.type = "button";
    loopBtn.className = "trim-btn trim-btn-toggle";
    loopBtn.title = "Loop region playback (l)";
    loopBtn.setAttribute("aria-pressed", "false");
    loopBtn.innerHTML = `${ICON_LOOP}<span>Loop</span>`;
    loopBtn.addEventListener("click", toggleLoop);

    transport.appendChild(playBtn);
    transport.appendChild(startEdgeBtn);
    transport.appendChild(endEdgeBtn);
    transport.appendChild(loopBtn);

    // -- playhead position + region length readouts --
    const readouts = document.createElement("div");
    readouts.className = "trim-readouts";

    const makeReadout = (
      label: string,
      title: string
    ): [HTMLSpanElement, HTMLOutputElement] => {
      const readout = document.createElement("span");
      readout.className = "trim-readout";
      readout.title = title;

      const readoutLabel = document.createElement("span");
      readoutLabel.className = "trim-readout-label";
      readoutLabel.textContent = label;

      const value = document.createElement("output");
      value.className = "trim-readout-value";
      value.setAttribute("aria-label", title);

      readout.append(readoutLabel, value);
      return [readout, value];
    };

    const [playhead, playheadValue] = makeReadout(
      "Playhead",
      "Playhead position (click the waveform to move it)"
    );
    const [duration, durationValue] = makeReadout(
      "Duration",
      "Region length"
    );
    playheadReadout = playheadValue;
    regionReadout = durationValue;
    readouts.append(playhead, duration);
    transport.appendChild(readouts);

    modal.body.appendChild(transport);
    updatePlayButton();

    // -- edge editors (start / end) with timestamp text inputs + nudges --
    const edges = document.createElement("div");
    edges.className = "trim-edges draft-trim-step";

    const makeEdge = (label: string, which: "start" | "end") => {
      const wrap = document.createElement("div");
      wrap.className = "trim-edge";

      const heading = document.createElement("div");
      heading.className = "trim-edge-heading";
      heading.textContent = label;

      const inputRow = document.createElement("div");
      inputRow.className = "trim-edge-input";

      const input = document.createElement("input");
      input.type = "text";
      input.inputMode = "decimal";
      input.className = "trim-number";
      input.placeholder = "HH:MM:SS";
      input.setAttribute("aria-label", `${label} timestamp`);

      const unit = document.createElement("span");
      unit.className = "trim-unit";
      unit.textContent = "HH:MM:SS";

      const commit = () => {
        const parsed = parseTimestamp(input.value);
        if (parsed === null) {
          syncInputs();
          return;
        }
        if (which === "start") setRegionBounds(parsed, state.end);
        else setRegionBounds(state.start, parsed);
      };
      input.addEventListener("change", commit);
      input.addEventListener("blur", commit);

      inputRow.appendChild(input);
      inputRow.appendChild(unit);

      const nudges = document.createElement("div");
      nudges.className = "trim-nudges";
      for (const delta of [-0.5, -0.05, 0.05, 0.5]) {
        const b = document.createElement("button");
        b.type = "button";
        b.className = "trim-nudge";
        b.textContent = delta > 0 ? `+${delta}` : `${delta}`;
        b.addEventListener("click", () => nudge(which, delta));
        nudges.appendChild(b);
      }

      wrap.appendChild(heading);
      wrap.appendChild(inputRow);
      wrap.appendChild(nudges);

      if (which === "start") startInput = input;
      else endInput = input;

      return wrap;
    };

    edges.appendChild(makeEdge("Start", "start"));
    edges.appendChild(makeEdge("End", "end"));
    modal.body.appendChild(edges);

    // -- zoom + preview-volume row --
    const tools = document.createElement("div");
    tools.className = "trim-tools";

    const zoomWrap = document.createElement("label");
    zoomWrap.className = "trim-zoom";
    zoomWrap.textContent = "Zoom";
    const zoom = document.createElement("input");
    zoom.type = "range";
    zoom.min = String(WAVEFORM_ZOOM_MIN);
    zoom.step = "any";
    zoom.disabled = true;
    zoom.value = String(WAVEFORM_ZOOM_MIN);
    zoom.setAttribute("aria-label", "Waveform zoom");
    let currentZoom = WAVEFORM_ZOOM_MIN;
    zoom.addEventListener("input", () => zoomAtCenter(Number(zoom.value)));
    // A native range increment can fall entirely below the fit threshold,
    // sending the slider back to zero on every keypress.
    zoom.addEventListener("keydown", (event) => {
      const increase = ["ArrowRight", "ArrowUp", "PageUp"].includes(event.key);
      if (!increase && !["ArrowLeft", "ArrowDown", "PageDown"].includes(event.key)) return;
      event.preventDefault();
      zoomAtCenter(stepZoom(view(), currentZoom, increase ? "in" : "out"));
    });
    zoomWrap.appendChild(zoom);

    const volWrap = document.createElement("label");
    volWrap.className = "trim-volume";
    volWrap.textContent = "Preview volume";
    volWrap.title = "Playback only; does not change the saved sound volume";
    const vol = document.createElement("input");
    vol.type = "range";
    vol.className = "trim-volume-range";
    vol.min = String(PREVIEW_VOLUME_MIN);
    vol.max = String(PREVIEW_VOLUME_MAX);
    vol.step = "1";
    vol.value = String(previewVolumePercent);
    vol.setAttribute("aria-label", "Preview volume percentage");
    const volValue = document.createElement("output");
    volValue.textContent = `${previewVolumePercent}%`;
    vol.addEventListener("input", () => {
      previewVolumePercent = clamp(
        Number(vol.value),
        PREVIEW_VOLUME_MIN,
        PREVIEW_VOLUME_MAX
      );
      vol.value = String(previewVolumePercent);
      volValue.textContent = `${previewVolumePercent}%`;
      previewPlayback?.setVolume(previewVolumePercent / 100);
    });
    volWrap.appendChild(vol);
    volWrap.appendChild(volValue);

    tools.appendChild(zoomWrap);
    tools.appendChild(volWrap);

    // Precision nudges and less-common playback settings stay available
    // without competing with the primary selection controls.
    const advanced = document.createElement("details");
    advanced.className = "trim-advanced draft-trim-step";
    const advancedSummary = document.createElement("summary");
    advancedSummary.textContent = "Fine tune & preview settings";
    advanced.appendChild(advancedSummary);
    const fineGrid = document.createElement("div");
    fineGrid.className = "trim-fine-grid";
    edges.querySelectorAll<HTMLElement>(".trim-edge").forEach((edge) => {
      const heading = edge.querySelector(".trim-edge-heading")?.textContent ?? "";
      const nudges = edge.querySelector<HTMLElement>(".trim-nudges");
      if (!nudges) return;
      const group = document.createElement("div");
      group.className = "trim-fine-group";
      const label = document.createElement("div");
      label.className = "trim-edge-heading";
      label.textContent = `${heading} precision`;
      group.appendChild(label);
      group.appendChild(nudges);
      fineGrid.appendChild(group);
    });
    advanced.appendChild(fineGrid);
    advanced.appendChild(tools);

    const hint = document.createElement("div");
    hint.className = "trim-hint";
    hint.innerHTML =
      '<span class="trim-hint-pointer">Click the waveform to move the playhead · Space play/pause · s / e check edges · l loop · , . nudge nearest edge</span>' +
      '<span class="trim-hint-touch">Tap to seek. Pinch to zoom, swipe to pan, or drag a handle to trim. Hold and drag to move the selection.</span>';
    advanced.appendChild(hint);
    modal.body.appendChild(advanced);

    if (opts.mobileDraftFlow) {
      const trimActions = document.createElement("div");
      trimActions.className = "mobile-step-actions draft-trim-step";
      const back = document.createElement("button");
      back.type = "button";
      back.className = "trim-btn";
      back.textContent = "Back";
      back.addEventListener("click", () => setMobileStep("source"));
      const next = document.createElement("button");
      next.type = "button";
      next.className = "trim-btn trim-btn-primary";
      next.textContent = "Next: name & save";
      next.addEventListener("click", () => setMobileStep("name"));
      trimActions.append(back, next);
      modal.body.appendChild(trimActions);
    }

    // -- mode-specific footer --
    const footer = opts.buildFooter(core);
    if (opts.mobileDraftFlow) {
      footer.classList.add("draft-name-step");
      const actions = footer.querySelector(".draft-actions");
      if (actions) {
        const back = document.createElement("button");
        back.type = "button";
        back.className = "trim-btn mobile-name-back";
        back.textContent = "Back";
        back.addEventListener("click", () => setMobileStep("trim"));
        actions.insertBefore(back, actions.firstChild);
      }
    }
    modal.body.appendChild(footer);
    if (opts.mobileDraftFlow) setMobileStep(mobileStep);

    // ---- create WaveSurfer ----
    const playbackBackend = selectWaveformPlaybackBackend();
    const waveformHeight = parseFloat(getComputedStyle(waveContainer).minHeight);
    const ws = WaveSurfer.create({
      container: waveContainer,
      // Use decoded PCM for precise VBR seeks except on pre-AudioSession iOS.
      backend: playbackBackend,
      height: waveformHeight,
      waveColor: "rgba(255,255,255,0.35)",
      progressColor: "rgba(66,65,179,0.9)",
      cursorColor: "#bf0000",
      cursorWidth: 2,
      normalize: true,
      dragToSeek: true,
      autoScroll: true,
      url: info.audio_url,
    });
    previewPlayback = createWaveformPreviewPlayback(
      ws,
      playbackBackend,
      previewVolumePercent / 100
    );

    const view = () => ({ duration: state.duration, viewportWidth: ws.getWidth() });
    let wheelRaf = 0;
    let pendingWheel: ZoomFrame | null = null;

    function applyZoom({ nextZoom, ...focus }: ZoomFrame): void {
      if (wheelRaf) cancelAnimationFrame(wheelRaf);
      wheelRaf = 0;
      pendingWheel = null;
      const viewport = view();
      if (!viewport.viewportWidth || !viewport.duration) return;
      const value = normalizeZoom(viewport, nextZoom);
      const previousScroll = ws.getScroll();
      if (currentZoom !== value) ws.zoom(value);
      currentZoom = value;
      // WaveSurfer updates the scrollable width synchronously during zoom.
      ws.setScroll(computeZoomScroll({ ...viewport, ...focus, nextZoom: value }));
      if (ws.getScroll() === previousScroll) {
        // v7.8.6 only reattaches virtualized regions on scroll. Zooming out
        // or widening the viewport can reveal a region without scrolling.
        ws.getWrapper().parentElement?.dispatchEvent(new Event("scroll"));
      }
      const max = zoomLimit(viewport);
      zoom.max = String(max);
      zoom.value = String(value);
      zoomIn.disabled = value >= max;
      zoomOut.disabled = zoomAll.disabled = value === WAVEFORM_ZOOM_MIN;
    }

    function zoomAtCenter(nextZoom: number): void {
      const width = ws.getWidth();
      const focalViewportX = width / 2;
      const effective = Math.max(currentZoom, width / state.duration);
      applyZoom({
        nextZoom,
        focalViewportX,
        focalTime: (ws.getScroll() + focalViewportX) / effective,
      });
    }

    function focusOn(target: "start" | "end" | "selection"): void {
      applyZoom(frameSelection(view(), state.start, state.end, target));
    }

    const onWaveformWheel = (event: WheelEvent) => {
      const viewport = view();
      if (zoom.disabled || !viewport.viewportWidth) return;
      const fit = viewport.viewportWidth / viewport.duration;
      const decision = decideWheelZoom({
        currentZoom: pendingWheel?.nextZoom ?? currentZoom,
        minZoom: fit,
        maxZoom: zoomLimit(viewport),
        deltaX: event.deltaX,
        deltaY: event.deltaY,
        ctrlKey: event.ctrlKey,
        metaKey: event.metaKey,
      });
      if (!decision.handled) return;
      event.preventDefault();
      const pointerTime = timeAtClientPoint(event.clientX, event.clientY);
      const focalTime = pointerTime ?? ws.getCurrentTime();
      const focalViewportX = focalTime * Math.max(currentZoom, fit) - ws.getScroll();
      pendingWheel = {
        ...retainPendingZoomFocus(pendingWheel, { focalTime, focalViewportX }),
        nextZoom: decision.nextZoom,
      };
      if (!wheelRaf) {
        wheelRaf = requestAnimationFrame(() => {
          if (pendingWheel) applyZoom(pendingWheel);
        });
      }
    };
    waveContainer.addEventListener("wheel", onWaveformWheel, { passive: false });

    function layoutZoom(): void {
      if (!ws.getWidth() || !state.duration) return;
      if (region) {
        zoomAtCenter(currentZoom);
        return;
      }
      // The regions plugin virtualizes offscreen regions. At width zero it
      // would detach the handles until the first scroll, even at full fit.
      region = regions?.addRegion({
        id: "trim",
        start: state.start,
        end: state.end,
        drag: true,
        resize: true,
        color: "rgba(66,65,179,0.28)",
        minLength: MIN_REGION_LENGTH,
      }) ?? null;
      zoom.disabled = false;
      zoomBar.querySelectorAll("button").forEach((button) => {
        button.disabled = false;
      });
      if (shouldFocusSelection(info, state)) focusOn("selection");
      else zoomAtCenter(WAVEFORM_ZOOM_MIN);
    }
    const resize = new ResizeObserver(layoutZoom);
    const unbindTouch = bindWaveformTouch({
      modalBody: modal.body,
      canPinch: () => !busy,
      waveContainer,
      ws,
      state,
      getZoom: () => currentZoom,
      applyZoom,
      setRegionBounds,
      timeAtClientPoint,
      moveTolerance: CLICK_MOVE_TOLERANCE,
      minLength: MIN_REGION_LENGTH,
    });
    interactionCleanup = () => {
      resize.disconnect();
      unbindTouch();
      waveContainer.removeEventListener("wheel", onWaveformWheel);
      if (wheelRaf) cancelAnimationFrame(wheelRaf);
      if (tooltipRaf) cancelAnimationFrame(tooltipRaf);
    };
    wavesurfer = ws;
    regions = ws.registerPlugin(RegionsPlugin.create());

    ws.on("timeupdate", (t: number) => onTimeupdate(t));
    ws.on("pause", () => updatePlayButton());
    ws.on("play", () => updatePlayButton());
    ws.on("finish", () => {
      playStopAt = null;
      updatePlayButton();
    });
    ws.on("error", (err: Error) => {
      console.error("[waveform-editor] wavesurfer error:", err);
      showToast("Failed to load audio for editing.", "error");
    });

    ws.on("ready", (duration: number) => {
      if (destroyed || wavesurfer !== ws) return;
      previewPlayback?.setVolume(previewVolumePercent / 100);
      state.duration = duration || info.duration || 0;
      waveContainer.classList.add("trim-waveform-ready");

      // Untrimmed sounds / fresh drafts arrive as start/end null → full span.
      const initStart = clamp(info.start ?? 0, 0, state.duration);
      let initEnd = clamp(info.end ?? state.duration, 0, state.duration);
      if (initEnd - initStart < MIN_REGION_LENGTH) {
        initEnd = state.duration;
      }
      state.start = initStart;
      state.end = initEnd;
      state.initialStart = initStart;
      state.initialEnd = initEnd;

      syncInputs();
      updatePlayheadReadout(ws.getCurrentTime());
      resize.observe(waveContainer);
      layoutZoom();

      regions?.on("region-update", () => {
        // Only real pointer drags emit this (programmatic setOptions doesn't),
        // so it doubles as the click-vs-drag discriminator for click-to-seek.
        regionMovedDuringPointer = true;
        if (syncing) return;
        applyRegionToState();
      });
      regions?.on("region-updated", () => {
        if (syncing) return;
        applyRegionToState();
      });
    });
  }

  function handleError(e: unknown): void {
    if (e instanceof ApiError) {
      showToast(e.message, "error", 6000);
    } else {
      showToast("Something went wrong.", "error");
      console.error("[waveform-editor] error:", e);
    }
  }

  const core: WaveformEditorCore = {
    modal,
    getState: () => ({
      duration: state.duration,
      start: state.start,
      end: state.end,
    }),
    isDirty,
    isBusy: () => busy,
    setBusy: (b: boolean) => {
      busy = b;
      modal.modal.classList.toggle("busy", b);
    },
    stopPlayback,
    reload: (load: () => Promise<EditorInfo>) =>
      // Fetch first, tear down after — if the fetch fails, the current
      // waveform stays usable.
      load().then((info) => {
        if (destroyed) return;
        destroyWavesurfer();
        buildUI(info);
      }),
    complete: () => {
      completed = true;
      modal.forceClose();
    },
    handleError,
  };

  // ---- kick off: fetch info and build ----
  opts
    .load()
    .then((info) => {
      if (destroyed) return;
      buildUI(info);
    })
    .catch((e) => {
      if (destroyed) return;
      loading.textContent = "";
      const err = document.createElement("div");
      err.className = "trim-error";
      err.textContent =
        e instanceof ApiError ? e.message : "Failed to load the waveform.";
      modal.body.appendChild(err);
      handleError(e);
    });

  return core;
}
