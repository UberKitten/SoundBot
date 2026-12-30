import assert from "node:assert/strict";
import test from "node:test";

import {
  computeZoomScroll,
  decideWheelZoom,
  frameSelection,
  normalizeZoom,
  pinchZoom,
  shouldFocusSelection,
  stepZoom,
  zoomLimit,
  retainPendingZoomFocus,
  formatTimestamp,
  parseTimestamp,
  WAVEFORM_ZOOM_MAX,
  WAVEFORM_ZOOM_MIN,
} from "../scripts/waveform-controls.ts";

test("parses seconds and validated MM:SS / HH:MM:SS timestamps", () => {
  assert.equal(parseTimestamp(" 75.125 "), 75.125);
  assert.equal(parseTimestamp(".5"), 0.5);
  assert.equal(parseTimestamp("02:03.5"), 123.5);
  assert.equal(parseTimestamp("1:02:03.125"), 3723.125);
  assert.equal(parseTimestamp("25:00:00.001"), 90000.001);

  for (const invalid of [
    "",
    "-1",
    "NaN",
    "Infinity",
    "1e3",
    "1:60",
    "60:00",
    "1:60:00",
    "1:00:60",
    "1.5:00",
    "1:2:3:4",
    "1::02",
  ]) {
    assert.equal(parseTimestamp(invalid), null, invalid);
  }
});

test("formats readable timestamps with bounded millisecond precision and carries", () => {
  assert.equal(formatTimestamp(0), "00:00:00");
  assert.equal(formatTimestamp(59.999), "00:00:59.999");
  assert.equal(formatTimestamp(59.9999), "00:01:00");
  assert.equal(formatTimestamp(3599.9999), "01:00:00");
  assert.equal(formatTimestamp(3600), "01:00:00");
  assert.equal(formatTimestamp(90061.125), "25:01:01.125");
  assert.equal(formatTimestamp(61.23456789), "00:01:01.235");
  assert.equal(formatTimestamp(0.30000000000000004), "00:00:00.3");
  assert.equal(formatTimestamp(1e-18), "00:00:00");
  assert.throws(() => formatTimestamp(-0.01), RangeError);
  assert.throws(() => formatTimestamp(Number.POSITIVE_INFINITY), RangeError);

  for (const seconds of [
    0.001,
    0.05,
    61.23456789,
    3661.000001,
    90061.123456789,
  ]) {
    const text = formatTimestamp(seconds);
    assert.ok(
      Math.abs(parseTimestamp(text) - seconds) <= 0.0005,
      `${seconds} via ${text}`
    );
    assert.match(text, /^\d{2,}:\d{2}:\d{2}(?:\.\d{1,3})?$/);
  }
});

test("wheel zoom decisions clamp and only consume an available vertical step", () => {
  assert.deepEqual(
    decideWheelZoom({ currentZoom: 100, deltaX: 0, deltaY: -1 }),
    { handled: true, nextZoom: 120 }
  );
  assert.deepEqual(
    decideWheelZoom({ currentZoom: WAVEFORM_ZOOM_MAX, deltaX: 0, deltaY: -1 }),
    { handled: false, nextZoom: WAVEFORM_ZOOM_MAX }
  );
  assert.deepEqual(
    decideWheelZoom({ currentZoom: WAVEFORM_ZOOM_MIN, deltaX: 0, deltaY: 1 }),
    { handled: false, nextZoom: WAVEFORM_ZOOM_MIN }
  );

  for (const ignored of [
    { currentZoom: 100, deltaX: 0, deltaY: -1, ctrlKey: true },
    { currentZoom: 100, deltaX: 0, deltaY: -1, metaKey: true },
    { currentZoom: 100, deltaX: 10, deltaY: 2 },
    { currentZoom: 100, deltaX: 0, deltaY: 0 },
  ]) {
    assert.equal(decideWheelZoom(ignored).handled, false);
  }
});

test("zoom scroll math preserves the focal point and clamps at both edges", () => {
  assert.equal(
    computeZoomScroll({
      focalTime: 50,
      duration: 100,
      nextZoom: 10,
      viewportWidth: 200,
      focalViewportX: 100,
    }),
    400
  );
  assert.equal(
    computeZoomScroll({
      focalTime: 0,
      duration: 100,
      nextZoom: 10,
      viewportWidth: 200,
      focalViewportX: 100,
    }),
    0
  );
  assert.equal(
    computeZoomScroll({
      focalTime: 100,
      duration: 100,
      nextZoom: 10,
      viewportWidth: 200,
      focalViewportX: 100,
    }),
    800
  );
  assert.equal(
    computeZoomScroll({
      focalTime: 50,
      duration: 100,
      nextZoom: 0,
      viewportWidth: 200,
      focalViewportX: 100,
    }),
    0
  );
});

test("button steps are relative to fit and snap back to zero on every timescale", () => {
  for (const duration of [1, 3, 30, 600]) {
    for (const viewportWidth of [364, 734]) {
      const view = { duration, viewportWidth };
      const fit = viewportWidth / duration;
      const first = stepZoom(view, 0, "in");
      const second = stepZoom(view, first, "in");
      assert.equal(first, fit * 1.5);
      assert.equal(second, first * 1.5);
      assert.ok(Math.abs(stepZoom(view, second, "out") - first) < 1e-8);
      assert.equal(stepZoom(view, first, "out"), 0);
      assert.equal(stepZoom(view, fit * 1.1, "out"), 0);
      assert.equal(stepZoom(view, 0, "out"), 0);
      assert.equal(stepZoom(view, zoomLimit(view), "in"), zoomLimit(view));
      assert.equal(normalizeZoom(view, fit), 0);
    }
  }
});

