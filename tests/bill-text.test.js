const { test, describe } = require("node:test");
const assert = require("node:assert");
const { makePdf } = require("./fixtures/make-pdf");
const {
  TEXT_CAP_CHARS,
  EXCERPT_GAP,
  EVIDENCE_MIN_LETTERS,
  selectTextDocuments,
  decodeDocument,
  tidyText,
  htmlToText,
  documentToText,
  capBillText,
  findEvidence,
  loadBillText
} = require("../scripts/lib/bill-text");

// A getBill `texts` entry, with the fields of LegiScan's API manual (v1.91, "getBill").
const textEntry = (docId, overrides = {}) => ({
  doc_id: docId,
  date: "2026-01-10",
  type: "Introduced",
  type_id: 1,
  mime: "application/pdf",
  mime_id: 2,
  url: `https://legiscan.com/MD/text/SB181/id/${docId}`,
  state_link: `http://legislature.example/bills/sb0181-${docId}.pdf`,
  text_size: 85467,
  text_hash: `hash-${docId}`,
  ...overrides
});
// A getBillText `text` object: the document comes base64-encoded in `doc`.
const textPayload = (content, overrides = {}) => ({
  doc_id: 1,
  bill_id: 2,
  date: "2026-01-10",
  type: "Introduced",
  type_id: 1,
  mime: "text/html",
  mime_id: 1,
  text_size: Buffer.byteLength(content),
  text_hash: "x",
  doc: Buffer.from(content).toString("base64"),
  ...overrides
});

const PROVISION = "An artificial intelligence system shall not be granted the status of a legal person under the laws of this state.";
const FILLER = "The department shall adopt rules to carry out this section and shall report to the legislature each year on its work. ";
const billHtml = `<html><head><title>SB 181</title><style>p { color: red }</style></head><body>
<h1>SENATE BILL 181</h1>
<p>SECTION&nbsp;1. ${PROVISION}</p>
<p>SECTION 2. A court of this state shall not recognize such a system as a person, &sect; 3 notwithstanding.</p>
<p>${FILLER}</p></body></html>`;

// Lines short enough to fit the page of the PDF fixture.
const PDF_LINES = [
  "SECTION 1. An artificial intelligence system shall not be granted the status of",
  "a legal person under the laws of this state.",
  "SECTION 2. The department shall adopt rules to carry out this section and shall",
  "report to the legislature each year on its work. The department shall adopt",
  "rules to carry out this section and shall report to the legislature each year."
];

