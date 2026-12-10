/**
 * issue-notice.js
 * Keeps the issue about a held or broken run quiet. A run posts its notice on the open
 * issue only when the notice says something the last one did not, so a run that fails the
 * same way every day adds one comment, not one a day.
 */

// First line of every notice the workflow posts. It is how a notice is told apart from
// what people write on the issue.
const NOTICE_MARKER = "<!-- tracker-run notice -->";

// The link to the run log differs on every run and says nothing about the result.
const RUN_LOG_LINE = /^\[Run log\]\(\S+\)$/;

// A notice reduced to what can repeat from one run to the next: no marker, no run log
// link, no blank lines, no spaces at the ends of lines.
function comparable(text) {
  return String(text ?? "")
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line && line !== NOTICE_MARKER && !RUN_LOG_LINE.test(line))
    .join("\n");
}

// The newest notice on an issue, as `gh issue view --json body,comments` returns it:
// the last of its body and comments that carries the marker, or null.
function lastNotice(issue) {
  const texts = [issue?.body, ...(Array.isArray(issue?.comments) ? issue.comments.map((comment) => comment?.body) : [])];
  const notices = texts.filter((text) => typeof text === "string" && text.includes(NOTICE_MARKER));
  return notices.length ? notices[notices.length - 1] : null;
}

// True when the issue's newest notice already says what `notice` says.
function repeatsLastNotice(issue, notice) {
  const last = lastNotice(issue);
  return last !== null && comparable(last) === comparable(notice);
}

module.exports = { NOTICE_MARKER, comparable, lastNotice, repeatsLastNotice };