test("selection framing gives handles 10% margins, bounded by the recording", () => {
  const view = { duration: 30, viewportWidth: 360 };
  const frame = frameSelection(view, 10, 18, "selection");
  assert.equal(frame.nextZoom, 36);
  assert.equal(frame.focalTime, 14);
  assert.equal(frame.focalViewportX, 180);
  assert.equal(computeZoomScroll({ ...view, ...frame }), 9 * 36);
  const left = frameSelection(view, 0, 8, "selection");
  const right = frameSelection(view, 22, 30, "selection");
  assert.equal(computeZoomScroll({ ...view, ...left }), 0);
  assert.equal(computeZoomScroll({ ...view, ...right }), 21 * 40);
  assert.equal(frameSelection(view, 0, 30, "selection").nextZoom, 0);
  assert.ok(frameSelection(view, 0.5, 29.5, "selection").nextZoom > 12);
  assert.equal(frameSelection(view, 1, 1.05, "selection").nextZoom, zoomLimit(view));
});

test("edge focus centers either handle with room independent of cut length", () => {
  for (const [duration, start, end, seconds] of [
    [30, 10, 11, 3],
    [30, 10, 18, 3],
    [4, 1.25, 2.75, 2],
  ]) {
    for (const viewportWidth of [360, 734]) {
      const view = { duration, viewportWidth };
      for (const target of ["start", "end"]) {
        const edge = target === "start" ? start : end;
        const frame = frameSelection(view, start, end, target);
        assert.equal(frame.focalTime, edge);
        assert.equal(frame.focalViewportX, viewportWidth / 2);
        assert.equal(frame.nextZoom, viewportWidth / seconds);
        const left = computeZoomScroll({ ...view, ...frame }) / frame.nextZoom;
        assert.ok(Math.abs(left - (edge - seconds / 2)) < 1e-8);
      }
    }
  }
});

test("edge focus clamps only at recording boundaries", () => {
  const view = { duration: 30, viewportWidth: 360 };
  const start = frameSelection(view, 0.25, 1.25, "start");
  const end = frameSelection(view, 28.75, 29.75, "end");
  assert.equal(computeZoomScroll({ ...view, ...start }), 0);
  assert.equal(computeZoomScroll({ ...view, ...end }), 27 * 120);
  const short = { ...view, duration: 1 };
  const first = frameSelection(short, 0, 1, "start");
  const last = frameSelection(short, 0, 1, "end");
  assert.equal(first.nextZoom, 720);
  assert.equal(computeZoomScroll({ ...short, ...first }), 0);
  assert.equal(computeZoomScroll({ ...short, ...last }), 360);
});

test("pinch scales from fit, keeps the original time under the moving midpoint and pans", () => {
  const view = { duration: 600, viewportWidth: 360 };
  const first = pinchZoom(view, 0, 0, 120, 140, 2);
  assert.equal(first.nextZoom, 1.2);
  assert.equal(first.focalTime, 200);
  assert.equal(computeZoomScroll({ ...view, ...first }), 100);
  const pan = pinchZoom(view, 1.2, 100, 140, 90, 1);
  assert.equal(computeZoomScroll({ ...view, ...pan }), 150);
  const out = pinchZoom(view, 1.2, 150, 90, 90, 0.4);
  assert.equal(out.nextZoom, 0);
  assert.equal(computeZoomScroll({ ...view, ...out }), 0);
  const capped = pinchZoom(view, 900, 20, 80, 150, 2);
  assert.equal(capped.nextZoom, zoomLimit(view));
  assert.equal(computeZoomScroll({ ...view, ...capped }), 0);
});

test("initial focus requires saved bounds and a meaningful clamped subrange", () => {
  const full = { start: 0, end: 30, duration: 30 };
  const fresh = { start: null, end: null };
  assert.equal(shouldFocusSelection(fresh, full), false);
  assert.equal(shouldFocusSelection(fresh, { ...full, start: 1 }), false);
  assert.equal(shouldFocusSelection(full, full), false);
  assert.equal(shouldFocusSelection({ start: -2, end: 35 }, full), false);
  assert.equal(shouldFocusSelection(full, { ...full, start: 0.009, end: 29.991 }), false);
  assert.equal(shouldFocusSelection({ ...fresh, start: 1 }, { ...full, start: 1 }), true);
  assert.equal(shouldFocusSelection({ ...fresh, end: 5 }, { ...full, end: 5 }), true);
});

test("rapid wheel bursts retain one focal time until scroll correction", () => {
  const firstFocus = retainPendingZoomFocus(null, {
    focalTime: 50,
    focalViewportX: 350,
  });
  const secondFocus = retainPendingZoomFocus(firstFocus, {
    // What a second event would misread from a resized, not-yet-scrolled wave.
    focalTime: 17.5,
    focalViewportX: 350,
  });

  assert.deepEqual(secondFocus, firstFocus);
  assert.equal(
    computeZoomScroll({
      ...secondFocus,
      duration: 100,
      nextZoom: 40,
      viewportWidth: 700,
    }),
    1650
  );
});
