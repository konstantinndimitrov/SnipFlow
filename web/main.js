import '@fontsource/rubik/700.css';
import '@fontsource/oswald/700.css';
import '@fontsource/playfair-display/700.css';
import '@fontsource/pacifico/400.css';
import '@fontsource/caveat/700.css';
import { ALL_FORMATS, BlobSource, CanvasSink, Input } from 'mediabunny';
import init, { Timeline } from './pkg/snipflow.js';
import { transcribe } from './captions.js';
import { exportMp4 } from './export.js';
import { FONTS, activeAt, drawScene, isMain, isText, loadFonts, sourceTime } from './scene.js';
import { PEAKS_PER_SECOND, gainAt, readPeaks } from './sound.js';
import * as store from './store.js';
import { recordVoice } from './voice.js';

await init();
const $ = id => document.getElementById(id);
let core = new Timeline();
const media = new Map(); // id -> { name, url, duration, width, height, video, audio, bitmap, thumb, first, voice, peaks, peaksReady }
const players = new Map(); // item id -> <video> or <audio>
const canvas = $('preview');
const ctx = canvas.getContext('2d', { alpha: false });

let items = [];
let selected = null;
let now = 0;
let playing = false;
let dirty = true;
let boxes = [];
let zoom = 50; // pixels per second
let project = { name: 'Untitled project' };

const fmt = s => `${Math.floor(s / 60)}:${(Math.floor(s * 10 % 600) / 10).toFixed(1).padStart(4, '0')}`;
const find = id => items.find(i => i.id === id);

let messageTimer;
function say(text) {
  $('message').textContent = text;
  clearTimeout(messageTimer);
  messageTimer = setTimeout(() => $('message').textContent = '', 7000);
}

// ---------- edits ----------
function edit(fn, keepInspector) {
  core.checkpoint();
  const result = fn();
  refresh(keepInspector);
  return result;
}

function refresh(keepInspector) {
  items = JSON.parse(core.items());
  if (!find(selected)) selected = null;
  now = Math.min(now, core.duration());
  syncPlayers();
  renderTimeline();
  if (!keepInspector) renderInspector();
  loadFonts(items).then(() => dirty = true);
  dirty = true;
  if (saved !== core.items()) scheduleSave();
}

function select(id) {
  if (selected === id) return;
  selected = id;
  renderTimeline();
  renderInspector();
  dirty = true;
}

function split() {
  const hit = i => i && now > i.start && now < i.start + i.dur;
  const target = [find(selected), activeAt(items, now).find(isMain)].find(hit);
  if (!target) return say('Move the playhead over a clip to split it.');
  if (!edit(() => core.split(target.id, now))) say('Too close to the edge of the clip to split.');
}

const removeSelected = () => selected && edit(() => core.remove(selected));

function addText(kind, text, dur) {
  setPlaying(false);
  selected = edit(() => core.add(kind, 0, now, dur, 0, text));
  refresh();
  const box = $('inspector').querySelector('textarea');
  box.focus();
  box.select();
}

// ---------- import ----------
async function load({ file, voice }) {
  const m = { name: file.name, url: URL.createObjectURL(file), first: 0, voice };
  try {
    if (file.type.startsWith('image/')) {
      m.bitmap = await createImageBitmap(file);
      const shrink = 4096 / Math.max(m.bitmap.width, m.bitmap.height); // the largest size every GPU takes
      if (shrink < 1) m.bitmap = await createImageBitmap(m.bitmap, { resizeWidth: Math.round(m.bitmap.width * shrink), resizeQuality: 'high' });
      m.width = m.bitmap.width;
      m.height = m.bitmap.height;
      m.thumb = m.url;
      return { m, kind: 'image' };
    }
    const input = new Input({ source: new BlobSource(file), formats: ALL_FORMATS });
    m.duration = await input.computeDuration();
    const audio = await input.getPrimaryAudioTrack();
    if (audio && await audio.canDecode()) {
      m.audio = audio;
      m.peaksReady = readPeaks(audio, m.duration)
        .then(peaks => { m.peaks = peaks; renderTimeline(); }, e => console.warn('No waveform for', m.name, e));
    }
    // Cover art in a music file shows up as an image, not as a video type.
    const video = file.type.startsWith('audio/') ? null : await input.getPrimaryVideoTrack();
    if (video) {
      if (!await video.canDecode()) throw new Error('this browser cannot decode its video format');
      m.video = video;
      m.first = Math.max(0, await video.getFirstTimestamp());
      const thumb = await new CanvasSink(video, { height: 80 }).getCanvas(m.first);
      m.thumb = thumb?.canvas.toDataURL('image/jpeg', 0.6);
      return { m, kind: 'video' };
    }
    if (!m.audio) throw new Error('it has no sound or video this browser can decode');
    return { m, kind: 'audio' };
  } catch (e) {
    URL.revokeObjectURL(m.url);
    throw e;
  }
}

