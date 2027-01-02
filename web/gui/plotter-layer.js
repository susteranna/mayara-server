/* The plotter layer of the plotter view: what a real plotter (a Zeus3, Zeus S or Vulcan) adds around its radar picture, so that
 * the radar simulator's page on a PC or an iPad can be used the same way: a data window beside the picture (radar settings,
 * markers, guard zones, AIS vessels), a data bar (heading, course, speed through the water and over the ground, depth, true wind), AIS symbols
 * on the picture, EBL/VRM, and a cursor with a read-out. Switched on and off from the Scenario menu.
 *
 * It reads own ship and the AIS vessels from mayara's Signal K stream (`/signalk/v1/stream`), the one the PPI viewer uses, and the
 * radar's controls from the page. It sends nothing to a radar. Positions are shown in degrees, minutes and seconds. */

import { say } from "./plotter-words.js";
import { wsBase } from "./api.js";
import { acquired, report, silence } from "./plotter-ais.js";

const NM = 1852;
const KNOT = NM / 3600;
const DEGREE = NM * 60; // metres to a degree of latitude
// how long a vessel's name stays beside the cursor
const BUBBLE = 6000;
const STORE = "plotter.layer";
// a vessel not heard from for this long is forgotten, whatever "hide lost" says
const STALE = 60 * 60 * 1000;
// the choices of "Vessels and tracked targets", as a Zeus3 has them; the first of each is where it starts there
const CPA_STEPS = [300, 200, 500, 1000, 2000, 3000, 5000];
const TCPA_STEPS = [3 * 60, 5 * 60, 10 * 60, 15 * 60, 30 * 60, 60 * 60];
const RANGE_STEPS = [0, NM, 2 * NM, 5 * NM, 10 * NM];
// as on a Zeus3 it starts at 10 s, which also keeps moored vessels out: they report only now and then
const LOST_STEPS = [10, 60, 2 * 60, 5 * 60, 10 * 60, 15 * 60, 20 * 60, 25 * 60, 30 * 60];
// Show: 0 all targets, 1 the dangerous ones, 2 none; and the most AIS targets on show, 0 for all
const SHOWN_STEPS = [0, 1, 2];
const MOST_STEPS = [0, 5, 10, 20, 30];
// distances under this are shown in metres, above it in nautical miles
const SHORT = NM / 10;
const BEARINGS = ["auto", "R"];
// Settings > Vessels > Extension lines > Length, the choices of a Zeus3: a distance, or the way made in a time
const LENGTHS = ["1 nm", "10 nm", "100 nm", "1 min", "2 min", "10 min", "30 min", "60 min", "120 min", "Infinite"];
const EXTENSION_TICKS = ["ownCog", "ownHeading", "otherCog"];
// Settings > Vessels > History length, as on a Zeus3: the way a vessel has come, in seconds back
const HISTORY = { off: 0, "30 secs": 30, "1 min": 60, "3 min": 180, "6 min": 360, "15 min": 900, "30 min": 1800 };
const HIDE_STEPS = [0, 1, 2, 5, 10, 15, 20, 25];
const FACTORY_BOAT = { length: 7.5, draught: 1, width: 2.5, height: 2.5 };
const MARKER_COLOURS = ["#1bc4c4", "#3a6fe0"];
// a saved marker is a thin line, the one that is being placed a thicker one: pixels in a picture as high as a Zeus3's
const MARKER_WIDTH = { saved: 1.2, placing: 2.4 };// where a marker starts when it is first put on: the ring at this share of the range, so that it is in view, and EBL in degrees magnetic
const MARKER_START = [{ share: 0.6, bearing: 99 }, { share: 0.4, bearing: 57 }];
const TAP = 24; // pixels: a tap this close to a vessel's symbol is on that vessel

const own = { lat: null, lon: null, fixAt: 0, heading: null, magnetic: null, cog: null, sog: null, depth: null, depthAt: 0, stw: null, stwAt: 0, windSpeed: null, windFrom: null, windAt: 0 };
const vessels = new Map();
/* What a trainer can put back on every trainee's page; the two limits differ between inland water and the sea */
export const advised = ({ cpa, tcpa }) => ({
  ownCog: true, ownHeading: false, ownLength: "10 min", otherCog: true, otherLength: "10 min",
  orientation: "COG", motion: "Absolute", history: "3 min", range: 0, shown: 0, mostTracked: 10, most: 0, hideSlow: 0, lost: 10,
  cpa: CPA_STEPS.includes(cpa) ? cpa : CPA_STEPS[0],
  tcpa: TCPA_STEPS.includes(tcpa) ? tcpa : TCPA_STEPS[0],
});

const layer = {
  // a plotter always shows the vessels and the data; off only where this browser was told so
  on: true,
  // vessels slower than this many knots are not shown; 0 shows them all
  hideSlow: HIDE_STEPS[0],
  // a vessel is dangerous when it comes closer than `cpa` metres within `tcpa` seconds
  cpa: CPA_STEPS[0],
  tcpa: TCPA_STEPS[0],
  // vessels further than this many metres are not shown; 0 shows all
  range: 0,
  // a vessel not heard from for this many seconds is dropped
  lost: LOST_STEPS[0],
  shown: 0,
  most: 0,
  mostTracked: 10,
  // the radar data window (a Zeus3 calls it "Show data bar") and the safe ring, a disc of the CPA limit while transmitting
  dataBar: true,
  // tracked targets above the AIS vessels in the boxes
  trackedFirst: false,
  safeRing: false,
  // how bearings are shown: "auto" (°T/°M: magnetic when the variation is known) or "R" (from the bow)
  bearings: "auto",
  // the extension lines. Our choice, as are the 10 tracked targets and the symbols along the course: a Zeus3 has the lines off after Restore defaults
  ownCog: true,
  ownHeading: false,
  ownLength: "10 min",
  otherCog: true,
  otherLength: "10 min",
  history: "3 min",
  // our own MMSI, typed in this browser: her AIS report is not a target ("" is none)
  mmsi: "",
  // "Absolute" or "Relative" (to our own movement), and which way an AIS symbol points: "COG" or "Heading"
  motion: "Absolute",
  orientation: "COG",
  markers: [{ on: false, range: 0, bearing: 0 }, { on: false, range: 0, bearing: 0 }],
  // which marker the pointer is moving, or -1
  // the marker that is being placed: from Adjust until Save, also with the menu closed, as on a Zeus3
  adjusting: -1,
  // own ship to scale, drawn on the shortest ranges, metres: her length and beam, and the radar's place behind the bow and to
  // starboard of her middle. The page's address gives those of the real boat: ?hull=length,beam,fromBow,starboard
  hull: null,
  // Settings > System > Boat settings, in metres: these are a Zeus3's from the factory
  boat: { ...FACTORY_BOAT },
  // where the cursor is, from own ship: metres and true bearing; and the vessel it is on
  cursor: null,
  selected: null,
  selectedAt: 0,
  // counts changes that the picture must be drawn again for
  version: 0,
};
let context = null;
const clearButton = document.createElement("button");
let socket = null;
let drawn = "";

const radians = (degrees) => (degrees * Math.PI) / 180;
const FROM_GPS = ["navigation.position", "navigation.courseOverGroundTrue", "navigation.speedOverGround"];
const degrees = (rad) => (rad * 180) / Math.PI;
const wrap360 = (a) => ((a % 360) + 360) % 360;
const escape = (text) => String(text).replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]);

/* ---------- what is remembered ---------- */

