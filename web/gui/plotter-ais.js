/* When a plotter shows an AIS vessel, calls her lost and takes her away: as a Zeus3 does it, measured on its screen with the reports
 * logged beside it (2027-01-02).
 *
 * - Her symbol comes with her second report; until then her box says "acquiring".
 * - She is lost after five reports that did not come, and never before half a minute: 50 s for one that reports every 10 s, 30 s
 *   for a fast ferry that reports every 2 s. Her symbol then has a line through it, and her course line goes.
 * - "Hide lost targets after" counts from that moment. She does not fade. */

const KNOT = 1852 / 3600;
const MISSED = 5;
const LEAST = 30; // seconds

/* How often she reports by the rules of AIS, in seconds. A ship of class A under 3 knots is taken for one at anchor, and one that does
   not say her class for class B, so that nobody is called lost too soon; only class A under way was measured */
export function interval({ sog, details }) {
  const knots = (sog ?? 0) / KNOT;
  if (details?.["sensors.ais.class"] === "A") return knots < 3 ? 180 : knots < 14 ? 10 : knots < 23 ? 6 : 2;
  return knots < 2 ? 180 : 30;
}

/* A report of her position came in at `now` (milliseconds); `stamp` is its own time, if it has one. The same report sent again, as to
   a page that connects anew, does not count as another */
export function report(boat, now, stamp) {
  if (stamp && stamp === boat.stamp) return;
  // at the same moment from another sentence: one report
  if (boat.reports && now - boat.seen < 500) return;
  boat.stamp = stamp;
  boat.reports = (boat.reports ?? 0) + 1;
  boat.seen = now;
}

export const acquired = (boat) => boat.target || boat.reports >= 2;

/* For how many seconds she has been lost; 0 or less while she is not */
export const silence = (boat, now) => (now - boat.seen) / 1000 - Math.max(LEAST, MISSED * interval(boat));