async function importFiles(files, { overlay, voice, at } = {}) {
  const failed = [];
  for (const file of files) {
    if (/\.(srt|vtt)$/i.test(file.name)) {
      const text = await file.text();
      if (!edit(() => core.import_captions(text))) failed.push(`${file.name}: no captions found in it`);
      continue;
    }
    try {
      const { m, kind } = await load({ file, voice });
      const id = await keepMedia(file, voice);
      media.set(id, m);
      const placed = overlay && kind !== 'audio' ? 'overlay' : kind;
      selected = edit(() => core.add(placed, id, at ?? now, m.duration ?? 4, m.duration ?? 0, ''));
      refresh();
    } catch (e) {
      failed.push(`${file.name}: ${e.message}`);
    }
  }
  if (failed.length) say(`Could not add ${failed.join('; ').replace(/\.$/, '')}.`);
}

// ---------- playback ----------
function syncPlayers() {
  for (const [id, el] of players) {
    if (find(id)) continue;
    el.pause();
    el.removeAttribute('src');
    el.load();
    players.delete(id);
  }
  for (const item of items) {
    const m = media.get(item.media);
    if (!m || (!m.video && !m.audio)) continue;
    let el = players.get(item.id);
    if (!el) {
      el = document.createElement(m.video ? 'video' : 'audio');
      el.preservesPitch = true;
      el.preload = 'auto';
      el.playsInline = true;
      el.src = m.url;
      el.onseeked = el.onloadeddata = () => dirty = true;
      players.set(item.id, el);
    }
    el.playbackRate = el.defaultPlaybackRate = item.speed;
  }
}

function setPlaying(on) {
  playing = on && core.duration() > 0;
  if (playing && now >= core.duration() - 0.05) now = 0;
  $('play').textContent = playing ? 'Pause' : 'Play';
  if (!playing) players.forEach(el => el.pause());
  dirty = true;
}

function seek(t) {
  now = Math.max(0, Math.min(t, core.duration()));
  dirty = true;
}

function syncMedia() {
  for (const [id, el] of players) {
    const item = find(id);
    const on = now >= item.start && now < item.start + item.dur;
    // Park the next clip on its first frame so the cut is seamless.
    const target = sourceTime(item, on ? now : item.start);
    const off = Math.abs(el.currentTime - target);
    if (on && playing) {
      el.volume = Math.min(1, Math.max(0, gainAt(items, media, item, now)));
      if (el.paused) el.play().catch(() => {});
      if (off > 0.25 && !el.seeking) el.currentTime = target;
    } else {
      if (!el.paused) el.pause();
      if (off > 0.01 && !el.seeking && el.readyState) el.currentTime = target;
    }
  }
}

function draw() {
  // On the very last instant nothing is active, so hold the last frame.
  const t = Math.max(0, Math.min(now, core.duration() - 0.001));
  const waiting = activeAt(items, t).some(i => media.get(i.media)?.video && players.get(i.id).readyState < 2);
  if (waiting) return; // keep the previous picture until these are decoded
  boxes = drawScene(ctx, items, t, item => {
    const m = media.get(item.media);
    if (m?.bitmap) return { src: m.bitmap, w: m.width, h: m.height };
    const el = players.get(item.id);
    return el && { src: el, w: el.videoWidth, h: el.videoHeight };
  }, playing ? null : selected);
  const box = !playing && boxes.find(b => b.id === selected);
  if (box) {
    ctx.strokeStyle = '#f2b134';
    ctx.lineWidth = 4;
    ctx.strokeRect(box.x, box.y, box.w, box.h);
  }
}

let last = 0;
function tick(time) {
  const dt = (time - last) / 1000;
  last = time;
  if (playing) {
    now += dt;
    if (now >= core.duration()) {
      now = core.duration();
      setPlaying(false);
    }
  }
  if (playing || dirty) {
    dirty = false;
    syncMedia();
    try {
      draw();
    } catch (e) {
      say(e.message);
    }
    $('clock').textContent = `${fmt(now)} / ${fmt(core.duration())}`;
    $('playhead').style.translate = `${now * zoom}px`;
    $('ruler').ariaValueNow = now.toFixed(1);
    $('ruler').ariaValueText = fmt(now);
    if (playing) follow();
  }
  requestAnimationFrame(tick);
}

