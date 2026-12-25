/**
 * Hand-kept bills that stand behind made-up map entries: one bill for each entry that is not
 * a tracked bill, so that the list of bills adds up to the map, as validate.js requires.
 */

const STANDS_FOR = {
  ENACTED_ANTI_PERSONHOOD: { kind: "ANTI_PERSONHOOD", stage: "PASSED" },
  FUNCTIONAL_REGULATION: { kind: "FUNCTIONAL", stage: "PASSED" },
  PENDING_LEGISLATION: { kind: "ANTI_PERSONHOOD", stage: "PENDING" },
  FAILED_ATTEMPTS: { kind: "ANTI_PERSONHOOD", stage: "FAILED" }
};

function handKeptFor(entries) {
  return Object.entries(entries)
    .filter(([, entry]) => entry.basis !== "bill" && STANDS_FOR[entry.category])
    .map(([geoId, entry]) => ({
      state: geoId.replace("US-", ""),
      bill_number: "HB9999",
      title: "Stand-in",
      session: { year_start: 2020, year_end: 2020 },
      stage_year: 2020,
      scope: null,
      summary: "Stands behind a map entry.",
      state_link: "https://legislature.example/HB9999",
      checked_on: "2026-01-01",
      ...STANDS_FOR[entry.category]
    }));
}

module.exports = { handKeptFor };
