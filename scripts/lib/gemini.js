/**
 * gemini.js
 * Pure helpers for building Gemini classification requests and reading the
 * responses, for both direct generateContent calls and Batch API jobs.
 */

const { extractJson, normalizeCategory } = require("./personhood-logic");

// The prompt carries no status fields: LegiScan decides a bill's stage and
// billEntry() puts it in front of the summary. A summary written from the
// status (HB3546 in the Dec 2026 run: "is active legislation" on a dead bill)
// contradicts that label.
function buildClassificationPrompt(bill) {
  return [
    "Classify this bill for AI personhood tracking.",
    "Return a compact JSON object with keys:",
    "relevant (boolean),",
    "category (one of ENACTED_ANTI_PERSONHOOD, FUNCTIONAL_REGULATION, PENDING_LEGISLATION, FAILED_ATTEMPTS, NO_SPECIFIC_ACTION),",
    "summary (one sentence, plain text),",
    "reason (short).",
    "",
    "Relevant bills must discuss artificial intelligence personhood (granting or denying legal personhood, sentience, or human-equivalent rights/duties) or functionally regulate AI in ways that implicitly settle personhood (e.g., restricting licensed titles to humans).",
    "Ignore biological/abortion personhood bills.",
    "",
    "The category records what kind of bill this is. ENACTED_ANTI_PERSONHOOD, PENDING_LEGISLATION and FAILED_ATTEMPTS all mean a bill that denies or limits AI personhood; any of the three is fine, because the bill's stage is taken from LegiScan, not from you.",
    "",
    "The summary says what the bill does, in the style of a legislative digest: start with a present-tense verb (for example \"Provides that artificial intelligence systems cannot be granted legal personhood.\").",
    "Do not repeat the state or bill number. Do not say whether the bill is active, pending, introduced, passed, signed, enacted, vetoed, failed or dead; the tracker adds the stage itself.",
    "",
    `Bill data: ${JSON.stringify({
      state: bill.state,
      bill_number: bill.bill_number,
      title: bill.title,
      description: bill.description,
      url: bill.url
    })}`
  ].join("\n");
}

// The thinking levels gemini-4-hydrogen accepts on generateContent (Google's model
// guide, read 2026-12-10). HIGH is its default. MINIMAL, which older models took,
// gets an HTTP 400. The same list is applied to every gemini-4-* model name, though
// Google's notes say some of them (Carbon, Argon) stop at HIGH.
const GEMINI_4_THINKING_LEVELS = ["LOW", "MEDIUM", "HIGH", "XHIGH"];

// Returns the thinking level to send for a model, or "" to leave the model's default.
// For a gemini-4-* model the level must be LOW, MEDIUM, HIGH or XHIGH (any case) or
// empty; anything else throws, so a typo stops the run before the first request.
// Other model names take the level as given, with no check.
function resolveThinkingLevel(model, level) {
  if (!/^gemini-4-/i.test(String(model ?? "").trim())) return level ?? "";
  const wanted = String(level ?? "").trim().toUpperCase();
  if (!wanted || GEMINI_4_THINKING_LEVELS.includes(wanted)) return wanted;
  throw new Error(
    `Thinking level "${level}" is not valid for ${model}: set GEMINI_THINKING_LEVEL to ` +
      `${GEMINI_4_THINKING_LEVELS.join(", ")}, or leave it empty for the model's default`
  );
}

// thinkingLevel is sent in upper case; an empty value leaves thinking at the model's
// default. See resolveThinkingLevel for the levels a model accepts.
function buildGenerateContentRequest(prompt, thinkingLevel) {
  const request = { contents: [{ parts: [{ text: prompt }] }] };
  if (thinkingLevel) {
    request.generationConfig = {
      thinkingConfig: { thinkingLevel: String(thinkingLevel).toUpperCase() }
    };
  }
  return request;
}

