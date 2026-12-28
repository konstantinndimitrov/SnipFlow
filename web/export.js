import {
  AudioBufferSink, AudioBufferSource, BufferTarget, CanvasSink, CanvasSource, Mp4OutputFormat, Output,
  QUALITY_HIGH, canEncodeAudio, getFirstEncodableVideoCodec,
} from 'mediabunny';
import { registerAacEncoder } from '@mediabunny/aac-encoder';
import { activeAt, drawPicture, drawText, isMain, isText } from './draw.js';

const FPS = 30;
const RATE = 48000;

/** Renders the timeline to an MP4. Resolves to { blob, codec }; rejects with AbortError when cancelled. */
export async function exportMp4({ items, media, duration, width, height, signal, onProgress }) {
  const codec = await getFirstEncodableVideoCodec(['avc', 'hevc', 'vp9', 'av1'], { width, height, quality: QUALITY_HIGH });
  if (!codec) throw new Error('This browser cannot encode video. Use a current version of Chrome, Edge or Safari.');

  const canvas = new OffscreenCanvas(width, height);
  const ctx = canvas.getContext('2d', { alpha: false });
  // shortcut: the MP4 is built in memory, switch to StreamTarget + showSaveFilePicker for exports near 2 GB.
  const output = new Output({ format: new Mp4OutputFormat({ fastStart: 'in-memory' }), target: new BufferTarget() });
  const video = new CanvasSource(canvas, { codec, quality: QUALITY_HIGH });
  output.addVideoTrack(video, { frameRate: FPS });

  try {
    const sound = await mixAudio(items, media, duration, signal);
    let audio;
    if (sound) {
      if (!await canEncodeAudio('aac')) registerAacEncoder();
      audio = new AudioBufferSource({ codec: 'aac', quality: QUALITY_HIGH });
      output.addAudioTrack(audio);
    }
    await output.start();
    await Promise.all([
      renderFrames({ items, media, duration, ctx, video, signal, onProgress }),
      audio?.add(sound).then(() => audio.close()),
    ]);
    signal.throwIfAborted();
    await output.finalize();
  } catch (e) {
    if (output.state !== 'finalized') await output.cancel();
    throw e;
  }
  return { blob: new Blob([output.target.buffer], { type: 'video/mp4' }), codec };
}

async function renderFrames({ items, media, duration, ctx, video, signal, onProgress }) {
  const total = Math.max(1, Math.round(duration * FPS));
  let clip, frames;
  try {
    for (let n = 0; n < total; n++) {
      signal.throwIfAborted();
      const t = n / FPS;
      const active = activeAt(items, t);
      const main = active.find(isMain);
      if (main !== clip) {
        await frames?.return();
        clip = main;
        frames = main?.kind === 'video' ? clipFrames(main, media.get(main.media), n, total) : null;
      }
      const m = main && media.get(main.media);
      if (frames) {
        const src = (await frames.next()).value?.canvas;
        drawPicture(ctx, src, src?.width, src?.height);
      } else {
        drawPicture(ctx, m?.bitmap, m?.width, m?.height);
      }
      active.filter(isText).forEach(i => drawText(ctx, i));
      await video.add(t, 1 / FPS);
      onProgress((n + 1) / total);
    }
  } finally {
    await frames?.return();
  }
  video.close();
}

/** One decoded picture for every output frame the clip covers. */
function clipFrames(item, m, first, total) {
  const times = [];
  for (let n = first; n < total && n / FPS < item.start + item.dur; n++) {
    times.push(Math.max(m.first, n / FPS - item.start + item.offset));
  }
  return new CanvasSink(m.video, { poolSize: 2 }).canvasesAtTimestamps(times);
}

// shortcut: mixes the whole soundtrack in memory (~23 MB a minute), render in chunks for hour-long projects.
async function mixAudio(items, media, duration, signal) {
  const audible = items.filter(i => media.get(i.media)?.audio && i.volume > 0 && i.start < duration);
  if (!audible.length) return null;
  const mix = new OfflineAudioContext(2, Math.ceil(duration * RATE), RATE);
  for (const item of audible) {
    const gain = new GainNode(mix, { gain: item.volume });
    gain.connect(mix.destination);
    const end = item.offset + Math.min(item.dur, duration - item.start);
    for await (const { buffer, timestamp } of new AudioBufferSink(media.get(item.media).audio).buffers(item.offset, end)) {
      signal.throwIfAborted();
      const skip = Math.max(0, item.offset - timestamp);
      const length = Math.min(buffer.duration, end - timestamp) - skip;
      if (length <= 0) continue;
      const node = new AudioBufferSourceNode(mix, { buffer });
      node.connect(gain);
      node.start(item.start + timestamp + skip - item.offset, skip, length);
    }
  }
  return mix.startRendering();
}
