# SnipFlow
Capcut alternative written in Rust

Trim, split and reorder clips on a timeline, add text, captions (typed or from .srt/.vtt) and music, then export an MP4.
Everything runs in the browser; files are never uploaded.

- `src/lib.rs`: the timeline engine (trim, split, reorder, undo, caption files), compiled to WebAssembly
- `web/`: the interface, preview and MP4 export (WebCodecs through [mediabunny](https://mediabunny.dev))

## Run

Needs Node and Rust with the `wasm32-unknown-unknown` target.

```bash
npm install
npm run dev
```

`npm test` checks the engine and `npm run build` writes the static site to `dist/`.

## Deploy

`vercel.json` installs Rust and builds the site, so importing this repository in Vercel needs no settings.
