/* The plotter layer of the plotter view: what a real plotter (a Zeus3, Zeus S or Vulcan) adds around its radar picture, so that
 * the radar simulator's page on a PC or an iPad can be used the same way: a data window beside the picture (radar settings,
 * markers, guard zones, AIS vessels), a data bar (heading, speed, position, depth, time, steering, waypoint bearing), AIS symbols
 * on the picture, EBL/VRM, and a cursor with a read-out. Switched on and off from the Scenario menu.
 *
 * It reads own ship and the AIS vessels from mayara's Signal K stream (`/signalk/v1/stream`), the one the PPI viewer uses, and the
 * radar's controls from the page. It sends nothing to a radar. Positions are shown in degrees, minutes and seconds. */

import { wsBase } from "./api.js";

const NM = 1852;
const KNOT = NM / 3600;
const DEGREE = NM * 60; // metres to a degree of latitude
const STORE = "plotter.layer";
// a vessel not heard from for this long is forgotten, whatever "hide lost" says
const STALE = 60 * 60 * 1000;
// the choices of "Vessels and tracked targets", as a Zeus3 has them; the first of each is where it starts there
const CPA_STEPS = [2000, 200, 500, 1000, 3000, 5000];
const TCPA_STEPS = [30 * 60, 5 * 60, 10 * 60, 15 * 60, 60 * 60];
const RANGE_STEPS = [0, NM, 2 * NM, 5 * NM, 10 * NM];
// as on a Zeus3 it starts at 10 s, which also keeps moored vessels out: they report only now and then
const LOST_STEPS = [10, 30, 60, 3 * 60, 10 * 60];
// distances under this are shown in metres, above it in nautical miles
const SHORT = NM / 10;
const BEARINGS = ["auto", "T", "M", "R"];
// Settings > Vessels > Extension lines > Length, the choices of a Zeus3: a distance, or the way made in a time
const LENGTHS = ["1 nm", "10 nm", "100 nm", "1 min", "2 min", "10 min", "30 min", "60 min", "120 min", "Infinite"];
const EXTENSION_TICKS = ["ownCog", "ownHeading", "otherCog"];
// Settings > Vessels > History length, as on a Zeus3: the way a vessel has come, in seconds back
const HISTORY = { off: 0, "30 secs": 30, "1 min": 60, "3 min": 180, "6 min": 360, "15 min": 900, "30 min": 1800 };
const HIDE_STEPS = [1, 0, 0.5, 2, 3, 5];
const MARKER_COLOURS = ["#1bc4c4", "#3a6fe0"];
// what a marker starts at when it is first put on, as on a Zeus3: VRM, and EBL in degrees magnetic
const MARKER_START = [{ range: 20, bearing: 27 }, { range: 1.2 * NM, bearing: 57 }];
const TAP = 24; // pixels: a tap this close to a vessel's symbol is on that vessel

const own = { lat: null, lon: null, heading: null, magnetic: null, cog: null, sog: null, depth: null, steer: null, waypoint: null };
const vessels = new Map();
const layer = {
  on: false,
  // vessels slower than this many knots are not shown; 0 shows them all
  hideSlow: 1,
  // a vessel is dangerous when it comes closer than `cpa` metres within `tcpa` seconds
  cpa: CPA_STEPS[0],
  tcpa: TCPA_STEPS[0],
  // vessels further than this many metres are not shown; 0 shows all
  range: 0,
  // a vessel not heard from for this many seconds is dropped
  lost: LOST_STEPS[0],
  // the radar data window (a Zeus3 calls it "Show data bar") and the safe ring, a disc of the CPA limit while transmitting
  dataBar: true,
  safeRing: false,
  // how bearings are shown: "auto" (°T/°M: magnetic when the variation is known), "T", "M" or "R" (from the bow)
  bearings: "auto",
  // the extension lines, starting as on the desk Zeus3 (2026-12-23)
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
  adjusting: -1,
  // where the cursor is, from own ship: metres and true bearing; and the vessel it is on
  cursor: null,
  selected: null,
  // counts changes that the picture must be drawn again for
  version: 0,
};
let context = null;
let socket = null;
let drawn = "";

