# SnipFlow
Capcut alternative written in Rust

Trim, split, reorder and speed up clips on a timeline, then export an MP4. Also: overlays, transitions, color looks, crop and zoom,
animated text, captions (typed, from .srt/.vtt, or from speech), music with fades and ducking, and voiceover.

Everything runs in the browser and files are never uploaded. Projects are saved in the browser's IndexedDB.
Captions from speech download a Whisper model from Hugging Face on first use.

- `src/lib.rs`: the timeline engine (edits, undo, transitions, caption files, time stretching), compiled to WebAssembly
- `web/main.js`: the interface and playback; `scene.js` draws a frame and `sound.js` mixes audio for both preview and export
- `web/export.js`: MP4 export (WebCodecs through [mediabunny](https://mediabunny.dev)); `captions.js` and `whisper.js`: speech recognition

## Run

Needs Node and Rust with the `wasm32-unknown-unknown` target.

```bash
npm install
npm run dev
```

`npm test` checks the engine and `npm run build` writes the static site to `dist/`.

## Deploy

`vercel.json` installs Rust and builds the site, so importing this repository in Vercel needs no settings.
