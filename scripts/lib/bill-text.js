/**
 * bill-text.js
 * Turns a bill's LegiScan text document into the plain text the classifier reads,
 * keeps that text within a size limit, and checks a quote against it.
 */

// LegiScan text types that are about the bill rather than the bill itself
// (API manual, "Text Types"): 7 Fiscal Note, 8 Analysis, 12 Veto Message, 13 Veto Response.
const NON_BILL_TEXT_TYPE_IDS = new Set([7, 8, 12, 13]);
const NON_BILL_TEXT_TYPES = /fiscal note|analysis|veto/i;

// The most text sent for one bill, in characters (about 10,000 tokens at 4 characters a
// token). Three limits meet here. Cost: at $1.50 per million input tokens a bill costs at
// most 1.5 cents, half that in a batch. Batch queue: 225 bills at this size are about
// 2.5 million tokens, under the 3 million tokens a Tier 1 account may have enqueued for
// gemini-4-hydrogen. Request size: the same 225 bills are about 10 MB of JSON, under the
// 20 MB an inline batch request may be. A longer bill goes as an excerpt.
const TEXT_CAP_CHARS = 40000;
const EXCERPT_HEAD_CHARS = 6000;
const EXCERPT_WINDOW_CHARS = 1200;
const EXCERPT_GAP = "\n[...]\n";
// How close "person" must be to an AI term for the passage to count.
const NEAR_CHARS = 400;
const MAX_HITS_PER_TERM_GROUP = 400;

// Less than this many letters is a cover sheet or a scan, not a bill.
const MIN_READABLE_LETTERS = 200;
// A quote shorter than this could match almost anywhere.
const EVIDENCE_MIN_LETTERS = 20;
// The newest document, then one older version if the newest cannot be read: an
// enrolled copy is sometimes a scan while the version before it has a text layer.
const MAX_DOCUMENT_ATTEMPTS = 2;
const PDF_TIMEOUT_MS = 60000;
// A document larger than this (LegiScan's text_size, in bytes) is not fetched.
const MAX_DOCUMENT_BYTES = 40 * 1024 * 1024;

const STRONG_TERMS =
  /personhood|legal\s+persons?\b|natural\s+persons?\b|legal\s+personality|legal\s+entit(?:y|ies)|jurid?ical\s+persons?\b|juristic\s+persons?\b|electronic\s+persons?\b|digital\s+persons?\b|sentien\w*|conscious\w*|self[-\s]aware\w*|non[-\s]?human\w*|human\s+beings?\b|member\s+of\s+the\s+public/gi;
const PERSON_TERMS = /\bpersons?\b|\bindividuals?\b|\bhumans?\b/gi;
const AI_TERMS =
  /artificial\s+intelligence|machine\s+learning|autonomous\s+(?:systems?|agents?)|automated\s+(?:decision|systems?)|algorithm\w*|robot\w*|chatbot\w*|generative|language\s+models?/gi;
// Upper case only, so that the word "ai" inside other text is not taken for the abbreviation.
const AI_ABBREVIATION = /\bAI\b|\bA\.I\./g;

function documentRef(doc) {
  return {
    doc_id: doc.doc_id,
    date: doc.date || null,
    type: doc.type || null,
    mime: doc.mime || null,
    url: doc.url || null,
    state_link: doc.state_link || null,
    text_hash: doc.text_hash || null
  };
}

// The bill's own text documents from getBill's `texts`, newest first.
function selectTextDocuments(texts) {
  if (!Array.isArray(texts)) return [];
  return texts
    .filter((doc) => doc && doc.doc_id)
    .filter((doc) => !NON_BILL_TEXT_TYPE_IDS.has(Number(doc.type_id)) && !NON_BILL_TEXT_TYPES.test(String(doc.type || "")))
    .sort(
      (a, b) =>
        String(b.date || "").localeCompare(String(a.date || "")) || Number(b.doc_id) - Number(a.doc_id)
    );
}

// getBillText returns the document base64-encoded in `doc`.
function decodeDocument(payload) {
  const encoded = typeof payload?.doc === "string" ? payload.doc.trim() : "";
  if (!encoded) throw new Error("the document is empty");
  const bytes = Buffer.from(encoded, "base64");
  if (!bytes.length) throw new Error("the document is empty");
  return bytes;
}