function load() {
  try {
    const saved = JSON.parse(localStorage.getItem(STORE) || "{}");
    // kept by a page from before 2026-12-23: its starting values for these two were not the Zeus3's
    if (!(saved.v >= 2)) [saved.lost, saved.safeRing] = [];
    // before 2026-12-25 the time to closest approach started at 30 minutes
    if (!(saved.v >= 3)) delete saved.tcpa;
    // before 2027-01-02 these started as on a Zeus3 from the factory
    if (!(saved.v >= 5)) for (const name of ["mostTracked", "orientation", "ownLength", "otherLength", ...EXTENSION_TICKS]) delete saved[name];
    if (typeof saved.on === "boolean") layer.on = saved.on;
    if (HIDE_STEPS.includes(saved.hideSlow)) layer.hideSlow = saved.hideSlow;
    for (const [name, steps] of [["cpa", CPA_STEPS], ["tcpa", TCPA_STEPS], ["range", RANGE_STEPS], ["lost", LOST_STEPS], ["shown", SHOWN_STEPS], ["most", MOST_STEPS], ["mostTracked", MOST_STEPS]]) {
      if (steps.includes(saved[name])) layer[name] = saved[name];
    }
    for (const name of ["dataBar", "trackedFirst", "safeRing"]) if (typeof saved[name] === "boolean") layer[name] = saved[name];
    if (BEARINGS.includes(saved.bearings)) layer.bearings = saved.bearings;
    for (const name of EXTENSION_TICKS) if (typeof saved[name] === "boolean") layer[name] = saved[name];
    for (const name of ["ownLength", "otherLength"]) if (LENGTHS.includes(saved[name])) layer[name] = saved[name];
    if (Object.hasOwn(HISTORY, saved.history)) layer.history = saved.history;
    if (/^\d{9}$/.test(saved.mmsi)) layer.mmsi = saved.mmsi;
    if (["Absolute", "Relative"].includes(saved.motion)) layer.motion = saved.motion;
    if (["COG", "Heading"].includes(saved.orientation)) layer.orientation = saved.orientation;
    // before 2026-12-30 a hull that was made up here was kept
    if (saved.v >= 4 && saved.hull) layer.hull = saved.hull;
    for (const name of Object.keys(FACTORY_BOAT)) if (saved.boat?.[name] >= 0) layer.boat[name] = saved.boat[name];
  } catch (error) {
    // not remembered: the layer starts on, as a new plotter
  }
  const given = (new URLSearchParams(location.search).get("hull") || "").split(",").map(Number);
  if (given.length === 4 && given.every(Number.isFinite) && given[0] > 0 && given[1] > 0) {
    const [length, beam, fromBow, starboard] = given;
    layer.hull = { length, beam, fromBow, starboard };
    save();
  }
}

function save() {
  try {
    const { on, hideSlow, cpa, tcpa, range, lost, shown, most, mostTracked, dataBar, trackedFirst, safeRing, bearings, ownCog, ownHeading, ownLength, otherCog, otherLength, history, mmsi, motion, orientation, hull, boat } = layer;
    const kept = { v: 5, on, hideSlow, cpa, tcpa, range, lost, shown, most, mostTracked, dataBar, trackedFirst, safeRing, bearings, ownCog, ownHeading, ownLength, otherCog, otherLength, history, mmsi, motion, orientation, hull, boat };
    localStorage.setItem(STORE, JSON.stringify(kept));
  } catch (error) {
    // storage may be absent or refuse
  }
}

/* As a new plotter at the next start, the size of the boat too */
function startNew() {
  localStorage.setItem(STORE, JSON.stringify({ v: 5 }));
}

/* ---------- own ship and the vessels, from the Signal K stream ---------- */

function handle(update, who) {
  if (!update.values) return;
  const mine = who === "self";
  let boat = null;
  if (!mine) {
    boat = vessels.get(who) || { id: who, name: "", lat: null, lon: null, sog: null, cog: null, heading: null };
    // one that says something for the first time, if not yet where she is
    boat.seen ??= Date.now();
  }
  for (const { path = "", value } of update.values) {
    if (value === null || value === undefined) continue;
    if (mine) {
      if (FROM_GPS.includes(path)) own.fixAt = Date.now();
      if (path === "navigation.position") [own.lat, own.lon] = [value.latitude, value.longitude];
      else if (path === "navigation.headingTrue") own.heading = degrees(value);
      else if (path === "navigation.headingMagnetic") own.magnetic = degrees(value);
      else if (path === "navigation.courseOverGroundTrue") own.cog = degrees(value);
      else if (path === "navigation.speedOverGround") own.sog = value;
      else if (DEPTHS.includes(path)) [own.depth, own.depthAt] = [value, Date.now()];
      else if (path === "navigation.speedThroughWater") [own.stw, own.stwAt] = [value, Date.now()];
      else if (path === "environment.wind.speedTrue") [own.windSpeed, own.windAt] = [value, Date.now()];
      else if (path === "environment.wind.directionTrue") own.windFrom = degrees(value);
    } else if (path === "") {
      if (typeof value.name === "string") boat.name = value.name;
    } else if (/^(design|sensors|communication|registrations)\.|^navigation\.(rateOfTurn|state|destination)/.test(path)) {
      boat.details = { ...boat.details, [path]: value };
    } else if (path === "navigation.position") {
      [boat.lat, boat.lon] = [value.latitude, value.longitude];
      report(boat, Date.now(), update.timestamp);
      remember(boat);
    }
    else if (path === "navigation.courseOverGroundTrue") boat.cog = degrees(value);
    else if (path === "navigation.speedOverGround") boat.sog = value;
    else if (path === "navigation.headingTrue") boat.heading = degrees(value);
  }
  if (boat) vessels.set(who, boat);
}

/* Where a vessel has been since this page was opened, kept as long as the longest History length asks */
function remember(boat) {
  if (boat.lat === null || boat.lat === undefined) return;
  const now = Date.now();
  boat.trail = (boat.trail || []).filter(([at]) => now - at <= HISTORY["30 min"] * 1000);
  // further than she can have sailed since: a scenario began again or went on at another moment, and she starts a new trail
  const [then, lat, lon] = boat.trail.at(-1) ?? [now, boat.lat, boat.lon];
  const moved = Math.hypot(boat.lat - lat, (boat.lon - lon) * Math.cos(radians(lat))) * 60 * NM;
  if (moved > 100 + ((now - then) / 1000) * (5 + 1.5 * (boat.sog ?? 0))) boat.trail = [];
  boat.trail.push([now, boat.lat, boat.lon]);
}

/* ---------- the targets a Halo follows by itself (AutoTrack) ---------- */

// by radar, and there by the radar's running number: a target's own number is used again for another one
const followedBy = new Map();
// under this a Halo reports a target as lying still, without a course
const STILL = 0.5;
// an echo this near an AIS vessel is hers when it moves as she does: the target keeps her symbol, as on a Zeus3. Both limits are ours: an AIS
// position lags behind the echo, and a boat that creeps past a moored one is another
const SAME_SHIP = 250;
const SAME_SPEED = (sog) => Math.max(0.5, (sog ?? 0) * 0.25);
// a Halo tells a plotter speeds in steps of this
const SPEED_STEP = 0.1;

/* The radar's list of this turn, or null when it follows nothing. `name` is the radar's, for the bubble */
export function takeTargets(radar, name, answer) {
  const before = followedBy.get(radar) || new Map();
  const now = new Map();
  for (const target of answer?.targets || []) {
    // one that was chosen by hand is not on a Zeus3's screen either
    if (target.phase === "lost" || target.byHand) continue;
    const id = `target:${radar}:${target.place}`;
    const still = target.speed < STILL;
    const boat = before.get(id) || { id, radar, place: target.place, name: String(target.number), radarName: name, target: true, turn: null };
    const [sog, cog] = still ? [0, 0] : [Math.round(target.speed / SPEED_STEP) * SPEED_STEP, wrap360(degrees(target.course))];
    const waiting = still && (own.sog ?? 0) < STILL;
    Object.assign(boat, { sog, cog, heading: null, seen: Date.now(), range: target.distance, bearing: wrap360(degrees(target.bearing)), phase: target.phase });
    Object.assign(boat, { cpa: Math.floor(waiting ? target.distance : target.cpa), tcpa: waiting || target.tcpa <= 0 ? null : target.tcpa, past: !waiting && target.tcpa <= 0 });
    if (boat.turn !== answer.turn && own.lat !== null) {
      boat.turn = answer.turn;
      const at = radians(boat.bearing);
      boat.lat = own.lat + (boat.range * Math.cos(at)) / DEGREE;
      boat.lon = own.lon + (boat.range * Math.sin(at)) / (DEGREE * Math.cos(radians(own.lat)));
      remember(boat);
    }
    now.set(id, boat);
  }
  if (!now.size && !before.size) return;
  followedBy.set(radar, now);
  if (layer.selected?.startsWith(`target:${radar}:`) && !now.has(layer.selected)) layer.selected = null;
  layer.version++;
}

/* Every followed target; a plotter shows them on each picture and on the chart */
function targets() {
  return [...followedBy.values()].flatMap((list) => [...list.values()]).map((boat) => {
    const { range, bearing, cpa, tcpa, past } = boat;
    // one that was just found is not judged yet
    const danger = boat.phase === "followed" && tcpa !== null && cpa < layer.cpa && tcpa < layer.tcpa;
    return { boat, range, bearing, cpa, tcpa, past, danger };
  });
}

/* The running numbers of a radar's targets, for "Stop watching all" */
export const targetPlaces = (radar) => [...(followedBy.get(radar)?.values() || [])].map((boat) => boat.place);
/* Whether what is under the cursor is a followed target */
export const chosenTarget = () => Boolean(chosen()?.boat.target);