function follow() {
  const s = $('scroll');
  const x = now * zoom;
  if (x < s.scrollLeft || x > s.scrollLeft + s.clientWidth - 40) s.scrollLeft = x - 40;
}

// ---------- timeline ----------
/** Stacks overlapping items of one kind into as many lanes as they need. */
function lanesOf(kind) {
  const lanes = [];
  for (const i of items.filter(i => i.kind === kind).sort((a, b) => a.start - b.start)) {
    const free = lanes.find(l => l.at(-1).start + l.at(-1).dur <= i.start + 1e-6);
    free ? free.push(i) : lanes.push([i]);
  }
  return lanes;
}

function renderTimeline() {
  const total = Math.max(core.duration(), ...items.map(i => i.start + i.dur));
  $('tracks').style.width = `${total * zoom + 200}px`;
  $('ruler').ariaValueMax = core.duration().toFixed(1);
  const step = [0.5, 1, 2, 5, 10, 30, 60, 120, 300].find(s => s * zoom >= 60) ?? 600;
  const marks = [];
  for (let s = 0; s <= total + step; s += step) {
    const mark = document.createElement('span');
    mark.style.left = `${s * zoom}px`;
    mark.textContent = step < 1 ? fmt(s) : fmt(s).slice(0, -2);
    marks.push(mark);
  }
  $('ruler').replaceChildren(...marks);

  const focused = document.activeElement?.dataset?.id;
  const main = items.filter(isMain);
  const rows = [...lanesOf('text'), ...lanesOf('caption'), ...lanesOf('overlay'), ...(main.length ? [main] : []), ...lanesOf('audio')];
  $('lanes').replaceChildren(...rows.map(row => {
    const lane = document.createElement('div');
    lane.className = row === main ? 'lane main' : 'lane';
    lane.append(...row.map(itemButton));
    return lane;
  }));
  if (focused) $('lanes').querySelector(`[data-id="${focused}"]`)?.focus({ preventScroll: true });
  $('empty').hidden = items.length > 0;
  $('export').disabled = !items.length;
  $('split').disabled = !items.length;
  $('delete').disabled = !selected;
}

function itemButton(item) {
  const el = document.createElement('button');
  const m = media.get(item.media);
  el.className = `item ${item.kind}`;
  el.dataset.id = item.id;
  el.ariaPressed = item.id === selected;
  el.style.left = `${item.start * zoom}px`;
  el.style.width = `${Math.max(4, item.dur * zoom - 1)}px`;
  if (m?.thumb) el.style.background = `url("${m.thumb}") left / auto 100% repeat-x`;
  const name = document.createElement('b');
  name.textContent = m?.name ?? (item.text || 'Empty text');
  const left = document.createElement('i'), right = document.createElement('i');
  left.dataset.edge = 'left';
  right.dataset.edge = 'right';
  el.append(left, name, right);
  if (m?.peaks) el.prepend(waveform(item, m.peaks));
  if (item.overlap) {
    const mark = document.createElement('u');
    mark.style.width = `${item.overlap * zoom}px`;
    el.prepend(mark);
  }
  return el;
}

function waveform(item, peaks) {
  const c = document.createElement('canvas');
  const w = c.width = Math.min(2000, Math.ceil(item.dur * zoom));
  const h = c.height = 40;
  const g = c.getContext('2d');
  g.fillStyle = '#fff';
  for (let x = 0; x < w; x += 2) {
    const bin = t => Math.floor((item.offset + t / w * item.dur * item.speed) * PEAKS_PER_SECOND);
    let top = 0;
    for (let b = bin(x); b <= bin(x + 2); b++) top = Math.max(top, peaks[b] ?? 0);
    const bar = top / 255 * h;
    g.fillRect(x, h - bar, 1, bar);
  }
  return c;
}

/** Moves whichever of `edges` is close to another edge or the playhead exactly onto it. */
function snap(edges, item) {
  const points = [0, now];
  for (const i of items) {
    // Later main clips move along with the edge being dragged.
    if (i.id === item.id || (isMain(item) && isMain(i) && i.start >= item.start)) continue;
    points.push(i.start, i.start + i.dur);
  }
  let shift = 0, best = 8 / zoom, at = null;
  for (const edge of edges) for (const p of points) {
    if (Math.abs(p - edge) < best) [best, shift, at] = [Math.abs(p - edge), p - edge, p];
  }
  $('snapline').hidden = at === null;
  $('snapline').style.left = `${at * zoom}px`;
  return shift;
}

