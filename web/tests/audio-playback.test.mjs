import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import test from "node:test";

const audioPlatformModule = new URL(
  "../scripts/audio-platform.ts",
  import.meta.url
).href;
const configModule =
  "data:text/javascript," +
  encodeURIComponent(
    'export const SOUNDS_API_PATH = "/api/sounds"; export const SOUNDS_PATH = "/sounds";'
  );
const utilsModule =
  "data:text/javascript," +
  encodeURIComponent(`
    export function parseInteger(value) {
      if (value === null) return undefined;
      const parsed = typeof value === "number" ? Math.floor(value) : parseInt(value, 10);
      return Number.isNaN(parsed) ? undefined : parsed;
    }
    export function scheduleBackgroundTask(task) { queueMicrotask(task); }
  `);

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === "audio-platform") {
      return { url: audioPlatformModule, shortCircuit: true };
    }
    if (specifier === "config") return { url: configModule, shortCircuit: true };
    if (specifier === "utils") return { url: utilsModule, shortCircuit: true };
    return nextResolve(specifier, context);
  },
});

let moduleSequence = 0;

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((resolvePromise, rejectPromise) => {
    resolve = resolvePromise;
    reject = rejectPromise;
  });
  return { promise, resolve, reject };
}

function sound(name, overrides = {}) {
  return {
    name,
    audio_path: `${name}.ogg`,
    source_url: null,
    source_title: null,
    source_duration: null,
    trim_start: null,
    trim_end: null,
    volume: 0,
    created: null,
    modified: "2026-08-02T12:00:00Z",
    aliases: [],
    discord_plays: 0,
    twitch_plays: 0,
    web_plays: 0,
    discord_clips: 0,
    is_legacy: false,
    has_video: false,
    ...overrides,
  };
}

function audioBuffer(mebibytes = 1, duration = 10) {
  return {
    length: (mebibytes * 1024 * 1024) / (2 * Float32Array.BYTES_PER_ELEMENT),
    numberOfChannels: 2,
    duration,
  };
}

async function settle() {
  await new Promise((resolve) => setImmediate(resolve));
  await new Promise((resolve) => setImmediate(resolve));
}

const iphone = { userAgent: "iPhone AppleWebKit", platform: "iPhone", maxTouchPoints: 5 };
const ipad = { userAgent: "Macintosh Safari", platform: "MacIntel", maxTouchPoints: 5 };

async function loadAudioModule(options = {}) {
  const stored = new Map();
  if (options.storedVolume !== undefined) {
    stored.set("volume", String(options.storedVolume));
  }
  const slider = { value: "100" };
  const counters = [];
  const audioFetches = [];
  const sources = [];
  const mediaElements = [];
  const mediaSources = [];
  const gains = [];
  const contexts = [];
  const encodedBuffers = new Map();
  let encodedSequence = 0;

  const scenario = {
    currentTime: 0,
    decodeCalls: 0,
    audioFetches,
    counters,
    sources,
    gains,
    mediaElements,
    mediaSources,
    resumeCalls: 0,
    suspendCalls: 0,
    mediaPlayCalls: 0,
    fetchAudio:
      options.fetchAudio ??
      (async (url) => {
        const encoded = new ArrayBuffer(1);
        encodedBuffers.set(encoded, audioBuffer());
        return { ok: true, status: 200, arrayBuffer: async () => encoded };
      }),
    decodeAudio:
      options.decodeAudio ??
      (async (encoded) => {
        const decoded = encodedBuffers.get(encoded);
        if (!decoded) throw new Error("No decoded test buffer registered");
        return decoded;
      }),
    responseFor(buffer) {
      const encoded = new ArrayBuffer(++encodedSequence);
      encodedBuffers.set(encoded, buffer);
      return { ok: true, status: 200, arrayBuffer: async () => encoded };
    },
  };

  class FakeGainNode {
    constructor() {
      this.gain = { value: 1 };
      this.connected = null;
      this.disconnected = false;
      gains.push(this);
    }

    connect(target) {
      this.connected = target;
      return target;
    }

    disconnect() {
      this.disconnected = true;
    }
  }

  class FakeBufferSourceNode {
    constructor() {
      this.buffer = null;
      this.connected = null;
      this.started = false;
      this.stopped = false;
      this.disconnected = false;
      this.onended = null;
      sources.push(this);
    }

    connect(target) {
      this.connected = target;
      return target;
    }

    disconnect() {
      this.disconnected = true;
    }

    start() {
      assert.ok(this.buffer, "a decoded AudioBuffer must be assigned before start");
      this.started = true;
    }

    stop() {
      this.stopped = true;
    }

    finish() {
      this.onended?.(new Event("ended"));
    }
  }

  class FakeAudioElement extends EventTarget {
    constructor() {
      super();
      this.src = "";
      this.preload = "";
      this.paused = true;
      this.currentTime = 0;
      this.duration = options.mediaDuration ?? 10;
      this.readyState = 4;
      this.onended = null;
      this.onerror = null;
      mediaElements.push(this);
    }

    play() {
      scenario.mediaPlayCalls += 1;
      this.paused = false;
      if (options.playMedia) return options.playMedia(this, scenario);
      return Promise.resolve();
    }

    pause() {
      this.paused = true;
    }

    removeAttribute(name) {
      if (name === "src") this.src = "";
    }

    load() {}

    finish() {
      this.paused = true;
      this.onended?.(new Event("ended"));
    }

    fail() {
      this.paused = true;
      this.onerror?.(new Event("error"));
    }
  }

  class FakeMediaElementSourceNode {
    constructor(media) {
      this.mediaElement = media;
      this.connected = null;
      this.disconnected = false;
      mediaSources.push(this);
    }

    connect(target) {
      this.connected = target;
      return target;
    }

    disconnect() {
      this.disconnected = true;
    }
  }

  class FakeAudioContext extends EventTarget {
    constructor() {
      super();
      this.destination = { kind: "destination" };
      this.state = options.contextState ?? "running";
      contexts.push(this);
    }

    get currentTime() {
      return scenario.currentTime;
    }

    createBufferSource() {
      return new FakeBufferSourceNode();
    }

    createGain() {
      return new FakeGainNode();
    }
    createMediaElementSource(media) {
      return new FakeMediaElementSourceNode(media);
    }


    decodeAudioData(encoded) {
      scenario.decodeCalls += 1;
      return scenario.decodeAudio(encoded);
    }

    async suspend() {
      scenario.suspendCalls++;
      this.state = "suspended";
      this.dispatchEvent(new Event("statechange"));
    }

    async close() {
      this.state = "closed";
      this.dispatchEvent(new Event("statechange"));
    }

    async resume() {
      scenario.resumeCalls += 1;
      if (options.resumeAudio) {
        await options.resumeAudio(this, scenario);
      } else {
        this.state = "running";
      }
    }
  }

  globalThis.window = new EventTarget();
  globalThis.document = Object.assign(new EventTarget(), {
    querySelector(selector) {
      return selector === "input#volume" ? slider : null;
    },
    createElement(tagName) {
      assert.equal(tagName, "audio");
      return new FakeAudioElement();
    },
  });
  globalThis.localStorage = {
    getItem(key) {
      return stored.get(key) ?? null;
    },
    setItem(key, value) {
      stored.set(key, value);
    },
  };
  globalThis.location = { origin: "https://soundbot.test" };
  Object.defineProperty(globalThis, "navigator", {
    configurable: true,
    value: {
      userAgent:
        options.userAgent ??
        "Mozilla/5.0 (X11; Linux x86_64; rv:141.0) Gecko/20100101 Firefox/141.0",
      platform: options.platform ?? "Linux x86_64",
      maxTouchPoints: options.maxTouchPoints ?? 0,
      audioSession: options.audioSession,
    },
  });
  globalThis.AudioContext = FakeAudioContext;
  globalThis.fetch = async (url, init = {}) => {
    const href = String(url);
    if (init.method === "POST") {
      counters.push(href);
      return { ok: true, status: 204 };
    }
    audioFetches.push(href);
    return scenario.fetchAudio(href, scenario);
  };

  moduleSequence += 1;
  const moduleUrl = new URL(
    `../scripts/audio.ts?audio-test=${moduleSequence}`,
    import.meta.url
  );
  const audio = await import(moduleUrl.href);
  return { audio, scenario, slider, stored, contexts };
}

