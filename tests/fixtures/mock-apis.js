/**
 * Preloaded with `node -r` by the end-to-end test: answers LegiScan and Gemini calls
 * from MOCK_API_FIXTURE (a JSON file) and logs every call to MOCK_API_LOG.
 */
const fs = require("fs");

const fixture = JSON.parse(fs.readFileSync(process.env.MOCK_API_FIXTURE, "utf8"));
const log = (entry) => fs.appendFileSync(process.env.MOCK_API_LOG, `${JSON.stringify(entry)}\n`);
const json = (body) => ({ ok: true, status: 200, json: async () => body, text: async () => JSON.stringify(body) });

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
    const prompt = JSON.parse(options.body).contents[0].parts[0].text;
    const data = JSON.parse(prompt.slice(prompt.indexOf("Bill data: ") + "Bill data: ".length));
    log({ api: "gemini", bill: `${data.state} ${data.bill_number}` });
    const answer = fixture.classifications[`${data.state} ${data.bill_number}`];
    return json({ candidates: [{ content: { parts: [{ text: JSON.stringify(answer) }] } }] });
  }
  throw new Error(`Unexpected request in test: ${url}`);
};
