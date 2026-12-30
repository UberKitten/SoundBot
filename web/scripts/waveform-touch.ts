import type WaveSurfer from "wavesurfer";
import type { TrimState } from "waveform-editor";
import { pinchZoom, type ZoomFrame } from "waveform-controls";

function pageZoomed(): boolean {
  return (window.visualViewport?.scale ?? 1) > 1.01;
}

/** Safari can deliver Touch.target as a Text node when a finger lands on a label. */
function touchElement(target: EventTarget | null): Element | null {
  if (!target || typeof target !== "object") return null;
  if ("closest" in target && typeof target.closest === "function") {
    return target as Element;
  }
  if ("parentElement" in target) {
    return (target as Node).parentElement;
  }
  return null;
}

/** Guard the whole modal lifetime, including loading and waveform reloads. */
export function guardEditorZoom(overlay: HTMLElement): () => void {
  const controller = new AbortController();
  const options = { capture: true, passive: false, signal: controller.signal };
  const sync = () => overlay.classList.toggle("trim-zoom-locked", !pageZoomed());
  sync();
  window.visualViewport?.addEventListener("resize", sync, { signal: controller.signal });

  function guard(e: Event): void {
    if (e.cancelable && !pageZoomed()) e.preventDefault();
  }
  for (const type of ["gesturestart", "gesturechange", "gestureend"]) {
    document.addEventListener(type, guard, options);
  }

  // Cancel compatibility clicks even when the first finger was on a button
  // and is the last one lifted. A fresh single touch remains native.
  let multiple = false;
  function touch(e: TouchEvent): void {
    if (e.type === "touchstart") multiple = e.touches.length >= 2;
    if (e.touches.length >= 2 || multiple) guard(e);
    if (!e.touches.length) multiple = false;
  }
  document.addEventListener("touchstart", touch, options);
  document.addEventListener("touchmove", touch, options);
  document.addEventListener("touchend", touch, options);
  document.addEventListener("touchcancel", touch, options);
  return () => {
    controller.abort();
    overlay.classList.remove("trim-zoom-locked");
  };
}

interface TouchOptions {
  modalBody: HTMLElement;
  canPinch(): boolean;
  waveContainer: HTMLElement;
  ws: WaveSurfer;
  state: TrimState;
  getZoom(): number;
  applyZoom(frame: ZoomFrame): void;
  setRegionBounds(start: number, end: number): void;
  timeAtClientPoint(x: number, y: number): number | null;
  moveTolerance: number;
  minLength: number;
}

/** A swipe pans a zoomed waveform; hold first to move the selection instead. */
const HOLD_MS = 250;