function parseClassification(response) {
  const candidate = response?.candidates?.[0];
  const rawText =
    candidate?.content?.parts
      ?.filter((part) => !part.thought)
      .map((part) => part.text)
      .join("") || "";
  if (!rawText.trim()) {
    // finishReason says why: MAX_TOKENS, SAFETY, RECITATION and so on.
    throw new Error(`Gemini reply has no text (finishReason: ${candidate?.finishReason || "not given"})`);
  }
  const parsed = JSON.parse(extractJson(rawText));
  if (typeof parsed.relevant !== "boolean") {
    throw new Error(`Gemini reply must set relevant to true or false, got ${JSON.stringify(parsed.relevant)}`);
  }
  return {
    relevant: parsed.relevant,
    category: normalizeCategory(parsed.category),
    summary: parsed.summary || "",
    reason: parsed.reason || ""
  };
}

// Token counts for a run, added up from the usageMetadata of each Gemini reply:
//   input_tokens     promptTokenCount
//   output_tokens    candidatesTokenCount (the answer itself, without thinking)
//   thinking_tokens  thoughtsTokenCount (billed at the output price)
//   total_tokens     totalTokenCount
// requests counts every reply received, usable or not, because each one was billed.
function newUsageTotals() {
  return {
    requests: 0,
    input_tokens: 0,
    output_tokens: 0,
    thinking_tokens: 0,
    total_tokens: 0,
    requests_without_usage: 0
  };
}

const tokenCount = (value) => (Number.isFinite(Number(value)) && Number(value) > 0 ? Number(value) : 0);

// Adds one reply to the totals. A reply that reports no token counts goes into
// requests_without_usage and leaves the token totals alone: unknown is not zero.
// A count that a reply leaves out (thoughtsTokenCount, when there was no thinking) is zero.
function addUsage(totals, response) {
  totals.requests += 1;
  const usage = response?.usageMetadata;
  const input = tokenCount(usage?.promptTokenCount);
  const output = tokenCount(usage?.candidatesTokenCount);
  const thinking = tokenCount(usage?.thoughtsTokenCount);
  const total = tokenCount(usage?.totalTokenCount) || input + output + thinking;
  if (!total) {
    totals.requests_without_usage += 1;
    return totals;
  }
  totals.input_tokens += input;
  totals.output_tokens += output;
  totals.thinking_tokens += thinking;
  totals.total_tokens += total;
  return totals;
}

function buildBatchBody(requests, displayName) {
  return {
    batch: {
      display_name: displayName,
      input_config: {
        requests: {
          requests: requests.map(({ key, request }) => ({
            request,
            metadata: { key: String(key) }
          }))
        }
      }
    }
  };
}

// The live REST API returns BATCH_STATE_* (checked 2026-11-03) while the docs show
// JOB_STATE_*, so match on the suffix. `done` is absent, not false, while running.
function readBatchStatus(operation) {
  const state = operation?.metadata?.state || "";
  const failed = /_(FAILED|CANCELLED|EXPIRED)$/.test(state) || Boolean(operation?.error);
  const succeeded = /_SUCCEEDED$/.test(state) || (operation?.done === true && !failed);
  return { state, done: operation?.done === true || succeeded || failed, succeeded: succeeded && !failed };
}

function readBatchResults(operation) {
  const container =
    operation?.response?.inlinedResponses ?? operation?.metadata?.output?.inlinedResponses;
  if (!container) {
    if (operation?.response?.responsesFile) {
      throw new Error("Gemini batch returned a results file; only inline results are supported");
    }
    return [];
  }
  const items = Array.isArray(container) ? container : container.inlinedResponses || [];
  return items.map((item, index) => ({
    key: item.metadata?.key ?? null,
    index,
    response: item.response,
    error: item.error
  }));
}

module.exports = {
  GEMINI_4_THINKING_LEVELS,
  buildClassificationPrompt,
  resolveThinkingLevel,
  buildGenerateContentRequest,
  parseClassification,
  newUsageTotals,
  addUsage,
  buildBatchBody,
  readBatchStatus,
  readBatchResults
};
