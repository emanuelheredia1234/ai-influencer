/**
 * The media library: file sniffing, PDF and DOCX text, page images, safe URL fetch, HTML text,
 * captions, zip bundles, the sample product PDF and the video renderer (with presenter clips as
 * scene backgrounds, the soundtrack builder and the clip helpers: see ./video).
 *
 * Pure library: no workspace context, no database, no Next.js imports. It takes bytes and
 * returns bytes or structured data, so scripts, the job worker and route handlers can all use
 * it. Files that people upload and pages they point at are untrusted: the PDF, DOCX and HTML
 * parsers each run in a worker thread with size, time and memory limits, and the text that
 * comes out is data for a person to review.
 */
export { FetchBlockedError, isMediaError, MediaError, type FetchErrorCode, type MediaErrorCode } from './errors';
export { assertUploadAllowed, sniffFile, type FileKind, type SniffResult, type UploadRule } from './sniff';
export { scanUpload, type ScanFinding } from './scan';
export {
  DEFAULT_PDF_LIMITS,
  extractPdf,
  renderPdfPage,
  type PdfExtraction,
  type PdfLimits,
  type PdfLine,
  type PdfPage,
  type PdfTextSpan,
  type RenderedPdfPage,
} from './pdf';
export { assertDecodableImage, cropImage, MAX_IMAGE_BYTES, MAX_IMAGE_PIXELS, readImageSize, type CroppedImage, type ImageSize } from './image';
export { DEFAULT_DOCX_LIMITS, extractDocx, type DocxExtraction, type DocxLimits, type DocxParagraph, type DocxParagraphStyle } from './docx';
export {
  docxSegments,
  htmlSegments,
  MAX_PASTED_TEXT_CHARS,
  normalizeText,
  pdfSegments,
  splitLongText,
  textSegments,
  type LocatedSegment,
  type SegmentOptions,
} from './text';
export { amountToMinor, detectPrices, findPricesInText, parseAmount, type TextPrice } from './prices';
export {
  DEFAULT_FETCH_LIMITS,
  guardedLookup,
  isPublicAddress,
  safeFetch,
  validateUrl,
  type SafeFetchOptions,
  type SafeFetchResult,
  type SafeFetchTestHooks,
} from './fetch';
export { DEFAULT_HTML_LIMITS, extractHtml, type HtmlBlock, type HtmlExtraction, type HtmlExtractOptions, type HtmlLimits } from './html';
export { buildCues, splitCaptionLines, toSrt, toTranscript, toVtt, type CaptionCue, type CaptionScene, type CueOptions } from './captions';
export { sanitizeZipName, zipBuffer, zipDownloadHeaders, zipEntryNames, zipStream, type ZipEntry, type ZipOptions } from './zip';
export { buildSamplePlannerPdf, SAMPLE_PLANNER, type SamplePlannerOptions } from './sample-pdf';
export { FONT_DISPLAY, FONT_FACES, FONT_HAND, FONT_MONO, FONT_SANS } from './fonts';
export { assetsDir, fontsDir, pdfjsDir, workersDir } from './paths';
export * from './video';
