// Speech recognition off the main thread. The model is downloaded once; the audio stays here.
import { pipeline } from '@huggingface/transformers';

let recognize, loaded;

onmessage = async ({ data }) => {
  try {
    if (data.model !== loaded) {
      const sizes = new Map();
      await recognize?.dispose();
      recognize = await pipeline('automatic-speech-recognition', data.model, {
        device: 'wasm',
        dtype: 'q8',
        progress_callback: p => {
          if (p.status !== 'progress' || !p.total) return;
          sizes.set(p.file, [p.loaded, p.total]);
          const [got, all] = [...sizes.values()].reduce(([a, b], [x, y]) => [a + x, b + y], [0, 0]);
          postMessage({ download: got, size: all });
        },
      });
      loaded = data.model;
    }
    const { chunks } = await recognize(data.audio, { language: data.language, task: 'transcribe', return_timestamps: 'word' });
    postMessage({ words: chunks });
  } catch (e) {
    postMessage({ error: e.message });
  }
};