test("audio module tolerates missing browser globals in Node", async (t) => {
  for (const name of ["window", "document", "localStorage", "navigator"]) {
    const descriptor = Object.getOwnPropertyDescriptor(globalThis, name);
    delete globalThis[name];
    if (descriptor) t.after(() => Object.defineProperty(globalThis, name, descriptor));
  }
  const audio = await import(`../scripts/audio.ts?audio-test=${++moduleSequence}`);
  audio.setVolume(200);
  assert.equal(audio.getVolume(), 200);
  assert.equal(audio.getActiveAudioGroups().size, 0);
});

test("an iOS session setter refusal does not block decoded audio", async () => {
  const { audio, scenario } = await loadAudioModule({
    ...iphone, audioSession: { set type(value) { throw new Error("not allowed"); } },
  });
  const main = audio.playMainAudio(sound("restricted"));
  await settle();
  assert.equal(main.state, "playing");
  assert.equal(scenario.decodeCalls, 1);
});

test("concurrent main and Chaos plays share one decode and preserve live 0-400% gain", async () => {
  const bees = sound("bees");
  const { audio, scenario, slider, stored, contexts } = await loadAudioModule({
    storedVolume: 100,
  });
  const changes = [];

  audio.playMainAudio(bees);
  audio.playButtonAudio(bees, (event) => changes.push(event.type));
  await settle();

  assert.equal(contexts.length, 1, "all playback must share one AudioContext");
  assert.equal(scenario.audioFetches.length, 1);
  assert.equal(scenario.decodeCalls, 1);
  assert.equal(scenario.sources.length, 2, "each accepted play gets a one-shot source");
  assert.equal(
    scenario.mediaElements.length,
    0,
    "desktop Firefox must remain on decoded-buffer playback"
  );
  assert.ok(scenario.sources.every((source) => source.started));
  assert.ok(scenario.gains.every((gain) => gain.gain.value === 1));
  assert.deepEqual(changes, ["play"]);

  audio.setVolume(400);
  assert.equal(audio.getVolume(), 400);
  assert.ok(scenario.gains.every((gain) => gain.gain.value === 4));
  assert.equal(slider.value, "400");
  assert.equal(stored.get("volume"), "400");

  audio.setVolume(900);
  assert.equal(audio.getVolume(), 400, "values above the slider range clamp to 4x");
  assert.ok(scenario.gains.every((gain) => gain.gain.value === 4));
  assert.equal(stored.get("volume"), "400");
  const mainSource = scenario.sources[0];
  const chaosSource = scenario.sources[1];
  audio.stopAllButtonAudio();
  await settle();
  assert.equal(chaosSource.stopped, true);
  assert.equal(mainSource.stopped, false, "stopping Chaos must not corrupt Main");
  assert.equal(audio.isMainAudioActive(bees), true);
  audio.stopMainAudio();
  assert.equal(mainSource.stopped, true);
  assert.equal(scenario.counters.length, 2, "each accepted user play counts once");
});

