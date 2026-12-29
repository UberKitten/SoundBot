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

export function setPlaybackSession(): void {
  if (!isIOS()) return;
  try {
    const session = audioSession(navigator);
    if (session && session.type !== "playback") session.type = "playback";
  } catch {
    // WebKit can expose the API but disallow changing the session type.
  }
}

/** Call in the gesture, including for WebKit's nonstandard interrupted state. */
export async function resumeAudioContext(context: AudioContext): Promise<void> {
  if (context.state === "running") return;
  if (context.state === "closed") throw new Error("AudioContext is closed");
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      context.resume(),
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
export function watchAudioContext(context: AudioContext, invalidate: () => void) {
  const onStateChange = () => {
    const state: string = context.state;
    if (state === "interrupted" || state === "closed") invalidate();
  };
  context.addEventListener?.("statechange", onStateChange);
  const ios = isIOS();
  const doc = ios ? globalThis.document : undefined;
  const win = ios ? globalThis.window : undefined;
  const onPageShow = (event: PageTransitionEvent) => {
    if (event.persisted) invalidate();
  };
  doc?.addEventListener?.("visibilitychange", invalidate);
  win?.addEventListener?.("pagehide", invalidate);
  win?.addEventListener?.("pageshow", onPageShow);
  return () => {
    context.removeEventListener?.("statechange", onStateChange);
    doc?.removeEventListener?.("visibilitychange", invalidate);
    win?.removeEventListener?.("pagehide", invalidate);
    win?.removeEventListener?.("pageshow", onPageShow);
  };
}

export function closeAudioContext(context: AudioContext): void {
  if (context.state !== "closed") void context.close().catch(() => {});
}