const NAMED_ENTITIES = {
  amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " ", ensp: " ", emsp: " ", thinsp: " ",
  sect: "§", para: "¶", mdash: "—", ndash: "–", hellip: "…", bull: "•", middot: "·", shy: "",
  lsquo: "‘", rsquo: "’", ldquo: "“", rdquo: "”", copy: "©", reg: "®", deg: "°",
  frac12: "½", frac14: "¼", frac34: "¾", cent: "¢", times: "×"
};

function decodeEntities(text) {
  return text.replace(/&(#x[0-9a-f]+|#\d+|[a-z][a-z0-9]*);/gi, (whole, name) => {
    if (name[0] === "#") {
      const code = name[1].toLowerCase() === "x" ? parseInt(name.slice(2), 16) : parseInt(name.slice(1), 10);
      return Number.isFinite(code) && code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : whole;
    }
    const known = NAMED_ENTITIES[name.toLowerCase()];
    return known === undefined ? whole : known;
  });
}

// Lines holding only a number are the margin line numbers of a printed bill.
function tidyText(text) {
  return String(text ?? "")
    .replace(/\r\n?|\f/g, "\n")
    .replace(/­/g, "")
    .replace(/[^\S\n]+/g, " ")
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => !/^\d{1,4}$/.test(line))
    .join("\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

// Struck-out text is no longer part of the bill, so it is left out.
function htmlToText(html) {
  const text = String(html ?? "")
    .replace(/<!--[\s\S]*?-->/g, " ")
    .replace(/<(script|style|head|noscript|template|svg)\b[\s\S]*?<\/\1\s*>/gi, " ")
    .replace(/<(strike|s|del)\b[^>]*>[\s\S]*?<\/\1\s*>/gi, " ")
    .replace(/<br\b[^>]*>/gi, "\n")
    .replace(/<\/?(p|div|li|tr|h[1-6]|table|ul|ol|blockquote|pre|section|article|header|footer|dd|dt|center|hr)\b[^>]*>/gi, "\n")
    .replace(/<\/(td|th)\s*>/gi, " ")
    .replace(/<[^>]*>/g, "");
  return tidyText(decodeEntities(text));
}

function decodeHtmlBytes(bytes) {
  const head = bytes.subarray(0, 2048).toString("latin1");
  const declared = /charset\s*=\s*["']?\s*([\w-]+)/i.exec(head)?.[1];
  if (declared && !/^utf-?8$/i.test(declared)) {
    try {
      return new TextDecoder(declared).decode(bytes);
    } catch {
      // An unknown label: read the bytes as UTF-8.
    }
  }
  return bytes.toString("utf8");
}

async function pdfToText(bytes) {
  // unpdf is published as an ES module only.
  const { getDocumentProxy, extractText } = await import("unpdf");
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(`reading the PDF took more than ${PDF_TIMEOUT_MS / 1000} seconds`)), PDF_TIMEOUT_MS);
  });
  const read = (async () => {
    // verbosity 0: PDF.js reports errors only, not a warning for every oddity in a file.
    const pdf = await getDocumentProxy(new Uint8Array(bytes), { isEvalSupported: false, verbosity: 0 });
    try {
      const { text } = await extractText(pdf, { mergePages: true });
      return text;
    } finally {
      await pdf.loadingTask.destroy();
    }
  })();
  try {
    return tidyText(await Promise.race([read, timeout]));
  } finally {
    clearTimeout(timer);
    read.catch(() => {});
  }
}

function documentFormat({ mime, mime_id: mimeId, bytes }) {
  const start = bytes.subarray(0, 1024).toString("latin1");
  if (start.includes("%PDF-")) return "pdf";
  const type = String(mime || "").toLowerCase();
  if (type.includes("pdf") || Number(mimeId) === 2) return "pdf";
  if (type.includes("html") || Number(mimeId) === 1 || /<(!doctype html|html|body|div|p)\b/i.test(start)) return "html";
  if (type.startsWith("text/plain")) return "text";
  return null;
}

const letterCount = (text) => (String(text).match(/\p{L}/gu) || []).length;