/** Follows the pointer until release; one undo step per gesture. */
function drag(e, move) {
  let moved = false;
  const { clientX, clientY } = e;
  const stop = new AbortController();
  addEventListener('pointermove', ev => {
    const dx = ev.clientX - clientX, dy = ev.clientY - clientY;
    if (!moved && Math.hypot(dx, dy) < 3) return;
    if (!moved) core.checkpoint();
    moved = true;
    move(dx, dy, ev);
    refresh();
  }, { signal: stop.signal });
  const end = () => { stop.abort(); $('snapline').hidden = true; };
  addEventListener('pointerup', end, { signal: stop.signal });
  addEventListener('pointercancel', end, { signal: stop.signal });
}

$('lanes').onpointerdown = e => {
  const el = e.target.closest('.item');
  if (!el) return select(null);
  if (e.button) return;
  const item = find(+el.dataset.id);
  const { edge } = e.target.dataset;
  select(item.id);
  drag(e, (dx, _, ev) => {
    const d = dx / zoom;
    const near = (...edges) => ev.altKey ? 0 : snap(edges, item);
    const end = item.start + item.dur + d;
    if (edge === 'left') core.trim_left(item.id, item.dur - d - (isMain(item) ? 0 : near(item.start + d)));
    else if (edge === 'right') core.trim_right(item.id, item.dur + d + near(end));
    else core.move_to(item.id, item.start + d + (isMain(item) ? 0 : near(item.start + d, end)));
  });
};
// Enter or Space on a focused clip; pointer clicks were already handled above.
$('lanes').onclick = e => {
  const el = e.target.closest('.item');
  if (el) select(+el.dataset.id);
};

$('ruler').onpointerdown = e => {
  $('ruler').setPointerCapture(e.pointerId);
  setPlaying(false);
  const go = ev => seek((ev.clientX - $('tracks').getBoundingClientRect().left) / zoom);
  go(e);
  $('ruler').onpointermove = go;
  $('ruler').onlostpointercapture = () => $('ruler').onpointermove = null;
};

// ---------- inspector ----------
const LOOKS = { // brightness, contrast, saturation, warmth
  Natural: [1, 1, 1, 0], Vivid: [1.02, 1.12, 1.4, 0.1], Warm: [1.03, 1, 1.1, 0.7],
  Cool: [1, 1.05, 0.95, -0.7], Faded: [1.12, 0.78, 0.75, 0.15], Mono: [1, 1.15, 0, 0],
};
const openSections = new Set(['Text', 'Picture', 'Sound', 'Timing']);

function control(label, input, attrs, value, onInput) {
  const wrap = document.createElement('label');
  Object.assign(input, attrs);
  const check = attrs.type === 'checkbox';
  const typed = attrs.type === 'number';
  if (check) input.checked = value;
  else input.value = value;
  let started = false;
  input[typed ? 'onchange' : 'oninput'] = () => {
    if (typed && input.value === '') return;
    if (!started) core.checkpoint(); // one undo step per visit to the control
    started = true;
    onInput(check ? input.checked : input.value);
    refresh(true);
    if (typed || input.tagName === 'SELECT') renderInspector();
  };
  input.onblur = () => started = false;
  if (check) wrap.className = 'check';
  wrap.append(...(check ? [input, label] : [label, input]));
  return wrap;
}

const make = tag => document.createElement(tag);
const slider = (label, min, max, value, set, step = 0.01) => control(label, make('input'), { type: 'range', min, max, step }, value, v => set(+v));
const number = (label, min, value, set) => control(label, make('input'), { type: 'number', min, step: 0.1 }, +value.toFixed(2), v => set(+v));
const check = (label, value, set) => control(label, make('input'), { type: 'checkbox' }, value, set);
function choice(label, options, value, set) {
  const select = make('select');
  select.append(...Object.entries(options).map(([v, name]) => new Option(name, v)));
  return control(label, select, {}, value, set);
}
function action(label, run) {
  const button = make('button');
  button.textContent = label;
  button.onclick = () => edit(run);
  return button;
}
function section(title, ...children) {
  const box = make('details'), head = make('summary');
  head.textContent = title;
  box.open = openSections.has(title);
  box.ontoggle = () => openSections[box.open ? 'add' : 'delete'](title);
  box.append(head, ...children);
  return box;
}

