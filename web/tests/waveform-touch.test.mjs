import assert from "node:assert/strict";
import { getEventListeners } from "node:events";
import { registerHooks } from "node:module";
import test from "node:test";

const hooks = registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === "waveform-controls") {
      return {
        url: new URL("../scripts/waveform-controls.ts", import.meta.url).href,
        shortCircuit: true,
      };
    }
    return nextResolve(specifier, context);
  },
});
const { bindWaveformTouch, guardEditorZoom } = await import("../scripts/waveform-touch.ts");
hooks.deregister();

test("pinch resolves Safari Text-node touch targets to their parent element", (t) => {
  globalThis.window = { visualViewport: { scale: 1 } };
  globalThis.document = new EventTarget();
  globalThis.requestAnimationFrame = (cb) => {
    cb(0);
    return 1;
  };
  globalThis.cancelAnimationFrame = () => {};
  t.after(() => {
    delete globalThis.window;
    delete globalThis.document;
    delete globalThis.requestAnimationFrame;
    delete globalThis.cancelAnimationFrame;
  });

  const waveEl = new EventTarget();
  waveEl.clientLeft = 0;
  waveEl.getBoundingClientRect = () => ({ left: 10 });
  waveEl.closest = () => null;
  const labelButton = { closest: () => null };
  const textNodeTarget = { parentElement: labelButton };
  const modalBody = {
    contains: (el) => el === waveEl || el === labelButton,
  };
  const applied = [];
  const unbind = bindWaveformTouch({
    modalBody,
    canPinch: () => true,
    waveContainer: waveEl,
    ws: {
      getDecodedData: () => ({}),
      getWidth: () => 300,
      getScroll: () => 0,
    },
    state: { duration: 30, start: 10, end: 18 },
    getZoom: () => 0,
    applyZoom: (frame) => applied.push(frame),
    setRegionBounds: () => {},
    timeAtClientPoint: () => null,
    moveTolerance: 5,
    minLength: 0.05,
  });

  const start = new Event("touchstart", { cancelable: true });
  start.touches = [
    { clientX: 60, clientY: 100, target: waveEl },
    { clientX: 160, clientY: 220, target: textNodeTarget },
  ];
  document.dispatchEvent(start);

  const move = new Event("touchmove", { cancelable: true });
  move.touches = [
    { clientX: 10, clientY: 100, target: waveEl },
    { clientX: 210, clientY: 220, target: textNodeTarget },
  ];
  document.dispatchEvent(move);

  assert.equal(applied.length, 1);
  assert.ok(applied[0].nextZoom > 0);
  unbind();
});

test("editor blocks page pinches only at normal scale and releases all guards on close", (t) => {
  const viewport = new EventTarget();
  globalThis.window = { visualViewport: viewport };
  globalThis.document = new EventTarget();
  t.after(() => {
    delete globalThis.window;
    delete globalThis.document;
  });
  let locked;
  const release = guardEditorZoom({
    classList: {
      toggle(_, enabled) { locked = enabled; },
      remove() { locked = false; },
    },
  });
  function prevented(type, count) {
    const event = new Event(type, { cancelable: true });
    if (count !== undefined) event.touches = Array(count);
    document.dispatchEvent(event);
    return event.defaultPrevented;
  }

  const gestures = ["gesturestart", "gesturechange", "gestureend"];
  const touches = ["touchstart", "touchmove", "touchend", "touchcancel"];
  for (const scale of [1, 1.01, 1.02, 2, 1]) {
    viewport.scale = scale;
    viewport.dispatchEvent(new Event("resize"));
    const block = scale <= 1.01;
    assert.equal(locked, block);
    for (const type of gestures) assert.equal(prevented(type), block, type);
    assert.equal(prevented("touchstart", 1), false);
    assert.equal(prevented("touchmove", 1), false);
    assert.equal(prevented("touchstart", 2), block);
    assert.equal(prevented("touchmove", 2), block);
    assert.equal(prevented("touchend", 1), block);
    assert.equal(prevented("touchend", 0), block);
    assert.equal(prevented("touchstart", 1), false);
    assert.equal(prevented("touchend", 0), false);
  }
  release();
  assert.equal(locked, false);
  assert.equal(getEventListeners(viewport, "resize").length, 0);
  for (const type of [...gestures, ...touches]) {
    assert.equal(getEventListeners(document, type).length, 0, type);
    assert.equal(prevented(type, 2), false, type);
  }
});
