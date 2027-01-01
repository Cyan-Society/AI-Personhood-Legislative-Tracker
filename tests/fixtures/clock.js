/**
 * Preloaded with `node -r` by the end-to-end test, for the scripts it starts: they see today's
 * date and time, but in 2026. The fixtures' open sessions run to 2026, and a pending bill counts
 * as failed once its session's last year is past, so on the real clock these tests would break
 * at the New Year. Only the year changes, so a later script still sees a later time.
 */
const RealDate = Date;
const now = new RealDate();
const offset = new RealDate(now).setUTCFullYear(2026) - now.getTime();

global.Date = class extends RealDate {
  constructor(...args) {
    if (args.length) super(...args);
    else super(RealDate.now() + offset);
  }

  static now() {
    return RealDate.now() + offset;
  }
};
