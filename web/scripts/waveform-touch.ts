import type WaveSurfer from "wavesurfer";
import type { TrimState } from "waveform-editor";
import { pinchZoom, ZoomFrame } from "waveform-controls";

interface TouchOptions {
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
  waveContainer, ws, state, getZoom, applyZoom, setRegionBounds,
  timeAtClientPoint, moveTolerance, minLength,
}: TouchOptions): () => void {
  const fingers = new Map<number, PointerEvent>();
  let press: {
    x: number;
    y: number;
    time: number;
    scroll: number;
    pxPerSecond: number;
    start: number;
    end: number;
    target: "start" | "end" | "region" | "pan";
    moved: boolean;
  } | null = null;
  let pinch: {
    zoom: number;
    scroll: number;
    left: number;
    midpoint: number;
    distance: number;
  } | null = null;
  let raf = 0;
  let pending: ZoomFrame | null = null;

  function pair(left: number) {
    const [a, b] = fingers.values();
    return {
      distance: Math.max(1, Math.hypot(a.clientX - b.clientX, a.clientY - b.clientY)),
      midpoint: (a.clientX + b.clientX) / 2 - left,
    };
  }

  function down(e: PointerEvent): void {
    if (e.pointerType !== "touch" || !ws.getDecodedData()) return;
    // The canvas and even the region can disappear during a zoom or pan.
    waveContainer.setPointerCapture(e.pointerId);
    fingers.set(e.pointerId, e);
    if (fingers.size === 1) {
      const part = (e.composedPath()[0] as Element).part;
      press = {
        x: e.clientX, y: e.clientY, time: e.timeStamp,
        scroll: ws.getScroll(),
        pxPerSecond: ws.getWrapper().getBoundingClientRect().width / state.duration,
        start: state.start, end: state.end,
        target: part.contains("region-handle-left") ? "start"
          : part.contains("region-handle-right") ? "end"
          : part.contains("region") ? "region" : "pan",
        moved: false,
      };
    } else if (fingers.size === 2) {
      if (press && (state.start !== press.start || state.end !== press.end)) {
        setRegionBounds(press.start, press.end);
      }
      press = null;
      const left = waveContainer.getBoundingClientRect().left + waveContainer.clientLeft;
      pinch = { ...pair(left), left, zoom: getZoom(), scroll: ws.getScroll() };
    } else {
      pinch = null;
    }
  }

  function move(e: PointerEvent): void {
    if (!fingers.has(e.pointerId)) return;
    fingers.set(e.pointerId, e);
    if (pinch) {
      const { distance, midpoint } = pair(pinch.left);
      pending = pinchZoom(
        { duration: state.duration, viewportWidth: ws.getWidth() },
        pinch.zoom, pinch.scroll, pinch.midpoint, midpoint, distance / pinch.distance
      );
      if (!raf) {
        raf = requestAnimationFrame(() => {
          raf = 0;
          if (pending) applyZoom(pending);
          pending = null;
        });
      }
      return;
    }
    if (!press) return;
    const dx = e.clientX - press.x;
    if (!press.moved) {
      if (Math.abs(dx) < moveTolerance) return;
      if (Math.abs(dx) < Math.abs(e.clientY - press.y) &&
          (press.target === "pan" || press.target === "region")) return;
      if (press.target === "region" && getZoom() && e.timeStamp - press.time < HOLD_MS) {
        press.target = "pan";
      }
      press.moved = true;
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
    if (!fingers.delete(e.pointerId)) return;
    // Never promote the surviving finger of a pinch into a drag or tap.
    pinch = null;
    if (press && !press.moved && e.type === "pointerup" &&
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
  const guard = (e: TouchEvent) => {
    if (e.touches.length >= 2) e.preventDefault();
  };
  waveContainer.addEventListener("touchstart", guard, options);
  waveContainer.addEventListener("touchmove", guard, options);
  for (const type of ["gesturestart", "gesturechange"]) {
    waveContainer.addEventListener(type, (e) => e.preventDefault(), options);
  }
  return () => {
    controller.abort();
    if (raf) cancelAnimationFrame(raf);
  };
}