/* A vessel's speed and course as they are shown: over the ground, or seen from our own moving boat */
function shownMotion(boat) {
  if (layer.motion !== "Relative" || boat.sog === null || boat.cog === null || own.sog === null) return { sog: boat.sog, cog: boat.cog };
  const course = radians(own.cog ?? 0);
  const east = boat.sog * Math.sin(radians(boat.cog)) - own.sog * Math.sin(course);
  const north = boat.sog * Math.cos(radians(boat.cog)) - own.sog * Math.cos(course);
  return { sog: Math.hypot(east, north), cog: wrap360(degrees(Math.atan2(east, north))) };
}

/* The AIS layer switch of the Scenario menu: off, no vessel is drawn or listed; the radar's echoes are not this layer's */
let aisShown = true;
export function showAis(on) {
  aisShown = on;
  if (!on) layer.selected = null;
}

/* Forget the vessels and ask again: after a change of the scenarios, those of the old choice would stay for minutes */
export function forget(othersToo) {
  // made-up vessels have an MMSI of 9999...; those of the water underneath may not report again for minutes
  for (const id of [...vessels.keys()]) if (othersToo || id.startsWith("9999")) vessels.delete(id);
  followedBy.clear();
  layer.selected = null;
  socket?.close();
}

/* The greeting names own ship's context (`self`), which the server then uses for her data */
let selfContext = "vessels.self";

function who(contextName) {
  if (!contextName || !contextName.startsWith("vessels.")) return null;
  if (contextName === "vessels.self" || contextName === selfContext) return "self";
  return contextName.slice("vessels.".length).replace("urn:mrn:imo:mmsi:", "");
}

// the Chart page needs own ship's position, with or without the layer
let followed = false;
export function follow() {
  if (followed) return;
  followed = true;
  connect();
}

function connect() {
  if (socket || !(layer.on || followed)) return;
  const opened = new WebSocket(wsBase("/signalk/v1/stream?subscribe=none"));
  socket = opened;
  opened.onopen = () => {
    opened.send(JSON.stringify({ context: "vessels.self", subscribe: [{ path: "*" }] }));
    opened.send(JSON.stringify({ context: "vessels.*", subscribe: [{ path: "*" }] }));
  };
  opened.onmessage = (event) => {
    try {
      const data = JSON.parse(event.data);
      if (typeof data.self === "string") selfContext = data.self;
      const id = who(data.context);
      if (id && data.updates) for (const update of data.updates) handle(update, id);
    } catch (error) {
      // the first message is a greeting, not data
    }
  };
  opened.onclose = () => {
    if (socket === opened) socket = null;
    setTimeout(connect, 3000);
  };
}

/* ---------- what the figures are ---------- */

/* Magnetic bearings, when the compass and the true heading are both known; else true, and it says so */
function variation() {
  return own.heading !== null && own.magnetic !== null ? own.heading - own.magnetic : null;
}

/* The reference bearings are shown against: magnetic, or true while the variation is not known; or from the bow */
function reference() {
  if (layer.bearings === "R" && own.heading !== null) return "R";
  return variation() === null ? "T" : "M";
}

const unit = () => `°${reference()}`;
// without a heading a Zeus3 writes R behind the bearing of a vessel in its boxes, the figure unchanged
const bearingUnit = () => (context.compass() ? unit() : "°R");
/* A GPS fix: something of the GPS not older than ten seconds. A position that does not change is not sent again, the speed is */
export const gpsFix = () => own.lat !== null && Date.now() - own.fixAt < 10000;
// under the water line or under the sounder, whichever the boat has; gone when it is no longer sent, as on a Zeus3
const DEPTHS = ["environment.depth.belowSurface", "environment.depth.belowTransducer"];
const STALE_VALUE = 20 * 1000;
const fresh = (at) => Date.now() - at <= STALE_VALUE;
const depth = () => (own.depth === null || !fresh(own.depthAt) ? null : own.depth.toFixed(1));
export const depthText = () => (depth() === null ? "" : `${depth()} m`);
/* So many degrees the bearing scale's 000 lies clockwise of true north: a Zeus3's scale reads magnetic when its bearings do */
export const scaleOffset = () => (reference() === "M" ? (variation() ?? 0) : 0);
export const ownHeading = () => own.heading;
export const ownPosition = () => (own.lat === null ? null : { lat: own.lat, lon: own.lon });

function shown(trueBearing) {
  const mode = reference();
  if (mode === "R") return wrap360(trueBearing - own.heading);
  return wrap360(trueBearing - (mode === "M" ? variation() : 0));
}

/* Degrees, minutes and seconds, as everywhere in this project */
function dms(value, axis) {
  const hemisphere = axis === "lat" ? (value >= 0 ? "N" : "S") : value >= 0 ? "E" : "W";
  const total = Math.round(Math.abs(value) * 3600 * 10) / 10;
  const d = Math.floor(total / 3600);
  const m = Math.floor((total - d * 3600) / 60);
  const s = total - d * 3600 - m * 60;
  const width = axis === "lat" ? 2 : 3;
  return `${hemisphere} ${String(d).padStart(width, "0")}°${String(m).padStart(2, "0")}′${s.toFixed(1).padStart(4, "0")}″`;
}

function length(metres) {
  // as a Zeus3 writes them: 63.7 m, 102 m, 1.76 NM, 31.3 NM
  if (metres < SHORT) return [metres.toFixed(metres < 100 ? 1 : 0), "m"];
  return [(metres / NM).toFixed(metres < 10 * NM ? 2 : 1), "NM"];
}

const knots = (metresPerSecond) => (metresPerSecond / KNOT).toFixed(2);
// a Zeus3 writes a course with three figures and a bearing without zeros in front
const courseText = (trueCourse) => bearingText(trueCourse).padStart(3, "0");
const bearingText = (trueBearing) => String(Math.round(shown(trueBearing)) % 360);

function clock(seconds) {
  const whole = Math.round(seconds);
  const two = (n) => String(n).padStart(2, "0");
  return `${Math.floor(whole / 3600)}:${two(Math.floor((whole % 3600) / 60))}:${two(whole % 60)}`;
}

/* A vessel as seen from own ship: range, true bearing, and the closest approach if both move */
function relative(boat) {
  if (own.lat === null || boat.lat === null) return null;
  const east = (boat.lon - own.lon) * DEGREE * Math.cos(radians(own.lat));
  const north = (boat.lat - own.lat) * DEGREE;
  const result = { range: Math.hypot(east, north), bearing: wrap360(degrees(Math.atan2(east, north))), cpa: null, tcpa: null, danger: false };
  const moving = (sog, cog) => (sog === null ? null : [sog * Math.sin(radians(cog ?? 0)), sog * Math.cos(radians(cog ?? 0))]);
  const mine = moving(own.sog, own.cog);
  const theirs = moving(boat.sog, boat.cog);
  if (!mine || !theirs || boat.cog === null) return result;
  const [ve, vn] = [theirs[0] - mine[0], theirs[1] - mine[1]];
  const speed = ve * ve + vn * vn;
  // both lying still: a Zeus3 gives no closest approach
  if (speed < 1e-6) return result;
  const time = -(east * ve + north * vn) / speed;
  result.cpa = Math.hypot(east + ve * time, north + vn * time);
  if (time <= 0) {
    // going away: the closest she came is behind us, and a Zeus3 gives that distance
    result.past = true;
    return result;
  }
  result.tcpa = time;
  result.danger = result.cpa < layer.cpa && time < layer.tcpa;
  return result;
}

/* The vessels on show, the dangerous first, then the nearest. The data window lists all of them; the picture leaves out
   those slower than the limit, unless they are dangerous (as a Zeus3) */
function listed(onPicture) {
  if (layer.shown === 2) return [];
  const limit = layer.hideSlow * KNOT;
  const now = Date.now();
  const out = [];
  for (const [id, boat] of vessels) {
    if (!aisShown || id === layer.mmsi) continue;
    if (now - boat.seen > STALE) {
      vessels.delete(id);
      continue;
    }
    const lost = silence(boat, now);
    if (lost > layer.lost) continue;
    boat.lost = lost > 0;
    const sees = relative(boat);
    // no symbol before her second report, and only her own speed and course in the list, as on a Zeus3
    boat.acquiring = !acquired(boat);
    if (boat.acquiring && (onPicture || layer.shown === 1)) continue;
    if (boat.acquiring && sees) Object.assign(sees, { cpa: null, tcpa: null, past: false, danger: false });
    if (onPicture && layer.hideSlow && boat.sog !== null && boat.sog < limit && !sees?.danger) continue;
    if (layer.shown === 1 && !sees?.danger) continue;
    if (sees && (!layer.range || sees.range <= layer.range)) out.push({ boat, ...sees });
  }
  const order = (a, b) => Number(b.danger) - Number(a.danger) || a.range - b.range;
  out.sort(order);
  const most = layer.most ? out.slice(0, layer.most) : out;
  const tracked = [];
  for (const target of targets()) {
    if (onPicture && layer.hideSlow && target.boat.sog < limit && !target.danger) continue;
    if (layer.shown === 1 && !target.danger) continue;
    if (!layer.range || target.range <= layer.range) tracked.push(target);
  }
  tracked.sort(order);
  return [...most, ...(layer.mostTracked ? tracked.slice(0, layer.mostTracked) : tracked)].sort(order);
}

