// Built from src/server/media/workers by build.ts in that directory. Do not edit; rebuild instead.

// src/server/media/workers/pdf-worker.ts
import { parentPort, workerData } from "node:worker_threads";

// src/server/media/workers/pdf-core.ts
var PdfFailure = class extends Error {
  failure;
  constructor(code, message) {
    super(message);
    this.failure = { code, message };
  }
};
var pdfjsPromise;
function loadPdfjs() {
  pdfjsPromise ??= import("pdfjs-dist/legacy/build/pdf.mjs");
  return pdfjsPromise;
}
async function openDocument(pdfjs, bytes, assets, limits) {
  const task = pdfjs.getDocument({
    data: new Uint8Array(bytes),
    ...assets,
    cMapPacked: true,
    // Never depend on fonts installed on the host. (pdf.js 6 has no code-evaluation path left:
    // the old isEvalSupported switch is gone.)
    useSystemFonts: false,
    disableFontFace: true,
    enableXfa: false,
    stopAtErrors: false,
    maxImageSize: limits.maxImagePixels,
    verbosity: pdfjs.VerbosityLevel.ERRORS
  });
  try {
    return await task.promise;
  } catch (error) {
    const name = error?.name;
    if (name === "PasswordException") {
      throw new PdfFailure("encrypted", "This PDF is password-protected. Remove the password and upload it again.");
    }
    throw new PdfFailure("unreadable", "This PDF could not be read. It may be damaged or incomplete.");
  }
}
var clamp01 = (n) => Math.min(1, Math.max(0, n));
var round = (n) => Math.round(n * 1e5) / 1e5;
function itemsToLines(pdfjs, items, viewportTransform, pageWidth, pageHeight) {
  const rows = [];
  for (const raw of items) {
    const item = raw;
    if (typeof item.str !== "string" || !item.str.trim() || !Array.isArray(item.transform)) continue;
    const m = pdfjs.Util.transform(viewportTransform, item.transform);
    const x = Number(m[4]);
    const y = Number(m[5]);
    const size = Math.hypot(Number(m[2]), Number(m[3])) || Number(item.height) || 10;
    if (!Number.isFinite(x) || !Number.isFinite(y)) continue;
    const width = Number.isFinite(Number(item.width)) ? Number(item.width) : 0;
    let row = rows.find((r) => Math.abs(r.y - y) <= Math.max(2, size * 0.35));
    if (!row) {
      row = { y, size, parts: [] };
      rows.push(row);
    }
    row.parts.push({ x, width, text: item.str });
  }
  rows.sort((a, b) => a.y - b.y);
  const rect = (x, top, w, h) => ({
    x: round(clamp01(x / pageWidth)),
    y: round(clamp01(top / pageHeight)),
    w: round(clamp01(w / pageWidth)),
    h: round(clamp01(h / pageHeight))
  });
  const lines = [];
  for (const row of rows) {
    row.parts.sort((a, b) => a.x - b.x);
    let text = "";
    let previousEnd = null;
    for (const part of row.parts) {
      if (previousEnd !== null && !text.endsWith(" ") && !part.text.startsWith(" ")) {
        const gap = part.x - previousEnd;
        if (gap > row.size * 2) text += "  |  ";
        else if (gap > row.size * 0.25) text += " ";
      }
      text += part.text;
      previousEnd = part.x + part.width;
    }
    const first = row.parts[0];
    if (!first) continue;
    const left = first.x;
    const right = Math.max(...row.parts.map((p) => p.x + p.width));
    const top = row.y - row.size;
    const height = row.size * 1.25;
    const spans = row.parts.map((p) => ({ text: p.text.trim(), rect: rect(p.x, top, p.width, height) }));
    lines.push({ text: text.replace(/\s+$/, "").replace(/^\s+/, ""), rect: rect(left, top, right - left, height), spans });
  }
  return lines;
}
function describePages(pageNos) {
  if (pageNos.length === 1) return `Page ${pageNos[0]}`;
  if (pageNos.length <= 6) return `Pages ${pageNos.slice(0, -1).join(", ")} and ${pageNos[pageNos.length - 1]}`;
  return `${pageNos.length} pages (${pageNos.slice(0, 5).join(", ")}, …)`;
}
function cleanMeta(value) {
  if (typeof value !== "string") return void 0;
  const text = value.replace(/\s+/g, " ").trim().slice(0, 300);
  return text || void 0;
}
async function extractPdfInWorker(bytes, assets, limits) {
  const pdfjs = await loadPdfjs();
  const doc = await openDocument(pdfjs, bytes, assets, limits);
  try {
    const pageCount = doc.numPages;
    if (pageCount < 1) throw new PdfFailure("unreadable", "This PDF has no pages.");
    if (pageCount > limits.maxPages) {
      throw new PdfFailure("too_many_pages", `This PDF has ${pageCount} pages. The limit is ${limits.maxPages}.`);
    }
    const metadata = await doc.getMetadata().catch(() => null);
    const info = metadata?.info ?? {};
    const encrypted = Boolean(info.EncryptFilterName);
    const imageOps = /* @__PURE__ */ new Set([
      pdfjs.OPS.paintImageXObject,
      pdfjs.OPS.paintInlineImageXObject,
      pdfjs.OPS.paintImageXObjectRepeat,
      pdfjs.OPS.paintImageMaskXObject
    ]);
    const pages = [];
    const warnings = [];
    const failed = [];
    const cut = [];
    const scanned = [];
    const empty = [];
    for (let pageNo = 1; pageNo <= pageCount; pageNo++) {
      let text = "";
      let lines = [];
      let imageCount = 0;
      let widthPt = 0;
      let heightPt = 0;
      let readable = true;
      try {
        const page = await doc.getPage(pageNo);
        const viewport = page.getViewport({ scale: 1 });
        widthPt = viewport.width;
        heightPt = viewport.height;
        const content = await page.getTextContent({ includeMarkedContent: false, disableNormalization: false });
        lines = itemsToLines(pdfjs, content.items, viewport.transform, viewport.width, viewport.height);
        text = lines.map((l) => l.text).join("\n");
        if (text.length > limits.maxCharsPerPage) {
          let used = 0;
          let keep = 0;
          for (const line of lines) {
            if (used + line.text.length + 1 > limits.maxCharsPerPage) break;
            used += line.text.length + 1;
            keep++;
          }
          lines = lines.slice(0, keep);
          text = lines.map((l) => l.text).join("\n");
          cut.push(pageNo);
        }
        if (text.replace(/\s+/g, "").length < limits.minCharsForTextPage) {
          const ops = await page.getOperatorList();
          imageCount = ops.fnArray.filter((fn) => imageOps.has(fn)).length;
        }
        page.cleanup();
      } catch (error) {
        if (error instanceof PdfFailure) throw error;
        readable = false;
        failed.push(pageNo);
      }
      const charCount = text.replace(/\s+/g, "").length;
      const hasText = charCount >= limits.minCharsForTextPage;
      const looksScanned2 = readable && !hasText && imageCount > 0;
      if (looksScanned2) scanned.push(pageNo);
      else if (readable && !hasText) empty.push(pageNo);
      pages.push({
        pageNo,
        text,
        lines,
        charCount,
        looksScanned: looksScanned2,
        widthPt: Math.round(widthPt * 10) / 10,
        heightPt: Math.round(heightPt * 10) / 10
      });
    }
    const textPages = pages.filter((p) => p.charCount >= limits.minCharsForTextPage).length;
    const looksScanned = scanned.length > 0 && (pageCount - textPages) / pageCount >= 0.8;
    if (scanned.length) {
      warnings.push(
        `${describePages(scanned)} ${scanned.length === 1 ? "has" : "have"} no readable text and ${scanned.length === 1 ? "looks like a scan" : "look like scans"}. Run text recognition or review the content by hand; nothing was read from the image.`
      );
    }
    if (empty.length && empty.length === pageCount) warnings.push("No text was found in this PDF.");
    if (failed.length) warnings.push(`${describePages(failed)} could not be read and ${failed.length === 1 ? "was" : "were"} skipped.`);
    if (cut.length) warnings.push(`${describePages(cut)} had more text than the limit of ${limits.maxCharsPerPage} characters; the rest was left out.`);
    if (encrypted) warnings.push("This PDF carries copy or print restrictions set by its author. The text was still readable.");
    return {
      pageCount,
      pages,
      meta: { title: cleanMeta(info.Title), author: cleanMeta(info.Author), encrypted },
      looksScanned,
      warnings
    };
  } finally {
    await doc.loadingTask.destroy().catch(() => void 0);
  }
}
async function renderPdfPageInWorker(bytes, assets, limits, pageNo, width) {
  const pdfjs = await loadPdfjs();
  const doc = await openDocument(pdfjs, bytes, assets, limits);
  try {
    if (doc.numPages > limits.maxPages) {
      throw new PdfFailure("too_many_pages", `This PDF has ${doc.numPages} pages. The limit is ${limits.maxPages}.`);
    }
    if (!Number.isInteger(pageNo) || pageNo < 1 || pageNo > doc.numPages) {
      throw new PdfFailure("unreadable", `This PDF has no page ${pageNo}. It has ${doc.numPages} ${doc.numPages === 1 ? "page" : "pages"}.`);
    }
    const page = await doc.getPage(pageNo);
    const base = page.getViewport({ scale: 1 });
    const viewport = page.getViewport({ scale: width / base.width });
    const w = Math.round(viewport.width);
    const h = Math.round(viewport.height);
    if (w < 1 || h < 1 || w * h > limits.maxRenderPixels) {
      throw new PdfFailure("too_large", `Page ${pageNo} would render at ${w} x ${h} pixels, which is over the limit.`);
    }
    const factory = doc.canvasFactory;
    const { canvas, context } = factory.create(w, h);
    try {
      await page.render({
        canvas: null,
        canvasContext: context,
        viewport,
        background: "rgb(255,255,255)",
        intent: "print"
      }).promise;
    } catch {
      throw new PdfFailure("unreadable", `Page ${pageNo} of this PDF could not be drawn.`);
    }
    page.cleanup();
    const png = await canvas.encode("png");
    return { png: new Uint8Array(png), width: w, height: h };
  } finally {
    await doc.loadingTask.destroy().catch(() => void 0);
  }
}

// src/server/media/workers/pdf-worker.ts
async function main() {
  const port = parentPort;
  if (!port) throw new Error("pdf-worker must run as a worker thread.");
  const data = workerData;
  let reply;
  const transfer = [];
  try {
    if (data.op === "extract") {
      reply = { ok: true, op: "extract", result: await extractPdfInWorker(data.bytes, data.assets, data.limits) };
    } else {
      const result = await renderPdfPageInWorker(data.bytes, data.assets, data.limits, data.pageNo, data.width);
      reply = { ok: true, op: "render", result };
      transfer.push(result.png.buffer);
    }
  } catch (error) {
    reply = {
      ok: false,
      error: error instanceof PdfFailure ? error.failure : { code: "unreadable", message: "This PDF could not be read. It may be damaged or incomplete." }
    };
  }
  port.postMessage(reply, transfer);
}
void main();