const radians = (degrees) => (degrees * Math.PI) / 180;
const degrees = (rad) => (rad * 180) / Math.PI;
const wrap360 = (a) => ((a % 360) + 360) % 360;
const escape = (text) => String(text).replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]);

/* ---------- what is remembered ---------- */

function load() {
  try {
    const saved = JSON.parse(localStorage.getItem(STORE) || "{}");
    // kept by a page from before 2026-12-23: its starting values for these two were not the Zeus3's
    if (saved.v !== 2) [saved.lost, saved.safeRing] = [];
    if (typeof saved.on === "boolean") layer.on = saved.on;
    if (HIDE_STEPS.includes(saved.hideSlow)) layer.hideSlow = saved.hideSlow;
    for (const [name, steps] of [["cpa", CPA_STEPS], ["tcpa", TCPA_STEPS], ["range", RANGE_STEPS], ["lost", LOST_STEPS]]) {
      if (steps.includes(saved[name])) layer[name] = saved[name];
    }
    for (const name of ["dataBar", "safeRing"]) if (typeof saved[name] === "boolean") layer[name] = saved[name];
    if (BEARINGS.includes(saved.bearings)) layer.bearings = saved.bearings;
    for (const name of EXTENSION_TICKS) if (typeof saved[name] === "boolean") layer[name] = saved[name];
    for (const name of ["ownLength", "otherLength"]) if (LENGTHS.includes(saved[name])) layer[name] = saved[name];
    if (Object.hasOwn(HISTORY, saved.history)) layer.history = saved.history;
    if (/^\d{9}$/.test(saved.mmsi)) layer.mmsi = saved.mmsi;
    if (["Absolute", "Relative"].includes(saved.motion)) layer.motion = saved.motion;
    if (["COG", "Heading"].includes(saved.orientation)) layer.orientation = saved.orientation;
  } catch (error) {
    // not remembered: the layer starts off, hiding vessels under 1 kn
  }
}

function save() {
  try {
    const { on, hideSlow, cpa, tcpa, range, lost, dataBar, safeRing, bearings, ownCog, ownHeading, ownLength, otherCog, otherLength, history, mmsi, motion, orientation } = layer;
    const kept = { v: 2, on, hideSlow, cpa, tcpa, range, lost, dataBar, safeRing, bearings, ownCog, ownHeading, ownLength, otherCog, otherLength, history, mmsi, motion, orientation };
    localStorage.setItem(STORE, JSON.stringify(kept));
  } catch (error) {
    // storage may be absent or refuse
  }
}

/* ---------- own ship and the vessels, from the Signal K stream ---------- */