function renderInspector() {
  const item = find(selected);
  const title = make('h2');
  if (!item) {
    title.textContent = 'Nothing selected';
    const hint = make('p');
    hint.textContent = 'Click something on the timeline to change it. Drag its edges to trim, or its middle to move it. Hold Alt to drag without snapping.';
    return $('inspector').replaceChildren(title, hint);
  }
  const { id } = item;
  const m = media.get(item.media);
  const set = key => value => core.update(id, JSON.stringify({ [key]: value }));
  title.textContent = m?.voice ? 'Voiceover'
    : { video: 'Video', image: 'Image', overlay: 'Overlay', text: 'Text', caption: 'Caption', audio: 'Music' }[item.kind];
  const out = [title];

  if (isText(item)) {
    out.push(section('Text',
      control('Words', make('textarea'), {}, item.text, set('text')),
      choice('Font', Object.fromEntries(Object.keys(FONTS).map(f => [f, f])), item.font, set('font')),
      slider('Size', 0.02, 0.4, item.size, set('size'), 0.005),
      control('Color', make('input'), { type: 'color' }, item.color, set('color')),
      choice('Entrance', { none: 'None', fade: 'Fade in', pop: 'Pop', rise: 'Rise', typewriter: 'Typewriter' }, item.animation, set('animation')),
      check('Highlight each word as it is spoken', item.highlight, set('highlight')),
      ...(item.kind === 'caption' ? [action('Use this style for all captions', () => core.restyle_captions(id))] : []),
    ), section('Position', slider('Across', 0, 1, item.x, set('x')), slider('Down', 0, 1, item.y, set('y'))));
  } else if (item.kind !== 'audio') {
    const look = Object.keys(LOOKS).find(k =>
      LOOKS[k].join() === [item.brightness, item.contrast, item.saturation, item.warmth].join());
    out.push(section('Picture',
      ...(isMain(item) ? [choice('Fit', { false: 'Show everything', true: 'Fill the frame' }, item.fill, v => set('fill')(v === 'true'))] : []),
      slider('Zoom', 0.1, 5, item.scale, set('scale')),
      slider('Across', 0, 1, item.x, set('x')),
      slider('Down', 0, 1, item.y, set('y')),
      slider('Crop sides', 0, 0.45, item.crop_x, set('crop_x')),
      slider('Crop top and bottom', 0, 0.45, item.crop_y, set('crop_y')),
    ), section('Color',
      choice('Look', Object.fromEntries([...Object.keys(LOOKS), ...(look ? [] : ['Custom'])].map(k => [k, k])), look ?? 'Custom', v => {
        const [brightness, contrast, saturation, warmth] = LOOKS[v];
        core.update(id, JSON.stringify({ brightness, contrast, saturation, warmth }));
      }),
      slider('Brightness', 0, 2, item.brightness, set('brightness')),
      slider('Contrast', 0, 2, item.contrast, set('contrast')),
      slider('Saturation', 0, 2, item.saturation, set('saturation')),
      slider('Warmth', -1, 1, item.warmth, set('warmth')),
    ));
  }
  if (isMain(item) && item.start > 0) {
    out.push(section('Transition',
      choice('From the previous clip', { none: 'Cut', crossfade: 'Crossfade', slide: 'Slide', black: 'Fade through black' }, item.transition, set('transition')),
      ...(item.transition === 'none' ? [] : [number('Transition length (seconds)', 0.1, item.transition_dur, set('transition_dur'))]),
    ));
  }
  if (m?.audio) {
    out.push(section('Sound',
      slider('Volume', 0, 1, item.volume, set('volume')),
      number('Fade in (seconds)', 0, item.fade_in, set('fade_in')),
      number('Fade out (seconds)', 0, item.fade_out, set('fade_out')),
      ...(item.kind === 'audio' && !m.voice ? [check('Quieter while clips have sound', item.duck, set('duck'))] : []),
    ));
  }
  out.push(section('Timing',
    ...(item.limit ? [slider('Speed', 0.25, 4, item.speed, v => core.set_speed(id, v), 0.05)] : []),
    ...(isMain(item) ? [] : [number('Starts at (seconds)', 0, item.start, v => core.move_to(id, v))]),
    ...(item.limit ? [number('Trim from start (seconds)', 0, item.offset, v => {
      const i = find(id);
      core.trim_left(id, i.dur + (i.offset - v) / i.speed);
    })] : []),
    number('Length (seconds)', 0.1, item.dur, v => core.trim_right(id, v)),
  ));
  $('inspector').replaceChildren(...out);
}

