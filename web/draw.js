// Shared by the preview and the export, so what you see is what you get.
export const activeAt = (items, t) => items.filter(i => t >= i.start && t < i.start + i.dur);
export const isMain = i => i.kind === 'video' || i.kind === 'image';
export const isText = i => i.kind === 'text' || i.kind === 'caption';

export function drawPicture(ctx, src, w, h) {
  const { width: W, height: H } = ctx.canvas;
  ctx.fillStyle = '#000';
  ctx.fillRect(0, 0, W, H);
  if (!src) return;
  const k = Math.min(W / w, H / h);
  ctx.drawImage(src, (W - w * k) / 2, (H - h * k) / 2, w * k, h * k);
}

function wrap(ctx, text, max) {
  return text.split('\n').flatMap(line => {
    const out = [''];
    for (const word of line.split(' ')) {
      const joined = out.at(-1) ? `${out.at(-1)} ${word}` : word;
      if (out.at(-1) && ctx.measureText(joined).width > max) out.push(word);
      else out[out.length - 1] = joined;
    }
    return out;
  });
}

/** Draws a text or caption item and returns its box in canvas pixels. */
export function drawText(ctx, item) {
  const { width: W, height: H } = ctx.canvas;
  const px = item.size * Math.min(W, H);
  ctx.font = `700 ${px}px system-ui, sans-serif`;
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  const lines = wrap(ctx, item.text, W * 0.9);
  const lh = px * 1.25;
  const w = Math.max(...lines.map(l => ctx.measureText(l).width)) + px * 0.8;
  const h = lines.length * lh + px * 0.3;
  const x = item.x * W, y = item.y * H;
  const box = { id: item.id, x: x - w / 2, y: y - h / 2, w, h };
  if (item.kind === 'caption' && item.text.trim()) {
    ctx.fillStyle = 'rgb(0 0 0 / .65)';
    ctx.beginPath();
    ctx.roundRect(box.x, box.y, w, h, px * 0.25);
    ctx.fill();
  }
  ctx.lineJoin = 'round';
  ctx.lineWidth = px * 0.12;
  ctx.strokeStyle = 'rgb(0 0 0 / .7)';
  ctx.fillStyle = item.color;
  lines.forEach((line, n) => {
    const ly = y + (n - (lines.length - 1) / 2) * lh;
    if (item.kind === 'text') ctx.strokeText(line, x, ly);
    ctx.fillText(line, x, ly);
  });
  return box;
}
