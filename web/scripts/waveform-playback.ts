import {
  closeAudioContext,
  resumeAudioContext,
  setPlaybackSession,
  shouldUseMediaElementEngine,
  watchAudioContext,
} from "audio-platform";
import type { AudioPlatformNavigator } from "audio-platform";

export type WaveformPlaybackBackend = "WebAudio" | "MediaElement";

interface WaveformPlayer {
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
  private volume: number;
  private destroyed = false;

  constructor(
    private readonly player: WaveformPlayer,
    readonly backend: WaveformPlaybackBackend,
    volume: number
  ) {
    if (backend === "WebAudio") {
      this.watch((player.getMediaElement() as WebAudioPlayer).audioContext);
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
    setPlaybackSession();
    const generation = ++this.generation;
    if (this.stale || this.context?.state === "closed") {
      const media = this.player.getMediaElement();
      start = start ?? media.currentTime;
      this.replaceMedia(media);
    }
    if (!this.context) this.createMediaElementBridge();
    const context = this.context!;
    try {
      if (this.backend === "MediaElement") {
        // Native play, like resume, needs to happen in the gesture itself.
        if (start !== undefined) this.player.setTime(start);
        await Promise.all([this.player.play(), resumeAudioContext(context)]);
        return;
      }
      // setTime restarts a playing source. On a frozen clock, pause first and
      // seek now so any user scrub during resume takes precedence.
      if (context.state !== "running") this.player.pause();
      if (start !== undefined) this.player.setTime(start);
      if (context.state !== "running") {
        await resumeAudioContext(context);
        if (generation !== this.generation) return;
      }
      await this.player.play();
    } catch (error) {
      if (context === this.context &&
          (generation === this.generation || context.state !== "running")) {
        this.stale = true;
      }
      if (generation !== this.generation) return;
      this.player.pause();
      throw error;
    }
  }

  pause(): void {
    this.generation++;
    this.player.pause();
  }

  destroy(): void {
    if (this.destroyed) return;
    this.destroyed = true;
    this.pause();
    this.releaseContext();
    if (this.backend === "WebAudio") this.releaseWebAudioSource();
  }

  private watch(context: AudioContext): void {
    this.context = context;
    this.stale = false;
    this.unwatch = watchAudioContext(context, () => {
      this.stale = true;
      this.pause();
    });
  }

  private releaseContext(): void {
    this.unwatch?.();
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