/* The number of the target that is an AIS vessel's echo, by her id; those targets have no circle of their own */
function numbersOf(shownNow) {
  const numbers = new Map();
  const place = ({ range, bearing }) => [range * Math.sin(radians(bearing)), range * Math.cos(radians(bearing))];
  const motion = ({ sog, cog }) => [(sog ?? 0) * Math.sin(radians(cog ?? 0)), (sog ?? 0) * Math.cos(radians(cog ?? 0))];
  const ships = shownNow.filter(({ boat }) => !boat.target).map((ship) => [ship.boat, place(ship)]);
  for (const target of shownNow.filter(({ boat }) => boat.target)) {
    const [x, y] = place(target);
    const alike = (boat) => {
      const [[east, north], [toEast, toNorth]] = [motion(boat), motion(target.boat)];
      // the first turns tell nothing of her speed yet
      return target.boat.phase === "new" || Math.hypot(east - toEast, north - toNorth) <= SAME_SPEED(boat.sog);
    };
    const near = ships
      .filter(([boat]) => !numbers.has(boat.id) && alike(boat))
      .map(([boat, [east, north]]) => [boat.id, Math.hypot(east - x, north - y)])
      .filter(([, apart]) => apart <= SAME_SHIP)
      .sort((a, b) => a[1] - b[1])[0];
    if (near) numbers.set(near[0], target.boat);
  }
  return numbers;
}

/* ---------- drawing on the picture ---------- */

function geometry(pane, x, y, perMetre, north) {
  pane.geom = { x, y, perMetre, north };
}

function rad(pane, angle) {
  return radians(angle + pane.geom.north);
}

/* A vessel's symbol as on a Zeus3 (measured on its 1280 pixels wide screen, whose picture is 692 high): a small one for a vessel up
   to about 20 m or of unknown length, larger ones for ships. [from this length on, metres; symbol's length, width, disc's radius] */
const SYMBOLS = [
  [50, 31, 13.8, 22],
  [20, 22.5, 12, 18.7],
  [0, 19.5, 11.2, 13.9],
];
const SYMBOL_HEIGHT = 692;
/* Symbols keep their size in a picture half as high */
const pageHeight = (c) => c.canvas.height * (document.body.classList.contains("above") ? 2 : 1);
const ON_CHART = 1.26; // times as large on its chart

function symbol(c, boat) {
  const length = boat.details?.["design.length"]?.overall ?? 0;
  const size = (pageHeight(c) / SYMBOL_HEIGHT) * (context.onChart() ? ON_CHART : 1);
  return SYMBOLS.find(([from]) => length >= from).slice(1).map((pixels) => pixels * size);
}

/* Her hull: a bow of half the length with curved sides and a flat stern, along the heading. Dangerous vessels are yellow with a
   see-through disc and a yellow vector, the others white */
function hull(c, px, py, nose, length, width) {
  const [sin, cos] = [Math.sin(nose), Math.cos(nose)];
  const at = (ahead, side) => [px + ahead * length * sin + side * width * cos, py - ahead * length * cos + side * width * sin];
  c.beginPath();
  c.moveTo(...at(0.5, 0));
  c.quadraticCurveTo(...at(0.14, 0.42), ...at(0, 0.5));
  c.lineTo(...at(-0.5, 0.47));
  c.lineTo(...at(-0.5, -0.47));
  c.lineTo(...at(0, -0.5));
  c.quadraticCurveTo(...at(0.14, -0.42), ...at(0.5, 0));
  c.closePath();
}

/* Her size from Boat settings and the radar's place on her from Antenna setup, which counts from her middle; or what the page's
   address gave */
function hullOf({ forward, starboard }) {
  const { length, width } = layer.boat;
  return layer.hull ?? { length, beam: width, fromBow: length / 2 - forward, starboard };
}

/* Own ship to scale round the radar, as a Zeus3 shows her on the shortest ranges; the disc over the blind middle is in the radar's
   own picture */
export function drawOwnShip(c, x, y, perMetre, bow, antenna) {
  const { length, beam, fromBow, starboard } = hullOf(antenna);
  c.save();
  const [sin, cos] = [Math.sin(bow) * perMetre, Math.cos(bow) * perMetre];
  const at = (ahead, side) => [x + ahead * sin + (side - starboard) * cos, y - ahead * cos + (side - starboard) * sin];
  const [half, shoulder] = [beam / 2, fromBow - beam * 0.75];
  c.beginPath();
  c.moveTo(...at(fromBow, 0));
  c.quadraticCurveTo(...at(fromBow - beam * 0.25, half), ...at(shoulder, half));
  c.lineTo(...at(fromBow - length, half));
  c.lineTo(...at(fromBow - length, -half));
  c.lineTo(...at(shoulder, -half));
  c.quadraticCurveTo(...at(fromBow - beam * 0.25, -half), ...at(fromBow, 0));
  c.closePath();
  const light = context.ink() === "#000";
  c.fillStyle = light ? "rgba(0, 0, 0, 0.1)" : "rgba(255, 255, 255, 0.1)";
  c.strokeStyle = light ? "rgba(0, 0, 0, 0.25)" : "rgba(255, 255, 255, 0.22)";
  c.lineWidth = 1;
  c.fill();
  c.stroke();
  c.restore();
}

/* How long an extension line is, in metres, for a vessel making `sog` metres a second */
function extension(chosen, sog) {
  if (chosen === "Infinite") return 1000 * NM;
  const [figure, unitName] = chosen.split(" ");
  return unitName === "nm" ? Number(figure) * NM : (sog ?? 0) * Number(figure) * 60;
}

/* Our own lines: the course over the ground dashed, the heading solid. The radar's heading line is not one of these */
function drawOwnLines(c, pane, x, y, perMetre) {
  const line = (bearing, dash) => {
    const metres = extension(layer.ownLength, own.sog);
    if (bearing === null || metres <= 0) return;
    const at = rad(pane, bearing);
    c.setLineDash(dash);
    c.beginPath();
    c.moveTo(x, y);
    c.lineTo(x + metres * perMetre * Math.sin(at), y - metres * perMetre * Math.cos(at));
    c.stroke();
  };
  c.save();
  c.strokeStyle = context.ink();
  c.lineWidth = 2;
  // lying still there is no course to speak of
  if (layer.ownCog && own.sog > 0.05) line(own.cog, [6, 4]);
  if (layer.ownHeading) line(own.heading, []);
  c.restore();
}

/* The blue line behind a vessel: where she was, up to the History length ago. As on a Zeus3 it fades evenly by its age, from the vessel to
   nothing at its end, however short it still is */
function drawHistory(c, pane, x, y, perMetre, boat) {
  const longest = HISTORY[layer.history] * 1000;
  if (!longest || !boat.trail || own.lat === null) return;
  const now = Date.now();
  const points = boat.trail
    .filter(([at]) => now - at <= longest)
    .map(([at, lat, lon]) => {
      const sees = relative({ lat, lon, sog: null, cog: null });
      const to = rad(pane, sees.bearing);
      return [x + sees.range * perMetre * Math.sin(to), y - sees.range * perMetre * Math.cos(to), (now - at) / longest];
    });
  const oldest = points[0]?.[2] || 1;
  const ink = (age) => `rgba(138, 159, 231, ${1 - age / oldest})`;
  c.save();
  c.lineWidth = 3;
  for (let i = 1; i < points.length; i++) {
    const [[x0, y0, older], [x1, y1, newer]] = [points[i - 1], points[i]];
    if (x0 === x1 && y0 === y1) continue;
    const fade = c.createLinearGradient(x0, y0, x1, y1);
    fade.addColorStop(0, ink(older));
    fade.addColorStop(1, ink(newer));
    c.strokeStyle = fade;
    c.beginPath();
    c.moveTo(x0, y0);
    c.lineTo(x1, y1);
    c.stroke();
  }
  c.restore();
}

