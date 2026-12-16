// Built from src/server/media/workers by build.ts in that directory. Do not edit; rebuild instead.

// src/server/media/workers/video-worker.ts
import { spawn } from "node:child_process";
import { once } from "node:events";
import { parentPort, workerData } from "node:worker_threads";
import { createCanvas as createCanvas2, loadImage } from "@napi-rs/canvas";

// src/server/media/workers/draw.ts
import { existsSync } from "node:fs";
import { join } from "node:path";
import { createCanvas, GlobalFonts } from "@napi-rs/canvas";

// src/server/media/workers/glyphs.ts
import { readFileSync } from "node:fs";

// src/server/media/chars.ts
var escapeCodePoint = (code) => `\\u{${code.toString(16)}}`;
function charClass(ranges, flags = "gu") {
  const body = ranges.map((r) => typeof r === "number" ? escapeCodePoint(r) : `${escapeCodePoint(r[0])}-${escapeCodePoint(r[1])}`).join("");
  return new RegExp(`[${body}]`, flags.includes("u") ? flags : `${flags}u`);
}
var INVISIBLE_RANGES = [
  [8203, 8207],
  [8232, 8238],
  [8288, 8303],
  [65024, 65039],
  65279,
  [917760, 917999]
];

// src/server/media/workers/glyphs.ts
function readFontCoverage(file) {
  const b = readFileSync(file);
  const covered = /* @__PURE__ */ new Set();
  const numTables = b.readUInt16BE(4);
  let cmap = -1;
  for (let i = 0; i < numTables; i++) {
    const record = 12 + i * 16;
    if (b.toString("latin1", record, record + 4) === "cmap") cmap = b.readUInt32BE(record + 8);
  }
  if (cmap < 0) return covered;
  const subtables = b.readUInt16BE(cmap + 2);
  let best = -1;
  let bestRank = -1;
  for (let i = 0; i < subtables; i++) {
    const record = cmap + 4 + i * 8;
    const platform = b.readUInt16BE(record);
    const encoding = b.readUInt16BE(record + 2);
    const offset = cmap + b.readUInt32BE(record + 4);
    const format = b.readUInt16BE(offset);
    const unicode = platform === 0 || platform === 3 && (encoding === 1 || encoding === 10);
    const rank = !unicode ? -1 : format === 12 ? 2 : format === 4 ? 1 : -1;
    if (rank > bestRank) {
      best = offset;
      bestRank = rank;
    }
  }
  if (best < 0) return covered;
  if (bestRank === 2) {
    const groups = b.readUInt32BE(best + 12);
    for (let i = 0; i < groups; i++) {
      const group = best + 16 + i * 12;
      const start = b.readUInt32BE(group);
      const end = Math.min(b.readUInt32BE(group + 4), 1114111);
      for (let c = start; c <= end; c++) covered.add(c);
    }
    return covered;
  }
  const segCount = b.readUInt16BE(best + 6) / 2;
  const endCodes = best + 14;
  const startCodes = endCodes + segCount * 2 + 2;
  const idDeltas = startCodes + segCount * 2;
  const idRangeOffsets = idDeltas + segCount * 2;
  for (let i = 0; i < segCount; i++) {
    const end = b.readUInt16BE(endCodes + i * 2);
    const start = b.readUInt16BE(startCodes + i * 2);
    const delta = b.readUInt16BE(idDeltas + i * 2);
    const rangeOffset = b.readUInt16BE(idRangeOffsets + i * 2);
    if (start === 65535) continue;
    for (let c = start; c <= end && c < 65535; c++) {
      let glyph;
      if (rangeOffset === 0) {
        glyph = c + delta & 65535;
      } else {
        const at = idRangeOffsets + i * 2 + rangeOffset + (c - start) * 2;
        if (at + 2 > b.length) continue;
        glyph = b.readUInt16BE(at);
        if (glyph !== 0) glyph = glyph + delta & 65535;
      }
      if (glyph !== 0) covered.add(c);
    }
  }
  return covered;
}
var SUBSTITUTES = /* @__PURE__ */ new Map([
  [8594, "->"],
  [8592, "<-"],
  [10003, ""],
  [10004, ""],
  [10007, "x"],
  [215, "x"],
  [8722, "-"],
  [8208, "-"],
  [8209, "-"],
  [8210, "-"],
  [8211, "-"],
  [8212, "-"],
  [8217, "'"],
  [8216, "'"],
  [8220, '"'],
  [8221, '"'],
  [8230, "..."],
  [8226, "-"],
  [183, "-"],
  [160, " "],
  [8239, " "],
  [8199, " "],
  [8201, " "]
]);
var INVISIBLE = /* @__PURE__ */ charClass([[0, 8], [11, 31], 127, ...INVISIBLE_RANGES]);
function cleanForFont(input, coverage2) {
  const dropped = /* @__PURE__ */ new Set();
  let out = "";
  for (const char of input.normalize("NFC").replace(INVISIBLE, "")) {
    const code = char.codePointAt(0);
    if (char === "\n" || char === " " || char === "	") {
      out += char === "	" ? " " : char;
      continue;
    }
    if (coverage2.has(code)) {
      out += char;
      continue;
    }
    const substitute = SUBSTITUTES.get(code);
    if (substitute !== void 0 && [...substitute].every((s) => coverage2.has(s.codePointAt(0)) || s === " ")) {
      out += substitute;
      continue;
    }
    dropped.add(char);
  }
  out = out.split("\n").map((line) => line.replace(/ {2,}/g, " ").trim()).join("\n");
  return { text: out, dropped: [...dropped] };
}