function handle(update, who) {
  if (!update.values) return;
  const mine = who === "self";
  let boat = null;
  if (!mine) {
    boat = vessels.get(who) || { id: who, name: "", lat: null, lon: null, sog: null, cog: null, heading: null };
    boat.seen = Date.now();
  }
  for (const { path = "", value } of update.values) {
    if (value === null || value === undefined) continue;
    if (mine) {
      if (path === "navigation.position") [own.lat, own.lon] = [value.latitude, value.longitude];
      else if (path === "navigation.headingTrue") own.heading = degrees(value);
      else if (path === "navigation.headingMagnetic") own.magnetic = degrees(value);
      else if (path === "navigation.courseOverGroundTrue") own.cog = degrees(value);
      else if (path === "navigation.speedOverGround") own.sog = value;
      else if (path === "environment.depth.belowTransducer") own.depth = value;
      else if (path === "steering.autopilot.target.headingMagnetic") own.steer = degrees(value);
      else if (path === "navigation.courseRhumbline.nextPoint.bearingMagnetic") own.waypoint = degrees(value);
    } else if (path === "") {
      if (typeof value.name === "string") boat.name = value.name;
    } else if (path === "navigation.position") {
      [boat.lat, boat.lon] = [value.latitude, value.longitude];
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
  boat.trail.push([now, boat.lat, boat.lon]);
}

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

function connect() {
  if (socket || !layer.on) return;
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

/* The reference bearings are shown against: true, magnetic (when the variation is known) or from the bow */
function reference() {
  if (layer.bearings === "R" && own.heading !== null) return "R";
  if (layer.bearings === "T") return "T";
  return variation() === null ? "T" : "M";
}

const unit = () => `°${reference()}`;
export const ownHeading = () => own.heading;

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
  return metres < SHORT ? [metres.toFixed(1), "m"] : [(metres / NM).toFixed(2), "NM"];
}

const knots = (metresPerSecond) => (metresPerSecond / KNOT).toFixed(2);
const bearingText = (trueBearing) => String(Math.round(shown(trueBearing)) % 360).padStart(3, "0");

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
  if (speed < 1e-6) {
    result.cpa = result.range;
    return result;
  }
  const time = -(east * ve + north * vn) / speed;
  if (time <= 0) {
    // going away: the closest it came is behind us
    result.cpa = result.range;
    return result;
  }
  result.cpa = Math.hypot(east + ve * time, north + vn * time);
  result.tcpa = time;
  result.danger = result.cpa < layer.cpa && time < layer.tcpa;
  return result;
}

/* The vessels on show: not stale, not slower than the limit, the dangerous first, then the nearest */
function listed() {
  if (!aisShown) return [];
  const limit = layer.hideSlow * KNOT;
  const now = Date.now();
  const out = [];
  for (const [id, boat] of vessels) {
    if (id === layer.mmsi) continue;
    if (now - boat.seen > STALE) {
      vessels.delete(id);
      continue;
    }
    if (now - boat.seen > layer.lost * 1000) continue;
    if (layer.hideSlow && boat.sog !== null && boat.sog < limit) continue;
    const sees = relative(boat);
    if (sees && (!layer.range || sees.range <= layer.range)) out.push({ boat, ...sees });
  }
  return out.sort((a, b) => Number(b.danger) - Number(a.danger) || a.range - b.range);
}

/* ---------- drawing on the picture ---------- */

function geometry(pane, x, y, perMetre, north) {
  pane.geom = { x, y, perMetre, north };
}

function rad(pane, angle) {
  return radians(angle + pane.geom.north);
}

/* A hull: a pointed bow and a flat stern, along the heading. Dangerous vessels are yellow with a see-through disc and a yellow
   vector, the others white */
function hull(c, px, py, nose) {
  const at = (ahead, side) => [px + ahead * Math.sin(nose) + side * Math.cos(nose), py - ahead * Math.cos(nose) + side * Math.sin(nose)];
  c.beginPath();
  c.moveTo(...at(15, 0));
  c.lineTo(...at(6, 7));
  c.lineTo(...at(-12, 7));
  c.lineTo(...at(-12, -7));
  c.lineTo(...at(6, -7));
  c.closePath();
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
  c.strokeStyle = "#fff";
  c.lineWidth = 1.5;
  // lying still there is no course to speak of
  if (layer.ownCog && own.sog > 0.05) line(own.cog, [6, 4]);
  if (layer.ownHeading) line(own.heading, []);
  c.restore();
}

/* The blue line behind a vessel: where she was, up to the History length ago */
function drawHistory(c, pane, x, y, perMetre, boat) {
  const seconds = HISTORY[layer.history];
  if (!seconds || !boat.trail || own.lat === null) return;
  const since = Date.now() - seconds * 1000;
  const points = boat.trail.filter(([at]) => at >= since);
  if (points.length < 2) return;
  c.save();
  c.strokeStyle = "#6f86d6";
  c.lineWidth = 2.5;
  c.beginPath();
  for (const [i, [, lat, lon]] of points.entries()) {
    const sees = relative({ lat, lon, sog: null, cog: null });
    const at = rad(pane, sees.bearing);
    const to = [x + sees.range * perMetre * Math.sin(at), y - sees.range * perMetre * Math.cos(at)];
    if (i) c.lineTo(...to);
    else c.moveTo(...to);
  }
  c.stroke();
  c.restore();
}

function drawVessels(c, pane, x, y, perMetre) {
  const stale = Date.now();
  c.save();
  c.lineWidth = 2;
  c.font = "14px sans-serif";
  c.textAlign = "left";
  for (const { boat, range, bearing, danger } of listed()) {
    const at = rad(pane, bearing);
    const [px, py] = [x + range * perMetre * Math.sin(at), y - range * perMetre * Math.cos(at)];
    drawHistory(c, pane, x, y, perMetre, boat);
    const colour = danger ? "#ffd800" : "#ffffff";
    c.strokeStyle = c.fillStyle = colour;
    c.globalAlpha = stale - boat.seen > 60 * 1000 ? 0.5 : 1;
    if (danger) {
      c.globalAlpha *= 0.3;
      c.beginPath();
      c.arc(px, py, 20, 0, 2 * Math.PI);
      c.fill();
      c.globalAlpha = stale - boat.seen > 60 * 1000 ? 0.5 : 1;
    }
    const motion = shownMotion(boat);
    if (layer.otherCog && motion.cog !== null && motion.sog > 0.05) {
      const course = rad(pane, motion.cog);
      const ahead = extension(layer.otherLength, motion.sog) * perMetre;
      c.lineWidth = 1.5;
      c.setLineDash([6, 4]);
      c.beginPath();
      c.moveTo(px, py);
      c.lineTo(px + ahead * Math.sin(course), py - ahead * Math.cos(course));
      c.stroke();
      c.setLineDash([]);
      c.lineWidth = 2;
    }
    // without a heading the symbol points the way she goes, or north
    hull(c, px, py, rad(pane, (layer.orientation === "COG" ? (boat.cog ?? boat.heading) : (boat.heading ?? boat.cog)) ?? 0));
    c.stroke();
    if (layer.selected === boat.id) {
      c.strokeStyle = "#fff";
      c.strokeRect(px - 22, py - 22, 44, 44);
    }
    // a Zeus3 writes no name or number beside a target; the made-up boats of a training scenario keep theirs
    if (boat.id.startsWith("9999") || /^sim\b/i.test(boat.name || "")) {
      c.fillStyle = colour;
      c.fillText(boat.name || boat.id, px + 14, py - 8);
    }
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
  c.lineWidth = 1.5;
  layer.markers.forEach((marker, i) => {
    if (!marker.on) return;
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

function drawCursor(c, pane, x, y, perMetre) {
  if (!layer.cursor) return;
  const a = rad(pane, layer.cursor.bearing);
  const [px, py] = [x + layer.cursor.range * perMetre * Math.sin(a), y - layer.cursor.range * perMetre * Math.cos(a)];
  c.save();
  c.strokeStyle = "#fff";
  c.lineWidth = 1;
  c.beginPath();
  c.moveTo(px - 14, py);
  c.lineTo(px + 14, py);
  c.moveTo(px, py - 14);
  c.lineTo(px, py + 14);
  c.stroke();
  c.restore();
}

/* Everything of the layer that goes on the picture; the page calls it where it draws its own symbols */
function draw(c, pane, x, y, perMetre) {
  if (!layer.on || !pane.geom) return;
  // bearings are true: without a heading there is no telling where north stands
  if (pane.heading === null) return;
  if (layer.safeRing && context.transmitting(pane)) drawSafeRing(c, x, y, perMetre);
  drawOwnLines(c, pane, x, y, perMetre);
  drawVessels(c, pane, x, y, perMetre);
  drawMarkers(c, pane, x, y, perMetre);
  drawCursor(c, pane, x, y, perMetre);
}

/* ---------- the data window and the data bar ---------- */

function zoneBlock(zone, i) {
  return `<div class="zone z${i}"><h4>ZONE ${i + 1}</h4><p>${escape(zone || "Off").replace("\n", "<br>")}</p></div>`;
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

function vesselBox({ boat, range, bearing, cpa, tcpa, danger }) {
  const none = '<span class="none">no data</span>';
  const pair = (label, text, unitName = "") =>
    `<div class="cell"><span class="l">${label}</span><span class="v">${text}</span><span class="u">${unitName}</span></div>`;
  const distance = (metres) => (metres === null ? [none, ""] : length(metres));
  const [rangeFigure, rangeUnit] = distance(range);
  const [cpaFigure, cpaUnit] = distance(cpa);
  const ownRelative = unit();
  return (
    `<div class="ais${layer.selected === boat.id ? " selected" : ""}"><h4>AIS VESSEL</h4>` +
    `<p class="who"><span>${escape(boat.name || boat.id)}</span><span>${danger ? "danger" : "safe"}</span></p>` +
    `<div class="grid">` +
    `${pair("SOG", shownMotion(boat).sog === null ? none : knots(shownMotion(boat).sog), boat.sog === null ? "" : "kn")}` +
    `${pair("COG", shownMotion(boat).cog === null ? none : bearingText(shownMotion(boat).cog), boat.cog === null ? "" : ownRelative)}` +
    `${pair("CPA", cpaFigure, cpaUnit)}` +
    `${pair("TCPA", tcpa === null ? "" : clock(tcpa))}` +
    `${pair("RNG", rangeFigure, rangeUnit)}` +
    `${pair("BRG", bearingText(bearing), ownRelative)}` +
    `</div></div>`
  );
}

function windowHtml(facts) {
  const row = (label, text) => `<span class="l">${label}</span><span class="v">${escape(text)}</span>`;
  return (
    `<div class="radar">${row("IR", facts.ir)}${row("Th", facts.th)}${row("TE", facts.te)}${row("SEA", facts.sea)}</div>` +
    `<h4 class="bar">MARKERS</h4><div class="markers">${markerBlock(0)}${markerBlock(1)}</div>` +
    `<div class="zones">${facts.zones.map(zoneBlock).join("")}</div>` +
    listed().map(vesselBox).join("")
  );
}

function barHtml() {
  const none = '<span class="none">no data</span>';
  const block = (label, unitName, value) =>
    `<div class="item"><div class="top"><span>${label}</span><span>${unitName}</span></div><div class="value">${value}</div></div>`;
  const trueFirst = reference() === "T";
  const heading = trueFirst ? (own.heading ?? own.magnetic) : (own.magnetic ?? own.heading);
  const headingUnit = trueFirst ? (own.heading === null ? "°M" : "°T") : own.magnetic === null ? "°T" : "°M";
  const position =
    own.lat === null ? none : `<span class="pos"><b>${dms(own.lat, "lat")}</b><b>${dms(own.lon, "lon")}</b></span>`;
  return (
    block("HDG", heading === null ? "" : headingUnit, heading === null ? none : String(Math.round(wrap360(heading)) % 360).padStart(3, "0")) +
    block("BOAT SPEED", "kn", own.sog === null ? none : (own.sog / KNOT).toFixed(1)) +
    block("POS", "", position) +
    block("DEPTH", "m", own.depth === null ? none : own.depth.toFixed(1)) +
    block("TIME LOC", "", new Date().toLocaleTimeString("en-GB")) +
    block("STEER", own.steer === null ? "" : "°M", own.steer === null ? none : String(Math.round(wrap360(own.steer))).padStart(3, "0")) +
    block("WPT BRG", own.waypoint === null ? "" : "°M", own.waypoint === null ? none : String(Math.round(wrap360(own.waypoint))).padStart(3, "0"))
  );
}

/* What the cursor stands on, in the box at the bottom left of the picture */
function cursorHtml() {
  if (!layer.cursor) return "";
  const [figure, unitName] = length(layer.cursor.range);
  const place =
    own.lat === null
      ? ""
      : (() => {
          const east = layer.cursor.range * Math.sin(radians(layer.cursor.bearing));
          const north = layer.cursor.range * Math.cos(radians(layer.cursor.bearing));
          const lat = own.lat + north / DEGREE;
          const lon = own.lon + east / (DEGREE * Math.cos(radians(own.lat)));
          return `<div>${dms(lat, "lat")}</div><div>${dms(lon, "lon")}</div>`;
        })();
  let details = "";
  const boat = layer.selected && listed().find((v) => v.boat.id === layer.selected);
  if (boat) {
    details =
      `<div class="who">${escape(boat.boat.name || boat.boat.id)}</div>` +
      `<div>SOG ${boat.boat.sog === null ? "no data" : `${knots(shownMotion(boat.boat).sog)} kn`}, COG ${boat.boat.cog === null ? "no data" : `${bearingText(shownMotion(boat.boat).cog)} ${unit()}`}</div>` +
      `<div>CPA ${boat.cpa === null ? "no data" : length(boat.cpa).join(" ")}, TCPA ${boat.tcpa === null ? "no data" : clock(boat.tcpa)}</div>`;
  }
  return `${details}${place}<div>${figure} ${unitName}, ${bearingText(layer.cursor.bearing)} ${unit()}</div><button type="button" data-clear aria-label="Clear cursor">×</button>`;
}

function render(force) {
  if (!context) return;
  document.body.classList.toggle("layer", layer.on);
  document.body.classList.toggle("layer-window", layer.on && layer.dataBar);
  if (!layer.on) return;
  const pane = context.pane();
  if (!pane) return;
  const html = `${windowHtml(context.facts(pane))}\u0000${barHtml()}\u0000${cursorHtml()}`;
  if (html === drawn && !force) return;
  // never replace what is under a held mouse button or finger: a tap would be lost
  if (context.held() && !force) return;
  drawn = html;
  const [window_, bar, cursor] = html.split("\u0000");
  context.window.innerHTML = window_;
  context.bar.innerHTML = bar;
  for (const it of context.panes()) {
    const box = it.element.querySelector(".cursor");
    if (!box) continue;
    box.innerHTML = it === pane ? cursor : "";
    box.hidden = it !== pane || !layer.cursor;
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
  let near = null;
  let best = TAP;
  for (const { boat, range, bearing } of listed()) {
    const a = rad(pane, bearing);
    const d = Math.hypot(at.px - range * pane.geom.perMetre * Math.sin(a), at.py + range * pane.geom.perMetre * Math.cos(a));
    if (d < best) [near, best] = [{ boat, range, bearing }, d];
  }
  layer.selected = near ? near.boat.id : null;
  layer.cursor = near ? { range: near.range, bearing: near.bearing } : { range: at.range, bearing: at.bearing };
  layer.version++;
  render();
}

function attach(pane) {
  const box = document.createElement("div");
  box.className = "cursor";
  box.hidden = true;
  pane.element.append(box);
  box.addEventListener("click", (event) => {
    event.stopPropagation();
    if (event.target.closest("[data-clear]")) {
      layer.cursor = layer.selected = null;
      layer.version++;
      render();
    }
  });
  let dragging = false;
  pane.element.addEventListener("pointerdown", (event) => {
    if (layer.adjusting >= 0 && !context.adjustOpen()) layer.adjusting = -1;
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
    if (layer.adjusting >= 0 && !context.adjustOpen()) layer.adjusting = -1;
    if (!layer.on || layer.adjusting >= 0 || !pane.geom || pane.heading === null) return;
    if (event.target.closest(".zoom, .dials, .quick, .cursor")) return;
    tap(pane, event);
  });
}

/* ---------- what the page asks of the layer ---------- */

/* The context: `window` and `bar` (the elements), `pane()` (the one on show), `panes()`, `facts(pane)` (the radar's settings as
   words), `held()` (a button is down), `adjustOpen()` (the page where a marker is moved is open), `transmitting(pane)` */
function start(given) {
  context = given;
  load();
  context.window.addEventListener("click", (event) => {
    const mark = event.target.closest("[data-marker]");
    if (mark) toggle(Number(mark.dataset.marker));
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
      marker.range = MARKER_START[index].range;
      marker.bearing = wrap360(MARKER_START[index].bearing + (variation() ?? 0));
    }
  } else if (layer.adjusting === index) layer.adjusting = -1;
  layer.version++;
  render(true);
}

function adjust(index) {
  if (layer.adjusting === index) return;
  layer.adjusting = index;
  layer.version++;
}

const flip = (name) => {
  layer[name] = !layer[name];
  save();
  layer.version++;
  render(true);
};

const STEPS = { cpa: CPA_STEPS, tcpa: TCPA_STEPS, range: RANGE_STEPS, lost: LOST_STEPS, hideSlow: HIDE_STEPS };

/* A choice in words, as the Zeus3's dialog words it */
const labelOf = {
  cpa: (v) => `${v} m`,
  tcpa: (v) => `${clock(v).slice(2)} mm:ss`,
  range: (v) => (v ? `${v / NM} NM` : "All"),
  lost: (v) => (v >= 60 ? `${v / 60} min` : `${v} s`),
  hideSlow: (v) => (v ? `${v} kn` : "Off"),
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

export { layer, STEPS, BEARINGS, LENGTHS, HISTORY, extension, apply, setBearings, flip, labelOf, start, attach, geometry, draw, setOn, toggle, adjust, key, render, unit, bearingText, length };