test("a stale main decode completion never starts over a newer request", async () => {
  const firstResponse = deferred();
  const secondResponse = deferred();
  const first = sound("first");
  const second = sound("second");
  const { audio, scenario } = await loadAudioModule({
    fetchAudio(url, currentScenario) {
      if (url.includes("first.ogg")) return firstResponse.promise;
      return secondResponse.promise;
    },
  });

  audio.playMainAudio(first);
  assert.equal(audio.isMainAudioActive(first), true, "pending playback is toggleable");
  audio.playMainAudio(second);
  assert.equal(audio.isMainAudioActive(first), false);
  assert.equal(audio.isMainAudioActive(second), true);

  secondResponse.resolve(scenario.responseFor(audioBuffer(1, 4)));
  await settle();
  assert.equal(scenario.sources.length, 1);
  assert.strictEqual(scenario.sources[0].buffer.duration, 4);

  firstResponse.resolve(scenario.responseFor(audioBuffer(1, 8)));
  await settle();
  assert.equal(scenario.sources.length, 1, "stale completion must not create a source");
  assert.equal(audio.isMainAudioActive(second), true);
  assert.equal(scenario.counters.length, 2, "stale completion must not double-count");
});

test("Single replacement, stop, progress, ended listeners, and replay stay coherent", async () => {
  const a = sound("single-a");
  const b = sound("single-b");
  const { audio, scenario } = await loadAudioModule();
  const events = [];
  audio.addMainAudioChangeListener((event) => events.push(event.type));

  scenario.currentTime = 10;
  audio.playMainAudio(a);
  await settle();
  scenario.currentTime = 12.5;
  assert.equal(audio.getMainAudioProgress(), 0.25);

  audio.playMainAudio(b);
  await settle();
  assert.equal(scenario.sources[0].stopped, true, "replacement stops the old voice");
  assert.equal(audio.isMainAudioActive(a), false);
  assert.equal(audio.isMainAudioActive(b), true);

  audio.stopMainAudio();
  await settle();
  assert.equal(scenario.sources[1].stopped, true);
  assert.equal(audio.isMainAudioActive(), false);
  assert.equal(audio.getMainAudioProgress(), 0);

  audio.playMainAudio(b);
  await settle();
  assert.equal(scenario.sources.length, 3, "replay uses a fresh one-shot source");
  scenario.sources[2].finish();
  await settle();
  assert.equal(audio.isMainAudioActive(), false);
  assert.equal(audio.getMainAudioProgress(), 0);
  assert.deepEqual(events, ["play", "pause", "play", "pause", "play", "ended"]);
  assert.equal(scenario.counters.length, 3);
});

test("Chaos overlaps fresh voices and stop-all cancels active and pending plays", async () => {
  const chaos = sound("chaos");
  const delayed = sound("delayed");
  const delayedResponse = deferred();
  const { audio, scenario } = await loadAudioModule({
    fetchAudio(url, currentScenario) {
      if (url.includes("delayed.ogg")) return delayedResponse.promise;
      return Promise.resolve(currentScenario.responseFor(audioBuffer(2, 3)));
    },
  });
  const events = [];

  audio.playButtonAudio(chaos, (event) => events.push(`one:${event.type}`));
  audio.playButtonAudio(chaos, (event) => events.push(`two:${event.type}`));
  audio.playButtonAudio(chaos, (event) => events.push(`three:${event.type}`));
  await settle();

  assert.equal(scenario.audioFetches.filter((url) => url.includes("chaos.ogg")).length, 1);
  assert.equal(scenario.decodeCalls, 1);
  assert.equal(scenario.sources.length, 3);
  assert.equal(audio.getActiveButtonAudioGroups(chaos).get(chaos).length, 3);

  audio.playButtonAudio(delayed, (event) => events.push(`pending:${event.type}`));
  assert.equal(audio.getActiveButtonAudioGroups(delayed).size, 1);
  audio.stopAllButtonAudio();
  await settle();
  assert.ok(scenario.sources.every((source) => source.stopped));
  assert.equal(audio.getActiveButtonAudioGroups().size, 0);
  assert.ok(events.includes("pending:pause"));

  delayedResponse.resolve(scenario.responseFor(audioBuffer()));
  await settle();
  assert.equal(scenario.sources.length, 3, "cancelled pending Chaos play never starts");
  assert.equal(scenario.counters.length, 4, "accepted clicks count once, independent of completion");
});

test("the 64 MiB decoded LRU evicts least-recently-used inactive buffers", async () => {
  const a = sound("cache-a");
  const b = sound("cache-b");
  const c = sound("cache-c");
  const fetchCounts = new Map();
  const { audio, scenario } = await loadAudioModule({
    fetchAudio(url, currentScenario) {
      fetchCounts.set(url, (fetchCounts.get(url) ?? 0) + 1);
      return Promise.resolve(currentScenario.responseFor(audioBuffer(24, 5)));
    },
  });

  for (const item of [a, b]) {
    audio.playMainAudio(item);
    await settle();
    audio.stopMainAudio();
  }
  audio.playMainAudio(a);
  await settle();
  audio.stopMainAudio();
  audio.playMainAudio(c);
  await settle();
  audio.stopMainAudio();
  audio.playMainAudio(b);
  await settle();

  const aUrl = scenario.audioFetches.find((url) => url.includes("cache-a.ogg"));
  const bUrl = scenario.audioFetches.find((url) => url.includes("cache-b.ogg"));
  const cUrl = scenario.audioFetches.find((url) => url.includes("cache-c.ogg"));
  assert.equal(fetchCounts.get(aUrl), 1, "recent cache hit must not refetch");
  assert.equal(fetchCounts.get(cUrl), 1);
  assert.equal(fetchCounts.get(bUrl), 2, "least-recently-used buffer must be evicted");
});