// ---------- dragging on the preview ----------
canvas.onpointerdown = e => {
  const r = canvas.getBoundingClientRect();
  const x = (e.clientX - r.left) / r.width * canvas.width;
  const y = (e.clientY - r.top) / r.height * canvas.height;
  const hit = boxes.findLast(b => x >= b.x && x <= b.x + b.w && y >= b.y && y <= b.y + b.h);
  if (!hit) return;
  setPlaying(false);
  const wasSelected = selected === hit.id;
  select(hit.id);
  // A first click on a main clip only selects it, so its framing is not nudged by accident.
  if (isMain(find(hit.id)) && !wasSelected) return;
  const item = find(hit.id);
  drag(e, (dx, dy) => core.update(item.id, JSON.stringify({ x: item.x + dx / r.width, y: item.y + dy / r.height })));
};

// ---------- captions from speech ----------
const LANGUAGES = {
  en: 'english', bg: 'bulgarian', de: 'german', fr: 'french', es: 'spanish', it: 'italian', pt: 'portuguese', nl: 'dutch',
  pl: 'polish', ro: 'romanian', el: 'greek', tr: 'turkish', ru: 'russian', uk: 'ukrainian', sr: 'serbian', ar: 'arabic', hi: 'hindi',
};
$('language').append(...Object.entries(LANGUAGES).map(([code, name]) => new Option(name[0].toUpperCase() + name.slice(1), code)));
$('language').value = Object.keys(LANGUAGES).find(c => navigator.language.startsWith(c)) ?? 'en';

$('auto-captions').onclick = () => {
  setPlaying(false);
  if (!items.some(i => media.get(i.media)?.audio)) return say('Add a video with speech, or record your voice, first.');
  $('listening').showModal();
};
let listening;
const stopListening = () => listening ? listening.abort() : $('listening').close();
$('listen-cancel').onclick = stopListening;
$('listening').oncancel = e => { e.preventDefault(); stopListening(); };
$('listen-form').onsubmit = async e => {
  e.preventDefault();
  listening = new AbortController();
  const { signal } = listening;
  $('listen-form').hidden = true;
  $('listen-progress').hidden = false;
  try {
    const words = await transcribe({
      items, media, duration: core.duration(), model: $('model').value, language: LANGUAGES[$('language').value], signal,
      onStatus: (text, part) => { $('listen-status').textContent = text; $('listen-bar').value = part; },
    });
    if (!words.length) say('No speech found in your clips or voiceovers.');
    else say(`Added ${edit(() => core.caption_words(JSON.stringify(words)))} captions. Check them: speech models mishear words.`);
  } catch (err) {
    if (!signal.aborted) console.error(err);
    say(signal.aborted ? 'Captions cancelled.' : `Could not make captions: ${err.message}`);
  } finally {
    listening = null;
    $('listen-form').hidden = false;
    $('listen-progress').hidden = true;
    $('listening').close();
  }
};

// ---------- voiceover ----------
let stopVoice, voiceStart, voiceBusy;
$('record').onclick = async () => {
  if (voiceBusy) return;
  voiceBusy = true;
  try {
    if (!stopVoice) {
      stopVoice = await recordVoice();
      voiceStart = now;
      setPlaying(true);
      say('Recording. Wear headphones so the microphone does not pick up the video.');
    } else {
      const stop = stopVoice;
      stopVoice = null;
      setPlaying(false);
      await importFiles([await stop()], { voice: true, at: voiceStart });
    }
  } catch (e) {
    say(e.name === 'NotAllowedError' ? 'Allow the microphone in your browser to record your voice.' : `Could not record: ${e.message}`);
  } finally {
    voiceBusy = false;
    $('record').textContent = stopVoice ? 'Stop recording' : 'Record voice';
    $('record').classList.toggle('on', !!stopVoice);
  }
};

// ---------- projects ----------
let saved = '[]', saveTimer, unsaved = false, unlock;

function scheduleSave() {
  unsaved = true;
  clearTimeout(saveTimer);
  saveTimer = setTimeout(save, 400);
}

async function save() {
  clearTimeout(saveTimer);
  if (!unsaved || !project.id) return;
  const now = core.items();
  unsaved = false;
  try {
    await store.saveProject({ ...project, items: now, updated: Date.now() });
    saved = now;
  } catch (e) {
    unsaved = true;
    say(`Your project could not be saved: ${e.message}`);
  }
}