/* The corners a Zeus3 puts round the vessel under the cursor, in her own colour: yellow when she is dangerous, else white */
function brackets(c, px, py, colour) {
  c.save();
  c.globalAlpha = 1;
  c.strokeStyle = colour;
  c.lineWidth = 2;
  c.beginPath();
  for (const [sx, sy] of [[-1, -1], [1, -1], [1, 1], [-1, 1]]) {
    c.moveTo(px + sx * 22, py + sy * 12);
    c.lineTo(px + sx * 22, py + sy * 22);
    c.lineTo(px + sx * 12, py + sy * 22);
  }
  c.stroke();
  c.restore();
}

/* A followed target as on a Zeus3 (measured on its screen): a circle round the echo with its number to the lower right, white also when
   the target is dangerous */
const CIRCLE = 7;
const NUMBER_FONT = 12;

function drawNumber(c, px, py, number, danger, size) {
  c.save();
  c.globalAlpha = 1;
  c.fillStyle = context.ink();
  c.font = `${Math.round(NUMBER_FONT * size)}px sans-serif`;
  c.textBaseline = "middle";
  c.fillText(number, px + 10 * size, py + (danger ? 19 : 9) * size);
  c.restore();
}

function drawVessels(c, pane, x, y, perMetre) {
  const [plain, alarm] = [context.ink(), context.danger()];
  c.save();
  const line = Math.max(1, (pageHeight(c) / SYMBOL_HEIGHT) * 1.7);
  c.lineWidth = line;
  c.font = "14px sans-serif";
  c.textAlign = "left";
  const shownNow = listed(true);
  const numbers = numbersOf(shownNow);
  const hers = new Set([...numbers.values()].map((target) => target.id));
  const size = pageHeight(c) / SYMBOL_HEIGHT;
  for (const { boat, range, bearing, danger } of shownNow) {
    if (hers.has(boat.id)) continue;
    const at = rad(pane, bearing);
    const [px, py] = [x + range * perMetre * Math.sin(at), y - range * perMetre * Math.cos(at)];
    drawHistory(c, pane, x, y, perMetre, boat);
    const colour = danger ? alarm : plain;
    const [length, width, disc] = boat.target ? [0, 0, 18.7 * size] : symbol(c, boat);
    c.strokeStyle = c.fillStyle = colour;
    if (danger) {
      c.globalAlpha = 0.3;
      c.beginPath();
      c.arc(px, py, disc, 0, 2 * Math.PI);
      c.fill();
      c.globalAlpha = 1;
    }
    const motion = shownMotion(boat);
    if (layer.otherCog && !boat.lost && motion.cog !== null && motion.sog > 0.05) {
      const course = rad(pane, motion.cog);
      const ahead = extension(layer.otherLength, motion.sog) * perMetre;
      // half as thick as our own, as on a Zeus3
      c.lineWidth = 1;
      c.setLineDash([6, 4]);
      c.beginPath();
      c.moveTo(px, py);
      c.lineTo(px + ahead * Math.sin(course), py - ahead * Math.cos(course));
      c.stroke();
      c.setLineDash([]);
      c.lineWidth = line;
    }
    if (boat.target) {
      c.beginPath();
      c.arc(px, py, CIRCLE * size, 0, 2 * Math.PI);
      c.stroke();
      drawNumber(c, px, py, boat.name, danger, size);
      if (layer.selected === boat.id) brackets(c, px, py, colour);
      continue;
    }
    // without a heading the symbol points the way she goes, or north
    const nose = rad(pane, (layer.orientation === "COG" ? (boat.cog ?? boat.heading) : (boat.heading ?? boat.cog)) ?? 0);
    hull(c, px, py, nose, length, width);
    if (boat.lost) {
      // a line through her, from ahead to starboard to astern to port, as long as she is (measured on a Zeus3)
      const [a, r] = [nose + Math.PI / 4, length * 0.52];
      c.moveTo(px + r * Math.sin(a), py - r * Math.cos(a));
      c.lineTo(px - r * Math.sin(a), py + r * Math.cos(a));
    }
    c.stroke();
    const echo = numbers.get(boat.id);
    if (layer.selected && [boat.id, echo?.id].includes(layer.selected)) brackets(c, px, py, colour);
    if (echo) {
      c.fillStyle = colour;
      c.beginPath();
      c.arc(px, py, 2 * size, 0, 2 * Math.PI);
      c.fill();
      drawNumber(c, px, py, echo.name, danger, size);
    }
    // no name beside her, as on a Zeus3: a tap on her tells it, and the boxes beside the picture do
  }
  c.restore();
}

/* While the radar transmits: a disc of the CPA limit round the boat, dark red and see-through, with a thin red edge */
function drawSafeRing(c, x, y, perMetre) {
  c.save();
  c.beginPath();
  c.arc(x, y, layer.cpa * perMetre, 0, 2 * Math.PI);
  c.fillStyle = "rgba(160, 0, 0, 0.35)";
  c.fill();
  c.strokeStyle = "#e01818";
  c.lineWidth = 1.5;
  c.stroke();
  c.restore();
}

function drawMarkers(c, pane, x, y, perMetre) {
  c.save();
  layer.markers.forEach((marker, i) => {
    if (!marker.on) return;
    c.lineWidth = Math.max(1, (pageHeight(c) / SYMBOL_HEIGHT) * MARKER_WIDTH[i === layer.adjusting ? "placing" : "saved"]);
    c.strokeStyle = MARKER_COLOURS[i];
    const radius = marker.range * perMetre;
    c.beginPath();
    c.arc(x, y, radius, 0, 2 * Math.PI);
    c.stroke();
    const far = Math.hypot(c.canvas.width, c.canvas.height);
    const a = rad(pane, marker.bearing);
    c.beginPath();
    c.moveTo(x, y);
    c.lineTo(x + far * Math.sin(a), y - far * Math.cos(a));
    c.stroke();
  });
  c.restore();
}

/* Where the cursor stands: on the marker while that is being placed */
function cursorPlace() {
  return layer.adjusting >= 0 ? layer.markers[layer.adjusting] : layer.cursor;
}

/* A Zeus3's cursor: thin lines across the picture and an outlined cross; on a vessel her name in a bubble for a while */
function drawCursor(c, pane, x, y, perMetre) {
  bubbles.delete(pane);
  const cursor = cursorPlace();
  if (!cursor) return;
  const a = rad(pane, cursor.bearing);
  const [px, py] = [x + cursor.range * perMetre * Math.sin(a), y - cursor.range * perMetre * Math.cos(a)];
  c.save();
  c.strokeStyle = context.ink() === "#000" ? "rgba(0, 0, 0, 0.55)" : "rgba(255, 255, 255, 0.55)";
  c.lineWidth = 1;
  c.beginPath();
  c.moveTo(0, py);
  c.lineTo(c.canvas.width, py);
  c.moveTo(px, 0);
  c.lineTo(px, c.canvas.height);
  c.stroke();
  c.strokeStyle = "#fff";
  c.fillStyle = "#000";
  c.beginPath();
  for (const [i, [dx, dy]] of [[-2, -8], [2, -8], [2, -2], [8, -2], [8, 2], [2, 2], [2, 8], [-2, 8], [-2, 2], [-8, 2], [-8, -2], [-2, -2]].entries()) {
    if (i) c.lineTo(px + dx, py + dy);
    else c.moveTo(px + dx, py + dy);
  }
  c.closePath();
  c.fill();
  c.stroke();
  const boat = chosen();
  if (boat && Date.now() - layer.selectedAt < BUBBLE) bubble(c, pane, px, py, ...bubbleText(boat));
  c.restore();
}

// where the name bubble is on each radar's picture: a tap on it opens the vessel's details
const bubbles = new WeakMap();

/* An AIS vessel's name; of a followed target its number and radar, and whether it is dangerous */
function bubbleText({ boat, danger }) {
  return boat.target ? [`${boat.name} (${boat.radarName})`, say(danger ? "dangerous" : "safe")] : [boat.name || boat.id];
}

function bubble(c, pane, px, py, ...lines) {
  const height = 12 + 28 * lines.length;
  c.font = "24px sans-serif";
  c.textAlign = "left";
  c.textBaseline = "middle";
  const width = Math.max(...lines.map((line) => c.measureText(line).width)) + 28;
  const left = px + 80 + width < c.canvas.width ? px + 80 : Math.max(4, px - 80 - width);
  const top = Math.max(4, py - 70 - height);
  bubbles.set(pane, { left, top, width, height });
  c.fillStyle = "rgba(60, 64, 68, 0.9)";
  c.strokeStyle = "#999";
  c.beginPath();
  c.moveTo(px, py);
  c.lineTo(left + width * 0.3, top + height);
  c.lineTo(left + width * 0.55, top + height);
  c.closePath();
  c.fill();
  c.stroke();
  c.fillRect(left, top, width, height);
  c.strokeRect(left, top, width, height);
  c.fillStyle = "#fff";
  lines.forEach((line, i) => c.fillText(line, left + 14, top + 21 + 28 * i));
}