test("active buffers remain reusable when pinned voices fill the LRU", async () => {
  const largeMain = sound("large-main");
  const overlapping = sound("large-overlap");
  const fetchCounts = new Map();
  const { audio, scenario } = await loadAudioModule({
    fetchAudio(url, currentScenario) {
      fetchCounts.set(url, (fetchCounts.get(url) ?? 0) + 1);
      const size = url.includes("large-main.ogg") ? 48 : 24;
      return Promise.resolve(currentScenario.responseFor(audioBuffer(size, 20)));
    },
  });

  audio.playMainAudio(largeMain);
  await settle();
  audio.playButtonAudio(overlapping, () => {});
  await settle();
  audio.playButtonAudio(overlapping, () => {});
  await settle();

  const overlapUrl = scenario.audioFetches.find((url) =>
    url.includes("large-overlap.ogg")
  );
  assert.equal(
    fetchCounts.get(overlapUrl),
    1,
    "an active buffer outside the full LRU must not be decoded again"
  );
  assert.equal(
    audio.getActiveButtonAudioGroups(overlapping).get(overlapping).length,
    2
  );
  audio.stopAllButtonAudio();
  audio.stopMainAudio();
});

for (const platform of [iphone, ipad]) {
  test(`modern ${platform.platform} unlocks interrupted audio in the gesture and replays decoded PCM`, async () => {
    const audioSession = { type: "ambient" };
    const { audio, scenario } = await loadAudioModule({
      ...platform, audioSession, contextState: "interrupted", storedVolume: 400,
    });
    const item = sound("modern");
    const main = audio.playMainAudio(item);
    assert.equal(audioSession.type, "playback");
    assert.equal(scenario.resumeCalls, 1);
    await settle();
    scenario.currentTime = 1.5;
    const overlap = audio.playButtonAudio(item, () => {});
    await settle();
    assert.equal(main.currentTime, 1.5);
    assert.equal(overlap.currentTime, 0);
    assert.equal(audio.getMainAudioProgress(), 0.15);
    assert.equal(scenario.mediaElements.length, 0);
    assert.equal(scenario.decodeCalls, 1);
    assert.equal(scenario.sources.length, 2);
    assert.ok(scenario.gains.every(gain => gain.gain.value === 4));
    audio.setVolume(0);
    assert.ok(scenario.gains.every(gain => gain.gain.value === 0));
  });
}

test("legacy iOS WebKit uses the boosted media bridge with shared context and full lifecycle", async () => {
  const main = sound("ios-main");
  const chaos = sound("ios-chaos");
  const { audio, scenario, contexts } = await loadAudioModule({
    storedVolume: 400,
    contextState: "suspended",
    mediaDuration: 8,
    userAgent:
      "Mozilla/5.0 (iPhone; CPU iPhone OS 18_6 like Mac OS X) AppleWebKit/605.1.15 CriOS/138.0 Mobile/15E148 Safari/604.1",
    platform: "iPhone",
    maxTouchPoints: 5,
  });
  const mainEvents = [];
  const chaosEvents = [];
  audio.addMainAudioChangeListener((event) => mainEvents.push(event.type));

  audio.playMainAudio(main);
  audio.playButtonAudio(chaos, (event) => chaosEvents.push(`one:${event.type}`));
  audio.playButtonAudio(chaos, (event) => chaosEvents.push(`two:${event.type}`));
  await settle();

  assert.equal(contexts.length, 1, "both media paths share one bounded AudioContext");
  assert.equal(scenario.audioFetches.length, 0, "iOS selection happens before Web Audio decode");
  assert.equal(scenario.decodeCalls, 0);
  assert.equal(scenario.sources.length, 0);
  assert.equal(scenario.mediaElements.length, 3);
  assert.equal(scenario.mediaSources.length, 3);
  assert.equal(scenario.mediaPlayCalls, 3, "each accepted play starts exactly once");
  assert.ok(scenario.gains.every((gain) => gain.gain.value === 4));
  assert.deepEqual(mainEvents, ["play"]);
  assert.deepEqual(chaosEvents, ["one:play", "two:play"]);
  assert.equal(scenario.counters.length, 3);

  scenario.mediaElements[0].currentTime = 4;
  assert.equal(audio.getMainAudioProgress(), 0.5);
  audio.setVolume(0);
  assert.ok(scenario.gains.every((gain) => gain.gain.value === 0));
  audio.setVolume(275);
  assert.ok(scenario.gains.every((gain) => gain.gain.value === 2.75));

  scenario.mediaElements[1].fail();
  await settle();
  assert.equal(audio.getActiveButtonAudioGroups(chaos).get(chaos).length, 1);

  audio.stopAllButtonAudio();
  await settle();
  assert.equal(scenario.mediaElements[0].paused, false);
  assert.ok(scenario.mediaElements.slice(1).every((element) => element.paused));
  assert.deepEqual(chaosEvents, [
    "one:play",
    "two:play",
    "one:pause",
    "two:pause",
  ]);

  scenario.mediaElements[0].finish();
  await settle();
  assert.equal(audio.isMainAudioActive(), false);
  assert.deepEqual(mainEvents, ["play", "ended"]);
});

