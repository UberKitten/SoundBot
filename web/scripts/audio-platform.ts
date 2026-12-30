export interface AudioPlatformNavigator {
  userAgent: string;
  platform: string;
  maxTouchPoints: number;
  audioSession?: { type: string };
}

export function isIOS(nav: AudioPlatformNavigator | undefined = globalThis.navigator): boolean {
  if (!nav) return false;
  return (
    /iP(?:hone|ad|od)/.test(nav.userAgent) ||
    (nav.platform === "MacIntel" && nav.maxTouchPoints > 1)
  );
}

function audioSession(nav: AudioPlatformNavigator) {
  try {
    return nav.audioSession;
  } catch {
    return undefined;
  }
}

/** Only older iOS needs HTML media to play through the Ring/Silent switch. */
export function shouldUseMediaElementEngine(
  nav: AudioPlatformNavigator | undefined = globalThis.navigator
): boolean {
  return !!nav && isIOS(nav) && !audioSession(nav);
}

function setSessionType(type: "playback" | "auto"): void {
  try {
    const session = audioSession(navigator);
    if (session && session.type !== type) session.type = type;
  } catch {
    // WebKit can expose the API but disallow changing the session type.
  }
}

// The soundboard can finish a pending unlock after the editor has taken over
// the page-wide audio session. Only its current owner can relinquish it.
let playbackOwner: AudioContext | undefined;

export function setPlaybackSession(context?: AudioContext): void {
  if (!isIOS()) return;
  playbackOwner = context;
  setSessionType("playback");
}

export function resetPlaybackSession(context?: AudioContext): void {
  if (!isIOS() || (context && playbackOwner && playbackOwner !== context)) return;
  playbackOwner = undefined;
  setSessionType("auto");
}

const suspending = new WeakMap<AudioContext, Promise<void>>();

export function suspendAudioContext(context: AudioContext): void {
  if (context.state !== "running" || suspending.has(context)) return;
  const done = context.suspend().catch(() => {});
  // State may keep reporting "running" until the audio thread acknowledges
  // suspend. A fast replay must not schedule a source on that falling clock.
  if (context.state === "running") {
    suspending.set(context, done);
    void done.then(() => suspending.delete(context));
  }
}

export function needsAudioResume(context: AudioContext): boolean {
  return context.state !== "running" || suspending.has(context);
}

/** Call in the gesture, including for WebKit's nonstandard interrupted state. */
export async function resumeAudioContext(context: AudioContext): Promise<void> {
  if (!needsAudioResume(context)) return;
  if (context.state === "closed") throw new Error("AudioContext is closed");
  const pending = suspending.get(context);
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      pending ? pending.then(() => context.resume()) : context.resume(),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error("AudioContext resume timed out")), 2000);
      }),
    ]);
    if ((context.state as string) !== "running") {
      throw new Error("AudioContext did not enter the running state");
    }
  } finally {
    clearTimeout(timer);
  }
}

/** A restored iOS page can report running even when its output has stalled. */
export function watchAudioContext(
  context: AudioContext,
  invalidate: () => void,
  onRunning?: () => void
) {
  const ios = isIOS();
  const onStateChange = () => {
    const state: string = context.state;
    if (state === "interrupted" || state === "closed") invalidate();
    else if (ios && state === "running") onRunning?.();
  };
  context.addEventListener?.("statechange", onStateChange);
  const doc = ios ? globalThis.document : undefined;
  const win = ios ? globalThis.window : undefined;
  const onPageShow = (event: PageTransitionEvent) => {
    if (event.persisted) invalidate();
  };
  const onVisibilityChange = () => {
    if (doc?.hidden) invalidate();
  };
  doc?.addEventListener?.("visibilitychange", onVisibilityChange);
  win?.addEventListener?.("pagehide", invalidate);
  win?.addEventListener?.("pageshow", onPageShow);
  return () => {
    context.removeEventListener?.("statechange", onStateChange);
    doc?.removeEventListener?.("visibilitychange", onVisibilityChange);
    win?.removeEventListener?.("pagehide", invalidate);
    win?.removeEventListener?.("pageshow", onPageShow);
  };
}

export function closeAudioContext(context: AudioContext): void {
  if (context.state !== "closed") void context.close().catch(() => {});
}