describe("bill text", () => {
  describe("selectTextDocuments", () => {
    test("should order the bill's documents newest first", () => {
      const texts = [
        textEntry(10, { date: "2026-01-10", type: "Introduced" }),
        textEntry(30, { date: "2026-03-02", type: "Enrolled", type_id: 5 }),
        textEntry(20, { date: "2026-02-01", type: "Amended", type_id: 3 })
      ];
      assert.deepStrictEqual(selectTextDocuments(texts).map((doc) => doc.doc_id), [30, 20, 10]);
    });

    test("should break a tie on the date with the higher doc_id, and put undated documents last", () => {
      const texts = [textEntry(5, { date: "" }), textEntry(11), textEntry(12)];
      assert.deepStrictEqual(selectTextDocuments(texts).map((doc) => doc.doc_id), [12, 11, 5]);
    });

    test("should leave out fiscal notes, analyses and veto documents, which are not the bill", () => {
      const texts = [
        textEntry(10),
        textEntry(40, { date: "2026-04-01", type: "Fiscal Note", type_id: 7 }),
        textEntry(41, { date: "2026-04-02", type: "Analysis", type_id: 8 }),
        textEntry(42, { date: "2026-04-03", type: "Veto Message", type_id: 12 }),
        textEntry(43, { date: "2026-04-04", type: "Veto Response" })
      ];
      assert.deepStrictEqual(selectTextDocuments(texts).map((doc) => doc.doc_id), [10]);
    });

    test("should return nothing when the bill has no documents", () => {
      assert.deepStrictEqual(selectTextDocuments([]), []);
      assert.deepStrictEqual(selectTextDocuments(undefined), []);
      assert.deepStrictEqual(selectTextDocuments([{ date: "2026-01-01" }, null]), []);
    });
  });

  describe("decodeDocument", () => {
    test("should decode the base64 document", () => {
      assert.strictEqual(decodeDocument(textPayload("<p>Héllo §</p>")).toString("utf8"), "<p>Héllo §</p>");
    });

    test("should reject a payload without a document", () => {
      assert.throws(() => decodeDocument({}), /empty/);
      assert.throws(() => decodeDocument({ doc: "   " }), /empty/);
      assert.throws(() => decodeDocument(null), /empty/);
    });
  });

  describe("htmlToText", () => {
    test("should keep the words and drop markup, scripts, styles and the head", () => {
      const text = htmlToText(billHtml);
      assert.match(text, /^SENATE BILL 181\n/);
      assert.ok(text.includes(`SECTION 1. ${PROVISION}`));
      assert.ok(text.includes("§ 3 notwithstanding."));
      assert.doesNotMatch(text, /<|color: red|SB 181/);
    });

    test("should put block elements on their own lines and join inline ones", () => {
      assert.strictEqual(htmlToText("<div>one</div><div>two<br>three</div><p>per<b>son</b>hood</p>"), "one\n\ntwo\nthree\n\npersonhood");
    });

    test("should leave out struck-out text, which is no longer part of the bill", () => {
      const text = htmlToText('<p>AI is <strike>a person</strike><del>maybe</del><s>x</s> <span>not a person</span>.</p>');
      assert.strictEqual(text, "AI is not a person.");
    });

    test("should decode named and numeric entities", () => {
      assert.strictEqual(htmlToText("&ldquo;person&rdquo; &amp; &#167;&#x31; &unknown;"), "“person” & §1 &unknown;");
    });
  });

  describe("tidyText", () => {
    test("should drop margin line numbers and collapse spacing", () => {
      const raw = "  Section 1.\t An AI \r\n1\r\n\r\n\r\n\r\nis not a per­son.  \n 22 \n2026 was the year";
      assert.strictEqual(tidyText(raw), "Section 1. An AI\n\nis not a person.\n2026 was the year");
    });
  });

  describe("documentToText", () => {
    test("should read an HTML document", async () => {
      const result = await documentToText({ mime: "text/html", mime_id: 1, bytes: Buffer.from(billHtml) });
      assert.ok(result.text.includes(PROVISION));
    });

    test("should read an HTML document in the character set it declares", async () => {
      const html = `<html><head><meta charset="windows-1252"></head><body><p>§ 5 – “person” ${FILLER.repeat(3)}</p></body></html>`;
      const bytes = Buffer.from(html.replace("§", "\xa7").replace("–", "\x96").replace("“", "\x93").replace("”", "\x94"), "latin1");
      const result = await documentToText({ mime: "text/html", mime_id: 1, bytes });
      assert.match(result.text, /^§ 5 – “person” The department/);
    });

    test("should read the text layer of a PDF, without its margin line numbers", async () => {
      const pdf = makePdf([
        "HOUSE BILL 1 (as introduced)",
        "1",
        "SECTION 1. Notwithstanding any other provision of law, an artificial intelli-",
        "2",
        "gence system shall not be granted the status of a legal person under the laws",
        "3",
        "of this state, and a court shall not recognize such a system as a person.",
        "4",
        "SECTION 2. This act takes effect on the first day of the month after it passes,",
        "5",
        "and applies to every agency, court and political subdivision of this state."
      ]);
      const result = await documentToText({ mime: "application/pdf", mime_id: 2, bytes: pdf });
      assert.strictEqual(
        result.text,
        [
          "HOUSE BILL 1 (as introduced)",
          "SECTION 1. Notwithstanding any other provision of law, an artificial intelli-",
          "gence system shall not be granted the status of a legal person under the laws",
          "of this state, and a court shall not recognize such a system as a person.",
          "SECTION 2. This act takes effect on the first day of the month after it passes,",
          "and applies to every agency, court and political subdivision of this state."
        ].join("\n")
      );
    });

    test("should tell a PDF by its content when the declared type is wrong", async () => {
      const pdf = makePdf(PDF_LINES);
      const result = await documentToText({ mime: "text/html", mime_id: 1, bytes: pdf });
      assert.ok(result.text.includes("The department shall adopt rules"));
    });

    test("should report a PDF without a text layer as unreadable", async () => {
      const result = await documentToText({ mime: "application/pdf", mime_id: 2, bytes: makePdf([]) });
      assert.match(result.unreadable, /almost no text/);
      assert.strictEqual(result.text, undefined);
    });

    test("should report a broken PDF as unreadable", async () => {
      const result = await documentToText({ mime: "application/pdf", mime_id: 2, bytes: Buffer.from("%PDF-1.4 this is not a PDF") });
      assert.match(result.unreadable, /could not read the PDF document/);
    });

    test("should report formats it does not read as unreadable", async () => {
      const word = await documentToText({ mime: "application/msword", mime_id: 4, bytes: Buffer.from([0xd0, 0xcf, 0x11, 0xe0, 1, 2, 3]) });
      assert.match(word.unreadable, /unsupported format \(application\/msword\)/);
      const rtf = await documentToText({ mime: "application/rtf", mime_id: 5, bytes: Buffer.from("{\\rtf1 hello}") });
      assert.match(rtf.unreadable, /unsupported format/);
    });

    test("should report a document with next to no text as unreadable", async () => {
      const result = await documentToText({ mime: "text/html", mime_id: 1, bytes: Buffer.from("<html><body><img src='scan.png'> Page 1</body></html>") });
      assert.match(result.unreadable, /almost no text/);
    });
  });

  describe("capBillText", () => {
    test("should pass a bill that fits unchanged", () => {
      const text = `${PROVISION}\n${FILLER}`;
      assert.deepStrictEqual(capBillText(text), { text, excerpt: false, total_chars: text.length });
      const atTheLimit = "a".repeat(TEXT_CAP_CHARS);
      assert.strictEqual(capBillText(atTheLimit).excerpt, false);
    });

    test("should cut a long bill to its beginning and the passages around the search terms", () => {
      const beginning = `AN ACT concerning appropriations for the fiscal year. ${FILLER}`;
      const middle = `SECTION 400. ${PROVISION}`;
      const functional = "SECTION 800. In this chapter the word person, as it applies to a licensed nurse, does not include artificial intelligence.";
      const text = [beginning, FILLER.repeat(600), middle, FILLER.repeat(600), functional, FILLER.repeat(600), "THE LAST WORDS OF THE BILL."].join("\n");
      assert.ok(text.length > 200000);

      const capped = capBillText(text);
      assert.strictEqual(capped.excerpt, true);
      assert.strictEqual(capped.total_chars, text.length);
      assert.ok(capped.text.length <= TEXT_CAP_CHARS, `excerpt is ${capped.text.length} characters`);
      assert.ok(capped.text.startsWith("AN ACT concerning appropriations"));
      assert.ok(capped.text.includes(middle), "the passage with personhood terms is kept");
      assert.ok(capped.text.includes(functional), "the passage where person sits near an AI term is kept");
      assert.ok(!capped.text.includes("THE LAST WORDS"), "the rest is left out");
      assert.ok(capped.text.includes(EXCERPT_GAP), "gaps are marked");
      assert.ok(capped.text.endsWith("[...]"), "and so is the cut at the end");
    });

    test("should keep to a smaller limit when given one, personhood terms first", () => {
      const text = [FILLER.repeat(40), "Machine learning tools are used by the department.", FILLER.repeat(40), PROVISION, FILLER.repeat(40)].join("\n");
      const capped = capBillText(text, { maxChars: 1500, headChars: 300, windowChars: 200 });
      assert.ok(capped.text.length <= 1500);
      assert.ok(capped.text.includes(PROVISION));
    });

    test("should still return the beginning when no term is found", () => {
      const capped = capBillText(FILLER.repeat(1000));
      assert.strictEqual(capped.excerpt, true);
      assert.ok(capped.text.length <= TEXT_CAP_CHARS);
      assert.ok(capped.text.startsWith("The department shall adopt rules"));
    });
  });

  describe("findEvidence", () => {
    const text = `SECTION 1. Notwithstanding any other provision of law, an artificial intelli-\ngence system shall not be granted the status of a “legal person” under the laws\n14 of this state.`;

    test("should find a quote that is in the text", () => {
      assert.strictEqual(findEvidence("shall not be granted the status of a", text), true);
    });

    test("should not find a quote that is not in the text", () => {
      assert.strictEqual(findEvidence("an artificial intelligence system shall be granted the status of a legal person", text), false);
      assert.strictEqual(findEvidence("artificial intelligence is sentient and has the rights of a natural person", text), false);
    });

    test("should look past spacing, line breaks, hyphenation at a line end, and case", () => {
      assert.strictEqual(findEvidence("an  artificial intelligence system\nshall not be granted", text), true);
      assert.strictEqual(findEvidence("AN ARTIFICIAL INTELLIGENCE SYSTEM SHALL NOT BE GRANTED", text), true);
    });

    test("should look past the kind of quote marks and other punctuation", () => {
      assert.strictEqual(findEvidence("the status of a \"legal person\" under the laws", text), true);
      assert.strictEqual(findEvidence("the status of a 'legal person' under the laws", text), true);
      assert.strictEqual(findEvidence("the status of a legal person, under the laws", text), true);
    });

    test("should look past margin line numbers that sit between the words", () => {
      assert.strictEqual(findEvidence("a legal person under the laws of this state", text), true);
      const glued = "entity may not grant legal personhood to, or recognize legal7\npersonhood in, any:8\n(a) Artificial intelligence;9";
      assert.strictEqual(findEvidence("may not grant legal personhood to, or recognize legal personhood in, any: (a) Artificial intelligence", glued), true);
    });

    test("should accept a quote shortened with an ellipsis only when its parts appear in order", () => {
      assert.strictEqual(findEvidence("an artificial intelligence system ... legal person under the laws", text), true);
      assert.strictEqual(findEvidence("…an artificial intelligence system shall not be granted […] under the laws of this state", text), true);
      assert.strictEqual(findEvidence("legal person under the laws ... an artificial intelligence system", text), false);
    });

    test("should reject an empty or very short quote", () => {
      assert.strictEqual(findEvidence("", text), false);
      assert.strictEqual(findEvidence(undefined, text), false);
      assert.strictEqual(findEvidence("legal person", text), false);
      assert.ok("legal person".length < EVIDENCE_MIN_LETTERS);
    });

    test("should look in each source on its own, never across two", () => {
      assert.strictEqual(findEvidence("prohibits the granting of personhood to artificial intelligence", ["Technology; personhood", "An Act prohibiting the granting of personhood to artificial intelligence"]), false);
      assert.strictEqual(findEvidence("prohibiting the granting of personhood to artificial intelligence", ["Technology; personhood", "An Act prohibiting the granting of personhood to artificial intelligence"]), true);
      assert.strictEqual(findEvidence("shall not be granted personhood by this state", ["a system shall not be granted", "personhood by this state"]), false);
    });
  });

  describe("loadBillText", () => {
    const fetchFrom = (documents, calls = []) => async (docId) => {
      calls.push(docId);
      if (!(docId in documents)) throw new Error(`LegiScan getBillText error for document ${docId}`);
      return documents[docId];
    };

    test("should fetch the newest document once and return its text", async () => {
      const calls = [];
      const texts = [textEntry(10, { mime: "text/html", mime_id: 1 }), textEntry(20, { date: "2026-02-01", type: "Amended", mime: "text/html", mime_id: 1 })];
      const material = await loadBillText(texts, { fetchDocument: fetchFrom({ 20: textPayload(billHtml) }, calls) });
      assert.deepStrictEqual(calls, [20]);
      assert.strictEqual(material.judged_from, "text");
      assert.ok(material.text.includes(PROVISION));
      assert.strictEqual(material.excerpt, false);
      assert.strictEqual(material.latest, true);
      assert.strictEqual(material.unavailable, null);
      assert.deepStrictEqual(material.problems, []);
      assert.deepStrictEqual(material.document, {
        doc_id: 20,
        date: "2026-02-01",
        type: "Amended",
        mime: "text/html",
        url: "https://legiscan.com/MD/text/SB181/id/20",
        state_link: "http://legislature.example/bills/sb0181-20.pdf",
        text_hash: "hash-20"
      });
    });

    test("should read a PDF document", async () => {
      const pdf = makePdf(PDF_LINES);
      const payload = textPayload("", { mime: "application/pdf", mime_id: 2, doc: pdf.toString("base64") });
      const material = await loadBillText([textEntry(10)], { fetchDocument: fetchFrom({ 10: payload }) });
      assert.strictEqual(material.judged_from, "text");
      assert.ok(material.text.startsWith(PDF_LINES[0]));
      assert.strictEqual(findEvidence(PROVISION, material.text), true);
    });

    test("should say there is no document when the bill has none", async () => {
      const calls = [];
      const material = await loadBillText([], { fetchDocument: fetchFrom({}, calls) });
      assert.deepStrictEqual(calls, []);
      assert.strictEqual(material.judged_from, "title");
      assert.strictEqual(material.unavailable, "no_document");
      assert.strictEqual(material.text, null);
      assert.deepStrictEqual(material.problems, []);
    });

    test("should fall back to the title when the fetch fails, without spending a second query", async () => {
      const calls = [];
      const material = await loadBillText([textEntry(10), textEntry(20, { date: "2026-02-01" })], { fetchDocument: fetchFrom({}, calls) });
      assert.deepStrictEqual(calls, [20]);
      assert.strictEqual(material.judged_from, "title");
      assert.strictEqual(material.unavailable, "fetch_failed");
      assert.deepStrictEqual(material.problems, [{ doc_id: 20, problem: "fetch_failed", message: "LegiScan getBillText error for document 20" }]);
    });

    test("should try the version before when the newest is a scan, and say so", async () => {
      const calls = [];
      const scan = textPayload("", { mime: "application/pdf", mime_id: 2, doc: makePdf([]).toString("base64") });
      const texts = [textEntry(10, { mime: "text/html", mime_id: 1 }), textEntry(20, { date: "2026-02-01", type: "Enrolled" }), textEntry(5, { date: "2025-12-01" })];
      const material = await loadBillText(texts, { fetchDocument: fetchFrom({ 20: scan, 10: textPayload(billHtml) }, calls) });
      assert.deepStrictEqual(calls, [20, 10]);
      assert.strictEqual(material.judged_from, "text");
      assert.strictEqual(material.latest, false);
      assert.strictEqual(material.document.doc_id, 10);
      assert.strictEqual(material.problems.length, 1);
      assert.strictEqual(material.problems[0].doc_id, 20);
      assert.strictEqual(material.problems[0].problem, "unreadable");
    });

    test("should give up after two unreadable documents", async () => {
      const calls = [];
      const word = textPayload("binary", { mime: "application/msword", mime_id: 4 });
      const texts = [textEntry(10), textEntry(20, { date: "2026-02-01" }), textEntry(30, { date: "2026-03-01" })];
      const material = await loadBillText(texts, { fetchDocument: fetchFrom({ 10: word, 20: word, 30: word }, calls) });
      assert.deepStrictEqual(calls, [30, 20]);
      assert.strictEqual(material.judged_from, "title");
      assert.strictEqual(material.unavailable, "unreadable");
      assert.deepStrictEqual(material.problems.map((item) => item.problem), ["unreadable", "unreadable"]);
    });

    test("should not fetch a document that is stored already, and should store one it reads", async () => {
      const calls = [];
      const stored = new Map();
      const options = {
        fetchDocument: fetchFrom({ 10: textPayload(billHtml) }, calls),
        cached: (doc) => stored.get(`${doc.doc_id}:${doc.text_hash}`) ?? null,
        store: (doc, text) => stored.set(`${doc.doc_id}:${doc.text_hash}`, text)
      };
      const first = await loadBillText([textEntry(10)], options);
      assert.strictEqual(first.from_cache, false);
      const second = await loadBillText([textEntry(10)], options);
      assert.strictEqual(second.from_cache, true);
      assert.strictEqual(second.text, first.text);
      assert.deepStrictEqual(calls, [10]);
      // The same doc_id with another hash is another document.
      await loadBillText([textEntry(10, { text_hash: "changed" })], options);
      assert.deepStrictEqual(calls, [10, 10]);
    });

    test("should cut a long document to an excerpt and say so", async () => {
      const html = `<html><body><p>${FILLER.repeat(500)}</p><p>${PROVISION}</p><p>${FILLER.repeat(500)}</p></body></html>`;
      const material = await loadBillText([textEntry(10)], { fetchDocument: fetchFrom({ 10: textPayload(html) }) });
      assert.strictEqual(material.excerpt, true);
      assert.ok(material.text.length <= TEXT_CAP_CHARS);
      assert.ok(material.total_chars > 100000);
      assert.ok(material.text.includes(PROVISION));
    });

    test("should not fetch a document too large to read", async () => {
      const calls = [];
      const material = await loadBillText([textEntry(10, { text_size: 80 * 1024 * 1024 })], { fetchDocument: fetchFrom({}, calls) });
      assert.deepStrictEqual(calls, []);
      assert.strictEqual(material.unavailable, "unreadable");
      assert.match(material.problems[0].message, /too large/);
    });
  });
});