test("legacy touch-capable iPadOS desktop mode also selects the media bridge", async () => {
  const item = sound("ipad");
  const { audio, scenario } = await loadAudioModule({
    userAgent:
      "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15) AppleWebKit/605.1.15 Version/18.6 Safari/605.1.15",
    platform: "MacIntel",
    maxTouchPoints: 5,
  });
  const events = [];
  audio.addMainAudioChangeListener((event) => events.push(event.type));

  audio.playMainAudio(item);
  await settle();
  assert.equal(scenario.mediaElements.length, 1);
  assert.equal(scenario.sources.length, 0);
  assert.equal(scenario.counters.length, 1);
  scenario.mediaElements[0].fail();
  await settle();
  assert.equal(audio.isMainAudioActive(), false);
  assert.deepEqual(events, ["play", "pause"]);
  assert.equal(scenario.mediaSources[0].disconnected, true);
});

test("iOS decode failure falls back to one boosted media start without double counting", async () => {
  const main = sound("fallback-main");
  const chaos = sound("fallback-chaos");
  const { audio, scenario } = await loadAudioModule({
    ...iphone, audioSession: {},
    decodeAudio: async () => {
      throw new Error("codec unavailable");
    },
  });
  const mainEvents = [];
  const chaosEvents = [];
  audio.addMainAudioChangeListener((event) => mainEvents.push(event.type));

  audio.playMainAudio(main);
  audio.playButtonAudio(chaos, (event) => chaosEvents.push(event.type));
  await settle();

  assert.equal(scenario.decodeCalls, 2);
  assert.equal(scenario.sources.length, 0);
  assert.equal(scenario.mediaElements.length, 2);
  assert.equal(scenario.mediaPlayCalls, 2, "fallback starts once per accepted request");
  assert.equal(scenario.counters.length, 2, "fallback never records a second play");
  assert.deepEqual(mainEvents, ["play"]);
  assert.deepEqual(chaosEvents, ["play"]);

  audio.setVolume(400);
  assert.ok(scenario.gains.every((gain) => gain.gain.value === 4));
  audio.stopMainAudio();
  audio.stopAllButtonAudio();
  await settle();
  assert.deepEqual(mainEvents, ["play", "pause"]);
  assert.deepEqual(chaosEvents, ["play", "pause"]);
  assert.ok(scenario.mediaElements.every((element) => element.paused));
  assert.ok(scenario.mediaSources.every((source) => source.disconnected));
});

test("cancelled decode failures cannot start a stale media fallback", async () => {
  const mainDecode = deferred();
  const chaosDecode = deferred();
  const main = sound("cancel-main");
  const chaos = sound("cancel-chaos");
  const { audio, scenario } = await loadAudioModule({
    decodeAudio(encoded) {
      return scenario.decodeCalls === 1 ? mainDecode.promise : chaosDecode.promise;
    },
  });
  const mainEvents = [];
  const chaosEvents = [];
  audio.addMainAudioChangeListener((event) => mainEvents.push(event.type));

  audio.playMainAudio(main);
  audio.playButtonAudio(chaos, (event) => chaosEvents.push(event.type));
  await settle();
  audio.stopMainAudio();
  audio.stopAllButtonAudio();
  mainDecode.reject(new Error("late main decode failure"));
  chaosDecode.reject(new Error("late Chaos decode failure"));
  await settle();

  assert.equal(scenario.mediaElements.length, 0);
  assert.equal(scenario.mediaPlayCalls, 0);
  assert.equal(scenario.counters.length, 2);
  assert.deepEqual(mainEvents, ["pause"]);
  assert.deepEqual(chaosEvents, ["pause"]);
});

test("a rejected AudioContext unlock never starts or leaks playback", async () => {
  const item = sound("unlock-failure");
  const { audio, scenario } = await loadAudioModule({
    contextState: "suspended",
    resumeAudio: async () => {
      throw new Error("activation denied");
    },
  });
  const events = [];
  audio.addMainAudioChangeListener((event) => events.push(event.type));

  audio.playMainAudio(item);
  await settle();

  assert.equal(scenario.resumeCalls, 1);
  assert.equal(scenario.sources.length, 0);
  assert.equal(scenario.mediaElements.length, 0);
  assert.equal(audio.isMainAudioActive(), false);
  assert.deepEqual(events, ["pause"]);
  assert.equal(scenario.counters.length, 1);
});

test("a denied iOS Opus fallback retries native play inside the next tap for that version", async () => {
  const { audio, scenario } = await loadAudioModule({
    ...iphone, audioSession: {},
    decodeAudio: async () => { throw new DOMException("no Opus", "EncodingError"); },
    playMedia: async (_, current) => {
      if (current.mediaPlayCalls === 1) throw new DOMException("gesture expired", "NotAllowedError");
    },
  });
  const item = sound("blocked");
  const first = audio.playMainAudio(item);
  await settle();
  assert.equal(first.state, "stopped");
  const retry = audio.playButtonAudio(item, () => {});
  assert.equal(scenario.mediaPlayCalls, 2, "play must not await another fetch or decode");
  await settle();
  assert.equal(retry.state, "playing");
  assert.equal(scenario.decodeCalls, 1);
  audio.playMainAudio({ ...item, modified: "2026-08-03T12:00:00Z" });
  await settle();
  assert.equal(scenario.decodeCalls, 2);
});

