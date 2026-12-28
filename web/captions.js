import { isMusic, mix } from './sound.js';

const RATE = 16000; // what the model expects
const LONGEST = 28; // seconds; the model hears at most 30 at a time
let worker;

function ask(message, signal, onDownload) {
  worker ??= new Worker(new URL('./whisper.js', import.meta.url), { type: 'module' });
  return new Promise((resolve, reject) => {
    const drop = error => { worker?.terminate(); worker = null; reject(error); };
    signal.onabort = () => drop(signal.reason);
    worker.onerror = e => drop(new Error(e.message || 'the speech model could not start'));
    worker.onmessage = ({ data }) => {
      if (data.error) drop(new Error(data.error));
      else if (data.words) resolve(data.words);
      else onDownload(data);
    };
    worker.postMessage(message, [message.audio.buffer]);
  });
}

/** The quietest moment near the end of the window, so words are not cut in half. */
function quietCut(audio, from) {
  const end = from + LONGEST * RATE;
  if (end >= audio.length) return audio.length;
  const step = RATE / 5;
  let best = end, lowest = Infinity;
  for (let at = end - 8 * RATE; at + step <= end; at += step / 2) {
    let sum = 0;
    for (let i = at; i < at + step; i++) sum += Math.abs(audio[i]);
    if (sum < lowest) [lowest, best] = [sum, at + step / 2];
  }
  return best;
}

/** Listens to everything except music and resolves to [{ text, start, end }] in timeline seconds. */
export async function transcribe({ items, media, duration, model, language, signal, onStatus }) {
  onStatus('Preparing the sound', 0);
  const audio = new Float32Array(Math.ceil(duration * RATE));
  const stretched = new Map();
  for (let from = 0; from < duration; from += 60) {
    const part = await mix({
      items, media, from, to: Math.min(from + 60, duration), rate: RATE, channels: 1,
      only: i => !isMusic(i, media), stretched, signal,
    });
    audio.set(part.getChannelData(0).subarray(0, audio.length - from * RATE), from * RATE);
  }

  const words = [];
  for (let from = 0, to; from < audio.length; from = to) {
    signal.throwIfAborted();
    to = quietCut(audio, from);
    onStatus('Listening for words', from / audio.length);
    const piece = audio.slice(from, to);
    // The model invents words when it is given silence.
    if (!piece.some(v => Math.abs(v) > 0.02)) continue;
    const found = await ask({ audio: piece, model, language }, signal, ({ download, size }) =>
      onStatus(`Downloading the speech model, first time only (${Math.round(download / 1e6)} of ${Math.round(size / 1e6)} MB)`, download / size));
    for (const { text, timestamp: [a, b] } of found) {
      if (/^\s*[[(♪*]/.test(text)) continue; // sound notes such as [Music]
      words.push({ text, start: from / RATE + a, end: from / RATE + (b ?? a + 0.3) });
    }
  }
  return words;
}