// src/server/media/workers/draw.ts
var SAFE = { top: 200, bottom: 400, left: 64, right: 136 };
var SANS = "Studio Sans";
var DISPLAY = "Studio Display";
var MONO = "Studio Mono";
var HAND = "Studio Hand";
var MOTION_AMOUNT = 0.07;
var registeredFor = null;
var coverage = /* @__PURE__ */ new Map();
function registerFonts(fontsDir, faces) {
  if (registeredFor === fontsDir) return;
  const known = new Map(GlobalFonts.families.map((entry) => [entry.family, new Set(entry.styles.map((style) => Number(style.weight)))]));
  for (const face of faces) {
    const file = join(fontsDir, face.file);
    if (!existsSync(file)) throw new Error(`Font file is missing: ${file}`);
    if (!known.get(face.alias)?.has(face.weight)) {
      if (!GlobalFonts.registerFromPath(file, face.alias, { weight: face.weight, style: "normal" })) {
        throw new Error(`Font file could not be registered: ${file}`);
      }
    }
    if (!coverage.has(face.alias)) coverage.set(face.alias, readFontCoverage(file));
  }
  registeredFor = fontsDir;
}
var font = (px, weight, family) => `${weight} ${px}px "${family}"`;
function rgb(hex) {
  const h = hex.replace("#", "");
  return [parseInt(h.slice(0, 2), 16), parseInt(h.slice(2, 4), 16), parseInt(h.slice(4, 6), 16)];
}
function rgba(hex, alpha) {
  const [r, g, b] = rgb(hex);
  return `rgba(${r},${g},${b},${alpha})`;
}
function isDark(hex) {
  const [r, g, b] = rgb(hex);
  return (0.2126 * r + 0.7152 * g + 0.0722 * b) / 255 < 0.5;
}
function backgroundIsDark(background) {
  if (background.kind === "solid") return isDark(background.color);
  const [r1, g1, b1] = rgb(background.from);
  const [r2, g2, b2] = rgb(background.to);
  return (0.2126 * (r1 + r2) + 0.7152 * (g1 + g2) + 0.0722 * (b1 + b2)) / 510 < 0.5;
}
function wrapText(g, text, maxWidth, maxLines = Infinity) {
  const lines = [];
  for (const paragraph of text.split("\n")) {
    let line = "";
    for (let word of paragraph.split(/\s+/).filter(Boolean)) {
      while (g.measureText(word).width > maxWidth && word.length > 1) {
        const lead = line ? `${line} ` : "";
        let cut = word.length - 1;
        while (cut > 1 && g.measureText(`${lead}${word.slice(0, cut)}-`).width > maxWidth) cut--;
        lines.push(`${lead}${word.slice(0, cut)}-`);
        line = "";
        word = word.slice(cut);
      }
      const candidate = line ? `${line} ${word}` : word;
      if (g.measureText(candidate).width <= maxWidth) {
        line = candidate;
      } else {
        lines.push(line);
        line = word;
      }
    }
    lines.push(line);
  }
  if (lines.length <= maxLines) return lines;
  const kept = lines.slice(0, maxLines);
  let last = kept[maxLines - 1] ?? "";
  while (last.length > 1 && g.measureText(`${last}...`).width > maxWidth) last = last.slice(0, -1).trimEnd();
  kept[maxLines - 1] = `${last}...`;
  return kept;
}
function fitText(g, text, o) {
  for (let px = o.maxPx; px >= o.minPx; px -= 2) {
    g.font = font(px, o.weight, o.family);
    const lines = wrapText(g, text, o.maxWidth);
    if (lines.length <= o.maxLines) return { px, lines, lineHeight: Math.round(px * o.lineHeight) };
  }
  g.font = font(o.minPx, o.weight, o.family);
  return { px: o.minPx, lines: wrapText(g, text, o.maxWidth, o.maxLines), lineHeight: Math.round(o.minPx * o.lineHeight) };
}
function fitLines(g, lines, maxWidth, maxPx, minPx, weight, family) {
  for (let px = maxPx; px > minPx; px -= 2) {
    g.font = font(px, weight, family);
    if (lines.every((line) => g.measureText(line).width <= maxWidth)) return px;
  }
  return minPx;
}
function ellipsize(g, text, maxWidth) {
  if (g.measureText(text).width <= maxWidth) return text;
  let out = text;
  while (out.length > 1 && g.measureText(`${out}...`).width > maxWidth) out = out.slice(0, -1).trimEnd();
  return `${out}...`;
}
var DisclosureFitError = class extends Error {
};
var DISCLOSURE = { maxPx: 34, minPx: 24, maxLines: 3, lineHeight: 1.25 };
function fitDisclosure(g, label, maxWidth) {
  for (let maxLines = 1; maxLines <= DISCLOSURE.maxLines; maxLines++) {
    for (let px = DISCLOSURE.maxPx; px >= DISCLOSURE.minPx; px -= 2) {
      g.font = font(px, 700, SANS);
      const lines = wrapText(g, label, maxWidth).filter((line) => line.length > 0);
      if (lines.length <= maxLines) return { px, lines, lineHeight: Math.round(px * DISCLOSURE.lineHeight) };
    }
  }
  throw new DisclosureFitError("The disclosure label is too long to be shown in full on the video. Shorten it.");
}
var CAPTION = { padX: 34, padY: 26, radius: 28, maxPx: 58, minPx: 36, gapAbove: 36 };
var Stage = class {
  width;
  height;
  fps;
  totalFrames;
  crossfadeFrames;
  timings;
  /** Characters that were left out because no bundled font has them. */
  dropped = /* @__PURE__ */ new Set();
  spec;
  images;
  brand;
  column;
  overlay;
  captions;
  slots = [null, null];
  slotCanvases = [];
  constructor(spec, images) {
    this.spec = spec;
    this.images = images;
    this.brand = spec.brand;
    this.width = spec.width;
    this.height = spec.height;
    this.fps = spec.fps;
    const columnWidth = spec.width - SAFE.left - SAFE.right;
    this.column = { left: SAFE.left, width: columnWidth, center: SAFE.left + columnWidth / 2 };
    let clockMs = 0;
    let frame = 0;
    this.timings = spec.scenes.map((scene) => {
      clockMs += scene.durationMs;
      const endFrame = Math.round(clockMs * spec.fps / 1e3);
      const timing = { startFrame: frame, frames: Math.max(1, endFrame - frame) };
      frame = timing.startFrame + timing.frames;
      return timing;
    });
    this.totalFrames = frame;
    const shortest = Math.min(...this.timings.map((t) => t.frames));
    this.crossfadeFrames = Math.max(0, Math.min(Math.round(spec.crossfadeMs * spec.fps / 1e3), Math.floor(shortest / 2)));
    this.overlay = this.buildOverlay();
    this.captions = spec.scenes.map((scene) => this.layoutCaptions(scene));
  }
  context(canvas) {
    const g = canvas.getContext("2d");
    g.lang = "en";
    g.textBaseline = "alphabetic";
    g.imageSmoothingEnabled = true;
    g.imageSmoothingQuality = "high";
    return g;
  }
  /** Text that the given family can draw; anything else is noted in `dropped`. */
  clean(text, family) {
    const cleaned = cleanForFont(text, coverage.get(family) ?? /* @__PURE__ */ new Set());
    for (const char of cleaned.dropped) this.dropped.add(char);
    return cleaned.text;
  }
  /* ── persistent overlay: disclosure label + presenter plate ── */
  buildOverlay() {
    const plateH = 54;
    const gap = 14;
    const pad = 16;
    const hasPlate = Boolean(this.spec.presenter);
    const maxText = this.column.width - 52;
    const scratch = this.context(createCanvas(8, 8));
    const label = this.clean(this.spec.disclosureLabel, SANS);
    const fit = fitDisclosure(scratch, label, maxText);
    const pillH = fit.lines.length === 1 ? 64 : fit.lines.length * fit.lineHeight + 28;
    const canvas = createCanvas(this.column.width + pad * 2, pillH + (hasPlate ? gap + plateH : 0) + pad * 2);
    const g = this.context(canvas);
    g.font = font(fit.px, 700, SANS);
    const pillW = Math.ceil(Math.max(...fit.lines.map((line) => g.measureText(line).width))) + 52;
    const radius = Math.min(pillH / 2, 32);
    g.save();
    g.shadowColor = "rgba(0,0,0,0.35)";
    g.shadowBlur = 12;
    g.shadowOffsetY = 2;
    g.beginPath();
    g.roundRect(pad, pad, pillW, pillH, radius);
    g.fillStyle = rgba(this.brand.ink, 0.9);
    g.fill();
    g.restore();
    g.lineWidth = 2;
    g.strokeStyle = "rgba(255,255,255,0.55)";
    g.beginPath();
    g.roundRect(pad + 1, pad + 1, pillW - 2, pillH - 2, radius - 1);
    g.stroke();
    g.fillStyle = "#FFFFFF";
    g.textBaseline = "middle";
    const firstLineY = pad + pillH / 2 - (fit.lines.length - 1) * fit.lineHeight / 2 + 2;
    fit.lines.forEach((line, i) => g.fillText(line, pad + 26, firstLineY + i * fit.lineHeight));
    if (this.spec.presenter) {
      const y2 = pad + pillH + gap;
      const name = this.clean(this.spec.presenter.name, SANS);
      const badge = this.spec.presenter.badge ? this.clean(this.spec.presenter.badge, MONO).toUpperCase() : "";
      g.font = font(28, 700, SANS);
      const nameShown = ellipsize(g, name, maxText * 0.55);
      const nameW = g.measureText(nameShown).width;
      g.font = font(22, 500, MONO);
      const badgeShown = badge ? ellipsize(g, badge, maxText - nameW - 24) : "";
      const badgeW = badgeShown ? g.measureText(badgeShown).width : 0;
      const plateW = Math.ceil(22 + nameW + (badgeShown ? 18 + badgeW : 0) + 22);
      g.save();
      g.shadowColor = "rgba(0,0,0,0.3)";
      g.shadowBlur = 10;
      g.shadowOffsetY = 2;
      g.beginPath();
      g.roundRect(pad, y2, plateW, plateH, 14);
      g.fillStyle = "rgba(255,255,255,0.94)";
      g.fill();
      g.restore();
      g.fillStyle = this.brand.violet;
      g.beginPath();
      g.roundRect(pad, y2, 8, plateH, [14, 0, 0, 14]);
      g.fill();
      g.textBaseline = "middle";
      g.fillStyle = this.brand.ink;
      g.font = font(28, 700, SANS);
      g.fillText(nameShown, pad + 22, y2 + plateH / 2 + 2);
      if (badgeShown) {
        g.fillStyle = this.brand.slate;
        g.font = font(22, 500, MONO);
        g.fillText(badgeShown, pad + 22 + nameW + 18, y2 + plateH / 2 + 2);
      }
    }
    const x = SAFE.left - pad;
    const y = SAFE.top - pad;
    return { canvas, x, y, bottom: y + canvas.height - pad };
  }
  /* ── captions ── */
  layoutCaptions(scene) {
    if (!scene.burnCaption) return [];
    const scratch = this.context(createCanvas(8, 8));
    const boxW = this.column.width;
    const layouts = [];
    for (const cue of scene.captionCues) {
      const lines = this.clean(cue.text, SANS).split("\n").filter((line) => line.trim());
      if (!lines.length) continue;
      const px = fitLines(scratch, lines, boxW - CAPTION.padX * 2, CAPTION.maxPx, CAPTION.minPx, 700, SANS);
      scratch.font = font(px, 700, SANS);
      const fitted = lines.map((line) => ellipsize(scratch, line, boxW - CAPTION.padX * 2));
      const lineHeight = Math.round(px * 1.18);
      const boxH = fitted.length * lineHeight + CAPTION.padY * 2;
      layouts.push({
        startMs: cue.startMs,
        endMs: cue.endMs,
        px,
        lineHeight,
        lines: fitted,
        box: { x: this.column.left, y: this.height - SAFE.bottom - boxH, w: boxW, h: boxH }
      });
    }
    return layouts;
  }
  drawCaption(g, layout) {
    const { box } = layout;
    g.beginPath();
    g.roundRect(box.x, box.y, box.w, box.h, CAPTION.radius);
    g.fillStyle = rgba(this.brand.ink, 0.88);
    g.fill();
    g.font = font(layout.px, 700, SANS);
    g.textAlign = "center";
    g.textBaseline = "alphabetic";
    g.fillStyle = "#FFFFFF";
    layout.lines.forEach((line, i) => {
      g.fillText(line, box.x + box.w / 2, box.y + CAPTION.padY + layout.lineHeight * (i + 1) - Math.round(layout.px * 0.26));
    });
    g.textAlign = "left";
  }
  /* ── scene content ── */
  drawBackground(g, background) {
    if (background.kind === "solid") {
      g.fillStyle = background.color;
    } else {
      const gradient = background.direction === "vertical" ? g.createLinearGradient(0, 0, 0, this.height) : g.createLinearGradient(0, 0, this.width, this.height);
      gradient.addColorStop(0, background.from);
      gradient.addColorStop(1, background.to);
      g.fillStyle = gradient;
    }
    g.fillRect(0, 0, this.width, this.height);
  }
  /** Draw one image layer into `area` (frame pixels). */
  drawImageLayer(g, layer, area) {
    const image = this.images[layer.image];
    if (!image) return;
    const crop = layer.crop ?? { x: 0, y: 0, w: 1, h: 1 };
    const cx0 = Math.min(1, Math.max(0, crop.x));
    const cy0 = Math.min(1, Math.max(0, crop.y));
    const cx1 = Math.min(1, Math.max(0, crop.x + crop.w));
    const cy1 = Math.min(1, Math.max(0, crop.y + crop.h));
    let sx = cx0 * image.width;
    let sy = cy0 * image.height;
    let sw = Math.max(1, (cx1 - cx0) * image.width);
    let sh = Math.max(1, (cy1 - cy0) * image.height);
    let dest;
    if (layer.fit === "cover") {
      const scale = Math.max(area.w / sw, area.h / sh);
      const visibleW = area.w / scale;
      const visibleH = area.h / scale;
      sx += (sw - visibleW) / 2;
      sy += (sh - visibleH) / 2;
      sw = visibleW;
      sh = visibleH;
      dest = { ...area };
    } else {
      const scale = Math.min(area.w / sw, area.h / sh);
      const dw = Math.round(sw * scale);
      const dh = Math.round(sh * scale);
      dest = { x: Math.round(area.x + (area.w - dw) / 2), y: Math.round(area.y + (area.h - dh) / 2), w: dw, h: dh };
    }
    const radius = layer.card ? 24 : 0;
    g.save();
    if (layer.card) {
      g.shadowColor = "rgba(15,23,42,0.28)";
      g.shadowBlur = 40;
      g.shadowOffsetY = 16;
      g.beginPath();
      g.roundRect(dest.x, dest.y, dest.w, dest.h, radius);
      g.fillStyle = "#FFFFFF";
      g.fill();
      g.shadowColor = "transparent";
    }
    g.beginPath();
    g.roundRect(dest.x, dest.y, dest.w, dest.h, radius);
    g.clip();
    g.drawImage(image, sx, sy, sw, sh, dest.x, dest.y, dest.w, dest.h);
    const toFrameX = (fx) => dest.x + (fx * image.width - sx) / sw * dest.w;
    const toFrameY = (fy) => dest.y + (fy * image.height - sy) / sh * dest.h;
    if (layer.highlight) {
      const h = layer.highlight;
      const x = toFrameX(h.x);
      const y = toFrameY(h.y);
      const w = toFrameX(h.x + h.w) - x;
      const hh = toFrameY(h.y + h.h) - y;
      g.beginPath();
      g.roundRect(x, y, w, hh, 12);
      g.fillStyle = rgba(this.brand.highlight, 0.2);
      g.fill();
      g.lineWidth = 7;
      g.lineJoin = "round";
      g.strokeStyle = this.brand.highlight;
      g.stroke();
      if (h.label) {
        const label = this.clean(h.label, SANS);
        g.font = font(26, 700, SANS);
        const text = ellipsize(g, label, Math.max(60, dest.w - 40));
        const tagW = g.measureText(text).width + 28;
        const tagX = Math.min(Math.max(dest.x + 6, x), dest.x + dest.w - tagW - 6);
        const tagY = y - 44 >= dest.y + 4 ? y - 44 : y + 8;
        g.beginPath();
        g.roundRect(tagX, tagY, tagW, 38, 10);
        g.fillStyle = this.brand.highlight;
        g.fill();
        g.fillStyle = isDark(this.brand.highlight) ? "#FFFFFF" : this.brand.ink;
        g.textBaseline = "middle";
        g.fillText(text, tagX + 14, tagY + 20);
        g.textBaseline = "alphabetic";
      }
    }
    for (const note of layer.handwriting) {
      const text = this.clean(note.text, HAND);
      if (!text) continue;
      const x = toFrameX(note.x);
      const y = toFrameY(note.y);
      let px = Math.round(Math.min(96, Math.max(36, dest.w * 0.062)));
      const room = Math.max(80, dest.x + dest.w - x - 16);
      g.font = font(px, 700, HAND);
      while (px > 22 && g.measureText(text).width > room) {
        px -= 2;
        g.font = font(px, 700, HAND);
      }
      g.save();
      g.translate(x, y);
      g.rotate(-2.5 * Math.PI / 180);
      g.fillStyle = this.brand.pen;
      g.fillText(text, 0, 0);
      g.restore();
    }
    g.restore();
  }
  relToFrame(rect) {
    const x0 = Math.min(1, Math.max(0, rect.x));
    const y0 = Math.min(1, Math.max(0, rect.y));
    const x1 = Math.min(1, Math.max(0, rect.x + rect.w));
    const y1 = Math.min(1, Math.max(0, rect.y + rect.h));
    return { x: x0 * this.width, y: y0 * this.height, w: Math.max(1, (x1 - x0) * this.width), h: Math.max(1, (y1 - y0) * this.height) };
  }
  drawContent(canvas, sceneIndex) {
    const scene = this.spec.scenes[sceneIndex];
    const g = this.context(canvas);
    g.globalAlpha = 1;
    this.drawBackground(g, scene.background);
    const dark = backgroundIsDark(scene.background);
    const colors = dark ? { headline: "#FFFFFF", body: "rgba(255,255,255,0.88)", eyebrow: this.brand.mint, badgeBg: this.brand.mint, badgeText: this.brand.ink, ctaBg: "#FFFFFF", ctaText: this.brand.ink } : { headline: this.brand.ink, body: this.brand.slate, eyebrow: this.brand.violet, badgeBg: this.brand.violet, badgeText: "#FFFFFF", ctaBg: this.brand.ink, ctaText: "#FFFFFF" };
    const top = this.overlay.bottom + 64;
    const captionTop = Math.min(this.height - SAFE.bottom, ...this.captions[sceneIndex].map((c) => c.box.y));
    const bottom = this.captions[sceneIndex].length ? captionTop - CAPTION.gapAbove : this.height - SAFE.bottom;
    const { left, width, center } = this.column;
    const blocks = [];
    if (scene.eyebrow) {
      const text = this.clean(scene.eyebrow, MONO).toUpperCase();
      if (text) {
        blocks.push({
          height: 36,
          gap: 22,
          draw: (y2) => {
            g.font = font(30, 500, MONO);
            g.letterSpacing = "2px";
            g.fillStyle = colors.eyebrow;
            g.textAlign = "center";
            g.fillText(ellipsize(g, text, width), center, y2 + 30);
            g.letterSpacing = "0px";
          }
        });
      }
    }
    if (scene.headline) {
      const text = this.clean(scene.headline, DISPLAY);
      if (text) {
        const fit = fitText(g, text, { maxWidth: width, maxLines: 4, maxPx: 96, minPx: 54, weight: 700, family: DISPLAY, lineHeight: 1.1 });
        blocks.push({
          height: fit.lines.length * fit.lineHeight,
          gap: 30,
          draw: (y2) => {
            g.font = font(fit.px, 700, DISPLAY);
            g.fillStyle = colors.headline;
            g.textAlign = "center";
            fit.lines.forEach((line, i) => g.fillText(line, center, y2 + fit.lineHeight * (i + 1) - Math.round(fit.px * 0.2)));
          }
        });
      }
    }
    if (scene.body) {
      const text = this.clean(scene.body, SANS);
      if (text) {
        const fit = fitText(g, text, { maxWidth: width, maxLines: 7, maxPx: 46, minPx: 34, weight: 400, family: SANS, lineHeight: 1.32 });
        blocks.push({
          height: fit.lines.length * fit.lineHeight,
          gap: 40,
          draw: (y2) => {
            g.font = font(fit.px, 400, SANS);
            g.fillStyle = colors.body;
            g.textAlign = "center";
            fit.lines.forEach((line, i) => g.fillText(line, center, y2 + fit.lineHeight * (i + 1) - Math.round(fit.px * 0.3)));
          }
        });
      }
    }
    if (scene.badge) {
      const text = this.clean(scene.badge, DISPLAY);
      if (text) {
        const px = fitLines(g, [text], width - 120, 88, 48, 700, DISPLAY);
        blocks.push({
          height: 140,
          gap: 40,
          draw: (y2) => {
            g.font = font(px, 700, DISPLAY);
            const w = Math.min(width, g.measureText(text).width + 120);
            g.beginPath();
            g.roundRect(center - w / 2, y2, w, 140, 70);
            g.fillStyle = colors.badgeBg;
            g.fill();
            g.fillStyle = colors.badgeText;
            g.textAlign = "center";
            g.textBaseline = "middle";
            g.fillText(ellipsize(g, text, width - 120), center, y2 + 74);
            g.textBaseline = "alphabetic";
          }
        });
      }
    }
    if (scene.cta) {
      const text = this.clean(scene.cta, SANS);
      if (text) {
        const px = fitLines(g, [text], width - 100, 46, 32, 700, SANS);
        blocks.push({
          height: 112,
          gap: 0,
          draw: (y2) => {
            g.font = font(px, 700, SANS);
            const w = Math.min(width, g.measureText(text).width + 100);
            g.beginPath();
            g.roundRect(center - w / 2, y2, w, 112, 56);
            g.fillStyle = colors.ctaBg;
            g.fill();
            g.fillStyle = colors.ctaText;
            g.textAlign = "center";
            g.textBaseline = "middle";
            g.fillText(ellipsize(g, text, width - 100), center, y2 + 58);
            g.textBaseline = "alphabetic";
          }
        });
      }
    }
    const stackHeight = blocks.reduce((sum, block, i) => sum + block.height + (i < blocks.length - 1 ? block.gap : 0), 0);
    const placed = scene.images.filter((layer) => layer.placement);
    const flowing = scene.images.filter((layer) => !layer.placement);
    let textTop;
    if (flowing.length) {
      textTop = top;
      const imageTop = blocks.length ? Math.min(top + stackHeight + 48, bottom - 260) : top;
      const rowGap = 28;
      const rowHeight = (bottom - imageTop - rowGap * (flowing.length - 1)) / flowing.length;
      for (const layer of placed) this.drawImageLayer(g, layer, this.relToFrame(layer.placement));
      flowing.forEach((layer, i) => {
        this.drawImageLayer(g, layer, { x: left, y: imageTop + i * (rowHeight + rowGap), w: width, h: Math.max(40, rowHeight) });
      });
    } else {
      for (const layer of placed) this.drawImageLayer(g, layer, this.relToFrame(layer.placement));
      textTop = Math.max(top, top + (bottom - top - stackHeight) * 0.42);
    }
    let y = textTop;
    for (const block of blocks) {
      block.draw(y);
      y += block.height + block.gap;
    }
    g.textAlign = "left";
  }
  /** The content layer of a scene. Two canvases are reused in turn: only the current scene and the one before it are ever needed. */
  layer(sceneIndex) {
    const slot = sceneIndex % 2;
    const held = this.slots[slot];
    if (held && held.index === sceneIndex) return held;
    const canvas = this.slotCanvases[slot] ??= createCanvas(this.width, this.height);
    this.drawContent(canvas, sceneIndex);
    const layer = { index: sceneIndex, canvas };
    this.slots[slot] = layer;
    return layer;
  }
  drawScene(g, sceneIndex, localFrame, alpha) {
    const scene = this.spec.scenes[sceneIndex];
    const timing = this.timings[sceneIndex];
    const layer = this.layer(sceneIndex);
    const clipFrames = timing.frames + this.crossfadeFrames;
    const linear = Math.min(1, Math.max(0, localFrame / Math.max(1, clipFrames - 1)));
    const p = (1 - Math.cos(Math.PI * linear)) / 2;
    let zoom = 1;
    let anchorY = 0.5;
    if (scene.motion === "zoom-in") zoom = 1 + MOTION_AMOUNT * p;
    else if (scene.motion === "zoom-out") zoom = 1 + MOTION_AMOUNT - MOTION_AMOUNT * p;
    else if (scene.motion === "pan-down") {
      zoom = 1 + MOTION_AMOUNT;
      anchorY = p;
    } else if (scene.motion === "pan-up") {
      zoom = 1 + MOTION_AMOUNT;
      anchorY = 1 - p;
    }
    const dw = this.width * zoom;
    const dh = this.height * zoom;
    g.globalAlpha = alpha;
    g.drawImage(layer.canvas, -(dw - this.width) / 2, -(dh - this.height) * anchorY, dw, dh);
    const localMs = localFrame * 1e3 / this.fps;
    const caption = this.captions[sceneIndex].find((c) => localMs >= c.startMs && localMs < c.endMs);
    if (caption) this.drawCaption(g, caption);
    g.globalAlpha = 1;
  }
  /** Draw frame `frame` (0-based) of the whole video onto `g`. */
  drawFrame(g, frame) {
    let index = this.timings.findIndex((t) => frame < t.startFrame + t.frames);
    if (index < 0) index = this.timings.length - 1;
    const local = frame - this.timings[index].startFrame;
    if (index > 0 && local < this.crossfadeFrames) {
      const previous = index - 1;
      this.drawScene(g, previous, frame - this.timings[previous].startFrame, 1);
      this.drawScene(g, index, local, (local + 1) / (this.crossfadeFrames + 1));
    } else {
      this.drawScene(g, index, local, 1);
    }
    g.drawImage(this.overlay.canvas, this.overlay.x, this.overlay.y);
  }
  /** A frame in the middle of a scene, fully faded in (used for stills and thumbnails). */
  middleFrameOf(sceneIndex) {
    const timing = this.timings[sceneIndex];
    return timing.startFrame + Math.min(timing.frames - 1, Math.max(this.crossfadeFrames, Math.floor(timing.frames / 2)));
  }
  newFrameCanvas() {
    const canvas = createCanvas(this.width, this.height);
    return { canvas, g: this.context(canvas) };
  }
  warnings() {
    if (this.dropped.size === 0) return [];
    const list = [...this.dropped].slice(0, 12).join(" ");
    return [
      `${this.dropped.size} ${this.dropped.size === 1 ? "character is" : "characters are"} not in the video fonts and ${this.dropped.size === 1 ? "was" : "were"} left out: ${list}`
    ];
  }
};

