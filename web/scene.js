// Shared by the preview and the export, so what you see is what you get.
import { grade } from './grade.js';

export const FONTS = { Rubik: 700, Oswald: 700, 'Playfair Display': 700, Pacifico: 400, Caveat: 700 };
export const isMain = i => i.kind === 'video' || i.kind === 'image';
export const isText = i => i.kind === 'text' || i.kind === 'caption';
export const activeAt = (items, t) => items.filter(i => t >= i.start && t < i.start + i.dur);
export const sourceTime = (i, t) => i.offset + (t - i.start) * i.speed;
export const clamp01 = v => Math.min(1, Math.max(0, v));

const fontOf = (item, px) => `${FONTS[item.font] ?? 700} ${px}px "${item.font}", system-ui, sans-serif`;
/** Canvas text does not load web fonts by itself. */
export const loadFonts = items =>
  Promise.all(items.filter(isText).map(i => document.fonts.load(fontOf(i, 40), i.text).catch(() => {})));

let layer;

/**
 * Draws one moment and returns the boxes of the movable items, bottom first.
 * `frameOf(item)` gives { src, w, h } or nothing; `settled` is the id of an item to draw without its entrance.
 */
export function drawScene(ctx, items, t, frameOf, settled) {
  const { width: W, height: H } = ctx.canvas;
  const active = activeAt(items, t);
  const main = active.filter(isMain).slice(-2);
  const boxes = [];
  const picture = (c, item) => boxes.push({ id: item.id, ...drawPicture(c, item, frameOf(item)) });
  const black = (c, alpha = 1) => {
    c.fillStyle = `rgb(0 0 0 / ${alpha})`;
    c.fillRect(0, 0, W, H);
  };

  black(ctx);
  if (main.length < 2) {
    if (main[0]) picture(ctx, main[0]);
  } else {
    const [out, into] = main;
    const p = clamp01((t - into.start) / into.overlap);
    if (into.transition === 'black') {
      picture(ctx, p < 0.5 ? out : into);
      black(ctx, 1 - Math.abs(2 * p - 1));
    } else {
      layer ??= new OffscreenCanvas(W, H).getContext('2d', { alpha: false });
      if (layer.canvas.width !== W || layer.canvas.height !== H) Object.assign(layer.canvas, { width: W, height: H });
      const slide = into.transition === 'slide' ? p * p * (3 - 2 * p) : 0;
      ctx.save();
      ctx.translate(-slide * W, 0);
      picture(ctx, out);
      ctx.restore();
      black(layer);
      picture(layer, into);
      ctx.save();
      if (into.transition === 'slide') ctx.translate((1 - slide) * W, 0);
      else ctx.globalAlpha = p;
      ctx.drawImage(layer.canvas, 0, 0);
      ctx.restore();
    }
  }
  active.filter(i => i.kind === 'overlay').forEach(i => picture(ctx, i));
  active.filter(isText).forEach(i => boxes.push({ id: i.id, ...drawText(ctx, i, t, i.id === settled) }));
  return boxes;
}

function drawPicture(ctx, item, frame) {
  if (!frame?.src) return { x: 0, y: 0, w: 0, h: 0 };
  const { width: W, height: H } = ctx.canvas;
  const sw = frame.w * (1 - 2 * item.crop_x), sh = frame.h * (1 - 2 * item.crop_y);
  const k = Math[item.fill ? 'max' : 'min'](W / sw, H / sh) * item.scale;
  const w = sw * k, h = sh * k;
  const x = item.x * W - w / 2, y = item.y * H - h / 2;
  ctx.drawImage(grade(frame, item), frame.w * item.crop_x, frame.h * item.crop_y, sw, sh, x, y, w, h);
  return { x, y, w, h };
}

/** Lines of words, wrapped to `max` pixels. */
function wrap(ctx, text, max) {
  return text.split('\n').flatMap(line => {
    const lines = [[]];
    for (const word of line.split(/\s+/).filter(Boolean)) {
      const current = lines.at(-1);
      if (current.length && ctx.measureText([...current, word].join(' ')).width > max) lines.push([word]);
      else current.push(word);
    }
    return lines;
  });
}

/** When each word starts: measured if known, otherwise spread by word length. */
function wordStarts(item, words) {
  if (item.words.length === words.length) return item.words;
  const total = words.reduce((n, w) => n + w.length, 0);
  let seen = 0;
  return words.map(w => {
    const at = seen / total * item.dur;
    seen += w.length;
    return at;
  });
}

function drawText(ctx, item, t, settled) {
  const { width: W, height: H } = ctx.canvas;
  const px = item.size * Math.min(W, H);
  const into = t - item.start;
  const p = settled || item.animation === 'none' ? 1 : clamp01(into / Math.min(0.35, item.dur / 2));
  const ease = 1 - (1 - p) ** 3;

  ctx.save();
  ctx.font = fontOf(item, px);
  ctx.textAlign = 'left';
  ctx.textBaseline = 'middle';
  const lines = wrap(ctx, item.text, W * 0.9);
  const rows = lines.map(words => {
    const text = words.join(' ');
    return { words, text, w: ctx.measureText(text).width };
  });
  const lh = px * 1.25;
  const w = Math.max(...rows.map(r => r.w)) + px * 0.8;
  const h = rows.length * lh + px * 0.3;
  const x = item.x * W, y = item.y * H;
  const box = { x: x - w / 2, y: y - h / 2, w, h };

  if (item.animation !== 'typewriter') ctx.globalAlpha = p;
  ctx.translate(x, y + (item.animation === 'rise' ? (1 - ease) * px : 0));
  if (item.animation === 'pop') ctx.scale(0.6 + 0.4 * ease, 0.6 + 0.4 * ease);

  if (item.kind === 'caption' && item.text.trim()) {
    ctx.fillStyle = 'rgb(0 0 0 / .65)';
    ctx.beginPath();
    ctx.roundRect(-w / 2, -h / 2, w, h, px * 0.25);
    ctx.fill();
  }
  ctx.lineJoin = 'round';
  ctx.lineWidth = px * 0.12;
  ctx.strokeStyle = 'rgb(0 0 0 / .7)';

  const letters = rows.reduce((n, r) => n + r.text.length, 0);
  let visible = Infinity;
  if (item.animation === 'typewriter' && !settled) {
    visible = Math.ceil(into / Math.min(letters * 0.05, item.dur / 2) * letters);
  }
  const spoken = item.highlight ? wordStarts(item, lines.flat()).findLastIndex(s => into >= s) : -1;
  let index = 0;
  rows.forEach((row, n) => {
    const left = -row.w / 2, ly = (n - (rows.length - 1) / 2) * lh;
    const shown = row.text.slice(0, Math.max(0, visible));
    visible -= row.text.length;
    ctx.fillStyle = item.color;
    if (item.kind === 'text') ctx.strokeText(shown, left, ly);
    ctx.fillText(shown, left, ly);
    const word = spoken - index;
    if (word >= 0 && word < row.words.length && shown === row.text) {
      const before = row.words.slice(0, word).join(' ') + (word ? ' ' : '');
      ctx.fillStyle = '#ffc531';
      ctx.fillText(row.words[word], left + ctx.measureText(before).width, ly);
    }
    index += row.words.length;
  });
  ctx.restore();
  return box;
}