// Returns { text } or { unreadable: reason }. HTML, PDF and plain text are read; LegiScan's
// other formats (WordPerfect, MS Word, RTF) are reported as unreadable.
async function documentToText({ mime, mime_id: mimeId, bytes }) {
  const format = documentFormat({ mime, mime_id: mimeId, bytes });
  if (!format) return { unreadable: `unsupported format (${mime || `mime_id ${mimeId ?? "unknown"}`})` };
  let text;
  try {
    if (format === "pdf") text = await pdfToText(bytes);
    else if (format === "html") text = htmlToText(decodeHtmlBytes(bytes));
    else text = tidyText(bytes.toString("utf8"));
  } catch (err) {
    return { unreadable: `could not read the ${format.toUpperCase()} document: ${err.message}` };
  }
  if (letterCount(text) < MIN_READABLE_LETTERS) {
    return { unreadable: `the ${format.toUpperCase()} document has almost no text (a scan without a text layer?)` };
  }
  return { text };
}

function matches(pattern, text) {
  const found = [];
  pattern.lastIndex = 0;
  let match;
  while (found.length < MAX_HITS_PER_TERM_GROUP && (match = pattern.exec(text))) {
    found.push([match.index, match.index + match[0].length]);
    if (match[0].length === 0) pattern.lastIndex += 1;
  }
  return found;
}

function mergeRanges(ranges) {
  const sorted = [...ranges].sort((a, b) => a[0] - b[0]);
  const merged = [];
  sorted.forEach(([start, end]) => {
    const last = merged[merged.length - 1];
    if (last && start <= last[1]) last[1] = Math.max(last[1], end);
    else merged.push([start, end]);
  });
  return merged;
}

const rangesLength = (ranges) => ranges.reduce((sum, [start, end]) => sum + end - start, 0);

// Moves a cut to the nearest whitespace so a passage starts and ends on whole words.
function snap(text, index, direction) {
  let at = Math.max(0, Math.min(text.length, index));
  for (let step = 0; step < 80 && at > 0 && at < text.length && !/\s/.test(text[at]); step += 1) at += direction;
  return at;
}

/**
 * Keeps a bill within maxChars. A bill that fits goes whole. A longer one becomes an
 * excerpt: its beginning, then the passages around the terms that make a bill a
 * search hit, personhood terms first, then "person" close to an AI term, then AI terms.
 * Returns { text, excerpt, total_chars }.
 */
function capBillText(text, options = {}) {
  const full = String(text ?? "");
  const maxChars = options.maxChars ?? TEXT_CAP_CHARS;
  const headChars = Math.min(options.headChars ?? EXCERPT_HEAD_CHARS, maxChars);
  const windowChars = options.windowChars ?? EXCERPT_WINDOW_CHARS;
  if (full.length <= maxChars) return { text: full, excerpt: false, total_chars: full.length };

  const strong = matches(STRONG_TERMS, full);
  const ai = [...matches(AI_TERMS, full), ...matches(AI_ABBREVIATION, full)].sort((a, b) => a[0] - b[0]);
  const personNearAi = matches(PERSON_TERMS, full).filter(([start, end]) =>
    ai.some(([aiStart, aiEnd]) => aiStart <= end + NEAR_CHARS && aiEnd >= start - NEAR_CHARS)
  );

  let kept = [[0, snap(full, headChars, -1) || headChars]];
  for (const [start, end] of [...strong, ...personNearAi, ...ai]) {
    const candidate = [snap(full, start - windowChars, -1), snap(full, end + windowChars, 1)];
    const next = mergeRanges([...kept, candidate]);
    const size = rangesLength(next) + (next.length - 1) * EXCERPT_GAP.length + EXCERPT_GAP.length;
    if (size <= maxChars) kept = next;
  }

  const pieces = kept.map(([start, end]) => full.slice(start, end).trim());
  const endsBeforeTheEnd = kept[kept.length - 1][1] < full.length;
  return {
    text: pieces.join(EXCERPT_GAP) + (endsBeforeTheEnd ? EXCERPT_GAP.trimEnd() : ""),
    excerpt: true,
    total_chars: full.length
  };
}