/* Everything of the layer that goes on the picture; the page calls it where it draws its own symbols */
function draw(c, pane, x, y, perMetre) {
  if (!layer.on || !pane.geom) return;
  // bearings are true: without a heading there is no telling where north stands. A Zeus3 then draws our own course line alone, on a
  // ring whose 000 is at the top
  if (pane.heading === null) {
    if (!context.onChart()) drawOwnLines(c, pane, x, y, perMetre);
    return;
  }
  if (layer.safeRing && context.transmitting(pane)) drawSafeRing(c, x, y, perMetre);
  drawOwnLines(c, pane, x, y, perMetre);
  drawVessels(c, pane, x, y, perMetre);
  drawMarkers(c, pane, x, y, perMetre);
  drawCursor(c, pane, x, y, perMetre);
}

/* ---------- the data window and the data bar ---------- */

function zoneBlock(zone, i, name) {
  return `<div class="zone z${i}"><h4>${name} ${i + 1}</h4><p>${escape(zone || say("Off|zone")).replace("\n", "<br>")}</p></div>`;
}

function markerBlock(index) {
  const marker = layer.markers[index];
  const [figure, unitName] = marker.on ? length(marker.range) : ["", ""];
  return (
    `<div class="mk m${index}" data-marker="${index}"><span class="name">VRM${index + 1}</span>` +
    `<span class="val">${figure}</span><span class="unit">${unitName}</span></div>` +
    `<div class="mk m${index}" data-marker="${index}"><span class="name">EBL${index + 1}</span>` +
    `<span class="val">${marker.on ? bearingText(marker.bearing) : ""}</span><span class="unit">${marker.on ? unit() : ""}</span></div>`
  );
}

// a Zeus3 has room for so many vessels under the zones, and keeps their boxes when there are fewer
const BOXES = 3;

const pair = (label, text, unitName = "") =>
  `<div class="cell"><span class="l">${label}</span><span class="v">${text}</span><span class="u">${unitName}</span></div>`;

/* A place for a vessel that is not there: the names and units only, as on a Zeus3 */
function emptyBox() {
  const cells = [pair("SOG", "", "kn"), pair("COG", "", unit()), pair("CPA", "", "NM"), pair("TCPA", "")];
  cells.push(pair("RNG", "", "NM"), pair("BRG", "", bearingUnit()));
  return `<div class="ais empty"><h4>&nbsp;</h4><div class="grid">${cells.join("")}</div></div>`;
}

function vesselBoxes() {
  const all = listed();
  if (layer.trackedFirst) all.sort((a, b) => Number(Boolean(b.boat.target)) - Number(Boolean(a.boat.target)));
  const boxes = all.slice(0, BOXES).map(vesselBox);
  while (boxes.length < BOXES) boxes.push(emptyBox());
  return `<div class="vessels">${boxes.join("")}</div>`;
}

function vesselBox({ boat, range, bearing, cpa, tcpa, danger, past }) {
  const none = "-";
  const distance = (metres) => (metres === null ? [none, "NM"] : length(metres));
  // with one report only a Zeus3 gives no range either (seen 2027-01-02)
  const [rangeFigure, rangeUnit] = distance(boat.acquiring ? null : range);
  const [cpaFigure, cpaUnit] = distance(cpa);
  const ownRelative = unit();
  return (
    `<div class="ais${layer.selected === boat.id ? " selected" : ""}" data-boat="${escape(boat.id)}"><h4${danger ? ' class="danger"' : ""}>${say(boat.target ? "TRACKED TARGET" : "AIS VESSEL")}</h4>` +
    `<p class="who"><span>${escape(boat.name || boat.id)}</span><span>${say(boat.acquiring ? "acquiring" : boat.lost ? "lost" : danger ? "danger" : "safe")}</span></p>` +
    `<div class="grid">` +
    `${pair("SOG", shownMotion(boat).sog === null ? none : knots(shownMotion(boat).sog), "kn")}` +
    `${pair("COG", shownMotion(boat).cog === null ? none : courseText(shownMotion(boat).cog), ownRelative)}` +
    `${pair("CPA", cpaFigure, cpaUnit)}` +
    `${pair("TCPA", past ? say("PAST") : tcpa === null ? none : clock(tcpa))}` +
    `${pair("RNG", rangeFigure, rangeUnit)}` +
    `${pair("BRG", bearingText(bearing), bearingUnit())}` +
    `</div></div>`
  );
}

/* Two pictures have no data window: the most dangerous vessel stands in a see-through box on each whose radar transmits, and only
   while there is one, as on a Zeus3 */
function nearestHtml() {
  const most = listed()[0];
  if (!most?.danger) return "";
  const { boat, range, bearing, cpa, tcpa, past } = most;
  const row = (label, [figure, unitName]) => `<p><i>${label}</i><b>${figure}</b><i>${unitName}</i></p>`;
  const far = (metres) => (metres === null ? ["-", "NM"] : length(metres));
  const { sog, cog } = shownMotion(boat);
  return (
    `<h5>${escape(boat.name || boat.id)}</h5><h5>${say("danger")}</h5>` +
    row("SOG", [sog === null ? "-" : knots(sog), "kn"]) +
    row("COG", [cog === null ? "-" : courseText(cog), unit()]) +
    row("CPA", far(cpa)) +
    row("TCPA", [past ? say("PAST") : tcpa === null ? "-" : clock(tcpa), ""]) +
    row("RNG", far(range)) +
    row("BRG", [bearingText(bearing), bearingUnit()])
  );
}

function windowHtml(facts) {
  // two to a line, as a Zeus3: IR and Th, TE and SEA (Boost on a 4G)
  const row = (label, text, id) =>
    `<p><span class="l">${label}</span><span class="v"${facts.open[id] ? ` data-setting="${id}"` : ""}>${escape(text)}</span></p>`;
  return (
    `<div class="radar">${row("IR", facts.ir, "interferenceRejection")}${row("Th", facts.th, "threshold")}` +
    `${row("TE", facts.te, "targetExpansion")}${row(...facts.fourth)}` +
    `${facts.trail ? `${row("Trail", facts.trail)}<p></p>` : ""}</div>` +
    `<h4 class="bar">${say("MARKERS")}</h4><div class="markers">${markerBlock(0)}${markerBlock(1)}</div>` +
    `<div class="zones">${facts.zones.map((zone, i) => zoneBlock(zone, i, facts.zoneName)).join("")}</div>` +
    vesselBoxes()
  );
}

function barHtml() {
  const none = "---";
  const block = (label, unitName, value) =>
    `<div class="item"><div class="top"><span>${label}</span><span>${unitName}</span></div><div class="value"><div>${value}</div></div></div>`;
  // three figures, magnetic or true as the bearings are; a Zeus3's bar has no bearings from the bow
  const magnetic = reference() === "M" || (reference() === "R" && variation() !== null);
  const angle = (trueAngle) => String(Math.round(wrap360(trueAngle - (magnetic ? variation() : 0))) % 360).padStart(3, "0");
  const course = (label, trueAngle) => block(label, magnetic ? "°M" : "°T", trueAngle === null ? none : angle(trueAngle));
  const speed = (label, metresPerSecond) => block(label, "kn", metresPerSecond === null ? none : (metresPerSecond / KNOT).toFixed(1));
  const heading = !context.compass() ? block("HDG", "°M", none) : own.heading === null && own.magnetic !== null ? block("HDG", "°M", String(Math.round(wrap360(own.magnetic)) % 360).padStart(3, "0")) : course("HDG", own.heading);
  const wind = fresh(own.windAt);
  return (
    heading +
    course("COG", gpsFix() ? own.cog : null) +
    speed("STW", fresh(own.stwAt) ? own.stw : null) +
    speed("SOG", gpsFix() ? own.sog : null) +
    block(say("DEPTH"), "m", depth() ?? none) +
    speed("TWS", wind ? own.windSpeed : null) +
    course("TWD", wind && context.compass() ? own.windFrom : null)
  );
}

