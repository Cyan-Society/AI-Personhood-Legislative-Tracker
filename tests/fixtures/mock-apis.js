/**
 * Preloaded with `node -r` by the end-to-end test: answers LegiScan and Gemini calls
 * from MOCK_API_FIXTURE (a JSON file) and logs every call to MOCK_API_LOG.
 * Each Gemini log entry carries the model and method from the request path and the
 * thinking level from the request body.
 * Every Gemini reply reports DEFAULT_USAGE, unless the fixture's `usage` names the bill:
 * an object there is reported as given, and null leaves usageMetadata out of the reply.
 */
const fs = require("fs");

const fixture = JSON.parse(fs.readFileSync(process.env.MOCK_API_FIXTURE, "utf8"));
const log = (entry) => fs.appendFileSync(process.env.MOCK_API_LOG, `${JSON.stringify(entry)}\n`);
const json = (body) => ({ ok: true, status: 200, json: async () => body, text: async () => JSON.stringify(body) });
const DEFAULT_USAGE = { promptTokenCount: 200, candidatesTokenCount: 30, thoughtsTokenCount: 500, totalTokenCount: 730 };

// Answers one generateContent request from the fixture and logs it.
function classify(request, model, method) {
  const prompt = request.contents[0].parts[0].text;
  const data = JSON.parse(prompt.slice(prompt.indexOf("Bill data: ") + "Bill data: ".length));
  const bill = `${data.state} ${data.bill_number}`;
  log({
    api: "gemini",
    model,
    method,
    thinking: request.generationConfig?.thinkingConfig?.thinkingLevel ?? null,
    bill
  });
  const reply = { candidates: [{ content: { parts: [{ text: JSON.stringify(fixture.classifications[bill]) }] } }] };
  const usage = fixture.usage && bill in fixture.usage ? fixture.usage[bill] : DEFAULT_USAGE;
  if (usage) reply.usageMetadata = usage;
  return reply;
}

global.fetch = async (url, options = {}) => {
  const target = new URL(url);
  if (target.hostname === "api.legiscan.com") {
    const op = target.searchParams.get("op");
    if (op === "getSearch") {
      log({ api: "legiscan", op });
      const searchresult = { summary: { page: "1 of 1" } };
      fixture.search.forEach((bill, index) => {
        searchresult[index] = bill;
      });
      return json({ status: "OK", searchresult });
    }
    if (op === "getBill") {
      const id = target.searchParams.get("id");
      log({ api: "legiscan", op, id });
      const bill = fixture.bills[id];
      return bill ? json({ status: "OK", bill }) : json({ status: "ERROR" });
    }
  }
  if (target.hostname === "generativelanguage.googleapis.com") {
    const match = /^\/v1beta\/models\/([^/:]+):(generateContent|batchGenerateContent)$/.exec(target.pathname);
    if (match) {
      const [, model, method] = match;
      const body = JSON.parse(options.body);
      if (method === "generateContent") return json(classify(body, model, method));
      // A batch job that has already finished when it is submitted, so the run never polls.
      return json({
        name: "batches/test-batch",
        done: true,
        metadata: { state: "BATCH_STATE_SUCCEEDED" },
        response: {
          inlinedResponses: {
            inlinedResponses: body.batch.input_config.requests.requests.map(({ request, metadata }) => ({
              metadata,
              response: classify(request, model, method)
            }))
          }
        }
      });
    }
  }
  throw new Error(`Unexpected request in test: ${url}`);
};