// Only the letters, lower-cased, with ligatures and accents reduced to plain letters.
// Spacing, line breaks, hyphens at line ends, quote marks and other punctuation fall
// away, and so do digits: a printed bill's margin line numbers land between its words.
function lettersOnly(text) {
  return String(text ?? "").normalize("NFKD").toLowerCase().replace(/[^\p{L}]/gu, "");
}

/**
 * True when `quote` occurs in one of `sources`, compared letter by letter (see
 * lettersOnly). A quote the model shortened with "..." is checked part by part, in
 * order, within the same source.
 */
function findEvidence(quote, sources) {
  const parts = String(quote ?? "")
    .split(/\[?\s*(?:\.{3,}|…)\s*\]?/)
    .map(lettersOnly)
    .filter(Boolean);
  if (parts.join("").length < EVIDENCE_MIN_LETTERS) return false;
  return (Array.isArray(sources) ? sources : [sources]).some((source) => {
    const haystack = lettersOnly(source);
    let from = 0;
    return parts.every((part) => {
      const at = haystack.indexOf(part, from);
      if (at === -1) return false;
      from = at + part.length;
      return true;
    });
  });
}

function titleOnly(unavailable, problems) {
  return { judged_from: "title", text: null, excerpt: false, total_chars: null, document: null, latest: false, unavailable, problems };
}

/**
 * Gets the text the classifier reads for one bill. `texts` is getBill's list.
 *   fetchDocument(doc_id) -> the getBillText payload ({ mime, mime_id, doc, ... })
 *   cached(doc) -> stored plain text for that document, or null
 *   store(doc, text) keeps the plain text of a document that was read
 * Returns the material for the prompt:
 *   { judged_from: "text", text, excerpt, total_chars, document, latest, from_cache, problems }
 *   { judged_from: "title", unavailable: "no_document" | "fetch_failed" | "unreadable", problems, ... }
 * `problems` lists each document that could not be fetched or read.
 */
async function loadBillText(texts, { fetchDocument, cached, store, maxChars } = {}) {
  const candidates = selectTextDocuments(texts);
  if (!candidates.length) return titleOnly("no_document", []);

  const problems = [];
  let unavailable = "unreadable";
  for (const [index, doc] of candidates.slice(0, MAX_DOCUMENT_ATTEMPTS).entries()) {
    let text = cached ? cached(doc) : null;
    const fromCache = typeof text === "string" && text.length > 0;
    if (!fromCache) {
      if (Number(doc.text_size) > MAX_DOCUMENT_BYTES) {
        problems.push({ doc_id: doc.doc_id, problem: "unreadable", message: `the document is ${doc.text_size} bytes, too large to read` });
        unavailable = "unreadable";
        continue;
      }
      let payload;
      try {
        payload = await fetchDocument(doc.doc_id);
      } catch (err) {
        problems.push({ doc_id: doc.doc_id, problem: "fetch_failed", message: err.message });
        unavailable = "fetch_failed";
        break;
      }
      let result;
      try {
        result = await documentToText({
          mime: payload.mime || doc.mime,
          mime_id: payload.mime_id ?? doc.mime_id,
          bytes: decodeDocument(payload)
        });
      } catch (err) {
        result = { unreadable: err.message };
      }
      if (result.unreadable) {
        problems.push({ doc_id: doc.doc_id, problem: "unreadable", message: result.unreadable });
        unavailable = "unreadable";
        continue;
      }
      text = result.text;
      if (store) store(doc, text);
    }
    return {
      judged_from: "text",
      ...capBillText(text, { maxChars }),
      document: documentRef(doc),
      latest: index === 0,
      from_cache: fromCache,
      unavailable: null,
      problems
    };
  }
  return titleOnly(unavailable, problems);
}

module.exports = {
  TEXT_CAP_CHARS,
  EXCERPT_GAP,
  EVIDENCE_MIN_LETTERS,
  MAX_DOCUMENT_ATTEMPTS,
  selectTextDocuments,
  decodeDocument,
  decodeEntities,
  tidyText,
  htmlToText,
  pdfToText,
  documentToText,
  capBillText,
  lettersOnly,
  findEvidence,
  loadBillText
};
