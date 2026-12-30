import {
  closeAudioContext,
  isIOS,
  needsAudioResume,
  resetPlaybackSession,
  resumeAudioContext,
  setPlaybackSession,
  shouldUseMediaElementEngine,
  suspendAudioContext,
  watchAudioContext,
} from "audio-platform";
import type { AudioPlatformNavigator } from "audio-platform";

export type WaveformPlaybackBackend = "WebAudio" | "MediaElement";

interface WaveformPlayer {
  on(event: "finish", listener: () => void): () => void;
  getMediaElement(): HTMLMediaElement;
  setMediaElement(media: HTMLMediaElement): void;
  setTime(seconds: number): void;
  play(): Promise<void>;
  pause(): void;
  setVolume(volume: number): void;
}

// WaveSurfer 7.8.6's WebAudioPlayer is not exported. Its buffer is the actual
// playback PCM, unlike getDecodedData(), which defaults to 8 kHz for drawing.
interface WebAudioPlayer extends HTMLMediaElement {
  constructor: new () => WebAudioPlayer;
  audioContext: AudioContext;
  buffer: AudioBuffer;
}

interface MediaElementBridge {
  source: MediaElementAudioSourceNode;
  gain: GainNode;
}

export interface WaveformPreviewPlayback {
  readonly backend: WaveformPlaybackBackend;
  setVolume(volume: number): void;
  play(start?: number): Promise<void>;
  pause(): void;
  destroy(): void;
}

export function selectWaveformPlaybackBackend(
  nav?: AudioPlatformNavigator
): WaveformPlaybackBackend {
  return shouldUseMediaElementEngine(nav) ? "MediaElement" : "WebAudio";
}

class PreviewPlayback implements WaveformPreviewPlayback {
  private bridge: MediaElementBridge | null = null;
  private context: AudioContext | null = null;
  private unwatch?: () => void;
  private stale = false;
  private generation = 0;
  private playRequested = false;
  private readonly offFinish: () => void;
  private volume: number;
  private destroyed = false;

  constructor(
    private readonly player: WaveformPlayer,
    readonly backend: WaveformPlaybackBackend,
    volume: number
  ) {
    this.offFinish = player.on("finish", () => this.pause());
    if (backend === "WebAudio") {
      const context = (player.getMediaElement() as WebAudioPlayer).audioContext;
      this.watch(context);
      if (isIOS()) suspendAudioContext(context);
    }
    this.volume = Math.max(0, volume);
    this.applyVolume();
  }

  setVolume(volume: number): void {
    if (this.destroyed) return;
    this.volume = Math.max(0, volume);
    this.applyVolume();
  }

  async play(start?: number): Promise<void> {
    if (this.destroyed) throw new Error("Preview playback is destroyed");
    const generation = ++this.generation;
    this.playRequested = true;
    let context: AudioContext | null = null;
    try {
      if (this.stale || this.context?.state === "closed") {
        const media = this.player.getMediaElement();
        start = start ?? media.currentTime;
        this.replaceMedia(media);
      }
      if (!this.context) this.createMediaElementBridge();
      context = this.context!;
      setPlaybackSession(context);
      if (this.backend === "MediaElement") {
        // Native play, like resume, needs to happen in the gesture itself.
        if (start !== undefined) this.player.setTime(start);
        await Promise.all([this.player.play(), resumeAudioContext(context)]);
        return;
      }
      // setTime restarts a playing source. On a frozen clock, pause first and
      // seek now so any user scrub during resume takes precedence.
      const needsResume = needsAudioResume(context);
      if (needsResume) this.player.pause();
      if (start !== undefined) this.player.setTime(start);
      if (needsResume) {
        await resumeAudioContext(context);
        if (generation !== this.generation) return;
      }
      await this.player.play();
    } catch (error) {
      const current = generation === this.generation;
      if (current || (context && context === this.context && context.state !== "running")) {
        this.stale = true;
        if (isIOS()) this.invalidate();
        else if (current) this.player.pause();
      }
      if (current) throw error;
    } finally {
      // A late resume may finish after Pause, but not own a newer Play.
      if (!this.playRequested && context && context === this.context && isIOS()) {
        suspendAudioContext(context);
      }
    }
  }

  pause(): void {
    this.generation++;
    this.playRequested = false;
    this.player.pause();
    if (this.context && isIOS()) {
      suspendAudioContext(this.context);
      resetPlaybackSession(this.context);
    }
  }

  destroy(): void {
    if (this.destroyed) return;
    this.destroyed = true;
    this.offFinish();
    this.invalidate();
    if (this.backend === "WebAudio") this.releaseWebAudioSource();
  }

  private invalidate(): void {
    this.generation++;
    this.playRequested = false;
    this.stale = true;
    this.player.pause();
    // Leave the WebAudioPlayer's PCM attached until replaceMedia transfers it.
    if (this.context) resetPlaybackSession(this.context);
    this.releaseContext();
  }

  private watch(context: AudioContext): void {
    this.context = context;
    this.stale = false;
    this.unwatch = watchAudioContext(context, () => this.invalidate(), () => {
      // A newly created context can start asynchronously after modal open.
      if (!this.playRequested) suspendAudioContext(context);
    });
  }

  private releaseContext(): void {
    this.unwatch?.();
    this.unwatch = undefined;
    this.bridge?.source.disconnect();
    this.bridge?.gain.disconnect();
    this.bridge = null;
    if (this.context) closeAudioContext(this.context);
    this.context = null;
  }

  private releaseWebAudioSource(): void {
    // WaveSurfer treats its WebAudioPlayer as external: destroy only pauses it.
    const media = this.player.getMediaElement();
    if (media.src?.startsWith("blob:")) URL.revokeObjectURL(media.src);
    media.src = "";
  }

  private replaceMedia(media: HTMLMediaElement): void {
    this.player.pause();
    this.releaseContext();
    if (this.backend === "WebAudio") {
      const old = media as WebAudioPlayer;
      const next = new old.constructor();
      next.buffer = old.buffer;
      this.releaseWebAudioSource();
      this.player.setMediaElement(next);
      this.watch(next.audioContext);
    } else {
      // A media element cannot be attached to a second MediaElementSource.
      const next = media.cloneNode(false) as HTMLMediaElement;
      this.player.setMediaElement(next);
      media.removeAttribute("src");
      media.load();
    }
    this.applyVolume();
  }

  private applyVolume(): void {
    if (this.backend === "WebAudio") {
      this.player.setVolume(this.volume);
    } else if (!this.bridge) {
      this.player.setVolume(Math.min(this.volume, 1));
    } else {
      this.player.setVolume(1);
      this.bridge.gain.gain.value = this.volume;
    }
  }

  private createMediaElementBridge(): void {
    const context = new AudioContext();
    try {
      const source = context.createMediaElementSource(this.player.getMediaElement());
      const gain = context.createGain();
      source.connect(gain);
      gain.connect(context.destination);
      this.bridge = { source, gain };
      this.watch(context);
      this.applyVolume();
    } catch (error) {
      closeAudioContext(context);
      throw error;
    }
  }
}

export function createWaveformPreviewPlayback(
  player: WaveformPlayer,
  backend: WaveformPlaybackBackend,
  volume: number
): WaveformPreviewPlayback {
  return new PreviewPlayback(player, backend, volume);
}