let spareId = 1e9; // for media that could not be stored
async function keepMedia(file, voice) {
  try {
    if (!project.id) throw new Error('this browser window has no storage');
    return await store.saveMedia({ project: project.id, file, voice });
  } catch (e) {
    say(`${file.name} works now but will be gone when you close this tab: ${e.message}`);
    return ++spareId;
  }
}

/** Only one tab may edit a project, or they would overwrite each other. */
const lock = id => new Promise(resolve => {
  if (!navigator.locks) return resolve(() => {});
  navigator.locks.request(`snipflow-${id}`, { ifAvailable: true }, held => {
    if (!held) return resolve(null);
    return new Promise(release => resolve(release));
  });
});

async function openProject(next) {
  const release = await lock(next.id);
  if (!release) return false;
  document.body.inert = true;
  try {
    setPlaying(false);
    await save();
    const opened = Timeline.load(next.items);
    unlock?.();
    unlock = release;
    media.forEach(m => URL.revokeObjectURL(m.url));
    media.clear();
    const used = new Set(JSON.parse(next.items).map(i => i.media));
    await Promise.all((await store.projectMedia(next.id)).map(async record => {
      if (!used.has(record.id)) return store.deleteMedia(record.id);
      try {
        media.set(record.id, (await load(record)).m);
      } catch (e) {
        say(`${record.file.name} could not be opened: ${e.message}`);
      }
    }));
    core.free();
    core = opened;
    project = { id: next.id, name: next.name, shape: next.shape };
    saved = next.items;
    now = 0;
    selected = null;
    $('name').value = project.name;
    setShape(project.shape);
    refresh();
  } finally {
    document.body.inert = false;
  }
  return true;
}

async function newProject() {
  const fresh = { name: 'Untitled project', shape: '1920x1080', items: '[]', updated: Date.now() };
  return openProject({ ...fresh, id: await store.saveProject(fresh) });
}

function setShape(shape) {
  $('shape').value = shape;
  [canvas.width, canvas.height] = shape.split('x').map(Number);
  dirty = true;
}

async function showProjects() {
  await save();
  const rows = (await store.listProjects()).map(p => {
    const row = make('li'), open = make('button'), remove = make('button'), when = make('small');
    open.textContent = p.name;
    when.textContent = p.id === project.id ? 'Open now' : new Date(p.updated).toLocaleString();
    open.append(when);
    open.onclick = async () => {
      $('project-list').close();
      if (p.id !== project.id && !await openProject(p)) say('That project is open in another tab.');
    };
    remove.textContent = 'Delete';
    remove.ariaLabel = `Delete ${p.name}`;
    remove.disabled = p.id === project.id;
    remove.onclick = async () => {
      const release = await lock(p.id);
      if (!release) return say('That project is open in another tab.');
      if (confirm(`Delete "${p.name}" and its media from this browser? This cannot be undone.`)) {
        await store.deleteProject(p.id);
        row.remove();
      }
      release();
    };
    row.append(open, remove);
    return row;
  });
  $('project-list').querySelector('ul').replaceChildren(...rows);
  if (!$('project-list').open) $('project-list').showModal();
}

const guard = run => () => run().catch(e => say(`Projects are not available: ${e.message}`));
$('projects').onclick = guard(showProjects);
$('close-projects').onclick = () => $('project-list').close();
$('new-project').onclick = guard(async () => { $('project-list').close(); await newProject(); });
$('name').oninput = e => { project.name = e.target.value.trim() || 'Untitled project'; scheduleSave(); };

// ---------- export ----------
/** Where the MP4 goes: a file the user picks, or private browser storage that is then downloaded. */
async function destination(name) {
  if (window.showSaveFilePicker) {
    const handle = await showSaveFilePicker({ suggestedName: name, types: [{ accept: { 'video/mp4': ['.mp4'] } }] });
    return { file: await handle.createWritable(), finish: () => {} };
  }
  const download = blob => {
    const url = URL.createObjectURL(blob);
    Object.assign(make('a'), { href: url, download: name }).click();
    setTimeout(() => URL.revokeObjectURL(url), 600000);
  };
  try {
    const dir = await (await navigator.storage.getDirectory()).getDirectoryHandle('exports', { create: true });
    for await (const old of dir.keys()) await dir.removeEntry(old).catch(() => {}); // fails while another tab writes it
    const handle = await dir.getFileHandle(`${crypto.randomUUID()}.mp4`, { create: true });
    return { file: await handle.createWritable(), finish: async () => download(await handle.getFile()) };
  } catch {
    // Older Safari and private windows: build it in memory.
    const parts = [];
    return {
      file: { write: async p => { parts.push({ position: p.position, data: p.data.slice() }); }, close: async () => {}, abort: async () => {} },
      finish: () => {
        const all = new Uint8Array(Math.max(...parts.map(p => p.position + p.data.length)));
        parts.forEach(p => all.set(p.data, p.position));
        download(new Blob([all], { type: 'video/mp4' }));
      },
    };
  }
}