test("a rejected iOS codec fallback leaves neither pending clocks nor active voices", async () => {
  const { audio, scenario } = await loadAudioModule({
    ...iphone, audioSession: {},
    decodeAudio: async () => { throw new Error("no Opus"); },
    playMedia: async () => { throw new Error("not playable"); },
  });
  const item = sound("unsupported");
  const main = audio.playMainAudio(item);
  const button = audio.playButtonAudio(item, () => {});
  await settle();
  assert.equal(scenario.mediaPlayCalls, 2);
  assert.equal(scenario.counters.length, 2);
  assert.equal(main.state, "stopped");
  assert.equal(button.state, "stopped");
  assert.equal(audio.getActiveAudioGroups().size, 0);
  assert.ok(scenario.mediaSources.every(source => source.disconnected));
});

for (const failure of ["timeout", "rejection", "still suspended", "legacy timeout"]) {
  test(`${failure} during resume clears both modes and the next gesture recovers`, async (t) => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const hung = failure.endsWith("timeout") ? deferred() : null;
    const { audio, contexts, scenario } = await loadAudioModule({
      ...iphone,
      audioSession: failure === "legacy timeout" ? undefined : {},
      contextState: "suspended",
      resumeAudio(ctx) {
        if (contexts.length > 1) ctx.state = "running";
        else if (hung) return hung.promise;
        else if (failure === "rejection") throw new Error("resume denied");
      },
    });
    const item = sound("resume");
    const main = audio.playMainAudio(item);
    const events = [];
    const button = audio.playButtonAudio(item, e => events.push(e.type));
    await settle();
    if (hung) {
      assert.equal(main.state, "pending");
      t.mock.timers.tick(5000);
      await settle();
    }
    assert.equal(main.state, "stopped");
    assert.equal(button.state, "stopped");
    assert.deepEqual(events, ["pause"]);
    assert.equal(audio.getActiveAudioGroups().size, 0);
    const replay = audio.playButtonAudio(item, () => {});
    assert.equal(contexts.length, 2);
    assert.equal(contexts[0].state, "closed");
    assert.equal(contexts[1].state, "running");
    hung?.reject(new Error("late rejection"));
    await settle();
    assert.equal(replay.state, "playing");
    assert.equal(scenario.counters.length, 3);
  });
}

test("iOS Single replacements keep the session; finish and Stop suspend without dropping PCM", async () => {
  const transitions = [];
  const audioSession = {
    get type() { return transitions.at(-1) ?? "auto"; },
    set type(value) { transitions.push(value); },
  };
  const { audio, contexts, scenario } = await loadAudioModule({ ...iphone, audioSession });
  const item = sound("repeat");
  const first = audio.playMainAudio(sound("first"));
  await settle();
  const next = audio.playMainAudio(item);
  await settle();
  assert.equal(first.state, "stopped");
  assert.equal(next.state, "playing");
  assert.equal(scenario.suspendCalls, 0);
  assert.deepEqual(transitions, ["playback"]);

  scenario.sources[1].finish();
  assert.equal(contexts[0].state, "suspended");
  assert.equal(audioSession.type, "auto");
  const replay = audio.playMainAudio(item);
  assert.equal(audioSession.type, "playback");
  assert.equal(scenario.resumeCalls, 1);
  await settle();
  assert.equal(replay.state, "playing");
  assert.equal(contexts.length, 1);
  assert.equal(scenario.decodeCalls, 2);
  assert.equal(scenario.sources[2].buffer, scenario.sources[1].buffer);
  audio.stopMainAudio();
  assert.equal(contexts[0].state, "suspended");
  assert.deepEqual(transitions, ["playback", "auto", "playback", "auto"]);
});

test("iOS replay waits for an in-flight suspend before starting cached PCM", async () => {
  const { audio, contexts, scenario } = await loadAudioModule({ ...iphone, audioSession: {} });
  const item = sound("quick");
  audio.playMainAudio(item);
  await settle();
  const ctx = contexts[0];
  const gate = deferred();
  ctx.suspend = async () => {
    await gate.promise;
    ctx.state = "suspended";
  };
  audio.stopMainAudio();
  const replay = audio.playMainAudio(item);
  await settle();
  assert.equal(replay.state, "pending");
  assert.equal(scenario.sources.length, 1);
  gate.resolve();
  await settle();
  assert.equal(replay.state, "playing");
  assert.equal(scenario.resumeCalls, 1);
  assert.equal(scenario.decodeCalls, 1);
});

test("a late idle soundboard unlock cannot drop the editor's playback session", async () => {
  const { setPlaybackSession, resetPlaybackSession } = await import(audioPlatformModule);
  const gate = deferred();
  const audioSession = { type: "auto" };
  const { audio, contexts } = await loadAudioModule({
    ...iphone, audioSession, contextState: "suspended",
    async resumeAudio(ctx) {
      await gate.promise;
      ctx.state = "running";
    },
  });
  audio.playMainAudio(sound("pending"));
  audio.stopMainAudio();
  const preview = new AudioContext();
  setPlaybackSession(preview);
  gate.resolve();
  await settle();
  assert.equal(contexts[0].state, "suspended");
  assert.equal(audioSession.type, "playback");
  resetPlaybackSession(preview);
  assert.equal(audioSession.type, "auto");
});