/* What the cursor stands on, in the box at the bottom left of the picture */
function cursorHtml() {
  const cursor = cursorPlace();
  if (!cursor) return "";
  const [figure, unitName] = length(cursor.range);
  const place =
    own.lat === null
      ? ""
      : (() => {
          const east = cursor.range * Math.sin(radians(cursor.bearing));
          const north = cursor.range * Math.cos(radians(cursor.bearing));
          const lat = own.lat + north / DEGREE;
          const lon = own.lon + east / (DEGREE * Math.cos(radians(own.lat)));
          return `<div>${dms(lat, "lat")}</div><div>${dms(lon, "lon")}</div>`;
        })();
  return `${place}<div>${figure} ${unitName}, ${bearingText(cursor.bearing)} ${unit()}</div>`;
}

/* ---------- the vessel under the cursor ---------- */

const chosen = () => (layer.selected ? listed().find((v) => v.boat.id === layer.selected) : undefined);
export const hasVessel = () => Boolean(chosen());

export function clearCursor() {
  layer.cursor = layer.selected = null;
  layer.version++;
  render(true);
}

/* From her box in the side list: the cursor goes to her, as on a Zeus3 */
function select(id) {
  const found = listed().find((v) => v.boat.id === id);
  if (!found) return;
  layer.selected = id;
  layer.selectedAt = Date.now();
  layer.cursor = { range: found.range, bearing: found.bearing };
  layer.version++;
  render(true);
}

const SHIP_TYPES = {
  30: "Fishing", 31: "Towing", 32: "Towing", 33: "Dredging", 34: "Diving", 35: "Military", 36: "Sailing", 37: "Pleasure",
  50: "Pilot", 51: "Search and rescue", 52: "Tug", 53: "Port tender", 54: "Anti-pollution", 55: "Law enforcement", 58: "Medical",
};
const TENS = { 2: "Wing in ground", 4: "High speed craft", 6: "Passenger", 7: "Cargo", 8: "Tanker", 9: "Other" };

/* A Zeus3's Tracked Target Details */
function targetHtml({ boat, range, bearing, cpa, tcpa, past, danger }) {
  const miles = (metres) => (metres > 100 * NM ? ">100.0" : (metres / NM).toFixed(2));
  const [cpaFigure, cpaUnit] = length(cpa);
  const row = (label, text, unitName = "") => `<p><span>${escape(say(label))}${unitName}:</span><b>${escape(text)}</b></p>`;
  const angle = ` (${unit()})`;
  return (
    `<div class="box target">` +
    row("ID", boat.name) +
    row("Status", say(danger ? "dangerous" : "safe")) +
    row("Distance (NM)", miles(range)) +
    row("Bearing|target", bearingText(bearing).padStart(3, "0"), angle) +
    row("SOG (kn)", knots(boat.sog)) +
    // a Zeus3 repeats her speed and course over the ground here, also while we move (seen 2026-12-29)
    row("Relative speed (kn)", knots(boat.sog)) +
    row("COG", courseText(boat.cog), angle) +
    row("Relative course", courseText(boat.cog), angle) +
    row("CPA", cpa > 100 * NM ? ">100.0" : cpaFigure, ` (${cpaUnit})`) +
    row("TCPA (hrs)", past ? say("PAST") : tcpa === null ? "-" : clock(tcpa)) +
    `</div>`
  );
}

/* A Zeus3's AIS Vessel Details; what the vessel has not said reads "no data" */
function detailsHtml({ boat, range, bearing, cpa, tcpa, danger }) {
  const said = boat.details || {};
  const none = '<span class="none">no data</span>';
  const rows = (list) =>
    `<div class="box">${list.map(([label, text]) => `<p><span>${say(label)}:</span><b>${text === undefined || text === null || text === "" ? none : escape(say(text))}</b></p>`).join("")}</div>`;
  const yes = (value, on, off) => (value === undefined ? undefined : value ? on : off);
  const figure = (value, digits) => (value === undefined || value === null ? undefined : value.toFixed(digits));
  const type = said["design.aisShipType"]?.id;
  const eta = said["navigation.destination.eta"];
  const motion = shownMotion(boat);
  const sog = boat.sog === null ? undefined : knots(boat.sog);
  const course = boat.cog === null ? undefined : `${bearingText(boat.cog)} ${unit()}`;
  return (
    `<p class="name">${escape(boat.name || "no name")} (MMSI: ${escape(boat.id)})</p><div class="columns"><div>` +
    rows([
      ["Callsign", said["communication.callsignVhf"]],
      ["IMO", said["registrations.imo"]],
      ["AIS class", said["sensors.ais.class"]],
      ["Type", SHIP_TYPES[type] ?? TENS[Math.floor(type / 10)]],
      ["Length (m)", figure(said["design.length"]?.overall, 1)],
      ["Beam (m)", figure(said["design.beam"], 1)],
    ]) +
    rows([
      ["Bearing|details", `${bearingText(bearing)} ${unit()}`],
      ["Distance", length(range).join(" ")],
      ["CPA", cpa === null ? undefined : length(cpa).join(" ")],
      ["TCPA|details", tcpa === null ? undefined : clock(tcpa)],
      ["Relative speed (kn)", motion.sog === null ? undefined : knots(motion.sog)],
      ["Relative course", motion.cog === null ? undefined : `${bearingText(motion.cog)} ${unit()}`],
    ]) +
    `</div><div>` +
    rows([
      ["Status", danger ? "Dangerous" : "Safe"],
      ["NavStatus", said["navigation.state"]],
      ["Draught (m)", figure(said["design.draft"]?.current, 1)],
      ["Latitude", boat.lat === null ? undefined : dms(boat.lat, "lat")],
      ["Longitude", boat.lon === null ? undefined : dms(boat.lon, "lon")],
      ["RAIM", yes(said["sensors.ais.raim"], "In use", "Not in use")],
      ["Accuracy", yes(said["sensors.ais.accuracy"], "High (10 m or better)", "Low (over 10 m)")],
      ["ROT (°/s)", figure(said["navigation.rateOfTurn"] === undefined ? undefined : degrees(said["navigation.rateOfTurn"]), 1)],
      ["SOG (kn)", sog],
      ["COG", course],
      ["Heading", boat.heading === null ? undefined : `${bearingText(boat.heading)} ${unit()}`],
      ["Destination", said["navigation.destination.commonName"]],
      ["ETA (UTC)", eta === undefined ? undefined : new Date(eta * 1000).toISOString().slice(0, 16).replace("T", " ")],
      ["DTE", yes(said["sensors.ais.dte"], "Available", "Not available")],
    ]) +
    `</div></div>`
  );
}

let details = null;

export function showDetails() {
  const found = chosen();
  if (!found) return;
  details?.element.remove();
  const element = document.createElement("div");
  const target = found.boat.target;
  element.className = `window ais-details${target ? " target-details" : ""}`;
  element.innerHTML =
    '<div class="page"><div class="head"><h2>' + say(target ? "Tracked target details" : "AIS vessel details") + '</h2><button type="button" title="Close">×</button></div>' +
    '<div class="scroll"></div>' + (target ? "</div>" : '<div class="foot"><button type="button" disabled>' + say("Call") + '</button><span>DSC function is disabled: there is no VHF</span></div></div>');
  element.querySelector(".head button").onclick = () => {
    element.remove();
    details = null;
  };
  details = { element, id: found.boat.id, html: "" };
  // #app is in the browser's top layer: only what is inside it shows
  document.getElementById("app").append(element);
  updateDetails();
}

function updateDetails() {
  if (!details) return;
  const found = listed().find((v) => v.boat.id === details.id);
  // a vessel that is gone keeps her last figures, and says so
  const html = found ? (found.boat.target ? targetHtml(found) : detailsHtml(found)) : details.html.replace(/^(<p class="lost">.*?<\/p>)?/, '<p class="lost">No longer received: the last figures.</p>');
  if (html !== details.html) details.element.querySelector(".scroll").innerHTML = details.html = html;
}

/* A device may have a wider font: what does not fit in the bar gets smaller. Both widths are offsetWidth: Safari does not give every kind of measure in the same units on a page that is scaled with CSS zoom */
function fitValues(bar) {
  for (const value of bar.querySelectorAll(".value")) {
    const text = value.firstElementChild;
    const part = (0.97 * value.offsetWidth) / text.offsetWidth;
    if (part < 1) value.style.fontSize = `${Math.floor(parseFloat(getComputedStyle(value).fontSize) * part)}px`;
  }
}