async function runExport() {
  setPlaying(false);
  const abort = new AbortController();
  $('cancel').onclick = () => abort.abort();
  $('exporting').oncancel = e => { e.preventDefault(); abort.abort(); };
  $('progress').value = 0;
  try {
    const name = `${project.name.replace(/[\\/:*?"<>|]/g, ' ').trim() || 'snipflow'}.mp4`;
    const { file, finish } = await destination(name);
    $('exporting').showModal();
    await Promise.all([...media.values()].map(m => m.peaksReady)); // ducking needs them
    const codec = await exportMp4({
      items, media, duration: core.duration(), width: canvas.width, height: canvas.height, file,
      signal: abort.signal, onProgress: p => $('progress').value = p,
    });
    await finish();
    say(codec === 'avc' ? `Exported ${name}.`
      : `Exported ${name} with ${codec.toUpperCase()} video, because this browser has no H.264 encoder. Some players may not open it.`);
  } catch (e) {
    if (e.name === 'AbortError') return say('Export cancelled.');
    console.error(e);
    say(`Export failed: ${e.message}`);
  } finally {
    $('exporting').close();
  }
}

// ---------- wiring ----------
const pick = (button, input, options) => {
  $(button).onclick = () => $(input).click();
  $(input).onchange = async e => {
    const files = [...e.target.files];
    e.target.value = '';
    await importFiles(files, options);
  };
};
pick('add-clip', 'clip-file');
pick('add-overlay', 'overlay-file', { overlay: true });
pick('add-music', 'music-file');
pick('add-srt', 'srt-file');
$('add-text').onclick = () => addText('text', 'Your text', 3);
$('add-caption').onclick = () => addText('caption', 'New caption', 2);
$('undo').onclick = () => { core.undo(); refresh(); };
$('redo').onclick = () => { core.redo(); refresh(); };
$('play').onclick = () => setPlaying(!playing);
$('split').onclick = split;
$('delete').onclick = removeSelected;
$('export').onclick = runExport;
$('zoom').oninput = e => { zoom = +e.target.value; renderTimeline(); dirty = true; };
$('shape').onchange = e => { project.shape = e.target.value; setShape(project.shape); scheduleSave(); };

addEventListener('keydown', e => {
  if (e.target.matches('input, textarea, select') || document.querySelector('dialog[open]')) return;
  const mod = e.ctrlKey || e.metaKey;
  const key = e.key.toLowerCase();
  if (mod && key === 'z') e.shiftKey ? $('redo').click() : $('undo').click();
  else if (mod) return;
  else if (key === ' ' && !e.target.matches('button:not(.item)')) setPlaying(!playing);
  else if (key === 's') split();
  else if (key === 'delete' || key === 'backspace') removeSelected();
  else if (key === 'arrowleft') seek(now - (e.shiftKey ? 1 : 1 / 30));
  else if (key === 'arrowright') seek(now + (e.shiftKey ? 1 : 1 / 30));
  else return;
  e.preventDefault();
});
addEventListener('dragover', e => e.preventDefault());
addEventListener('drop', e => { e.preventDefault(); importFiles([...e.dataTransfer.files]); });
addEventListener('visibilitychange', () => document.hidden && save());
addEventListener('beforeunload', e => { if ((unsaved && items.length) || stopVoice) { save(); e.preventDefault(); } });

try {
  navigator.storage?.persist?.(); // asks the browser not to clear projects when space runs low
  let opened = false;
  for (const p of await store.listProjects()) if (opened = await openProject(p)) break;
  if (!opened) await newProject();
} catch (e) {
  say(`Projects cannot be saved in this window: ${e.message}`);
  $('name').value = project.name;
  refresh();
}
document.body.inert = false; // clicks before this point would have been lost
requestAnimationFrame(t => { last = t; tick(t); });
