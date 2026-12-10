const { test, describe } = require("node:test");
const assert = require("node:assert");
const {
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
} = require("../scripts/lib/gemini");

const modelReply = (text) => ({ candidates: [{ content: { parts: [{ text }] } }] });

describe("Gemini helpers", () => {
  describe("buildClassificationPrompt", () => {
    test("should include the bill data but no status, so the summary cannot echo it", () => {
      const prompt = buildClassificationPrompt({
        state: "OK",
        bill_number: "HB3546",
        title: "Technology; personhood; artificial intelligence; effective date.",
        description: "AI personhood",
        status: 2,
        status_date: "2026-03-24",
        completed: 0,
        history: [{ action: "Introduced" }, { action: "Placed on General Order" }]
      });
      assert.match(prompt, /"bill_number":"HB3546"/);
      assert.match(prompt, /"description":"AI personhood"/);
      assert.doesNotMatch(prompt, /"status"|"status_date"|"completed"|"last_action"/);
      assert.doesNotMatch(prompt, /General Order/);
      assert.match(prompt, /Do not say whether the bill is active, pending/);
    });
  });

  describe("resolveThinkingLevel", () => {
    test("should accept the four Gemini 4 levels in any case and return them in upper case", () => {
      assert.deepStrictEqual(GEMINI_4_THINKING_LEVELS, ["LOW", "MEDIUM", "HIGH", "XHIGH"]);
      for (const level of GEMINI_4_THINKING_LEVELS) {
        assert.strictEqual(resolveThinkingLevel("gemini-4-hydrogen", level), level);
        assert.strictEqual(resolveThinkingLevel("gemini-4-hydrogen", level.toLowerCase()), level);
      }
      assert.strictEqual(resolveThinkingLevel("gemini-4-hydrogen", " xHigh "), "XHIGH");
      // The rule covers every gemini-4-* name, not only the default model.
      assert.strictEqual(resolveThinkingLevel("gemini-4-other", "medium"), "MEDIUM");
      assert.throws(() => resolveThinkingLevel("gemini-4-other", "MINIMAL"), /not valid for gemini-4-other/);
    });

    test("should accept an empty value as the model's default", () => {
      for (const empty of ["", "  ", undefined, null]) {
        assert.strictEqual(resolveThinkingLevel("gemini-4-hydrogen", empty), "");
      }
      assert.strictEqual(buildGenerateContentRequest("hi", resolveThinkingLevel("gemini-4-hydrogen", "")).generationConfig, undefined);
    });

    test("should reject anything else for a Gemini 4 model, naming the value and the model", () => {
      for (const bad of ["MINIMAL", "minimal", "HIHG", "X-HIGH", "none", "0", "16384"]) {
        assert.throws(
          () => resolveThinkingLevel("gemini-4-hydrogen", bad),
          (err) => err.message.includes(`"${bad}"`) && /gemini-4-hydrogen/.test(err.message) && /LOW, MEDIUM, HIGH, XHIGH/.test(err.message),
          bad
        );
      }
    });

    test("should pass the level through unchanged for other models", () => {
      assert.strictEqual(resolveThinkingLevel("gemini-3.8-flash", "MINIMAL"), "MINIMAL");
      assert.strictEqual(resolveThinkingLevel("gemini-3.8-flash", "high"), "high");
      assert.strictEqual(resolveThinkingLevel("gemini-2.5-pro", ""), "");
      assert.strictEqual(resolveThinkingLevel("gemini-2.5-pro", undefined), "");
      assert.strictEqual(resolveThinkingLevel("some-other-model", "anything"), "anything");
    });
  });

  describe("buildGenerateContentRequest", () => {
    test("should set the thinking level in upper case", () => {
      const request = buildGenerateContentRequest("hi", "high");
      assert.deepStrictEqual(request.generationConfig, { thinkingConfig: { thinkingLevel: "HIGH" } });
      assert.strictEqual(request.contents[0].parts[0].text, "hi");
    });

    test("should leave out generationConfig when no thinking level is given", () => {
      assert.strictEqual(buildGenerateContentRequest("hi", "").generationConfig, undefined);
    });
  });

  describe("parseClassification", () => {
    test("should parse a fenced JSON reply", () => {
      const reply = modelReply('```json\n{"relevant": true, "category": "pending", "summary": "S", "reason": "R"}\n```');
      assert.deepStrictEqual(parseClassification(reply), {
        relevant: true,
        category: "PENDING_LEGISLATION",
        summary: "S",
        reason: "R"
      });
    });

    test("should ignore thought parts", () => {
      const reply = {
        candidates: [{ content: { parts: [{ thought: true, text: "{not json" }, { text: '{"relevant": false}' }] } }]
      };
      assert.strictEqual(parseClassification(reply).relevant, false);
    });

    test("should throw when there is no JSON", () => {
      assert.throws(() => parseClassification(modelReply("no idea")));
    });

    test("should name the finish reason when the reply has no text", () => {
      const cutOff = { candidates: [{ finishReason: "MAX_TOKENS", content: { parts: [{ thought: true, text: "thinking..." }] } }] };
      assert.throws(() => parseClassification(cutOff), /no text \(finishReason: MAX_TOKENS\)/);
      const blocked = { candidates: [{ finishReason: "SAFETY" }] };
      assert.throws(() => parseClassification(blocked), /no text \(finishReason: SAFETY\)/);
      const blank = { candidates: [{ finishReason: "STOP", content: { parts: [{ text: "  \n" }] } }] };
      assert.throws(() => parseClassification(blank), /no text \(finishReason: STOP\)/);
    });

    test("should still say so when an empty reply carries no finish reason", () => {
      assert.throws(() => parseClassification({}), /no text \(finishReason: not given\)/);
      assert.throws(() => parseClassification({ candidates: [] }), /no text \(finishReason: not given\)/);
    });

    test("should reject a relevant value that is not a boolean", () => {
      assert.throws(() => parseClassification(modelReply('{"relevant": "false"}')), /true or false/);
      assert.throws(() => parseClassification(modelReply('{"category": "pending"}')), /true or false/);
    });
  });

  describe("addUsage", () => {
    const usage = (usageMetadata) => ({ ...modelReply("{}"), usageMetadata });

    test("should start from zero", () => {
      assert.deepStrictEqual(newUsageTotals(), {
        requests: 0,
        input_tokens: 0,
        output_tokens: 0,
        thinking_tokens: 0,
        total_tokens: 0,
        requests_without_usage: 0
      });
    });

    test("should add up the counts of each reply, with thinking apart from output", () => {
      const totals = newUsageTotals();
      addUsage(totals, usage({ promptTokenCount: 1964, candidatesTokenCount: 797, thoughtsTokenCount: 2001, totalTokenCount: 4762 }));
      addUsage(totals, usage({ promptTokenCount: 100, candidatesTokenCount: 20, thoughtsTokenCount: 300, totalTokenCount: 420 }));
      assert.deepStrictEqual(totals, {
        requests: 2,
        input_tokens: 2064,
        output_tokens: 817,
        thinking_tokens: 2301,
        total_tokens: 5182,
        requests_without_usage: 0
      });
    });

    test("should read a count the reply leaves out as zero", () => {
      const totals = addUsage(newUsageTotals(), usage({ promptTokenCount: 50, candidatesTokenCount: 10, totalTokenCount: 60 }));
      assert.strictEqual(totals.thinking_tokens, 0);
      assert.strictEqual(totals.total_tokens, 60);
      assert.strictEqual(totals.requests_without_usage, 0);
    });

    test("should count a reply without token counts apart, not as zero tokens", () => {
      const totals = newUsageTotals();
      addUsage(totals, usage({ promptTokenCount: 50, candidatesTokenCount: 10, totalTokenCount: 60 }));
      addUsage(totals, modelReply("{}"));
      addUsage(totals, usage({}));
      addUsage(totals, undefined);
      assert.deepStrictEqual(totals, {
        requests: 4,
        input_tokens: 50,
        output_tokens: 10,
        thinking_tokens: 0,
        total_tokens: 60,
        requests_without_usage: 3
      });
    });

    test("should fall back to the sum of the parts when the total is left out", () => {
      const totals = addUsage(newUsageTotals(), usage({ promptTokenCount: 50, candidatesTokenCount: 10, thoughtsTokenCount: 40 }));
      assert.strictEqual(totals.total_tokens, 100);
    });
  });

  describe("buildBatchBody", () => {
    test("should wrap requests with string keys in the documented shape", () => {
      const body = buildBatchBody([{ key: 123, request: { contents: [] } }], "run-1");
      assert.strictEqual(body.batch.display_name, "run-1");
      assert.deepStrictEqual(body.batch.input_config.requests.requests, [
        { request: { contents: [] }, metadata: { key: "123" } }
      ]);
    });
  });

  describe("readBatchStatus", () => {
    test("should treat pending and running jobs as not done", () => {
      assert.deepStrictEqual(readBatchStatus({ metadata: { state: "JOB_STATE_PENDING" } }), {
        state: "JOB_STATE_PENDING",
        done: false,
        succeeded: false
      });
      assert.strictEqual(readBatchStatus({ done: false, metadata: { state: "JOB_STATE_RUNNING" } }).done, false);
    });

    test("should recognize success", () => {
      const status = readBatchStatus({ done: true, metadata: { state: "JOB_STATE_SUCCEEDED" } });
      assert.strictEqual(status.done, true);
      assert.strictEqual(status.succeeded, true);
    });

    test("should handle the BATCH_STATE_* names the live API returns", () => {
      assert.strictEqual(readBatchStatus({ metadata: { state: "BATCH_STATE_RUNNING" } }).done, false);
      const status = readBatchStatus({ done: true, metadata: { state: "BATCH_STATE_SUCCEEDED" } });
      assert.strictEqual(status.succeeded, true);
    });

    test("should recognize failed, cancelled and expired jobs", () => {
      for (const state of ["JOB_STATE_FAILED", "JOB_STATE_CANCELLED", "JOB_STATE_EXPIRED", "BATCH_STATE_FAILED"]) {
        const status = readBatchStatus({ metadata: { state } });
        assert.strictEqual(status.done, true, state);
        assert.strictEqual(status.succeeded, false, state);
      }
    });

    test("should not count a finished job with an error as success", () => {
      assert.strictEqual(readBatchStatus({ done: true, error: { message: "boom" } }).succeeded, false);
    });
  });

  describe("readBatchResults", () => {
    test("should read nested inlinedResponses with keys and errors", () => {
      const operation = {
        response: {
          inlinedResponses: {
            inlinedResponses: [
              { metadata: { key: "1" }, response: modelReply('{"relevant": true}') },
              { metadata: { key: "2" }, error: { message: "quota" } }
            ]
          }
        }
      };
      const results = readBatchResults(operation);
      assert.strictEqual(results.length, 2);
      assert.strictEqual(results[0].key, "1");
      assert.ok(results[0].response);
      assert.deepStrictEqual(results[1].error, { message: "quota" });
    });

    test("should accept a flat array and fall back to index when keys are missing", () => {
      const results = readBatchResults({ response: { inlinedResponses: [{ response: {} }] } });
      assert.strictEqual(results[0].key, null);
      assert.strictEqual(results[0].index, 0);
    });

    test("should throw when results come back as a file", () => {
      assert.throws(() => readBatchResults({ response: { responsesFile: "files/abc" } }), /results file/);
    });
  });
});
