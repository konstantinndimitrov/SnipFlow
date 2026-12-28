import { AudioBufferSink } from 'mediabunny';
import { stretch } from './pkg/snipflow.js';
import { clamp01, isMain, sourceTime } from './scene.js';

export const PEAKS_PER_SECOND = 20;
const LOUD = 20; // of 255

/** Loudness over time as bytes, for waveforms and for ducking. */
export async function readPeaks(track, duration) {
  const peaks = new Uint8Array(Math.ceil(duration * PEAKS_PER_SECOND) + 1);
  for await (const { buffer, timestamp } of new AudioBufferSink(track).buffers()) {
    const data = buffer.getChannelData(0);
    for (let i = 0; i < data.length; i += 4) {
      const bin = Math.floor((timestamp + i / buffer.sampleRate) * PEAKS_PER_SECOND);
      const level = Math.min(255, Math.abs(data[i]) * 255);
      if (level > peaks[bin]) peaks[bin] = level;
    }
  }
  return peaks;
}

export const isMusic = (item, media) => item.kind === 'audio' && !media.get(item.media)?.voice;

function clipSound(items, media, t) {
  return items.some(i => {
    if (t < i.start || t >= i.start + i.dur || !i.volume || isMusic(i, media)) return false;
    return media.get(i.media)?.peaks?.[Math.floor(sourceTime(i, t) * PEAKS_PER_SECOND)] > LOUD;
  });
}

/** Volume of an item at a moment: its own level, fades, transitions and ducking. */
export function gainAt(items, media, item, t) {
  const into = t - item.start, left = item.start + item.dur - t;
  let gain = item.volume;
  if (item.fade_in) gain *= clamp01(into / item.fade_in);
  if (item.fade_out) gain *= clamp01(left / item.fade_out);
  if (isMain(item)) {
    const track = items.filter(isMain);
    const next = track[track.indexOf(item) + 1];
    if (item.overlap) gain *= clamp01(into / item.overlap);
    if (next?.overlap) gain *= clamp01(left / next.overlap);
  }
  if (item.duck) {
    // Looking both ways makes the dip start before the words and bridge short pauses.
    let hits = 0;
    for (let k = -6; k <= 6; k++) hits += clipSound(items, media, t + k / 10);
    gain *= 1 - 0.75 * Math.min(1, hits / 5);
  }
  return gain;
}

/** Decodes part of a track to stereo. `skew` is how far `from` lies inside the first sample. */
async function readAudio(track, from, to, signal) {
  let out, base, rate;
  for await (const { buffer, timestamp } of new AudioBufferSink(track).buffers(Math.max(0, from), to)) {
    signal?.throwIfAborted();
    if (!out) {
      rate = buffer.sampleRate;
      base = Math.floor(from * rate);
      out = new AudioBuffer({ numberOfChannels: 2, length: Math.ceil((to - from) * rate) + 2, sampleRate: rate });
    }
    const at = Math.round(timestamp * rate) - base;
    if (at >= out.length) continue;
    for (const c of [0, 1]) {
      let data = buffer.getChannelData(Math.min(c, buffer.numberOfChannels - 1));
      if (buffer.numberOfChannels === 6) {
        // 5.1 keeps speech in the center channel.
        const center = buffer.getChannelData(2), back = buffer.getChannelData(4 + c);
        data = data.map((v, i) => 0.5 * v + 0.35 * (center[i] + back[i]));
      }
      if (at + data.length > 0) out.copyToChannel(at < 0 ? data.subarray(-at) : data, c, Math.max(0, at));
    }
  }
  return out && { buffer: out, skew: from - base / rate };
}

/**
 * Mixes one stretch of the timeline. `stretched` caches clips whose speed was changed.
 * shortcut: a clip with changed speed is held in memory whole (~23 MB a minute), stretch in pieces for hour-long ones.
 */
export async function mix({ items, media, from, to, rate = 48000, channels = 2, only = () => true, stretched, signal }) {
  const ctx = new OfflineAudioContext(channels, Math.ceil((to - from) * rate), rate);
  for (const item of items) {
    const track = media.get(item.media)?.audio;
    const a = Math.max(from, item.start), b = Math.min(to, item.start + item.dur);
    if (!track || b - a < 0.002 || !item.volume || !only(item)) continue;

    let sound;
    if (item.speed === 1) {
      sound = await readAudio(track, sourceTime(item, a), sourceTime(item, b), signal);
    } else {
      if (!stretched.has(item.id)) stretched.set(item.id, await stretchItem(track, item, signal));
      const whole = stretched.get(item.id);
      sound = whole && { buffer: whole, skew: a - item.start };
    }
    if (!sound) continue;

    const curve = Float32Array.from({ length: Math.max(2, Math.ceil((b - a) * 50)) },
      (_, n, last = Math.max(1, Math.ceil((b - a) * 50) - 1)) => gainAt(items, media, item, a + (b - a) * n / last));
    const gain = new GainNode(ctx, { gain: curve[0] });
    gain.gain.setValueCurveAtTime(curve, a - from, b - a);
    const node = new AudioBufferSourceNode(ctx, { buffer: sound.buffer });
    node.connect(gain).connect(ctx.destination);
    node.start(a - from, sound.skew, b - a);
  }
  return ctx.startRendering();
}

async function stretchItem(track, item, signal) {
  const sound = await readAudio(track, item.offset, item.offset + item.dur * item.speed, signal);
  if (!sound) return null;
  const { buffer } = sound;
  const both = stretch(buffer.getChannelData(0), buffer.getChannelData(1), item.speed);
  const length = both.length / 2;
  const out = new AudioBuffer({ numberOfChannels: 2, length, sampleRate: buffer.sampleRate });
  out.copyToChannel(both.subarray(0, length), 0);
  out.copyToChannel(both.subarray(length), 1);
  return out;
}