// src/server/media/workers/video-worker.ts
var Failure = class extends Error {
  failure;
  constructor(code, message, detail) {
    super(message);
    this.failure = detail ? { code, message, detail } : { code, message };
  }
};
function post(message, transfer = []) {
  parentPort?.postMessage(message, transfer);
}
async function decodeImages(images) {
  const out = [];
  for (const [i, bytes] of images.entries()) {
    try {
      out.push(await loadImage(Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength)));
    } catch {
      throw new Failure("unreadable", `Image ${i + 1} of the video could not be decoded. Use a PNG, JPEG or WebP file.`);
    }
  }
  return out;
}
async function renderStill(data, stage) {
  const { canvas, g } = stage.newFrameCanvas();
  stage.drawFrame(g, stage.middleFrameOf(data.sceneIndex));
  let out = canvas;
  if (data.outputWidth && data.outputWidth < stage.width) {
    const width = Math.max(16, Math.round(data.outputWidth));
    const height = Math.round(stage.height * width / stage.width);
    out = createCanvas2(width, height);
    const small = out.getContext("2d");
    small.imageSmoothingEnabled = true;
    small.imageSmoothingQuality = "high";
    small.drawImage(canvas, 0, 0, width, height);
  }
  const png = new Uint8Array(await out.encode("png"));
  post({ type: "done", op: "still", png, width: out.width, height: out.height, warnings: stage.warnings() }, [png.buffer]);
}
async function renderVideo(data, stage) {
  const cancelled = () => Atomics.load(data.cancel, 0) === 1;
  if (cancelled()) throw new Failure("aborted", "The render was cancelled.");
  const child = spawn(data.ffmpegPath, data.ffmpegArgs, { stdio: ["pipe", "ignore", "pipe"] });
  let stderr = "";
  let exit = null;
  let spawnError = null;
  const closed = new Promise((resolve) => {
    child.once("close", (code2) => {
      exit = { code: code2 };
      resolve();
    });
    child.once("error", (error) => {
      spawnError = error;
      exit ??= { code: null };
      resolve();
    });
  });
  child.stderr.setEncoding("utf8");
  child.stderr.on("data", (chunk) => {
    stderr = (stderr + chunk).slice(-4e3);
  });
  child.stdin.on("error", () => void 0);
  if (child.pid) post({ type: "ffmpeg", pid: child.pid });
  const { canvas, g } = stage.newFrameCanvas();
  const thumbnailFrame = stage.middleFrameOf(data.thumbnailSceneIndex);
  let thumbnail = null;
  const total = stage.totalFrames;
  let written = 0;
  try {
    for (let frame = 0; frame < total; frame++) {
      if (cancelled() || exit) break;
      stage.drawFrame(g, frame);
      if (frame === thumbnailFrame) thumbnail = new Uint8Array(await canvas.encode("png"));
      if (!child.stdin.write(canvas.data())) {
        await Promise.race([once(child.stdin, "drain").catch(() => void 0), closed]);
      }
      written = frame + 1;
      if (written % 10 === 0 || written === total) post({ type: "progress", frame: written, totalFrames: total });
    }
    if (cancelled()) throw new Failure("aborted", "The render was cancelled.");
    if (!exit) {
      child.stdin.end();
      await closed;
    }
  } finally {
    if (!exit) {
      child.kill("SIGKILL");
      await closed;
    }
  }
  const failed = spawnError;
  if (failed) {
    throw new Failure("ffmpeg_unavailable", "FFmpeg could not be started. Install FFmpeg or set FFMPEG_PATH.", String(failed.code ?? failed.message));
  }
  const code = exit?.code;
  if (code !== 0 || written !== total) {
    throw new Failure("render_failed", "FFmpeg stopped with an error while encoding the video.", `exit ${code}; ${stderr.trim().split("\n").slice(-6).join(" | ")}`);
  }
  if (!thumbnail) {
    stage.drawFrame(g, thumbnailFrame);
    thumbnail = new Uint8Array(await canvas.encode("png"));
  }
  post({ type: "done", op: "render", frames: written, thumbnailPng: thumbnail, warnings: stage.warnings() }, [thumbnail.buffer]);
}
async function main() {
  const data = workerData;
  try {
    registerFonts(data.fontsDir, data.fonts);
    const stage = new Stage(data.spec, await decodeImages(data.images));
    if (data.op === "still") await renderStill(data, stage);
    else await renderVideo(data, stage);
  } catch (error) {
    post({
      type: "error",
      error: error instanceof Failure ? error.failure : error instanceof DisclosureFitError ? { code: "render_failed", message: error.message } : { code: "render_failed", message: "The video frames could not be drawn.", detail: error instanceof Error ? error.message : String(error) }
    });
  }
}
void main();