export function bindWaveformTouch({
  modalBody, canPinch, waveContainer, ws, state, getZoom, applyZoom,
  setRegionBounds, timeAtClientPoint, moveTolerance, minLength,
}: TouchOptions): () => void {
  let press: {
    id: number;
    x: number;
    y: number;
    time: number;
    scroll: number;
    pxPerSecond: number;
    start: number;
    end: number;
    target: "start" | "end" | "region" | "pan" | "scroll";
    moved: boolean;
  } | null = null;
  let pinch: {
    zoom: number;
    scroll: number;
    left: number;
    width: number;
    midpoint: number;
    distance: number;
  } | null = null;
  let raf = 0;
  let pending: ZoomFrame | null = null;

  function pair(touches: TouchList, left: number, width: number) {
    const a = touches[0], b = touches[1];
    return {
      distance: Math.max(1, Math.hypot(a.clientX - b.clientX, a.clientY - b.clientY)),
      midpoint: Math.max(0, Math.min(width, (a.clientX + b.clientX) / 2 - left)),
    };
  }

  // Safari reports both contacts together, even across different targets.
  function startPinch({ touches }: TouchEvent): void {
    pinch = null;
    if (touches.length < 2) return;
    if (press && (state.start !== press.start || state.end !== press.end)) {
      setRegionBounds(press.start, press.end);
    }
    press = null;
    if (touches.length !== 2 || pageZoomed() || !canPinch() || !ws.getDecodedData()) return;
    const fields = "input, textarea, select, [contenteditable]";
    const active = document.activeElement;
    if (active?.matches(fields) && !active.matches('input[type="range"]')) return;
    const a = touchElement(touches[0].target);
    const b = touchElement(touches[1].target);
    if (!a || !b) return;
    if (a.closest(fields) || b.closest(fields)) return;
    if (!modalBody.contains(a) && !modalBody.contains(b)) return;
    // Hidden draft steps have zero width. On desktop all steps are visible.
    const width = ws.getWidth();
    if (!width) return;
    const left = waveContainer.getBoundingClientRect().left + waveContainer.clientLeft;
    pinch = { ...pair(touches, left, width), left, width, zoom: getZoom(), scroll: ws.getScroll() };
  }

  function touchMove(e: TouchEvent): void {
    const { touches } = e;
    // Leaving the first waveform move native makes later moves noncancelable
    // if a second finger joins an in-progress drag.
    if (press && touches.length === 1 && e.cancelable && !pageZoomed()) {
      e.preventDefault();
    }
    if (!pinch || touches.length !== 2 || pageZoomed()) return;
    const { distance, midpoint } = pair(touches, pinch.left, pinch.width);
    pending = pinchZoom(
      { duration: state.duration, viewportWidth: pinch.width },
      pinch.zoom, pinch.scroll, pinch.midpoint, midpoint, distance / pinch.distance
    );
    if (!raf) {
      raf = requestAnimationFrame(() => {
        raf = 0;
        if (pending) applyZoom(pending);
        pending = null;
      });
    }
  }

  function endPinch(): void {
    pinch = null;
  }

  // WaveSurfer removes offscreen regions, but Touch Events keep targeting
  // the original handle or region even after it leaves the document.
  function detachedMove(e: TouchEvent): void {
    if ((e.currentTarget as Node).isConnected || !pinch || pageZoomed()) return;
    if (e.cancelable) e.preventDefault();
    touchMove(e);
  }

  function down(e: PointerEvent): void {
    if (e.pointerType !== "touch" || !e.isPrimary || pageZoomed() || !ws.getDecodedData()) return;
    waveContainer.setPointerCapture(e.pointerId);
    const part = touchElement(e.composedPath()[0])?.part;
    press = {
      id: e.pointerId, x: e.clientX, y: e.clientY, time: e.timeStamp,
      scroll: ws.getScroll(),
      pxPerSecond: ws.getWrapper().getBoundingClientRect().width / state.duration,
      start: state.start, end: state.end,
      target: part?.contains("region-handle-left") ? "start"
        : part?.contains("region-handle-right") ? "end"
        : part?.contains("region") ? "region" : "pan",
      moved: false,
    };
  }

  function move(e: PointerEvent): void {
    if (!press || press.id !== e.pointerId) return;
    const dx = e.clientX - press.x;
    const dy = e.clientY - press.y;
    if (!press.moved) {
      if (Math.max(Math.abs(dx), Math.abs(dy)) < moveTolerance) return;
      if (Math.abs(dy) > Math.abs(dx)) {
        press.target = "scroll";
      } else if (press.target === "region" && getZoom() && e.timeStamp - press.time < HOLD_MS) {
        press.target = "pan";
      }
      press.moved = true;
    }
    if (press.target === "scroll") {
      modalBody.scrollTop -= dy;
      press.y = e.clientY;
      return;
    }
    const { start, end, target, pxPerSecond } = press;
    const delta = dx / pxPerSecond;
    if (target === "start") {
      setRegionBounds(Math.min(start + delta, end - minLength), end);
    } else if (target === "end") {
      setRegionBounds(start, end + delta);
    } else if (target === "region") {
      const shift = Math.max(-start, Math.min(state.duration - end, delta));
      setRegionBounds(start + shift, end + shift);
    } else {
      ws.setScroll(press.scroll - dx);
    }
  }

  function release(e: PointerEvent): void {
    if (!press || press.id !== e.pointerId) return;
    if (!press.moved && e.type === "pointerup" &&
        Math.hypot(e.clientX - press.x, e.clientY - press.y) < moveTolerance) {
      const time = timeAtClientPoint(e.clientX, e.clientY);
      if (time !== null) ws.setTime(time);
    }
    press = null;
  }

  const controller = new AbortController();
  const options = { capture: true, passive: false, signal: controller.signal };
  waveContainer.addEventListener("pointerdown", down, options);
  waveContainer.addEventListener("pointermove", move, options);
  waveContainer.addEventListener("pointerup", release, options);
  waveContainer.addEventListener("pointercancel", release, options);
  waveContainer.addEventListener("touchstart", (e) => {
    const target = e.composedPath()[0] as HTMLElement;
    target.addEventListener("touchmove", detachedMove, options);
  }, options);
  document.addEventListener("touchstart", startPinch, options);
  document.addEventListener("touchmove", touchMove, options);
  document.addEventListener("touchend", endPinch, options);
  document.addEventListener("touchcancel", endPinch, options);
  return () => {
    controller.abort();
    if (raf) cancelAnimationFrame(raf);
  };
}
