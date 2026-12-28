import {
  AudioBufferSource, CanvasSink, CanvasSource, Mp4OutputFormat, Output, QUALITY_HIGH, StreamTarget,
  canEncodeAudio, getFirstEncodableVideoCodec,
} from 'mediabunny';
import { registerAacEncoder } from '@mediabunny/aac-encoder';
import { drawScene, isText, loadFonts, sourceTime } from './scene.js';
import { mix } from './sound.js';

const FPS = 30;
const AUDIO_CHUNK = 30; // seconds; a whole number keeps the pieces sample-aligned

export async function ensureAac() {
  if (!await canEncodeAudio('aac')) registerAacEncoder();
}

/** Renders the timeline into `file`, a FileSystemWritableFileStream. Resolves to the video codec used. */
export async function exportMp4({ items, media, duration, width, height, file, signal, onProgress }) {
  let done = false;
  // A cancelled or failed export must not replace the file the user picked.
  const guarded = new WritableStream({
    write: chunk => file.write(chunk),
    close: () => done ? file.close() : file.abort(),
    abort: () => file.abort(),
  });
  const output = new Output({ format: new Mp4OutputFormat({ fastStart: false }), target: new StreamTarget(guarded, { chunked: true }) });
  const players = new Map(); // item -> { frames, current }

  try {
    const codec = await getFirstEncodableVideoCodec(['avc', 'hevc', 'vp9', 'av1'], { width, height, quality: QUALITY_HIGH });
    if (!codec) throw new Error('This browser cannot encode video. Use a current version of Chrome, Edge or Safari.');
    await loadFonts(items);
    const canvas = new OffscreenCanvas(width, height);
    const ctx = canvas.getContext('2d', { alpha: false });
    const video = new CanvasSource(canvas, { codec, quality: QUALITY_HIGH });
    output.addVideoTrack(video, { frameRate: FPS });

    let audio;
    if (items.some(i => media.get(i.media)?.audio && i.volume)) {
      await ensureAac();
      audio = new AudioBufferSource({ codec: 'aac', quality: QUALITY_HIGH });
      output.addAudioTrack(audio);
    }
    await output.start();

    const total = Math.max(1, Math.round(duration * FPS));
    const stretched = new Map();
    const visual = items.filter(i => !isText(i) && media.get(i.media)?.video && i.kind !== 'audio');
    for (let n = 0; n < total; n++) {
      signal.throwIfAborted();
      const t = n / FPS;
      if (audio && n % (AUDIO_CHUNK * FPS) === 0) {
        const to = Math.min(t + AUDIO_CHUNK, total / FPS);
        await audio.add(await mix({ items, media, from: t, to, stretched, signal }));
      }
      await Promise.all(visual.map(async item => {
        const on = t >= item.start && t < item.start + item.dur;
        let player = players.get(item);
        if (on) {
          if (!player) players.set(item, player = { frames: clipFrames(item, media.get(item.media), n, total) });
          player.current = (await player.frames.next()).value?.canvas ?? player.current;
        } else if (player) {
          players.delete(item);
          await player.frames.return();
        }
      }));
      drawScene(ctx, items, t, item => {
        const m = media.get(item.media);
        if (m?.bitmap) return { src: m.bitmap, w: m.width, h: m.height };
        const src = players.get(item)?.current;
        return src && { src, w: src.width, h: src.height };
      });
      await video.add(t, 1 / FPS);
      onProgress((n + 1) / total);
    }
    video.close();
    audio?.close();
    signal.throwIfAborted();
    done = true;
    await output.finalize();
    return codec;
  } catch (e) {
    done = false;
    if (output.state === 'pending') await file.abort().catch(() => {});
    else if (output.state !== 'finalized') await output.cancel();
    throw e;
  } finally {
    await Promise.all([...players.values()].map(p => p.frames.return()));
  }
}

/** One decoded picture for every output frame the clip covers. */
function clipFrames(item, m, first, total) {
  const times = [];
  for (let n = first; n < total && n / FPS < item.start + item.dur; n++) {
    times.push(Math.max(m.first, sourceTime(item, n / FPS)));
  }
  return new CanvasSink(m.video, { poolSize: 2, alpha: item.kind === 'overlay' }).canvasesAtTimestamps(times);
}