test("iOS holds playback until the last active or pending Chaos voice is gone", async () => {
  const audioSession = { type: "auto" };
  const gate = deferred();
  const { audio, scenario, contexts } = await loadAudioModule({
    ...iphone, audioSession,
    fetchAudio: (url, s) => url.includes("pending") ? gate.promise : s.responseFor(audioBuffer()),
  });
  const item = sound("shared");
  audio.playMainAudio(item);
  audio.playButtonAudio(item, () => {});
  await settle();
  audio.stopMainAudio();
  assert.equal(scenario.suspendCalls, 0);
  const pending = audio.playButtonAudio(sound("pending"), () => {});
  scenario.sources[1].finish();
  assert.equal(audioSession.type, "playback");
  assert.equal(contexts[0].state, "running");
  audio.stopAllButtonAudio();
  assert.equal(pending.state, "stopped");
  assert.equal(audioSession.type, "auto");
  assert.equal(contexts[0].state, "suspended");
  gate.resolve(scenario.responseFor(audioBuffer()));
  const replay = audio.playButtonAudio(item, () => {});
  await settle();
  assert.equal(replay.state, "playing");
  assert.equal(scenario.sources[2].buffer, scenario.sources[1].buffer);
  scenario.sources[2].finish();
  assert.equal(contexts[0].state, "suspended");
  assert.equal(audioSession.type, "auto");
});

test("iOS Stop during unlock leaves no running idle context after a late resume", async () => {
  const gate = deferred();
  const audioSession = { type: "auto" };
  const { audio, contexts, scenario } = await loadAudioModule({
    ...iphone, audioSession, contextState: "suspended",
    async resumeAudio(ctx) {
      await gate.promise;
      ctx.state = "running";
    },
  });
  audio.playMainAudio(sound("pending"));
  audio.stopMainAudio();
  assert.equal(audioSession.type, "auto");
  gate.resolve();
  await settle();
  assert.equal(contexts[0].state, "suspended");
  assert.equal(scenario.sources.length, 0);
});

for (const event of ["visibility", "pagehide", "persisted pageshow", "interrupted", "closed"]) {
  test(`iOS ${event} immediately closes the context, then rebuilds the cache on tap`, async () => {
    const audioSession = {};
    const { audio, contexts, scenario } = await loadAudioModule({
      ...ipad, audioSession, contextState: "suspended",
    });
    const item = sound("restore");
    const main = audio.playMainAudio(item);
    const button = audio.playButtonAudio(item, () => {});
    await settle();
    assert.equal(button.state, "playing");
    if (event === "visibility") {
      for (const state of ["hidden", "visible"]) {
        document.hidden = state === "hidden";
        document.dispatchEvent(new Event("visibilitychange"));
        assert.equal(contexts[0].state, "closed");
        assert.equal(audioSession.type, "auto");
      }
    } else if (event === "pagehide") {
      window.dispatchEvent(new Event("pagehide"));
      window.dispatchEvent(new Event("pageshow"));
    } else if (event === "persisted pageshow") {
      window.dispatchEvent(Object.assign(new Event("pageshow"), { persisted: true }));
    } else {
      contexts[0].state = event;
      contexts[0].dispatchEvent(new Event("statechange"));
    }
    assert.equal(contexts.length, 1);
    assert.equal(contexts[0].state, "closed");
    assert.equal(audioSession.type, "auto");
    assert.equal(main.state, "stopped");
    assert.equal(button.state, "stopped");
    assert.ok(scenario.sources.every(source => source.stopped && source.disconnected));
    audioSession.type = "ambient";
    const replay = audio.playMainAudio(item);
    assert.equal(audioSession.type, "playback");
    assert.equal(contexts[0].state, "closed");
    assert.equal(contexts.length, 2);
    assert.equal(scenario.resumeCalls, 2);
    document.hidden = false;
    document.dispatchEvent(new Event("visibilitychange"));
    await settle();
    assert.equal(replay.state, "playing");
    assert.equal(scenario.decodeCalls, 2);
  });
}

test("a late pre-background decode cannot overwrite the fresh same-URL buffer", async () => {
  const old = deferred();
  const fresh = audioBuffer(1, 3);
  const { audio, scenario } = await loadAudioModule({
    ...iphone, audioSession: {},
    decodeAudio: async () => scenario.decodeCalls === 1 ? old.promise : fresh,
  });
  const item = sound("cache");
  const pending = audio.playButtonAudio(item, () => {});
  await settle();
  window.dispatchEvent(new Event("pagehide"));
  const replay = audio.playMainAudio(item);
  await settle();
  assert.equal(pending.state, "stopped");
  assert.equal(replay.state, "playing");
  old.resolve(audioBuffer(1, 8));
  await settle();
  audio.playMainAudio(item);
  await settle();
  assert.equal(scenario.sources.length, 2);
  assert.equal(scenario.sources[1].buffer, fresh);
  assert.equal(scenario.decodeCalls, 2);
});

for (const [name, platform] of [["Firefox", "Linux"], ["Chromium", "Win32"], ["Safari", "MacIntel"]]) {
  test(`desktop ${name} keeps active playback and the cache across tab switches`, async () => {
    const audioSession = { type: "ambient" };
    const { audio, scenario, contexts } = await loadAudioModule({ userAgent: name, platform, audioSession });
    const item = sound("desktop");
    const main = audio.playMainAudio(item);
    await settle();
    document.dispatchEvent(new Event("visibilitychange"));
    window.dispatchEvent(new Event("pagehide"));
    audio.playButtonAudio(item, () => {});
    await settle();
    assert.equal(main.state, "playing");
    assert.equal(contexts.length, 1);
    assert.equal(scenario.decodeCalls, 1);
    assert.equal(scenario.sources.length, 2);
    audio.stopMainAudio();
    audio.stopAllButtonAudio();
    assert.equal(contexts[0].state, "running");
    assert.equal(scenario.suspendCalls, 0);
    assert.equal(audioSession.type, "ambient");
  });
}