function render(force) {
  if (!context) return;
  document.body.classList.toggle("layer", layer.on);
  clearButton.hidden = !layer.on || !cursorPlace();
  clearButton.textContent = say(layer.adjusting >= 0 ? "Save EBL/VRM" : "Clear cursor");
  updateDetails();
  // the chart has no data window of the radar, as on a Zeus3
  document.body.classList.toggle("layer-window", layer.on && layer.dataBar && !context.onChart());
  if (!layer.on) return;
  const pane = context.pane();
  if (!pane) return;
  const html = `${windowHtml(context.facts(pane))}\u0000${barHtml()}\u0000${cursorHtml()}\u0000${context.panes().length > 1 ? nearestHtml() : ""}`;
  if (html === drawn && !force) return;
  // never replace what is under a held mouse button or finger: a tap would be lost
  if (context.held() && !force) return;
  drawn = html;
  const [window_, bar, cursor, nearest] = html.split("\u0000");
  context.window.innerHTML = window_;
  context.bar.innerHTML = bar;
  fitValues(context.bar);
  for (const it of context.panes()) {
    const danger = it.element.querySelector(".nearest");
    danger.innerHTML = context.transmits(it) ? nearest : "";
    danger.hidden = !danger.innerHTML;
    const box = it.element.querySelector(".cursor");
    if (!box) continue;
    box.innerHTML = it === pane ? cursor : "";
    // without a heading neither cursor nor marker is on the picture
    box.hidden = it !== pane || !cursorPlace() || it.heading === null;
  }
}

/* ---------- the pointer on the picture ---------- */

function place(pane, event) {
  const rect = pane.overlay.getBoundingClientRect();
  const k = pane.overlay.width / rect.width;
  // The page is scaled with CSS zoom, and WebKit (the iPad) then gives rectangles in the page's own units but the pointer in
  // the window's: the body, as wide as the window, says how the two compare (1 in a browser that gives both alike).
  const unit = document.body.getBoundingClientRect().width / innerWidth;
  const [dx, dy] = [(event.clientX * unit - rect.left) * k - pane.geom.x, (event.clientY * unit - rect.top) * k - pane.geom.y];
  const screen = degrees(Math.atan2(dx, -dy));
  return { range: Math.hypot(dx, dy) / pane.geom.perMetre, bearing: wrap360(screen - pane.geom.north), px: dx, py: dy };
}

function move(pane, event) {
  const at = place(pane, event);
  const marker = layer.markers[layer.adjusting];
  marker.range = Math.max(1, at.range);
  marker.bearing = at.bearing;
  layer.version++;
}

function tap(pane, event) {
  const at = place(pane, event);
  const named = bubbles.get(pane);
  if (named) {
    const [dx, dy] = [at.px + pane.geom.x - named.left, at.py + pane.geom.y - named.top];
    if (dx >= 0 && dx <= named.width && dy >= 0 && dy <= named.height) return showDetails();
  }
  let near = null;
  let best = TAP;
  for (const { boat, range, bearing } of listed(true)) {
    const a = rad(pane, bearing);
    const d = Math.hypot(at.px - range * pane.geom.perMetre * Math.sin(a), at.py + range * pane.geom.perMetre * Math.cos(a));
    if (d < best) [near, best] = [{ boat, range, bearing }, d];
  }
  // of a ship with both, a Zeus3 takes the tracked target
  const target = near && numbersOf(listed(true)).get(near.boat.id);
  if (target) near = { boat: target, range: target.range, bearing: target.bearing };
  layer.selected = near ? near.boat.id : null;
  layer.selectedAt = Date.now();
  layer.cursor = near ? { range: near.range, bearing: near.bearing } : { range: at.range, bearing: at.bearing };
  layer.version++;
  render(true);
}

function attach(pane) {
  const box = document.createElement("div");
  box.className = "cursor";
  box.hidden = true;
  pane.element.append(box);
  box.addEventListener("click", (event) => event.stopPropagation());
  let dragging = false;
  pane.element.addEventListener("pointerdown", (event) => {
    // the first touch only closes what lies over the picture
    if (context.covered()) return;
    if (!layer.on || layer.adjusting < 0 || !pane.geom || pane.heading === null) return;
    if (event.target.closest(".zoom, .dials, .quick, .cursor")) return;
    dragging = true;
    pane.element.setPointerCapture?.(event.pointerId);
    move(pane, event);
  });
  pane.element.addEventListener("pointermove", (event) => {
    if (dragging) move(pane, event);
  });
  for (const end of ["pointerup", "pointercancel"]) pane.element.addEventListener(end, () => (dragging = false));
  pane.element.addEventListener("click", (event) => {
    // the page used this tap to close a menu or a box
    if (event.defaultPrevented) return;
    if (!layer.on || layer.adjusting >= 0 || !pane.geom || pane.heading === null) return;
    // the way of the click, not its target's parents: a key in a box that was drawn again has none any more
    const keys = ["zoom", "dials", "quick", "cursor"];
    if (event.composedPath().some((node) => keys.some((name) => node.classList?.contains(name)))) return;
    tap(pane, event);
  });
}

/* ---------- what the page asks of the layer ---------- */

/* The context: `window` and `bar` (the elements), `pane()` (the one on show), `panes()`, `facts(pane)` (the radar's settings as
   words), `held()` (a button is down), `covered()` (a menu or a dial's settings are open), `placed()` (a marker was saved with the key on
   the picture), `transmitting(pane)` */
function start(given) {
  context = given;
  clearButton.id = "clear-cursor";
  clearButton.type = "button";
  clearButton.textContent = say("Clear cursor");
  clearButton.hidden = true;
  clearButton.onclick = () => {
    if (layer.adjusting < 0) return clearCursor();
    adjust(-1);
    context.placed();
  };
  // on the plotter's screen: never over the bar below it, which is ours
  document.querySelector("main").append(clearButton);
  load();
  context.window.addEventListener("click", (event) => {
    const mark = event.target.closest("[data-marker]");
    if (mark) toggle(Number(mark.dataset.marker));
    const vessel = event.target.closest("[data-boat]");
    if (vessel) select(vessel.dataset.boat);
    const setting = event.target.closest("[data-setting]");
    if (setting) context.setting(setting.dataset.setting);
  });
  setInterval(() => {
    render();
    layer.version++;
  }, 1000);
  if (layer.on) connect();
  render(true);
}

// remember: false for a switch the page makes by itself, which is not the user's choice
function setOn(on, remember = true) {
  layer.on = on;
  if (!on) layer.adjusting = -1;
  if (remember) save();
  connect();
  layer.version++;
  render(true);
}

function toggle(index) {
  const marker = layer.markers[index];
  marker.on = !marker.on;
  if (marker.on) {
    // the first time, as a Zeus3 starts it; after that where it was
    if (!marker.range) {
      marker.range = MARKER_START[index].share * context.range();
      marker.bearing = wrap360(MARKER_START[index].bearing + (variation() ?? 0));
    }
  } else if (layer.adjusting === index) layer.adjusting = -1;
  layer.version++;
  render(true);
}

function adjust(index) {
  if (layer.adjusting === index) return;
  layer.adjusting = index;
  if (index >= 0) layer.cursor = layer.selected = null;
  layer.version++;
  render(true);
}

const flip = (name) => {
  layer[name] = !layer[name];
  save();
  layer.version++;
  render(true);
};

const STEPS = { cpa: CPA_STEPS, tcpa: TCPA_STEPS, range: RANGE_STEPS, lost: LOST_STEPS, hideSlow: HIDE_STEPS, shown: SHOWN_STEPS, most: MOST_STEPS, mostTracked: MOST_STEPS };

/* A choice in words, as the Zeus3's dialog words it */
const labelOf = {
  cpa: (v) => `${v} m`,
  tcpa: (v) => `${clock(v).slice(2)} mm:ss`,
  range: (v) => (v ? `${v / NM} NM` : "All|range"),
  lost: (v) => (v >= 60 ? `${v / 60}min` : `${v}sec`),
  hideSlow: (v) => (v ? `${v} kn` : "Off|slower"),
  shown: (v) => ["All targets", "Dangerous targets", "No targets"][v],
  most: (v) => (v ? String(v) : "All"),
  mostTracked: (v) => (v ? String(v) : "All"),
};

/* Several settings at once, from the dialog's Save */
function apply(values) {
  Object.assign(layer, values);
  save();
  layer.version++;
  render(true);
}

function setBearings(mode) {
  layer.bearings = mode;
  save();
  layer.version++;
  render(true);
}

/* What the picture's drawing depends on, so that the page draws it again when it changes */
const key = () => `${layer.on} ${layer.version}`;

export { layer, STEPS, BEARINGS, LENGTHS, HISTORY, extension, apply, startNew, setBearings, flip, labelOf, start, attach, geometry, draw, setOn, toggle, adjust, key, render, unit, bearingText, length };
