import { ALL_FORMATS, BlobSource, CanvasSink, Input } from 'mediabunny';
import init, { Timeline } from './pkg/snipflow.js';
import { activeAt, drawPicture, drawText, isMain, isText } from './draw.js';
import { exportMp4 } from './export.js';

await init();
const $ = id => document.getElementById(id);
const core = new Timeline();
const media = new Map(); // id -> { name, url, duration, width, height, video, audio, bitmap, thumb, first }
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
  dirty = true;
}

function select(id) {
  if (selected === id) return;
  selected = id;
  renderTimeline();
  renderInspector();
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
async function load(file) {
  const m = { name: file.name, url: URL.createObjectURL(file), first: 0 };
  try {
    if (file.type.startsWith('image/')) {
      m.bitmap = await createImageBitmap(file);
      m.width = m.bitmap.width;
      m.height = m.bitmap.height;
      m.thumb = m.url;
      return { m, kind: 'image' };
    }
    const input = new Input({ source: new BlobSource(file), formats: ALL_FORMATS });
    m.duration = await input.computeDuration();
    const audio = await input.getPrimaryAudioTrack();
    if (audio && await audio.canDecode()) m.audio = audio;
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

async function importFiles(files) {
  const failed = [];
  for (const file of files) {
    if (/\.(srt|vtt)$/i.test(file.name)) {
      const text = await file.text();
      if (!edit(() => core.import_captions(text))) failed.push(`${file.name}: no captions found in it`);
      continue;
    }
    try {
      const { m, kind } = await load(file);
      const id = media.size + 1;
      media.set(id, m);
      selected = edit(() => core.add(kind, id, now, m.duration ?? 4, m.duration ?? 0, ''));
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
    if (item.kind !== 'video' && item.kind !== 'audio') continue;
    let el = players.get(item.id);
    if (!el) {
      el = document.createElement(item.kind);
      el.preload = 'auto';
      el.playsInline = true;
      el.src = media.get(item.media).url;
      el.onseeked = el.onloadeddata = () => dirty = true;
      players.set(item.id, el);
    }
    el.volume = item.volume;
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
    const target = item.offset + (on ? now - item.start : 0);
    const off = Math.abs(el.currentTime - target);
    if (on && playing) {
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
  const active = activeAt(items, Math.min(now, core.duration() - 0.001));
  const main = active.find(isMain);
  const m = main && media.get(main.media);
  const el = main && players.get(main.id);
  if (el) {
    if (el.readyState < 2) return; // keep the previous picture until this one is decoded
    drawPicture(ctx, el, el.videoWidth, el.videoHeight);
  } else {
    drawPicture(ctx, m?.bitmap, m?.width, m?.height);
  }
  boxes = active.filter(isText).map(i => drawText(ctx, i));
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
    draw();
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
  const rows = [...lanesOf('text'), ...lanesOf('caption'), ...(main.length ? [main] : []), ...lanesOf('audio')];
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
  return el;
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
    move(dx, dy);
    refresh();
  }, { signal: stop.signal });
  const end = () => stop.abort();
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
  drag(e, dx => {
    const d = dx / zoom;
    if (edge === 'left') core.trim_left(item.id, item.dur - d);
    else if (edge === 'right') core.trim_right(item.id, item.dur + d);
    else core.move_to(item.id, item.start + d);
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
function field(label, attrs, onInput) {
  const wrap = document.createElement('label');
  const input = document.createElement(attrs.type ? 'input' : 'textarea');
  Object.assign(input, attrs);
  let started = false;
  const event = attrs.type === 'number' ? 'onchange' : 'oninput';
  input[event] = () => {
    if (attrs.type && input.value === '') return;
    if (!started) core.checkpoint(); // one undo step per visit to the field
    started = true;
    onInput(input.value);
    refresh(true);
    if (attrs.type === 'number') renderInspector();
  };
  input.onblur = () => started = false;
  wrap.append(label, input);
  return wrap;
}

function renderInspector() {
  const item = find(selected);
  const title = document.createElement('h2');
  if (!item) {
    title.textContent = 'Nothing selected';
    const hint = document.createElement('p');
    hint.textContent = 'Click something on the timeline to change it. Drag its edges to trim, or its middle to move it.';
    return $('inspector').replaceChildren(title, hint);
  }
  const { id } = item;
  const patch = (key, value) => core.update(id, JSON.stringify({ [key]: value }));
  title.textContent = { video: 'Video', image: 'Image', text: 'Text', caption: 'Caption', audio: 'Music' }[item.kind];
  const out = [title];
  if (isText(item)) {
    out.push(
      field('Words', { value: item.text }, v => patch('text', v)),
      field('Size', { type: 'range', min: 0.02, max: 0.4, step: 0.005, value: item.size }, v => patch('size', +v)),
      field('Color', { type: 'color', value: item.color }, v => patch('color', v)),
      field('Across', { type: 'range', min: 0, max: 1, step: 0.01, value: item.x }, v => patch('x', +v)),
      field('Down', { type: 'range', min: 0, max: 1, step: 0.01, value: item.y }, v => patch('y', +v)),
    );
  }
  if (media.get(item.media)?.audio) {
    out.push(field('Volume', { type: 'range', min: 0, max: 1, step: 0.01, value: item.volume }, v => patch('volume', +v)));
  }
  if (!isMain(item)) {
    out.push(field('Starts at (seconds)', { type: 'number', min: 0, step: 0.1, value: +item.start.toFixed(2) }, v => core.move_to(id, +v)));
  }
  if (item.limit) {
    out.push(field('Trim from start (seconds)', { type: 'number', min: 0, step: 0.1, value: +item.offset.toFixed(2) },
      v => core.trim_left(id, find(id).offset + find(id).dur - v)));
  }
  out.push(field('Length (seconds)', { type: 'number', min: 0.1, step: 0.1, value: +item.dur.toFixed(2) }, v => core.trim_right(id, +v)));
  $('inspector').replaceChildren(...out);
}

// ---------- text dragging on the preview ----------
canvas.onpointerdown = e => {
  const r = canvas.getBoundingClientRect();
  const x = (e.clientX - r.left) / r.width * canvas.width;
  const y = (e.clientY - r.top) / r.height * canvas.height;
  const hit = boxes.findLast(b => x >= b.x && x <= b.x + b.w && y >= b.y && y <= b.y + b.h);
  if (!hit) return;
  setPlaying(false);
  select(hit.id);
  dirty = true;
  const item = find(hit.id);
  drag(e, (dx, dy) => core.update(item.id, JSON.stringify({ x: item.x + dx / r.width, y: item.y + dy / r.height })));
};

// ---------- export ----------
async function runExport() {
  setPlaying(false);
  const abort = new AbortController();
  $('cancel').onclick = () => abort.abort();
  $('exporting').oncancel = e => { e.preventDefault(); abort.abort(); };
  $('progress').value = 0;
  $('exporting').showModal();
  try {
    const { blob, codec } = await exportMp4({
      items, media, duration: core.duration(), width: canvas.width, height: canvas.height,
      signal: abort.signal, onProgress: p => $('progress').value = p,
    });
    const url = URL.createObjectURL(blob);
    Object.assign(document.createElement('a'), { href: url, download: 'snipflow.mp4' }).click();
    setTimeout(() => URL.revokeObjectURL(url), 60000);
    say(codec === 'avc' ? 'Exported snipflow.mp4.'
      : `Exported snipflow.mp4 with ${codec.toUpperCase()} video, because this browser has no H.264 encoder. Some players may not open it.`);
  } catch (e) {
    if (!abort.signal.aborted) console.error(e);
    say(abort.signal.aborted ? 'Export cancelled.' : `Export failed: ${e.message}`);
  } finally {
    $('exporting').close();
  }
}

// ---------- wiring ----------
const pick = (button, input) => {
  $(button).onclick = () => $(input).click();
  $(input).onchange = async e => {
    const files = [...e.target.files];
    e.target.value = '';
    await importFiles(files);
  };
};
pick('add-clip', 'clip-file');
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
$('shape').onchange = e => { [canvas.width, canvas.height] = e.target.value.split('x').map(Number); dirty = true; };

addEventListener('keydown', e => {
  if (e.target.matches('input, textarea, select') || $('exporting').open) return;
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
// Projects live only in this tab, so warn before losing one.
addEventListener('beforeunload', e => { if (items.length) e.preventDefault(); });

refresh();
document.body.inert = false; // clicks before this point would have been lost
requestAnimationFrame(t => { last = t; tick(t); });