test("a versioned URL is the decode-cache identity", async () => {
  const original = sound("versioned", { modified: "2026-08-02T12:00:00Z" });
  const changed = { ...original, modified: "2026-08-02T12:00:01Z" };
  const { audio, scenario } = await loadAudioModule();

  audio.playMainAudio(original);
  await settle();
  audio.stopMainAudio();
  audio.playMainAudio(changed);
  await settle();

  assert.equal(scenario.audioFetches.length, 2);
  assert.notEqual(scenario.audioFetches[0], scenario.audioFetches[1]);
  assert.match(scenario.audioFetches[0], /[?&]v=\d+/);
  assert.match(scenario.audioFetches[1], /[?&]v=\d+/);
});

test("the selected playback clock waits for decode and context unlock, not click time", async () => {
  const decode = deferred();
  const unlock = deferred();
  const { audio, scenario, contexts } = await loadAudioModule({
    contextState: "suspended",
    decodeAudio: () => decode.promise,
    resumeAudio: async (context) => {
      await unlock.promise;
      context.state = "running";
    },
  });
  const playback = audio.playMainAudio(sound("delayed-clock"));
  assert.equal(playback.state, "pending");
  scenario.currentTime = 20;
  decode.resolve(audioBuffer(1, 3));
  await settle();
  assert.equal(playback.state, "pending");
  assert.equal(playback.currentTime, 0);
  assert.equal(scenario.sources.length, 0);
  unlock.resolve();
  await settle();
  assert.equal(playback.state, "playing");
  assert.equal(playback.currentTime, 0);
  scenario.currentTime = 21.25;
  assert.equal(playback.currentTime, 1.25);
  contexts[0].state = "suspended";
  assert.equal(playback.state, "pending", "a suspended audio context cannot drive video");
  contexts[0].state = "running";
  scenario.sources[0].finish();
  assert.equal(playback.state, "stopped");
  assert.equal(playback.currentTime, 0);
});

test("playback clocks retain exact Chaos voice identity through retriggers and completion", async () => {
  const { audio, scenario } = await loadAudioModule();
  const selected = sound("same-clip");
  const older = audio.playButtonAudio(selected, () => {});
  await settle();
  scenario.currentTime = 2;
  const latest = audio.playButtonAudio(selected, () => {});
  await settle();
  scenario.currentTime = 2.5;
  assert.equal(older.currentTime, 2.5);
  assert.equal(latest.currentTime, 0.5);
  scenario.sources[1].finish();
  assert.equal(latest.state, "stopped", "selected voice stops even while older audio overlaps");
  assert.equal(older.state, "playing");
  assert.equal(audio.getActiveButtonAudioGroups(selected).get(selected).length, 1);
  audio.stopAllButtonAudio();
  assert.equal(older.state, "stopped");
});

test("a switched or cancelled pending Single clock never adopts a newer voice", async () => {
  const decode = deferred();
  const { audio, scenario } = await loadAudioModule({
    decodeAudio: () => decode.promise,
  });
  const old = audio.playMainAudio(sound("old-clock"));
  const latest = audio.playMainAudio(sound("new-clock"));
  assert.equal(old.state, "stopped");
  assert.equal(latest.state, "pending");
  decode.resolve(audioBuffer());
  await settle();
  assert.equal(old.state, "stopped");
  assert.equal(latest.state, "playing");
  assert.equal(scenario.sources.length, 1);
  audio.stopMainAudio();
  assert.equal(latest.state, "stopped");
});

for (const engine of ["iOS media", "decode fallback"]) {
  test(`${engine} clock waits for actual play and follows media time through buffering`, async () => {
    const play = deferred();
    const options = {
      playMedia: () => play.promise,
      ...(engine === "iOS media"
        ? { userAgent: "iPhone AppleWebKit", platform: "iPhone", maxTouchPoints: 5 }
        : { decodeAudio: async () => { throw new Error("unsupported codec"); } }),
    };
    const { audio, scenario } = await loadAudioModule(options);
    const main = audio.playMainAudio(sound("media-main-clock"));
    const chaos = audio.playButtonAudio(sound("media-chaos-clock"), () => {});
    await settle();
    assert.equal(main.state, "pending");
    assert.equal(chaos.state, "pending");
    scenario.currentTime = 100;
    scenario.mediaElements[0].currentTime = 0.75;
    scenario.mediaElements[1].currentTime = 0.25;
    play.resolve();
    await settle();
    assert.equal(main.state, "playing");
    assert.equal(chaos.state, "playing");
    assert.equal(main.currentTime, 0.75, "media time, never AudioContext elapsed, owns this clock");
    assert.equal(chaos.currentTime, 0.25);
    scenario.mediaElements[0].readyState = 2;
    assert.equal(main.state, "pending", "canonical buffering pauses the visual");
    assert.equal(chaos.state, "playing");
    scenario.mediaElements[0].readyState = 4;
    scenario.mediaElements[0].currentTime = 1.5;
    assert.equal(main.state, "playing");
    assert.equal(main.currentTime, 1.5);
    scenario.mediaElements[1].fail();
    assert.equal(chaos.state, "stopped");
    assert.equal(main.state, "playing");
    audio.stopMainAudio();
    assert.equal(main.state, "stopped");
    assert.equal(scenario.counters.length, 2);
  });
}
