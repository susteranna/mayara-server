/* A view of one radar's two channels laid out like a chart plotter's radar page, with the menus of a B&G Zeus for a 4G and a
 * HALO20+. It reads and controls the radars through the Radar API
 * only; the other views are untouched. Each spoke is drawn at its own `range` (the distance of its last pixel), which need not
 * be the selected range. */

import { apiBase, wsBase } from "./api.js";
import * as plotterLayer from "./plotter-layer.js";
import * as chart from "./plotter-chart.js";
import { say, language, LANGUAGES, QUESTIONS, changeLanguage } from "./plotter-words.js";

const RADARS = "/signalk/v2/api/vessels/self/radars";
const SPOKES = 2048;
const SAMPLES = 1024;
const NM = 1852;
// the selected range reaches this far from the boat, as a share of half the pane's height (less in a narrow pane)
const RANGE_SHARE = 0.875;
/* The room outside the bearing scale stays as wide in a picture half as high, one above the other */
const rangeShare = () => (document.body.classList.contains("above") ? 2 * RANGE_SHARE - 1 : RANGE_SHARE);
// The strengths a radar sends, 0 to 15, in the colours of a Zeus3's palettes, read from its screen with a test picture of all sixteen side
// by side (2026-12-28). `moving` is with VelocityTrack on, when a radar sends strengths up to 13 only: 14 is then going away, 15 approaching
const solid = (list) => list.map(([r, g, b], i) => [r, g, b, i ? 255 : 0]);
const COLOURS = solid([
  [0, 0, 0], [0, 9, 145], [33, 40, 180], [27, 102, 245], [20, 160, 242], [16, 218, 242], [55, 189, 140], [22, 153, 98],
  [0, 117, 0], [23, 148, 28], [89, 213, 28], [241, 227, 25], [246, 168, 27], [213, 138, 0], [252, 111, 29], [223, 20, 0],
]);
// which of the sixteen colours those thirteen strengths get
const MOVING = [0, 1, 2, 3, 4, 6, 7, 9, 10, 11, 12, 13, 14, 15];
const moving = (colours) => MOVING.map((i) => colours[i]);
// palette 1 then has the amber of 12 in the place of its light blue, light green and yellow
const COLOURS_MOVING = moving(COLOURS).map((colour, i) => ([5, 8, 9].includes(i) ? COLOURS[12] : colour));
// the weakest three are as white as the page
const WHITE = [255, 255, 255, 0];
const ON_WHITE = [
  ...Array(4).fill(WHITE), [0, 144, 0, 255], [30, 184, 37, 255], [69, 229, 78, 255], [123, 124, 37, 255],
  ...Array(4).fill([0, 0, 0, 255]), ...Array(4).fill([255, 25, 0, 255]),
];
const GREENS = solid([0, 14, 27, 41, 55, 69, 82, 95, 111, 124, 137, 150, 164, 177, 191, 174].map((g) => [0, g, 0]));
const YELLOWS = solid([
  [0, 0, 0], [16, 15, 0], [34, 30, 0], [50, 45, 0], [67, 62, 0], [83, 77, 0], [101, 91, 0], [117, 107, 0],
  [134, 123, 0], [150, 138, 0], [168, 153, 0], [183, 168, 0], [200, 184, 0], [216, 199, 0], [235, 214, 0], [208, 195, 0],
]);
// what a radar sent for each of mayara's strengths while VelocityTrack is on: mayara spreads the thirteen over its fifteen
const SENT = [0, 1, 1, 2, 3, 4, 5, 6, 7, 8, 8, 9, 10, 11, 12, 13];
// the palettes of a radar overlay on the chart, as a Zeus3 names them
const THIN = [0, 120, 160, 200]; // how solid the weakest echoes are there
const OVERLAY_PALETTES = {
  "Full colour": COLOURS,
  Red: COLOURS.map((_, i) => [i ? 230 : 0, i ? 40 : 0, 0, THIN[i] ?? 255]),
  Magenta: COLOURS.map((_, i) => [i ? 235 : 0, i ? 60 : 0, i ? 200 : 0, THIN[i] ?? 255]),
};
const TRANSPARENCY = 15; // the slider's end, "Max"; its start is "Min"

// past the strengths: as the strongest up to where this radar's legend starts its trails, but VelocityTrack's two kinds
// in the plotter's colours (palette 1: yellow approaching, dark blue going away; red stays what is still or moves with us), then the
// 32 ages of a target trail in mayara's grey, newest first
const SHADES = 64;
const APPROACHING = [255, 230, 0, 255];
const RECEDING = [0, 64, 109, 255];
const shades = ({ colours, white, approaching = APPROACHING, receding = RECEDING }, trails, legend = {}) => {
  // a trail fades from white to grey on black, and from dark to light grey on white
  const trail = white ? (age) => 70 + 5 * age : (age) => 255 - 6 * age;
  const list = [...colours, ...Array(trails - colours.length).fill(colours[15])];
  for (const [range, colour] of [[legend.dopplerApproaching, approaching], [legend.dopplerReceding, receding]]) {
    for (let i = 0; range && i < range[1]; i++) list[range[0] + i] = colour;
  }
  return [
    ...list,
    ...Array.from({ length: 32 }, (_, age) => [trail(age), trail(age), trail(age), 255]),
    ...Array(SHADES - trails - 32).fill([0, 0, 0, 0]),
  ];
};

const $ = (id) => document.getElementById(id);
// every range of every radar, the two pictures there are, and those the page on show uses
const all = [];
let slots = [];
let panes = [];
let active = 0;
// what the plotter itself remembers, for every radar; it starts as a Zeus3 does after Restore defaults (read 2026-12-29)
const view = {
  rings: true, markers: true, compass: true, headingLine: true, lookAhead: false, palette: 0, plotter: "Zeus3", zoneTrack: true,
  // the Chart page and its radar overlay
  chart: false, overlay: false, transparency: 4, overlayPalette: "Red",
  // 0 heading up, 1 north up, 2 course up
  orientation: 0, thresholdForAll: true, symbology: true, northIndicator: true, relativeBearings: false,
  // the AIS layer: symbols and vessel figures; the radar's echoes stay without it
  ais: true,
};

/* Kept in this browser, so that another radar or a new start shows the picture as it was left */
const VIEW = "plotter.view";
try {
  const kept = JSON.parse(localStorage.getItem(VIEW)) || {};
  for (const key of Object.keys(view)) if (typeof kept[key] === typeof view[key]) view[key] = kept[key];
} catch (error) {
  // nothing kept, or no storage: as from the start
}
// a new start opens on a radar page, whatever page was on show
view.chart = false;
let forgotten = false; // this page starts again as new: what it has now is not kept
addEventListener("pagehide", () => {
  if (forgotten) return;
  try {
    localStorage.setItem(VIEW, JSON.stringify({ ...view, v: 2 }));
  } catch (error) {
    // not kept
  }
});

async function api(path, body) {
  const response = await fetch(apiBase(RADARS + path), body === undefined ? undefined : {
    method: "PUT",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  if (!response.ok) throw new Error(`${path}: ${response.status}`);
  const text = await response.text();
  return text ? JSON.parse(text) : null;
}

/* ---------- the spoke stream (protobuf `RadarMessage`) ---------- */

function varint(data, at) {
  let value = 0;
  let scale = 1;
  let byte;
  do {
    byte = data[at.i++];
    value += (byte & 0x7f) * scale;
    scale *= 128;
  } while (byte & 0x80);
  return value;
}

function fields(data, take) {
  const at = { i: 0 };
  const view = new DataView(data.buffer, data.byteOffset, data.byteLength);
  while (at.i < data.length) {
    const key = varint(data, at);
    const number = Math.floor(key / 8);
    const kind = key & 7;
    if (kind === 0) {
      take(number, varint(data, at));
    } else if (kind === 2) {
      const size = varint(data, at);
      take(number, data.subarray(at.i, at.i + size));
      at.i += size;
    } else {
      take(number, kind === 1 ? view.getFloat64(at.i, true) : 0);
      at.i += kind === 1 ? 8 : 4;
    }
  }
}

function spokes(message, each) {
  fields(message, (number, value) => {
    if (number !== 2) return;
    const spoke = {};
    fields(value, (n, v) => {
      if (n === 1) spoke.angle = v;
      else if (n === 2) spoke.bearing = v;
      else if (n === 3) spoke.range = v;
      else if (n === 5) spoke.data = v;
      else if (n === 6) spoke.lat = v;
      else if (n === 7) spoke.lon = v;
    });
    each(spoke);
  });
}

/* ---------- the picture: a texture of angle by distance, unrolled by the graphics card ---------- */

const VERTEX = "attribute vec2 p; void main() { gl_Position = vec4(p, 0.0, 1.0); }";
const FRAGMENT = `
precision highp float;
uniform sampler2D picture, colours;
uniform vec2 boat;          // pixels from the bottom left
uniform float reach;        // pixels to the last sample of a spoke
uniform float turned;       // how far the picture is turned clockwise, in turns
uniform float cut;          // strengths up to this are not shown (the plotter's threshold)
uniform float trails;       // from this value on it is the trail of an echo, the newest first
const float SAMPLES = ${SAMPLES}.0, SPOKES = ${SPOKES}.0;
const int MOST = 12;        // samples looked at along and across, at most: enough from 27 pixels off the boat on
void main() {
  vec2 d = gl_FragCoord.xy - boat;
  float r = length(d) / reach;
  if (r >= 1.0) discard;
  float turn = fract(atan(d.x, d.y) / 6.28318530718 - turned);
  // all samples that fall on this pixel, not one of them, as a Zeus3: a small echo is never lost between two pixels. The strongest counts;
  // without an echo the newest trail
  vec2 along = vec2(SAMPLES / reach, min(SPOKES / (6.28318530718 * max(length(d), 1.0)), float(MOST)));
  vec2 steps = max(ceil(along), 1.0);
  float echo = 0.0, trail = 255.0;
  for (int i = 0; i < MOST; i++) {
    if (float(i) >= steps.y) break;
    for (int k = 0; k < MOST; k++) {
      if (float(k) >= steps.x) break;
      vec2 off = (vec2(float(k), float(i)) + 0.5) / steps - 0.5;
      float one = texture2D(picture, vec2(r + off.x * along.x / SAMPLES, fract(turn + off.y * along.y / SPOKES))).r * 255.0;
      if (one > trails - 0.5) trail = min(trail, one);
      else echo = max(echo, one);
    }
  }
  float strength = echo < cut + 0.5 ? trail : echo;
  if (strength > 254.0) discard;
  gl_FragColor = texture2D(colours, vec2((strength + 0.5) / 64.0, 0.5));
}`;

// the plotter's palettes, which it numbers. `sample` has the colours of the small picture beside the number: weak echoes, stronger ones and
// the strongest. `danger` is the colour of a dangerous vessel, which a Zeus3 changes with the palette so that it stands out
const RED = [255, 25, 0, 255];
const PALETTES = [
  {
    name: "1", about: "red on black", back: "#000", colours: COLOURS, moving: COLOURS_MOVING, danger: "#ffd800",
    sample: ["rgb(0, 60, 230)", "rgb(250, 185, 0)", "rgb(225, 22, 8)"],
  },
  {
    name: "2", about: "red on white", back: "#fff", colours: ON_WHITE, moving: moving(ON_WHITE), white: true, danger: "#d020e0",
    approaching: [255, 198, 8, 255], receding: [0, 105, 169, 255], sample: ["rgb(0, 60, 230)", "rgb(250, 185, 0)", "rgb(225, 22, 8)"],
  },
  {
    name: "3", about: "green on black", back: "#000", colours: GREENS, moving: moving(GREENS), approaching: RED, danger: "#ffd800",
    sample: ["rgb(150, 30, 165)", "rgb(0, 190, 20)", "rgb(0, 190, 20)"],
  },
  {
    name: "4", about: "yellow on black", back: "#000", colours: YELLOWS, moving: moving(YELLOWS), approaching: RED, danger: "#ff3020",
    sample: ["rgb(0, 165, 205)", "rgb(230, 220, 0)", "rgb(230, 220, 0)"],
  },
];
const light = () => !view.chart && view.palette === 1;

/* The small sample beside a palette's number: a few weak echoes and a strong one */
function sample({ back, sample: [weak, middle, strong] }) {
  return `<svg viewBox="0 0 64 20" width="64" height="20" aria-hidden="true"><path fill="${back}" d="M0 0h64v20H0z"/>
    <path fill="${weak}" d="M6 5h9v2H6zM22 13h8v2h-8z"/><path fill="${middle}" d="M14 12l9-4v3l-8 4zM30 4h7v3h-7z"/>
    <path fill="${strong}" d="M42 4l6-3h13v14l-4 4H46l-4-5z"/></svg>`;
}

const tracksSpeed = (it) => value(it, "doppler") > 0;

const echoColours = (it) => {
  const on = tracksSpeed(it);
  if (view.chart && view.overlayPalette !== "Full colour") return { colours: OVERLAY_PALETTES[view.overlayPalette] || OVERLAY_PALETTES.Red };
  const palette = PALETTES[view.chart ? 0 : view.palette];
  return on ? { ...palette, colours: SENT.map((sent) => palette.moving[sent]) } : palette;
};

function renderer(canvas) {
  const gl = canvas.getContext("webgl", { preserveDrawingBuffer: false });
  if (!gl) return null;
  const program = gl.createProgram();
  for (const [kind, source] of [[gl.VERTEX_SHADER, VERTEX], [gl.FRAGMENT_SHADER, FRAGMENT]]) {
    const shader = gl.createShader(kind);
    gl.shaderSource(shader, source);
    gl.compileShader(shader);
    if (!gl.getShaderParameter(shader, gl.COMPILE_STATUS)) throw new Error(gl.getShaderInfoLog(shader));
    gl.attachShader(program, shader);
  }
  gl.linkProgram(program);
  gl.useProgram(program);
  gl.bindBuffer(gl.ARRAY_BUFFER, gl.createBuffer());
  gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 3, -1, -1, 3]), gl.STATIC_DRAW);
  const p = gl.getAttribLocation(program, "p");
  gl.enableVertexAttribArray(p);
  gl.vertexAttribPointer(p, 2, gl.FLOAT, false, 0, 0);
  gl.pixelStorei(gl.UNPACK_ALIGNMENT, 1);
  const texture = (unit, format, width, height, pixels) => {
    gl.activeTexture(gl.TEXTURE0 + unit);
    gl.bindTexture(gl.TEXTURE_2D, gl.createTexture());
    gl.texImage2D(gl.TEXTURE_2D, 0, format, width, height, 0, format, gl.UNSIGNED_BYTE, pixels);
    for (const side of [gl.TEXTURE_WRAP_S, gl.TEXTURE_WRAP_T]) gl.texParameteri(gl.TEXTURE_2D, side, gl.CLAMP_TO_EDGE);
    for (const filter of [gl.TEXTURE_MIN_FILTER, gl.TEXTURE_MAG_FILTER]) gl.texParameteri(gl.TEXTURE_2D, filter, gl.NEAREST);
  };
  gl.enable(gl.BLEND);
  gl.blendFunc(gl.SRC_ALPHA, gl.ONE_MINUS_SRC_ALPHA);
  let trails = 19;
  let marks = {};
  texture(1, gl.RGBA, SHADES, 1, new Uint8Array(shades({ colours: COLOURS }, trails).flat()));
  const empty = new Uint8Array(SAMPLES * SPOKES);
  texture(0, gl.LUMINANCE, SAMPLES, SPOKES, empty);
  gl.uniform1i(gl.getUniformLocation(program, "picture"), 0);
  gl.uniform1i(gl.getUniformLocation(program, "colours"), 1);
  const boat = gl.getUniformLocation(program, "boat");
  const reach = gl.getUniformLocation(program, "reach");
  const turned = gl.getUniformLocation(program, "turned");
  const cut = gl.getUniformLocation(program, "cut");
  const trailsFrom = gl.getUniformLocation(program, "trails");
  gl.activeTexture(gl.TEXTURE0);
  return {
    paint(colours, from = trails, legend = marks) {
      trails = from;
      marks = legend;
      gl.activeTexture(gl.TEXTURE1);
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, SHADES, 1, 0, gl.RGBA, gl.UNSIGNED_BYTE, new Uint8Array(shades(colours, trails, marks).flat()));
      gl.activeTexture(gl.TEXTURE0);
    },
    put(angle, data) {
      const length = Math.min(data.length, SAMPLES);
      gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, angle % SPOKES, length, 1, gl.LUMINANCE, gl.UNSIGNED_BYTE, data.subarray(0, length));
    },
    release() {
      gl.getExtension("WEBGL_lose_context")?.loseContext();
    },
    clear() {
      gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, SAMPLES, SPOKES, gl.LUMINANCE, gl.UNSIGNED_BYTE, empty);
    },
    draw(x, y, pixels, turns = 0, weakest = 0) {
      gl.viewport(0, 0, canvas.width, canvas.height);
      gl.clear(gl.COLOR_BUFFER_BIT);
      gl.uniform2f(boat, x, canvas.height - y);
      gl.uniform1f(reach, pixels);
      gl.uniform1f(turned, turns);
      gl.uniform1f(cut, weakest);
      gl.uniform1f(trailsFrom, trails);
      gl.drawArrays(gl.TRIANGLES, 0, 3);
    },
  };
}

/* ---------- rings, bearing scale and heading line ---------- */

/* The radar's own range for a reported value: a radar may report 232 m for its 231 m (1/8 nm); the picture then says "1/8 nm", as the radar does,
   and never the metres in between (owner 2026-12-18) */
function ownRange(it, range) {
  const keys = Object.keys(it.labels || {}).map(Number);
  const best = keys.reduce((a, k) => (a === undefined || Math.abs(k - range) < Math.abs(a - range) ? k : a), undefined);
  return best !== undefined && Math.abs(best - range) <= Math.max(2, best * 0.02) ? best : range;
}

/* The range's text: what the radar calls it (1/8 nm, 1/2 nm, 12 nm); metres only for a radar that names no range in nautical miles */
function rangeText(it, range) {
  // below 1/8 nm the radar speaks metres (50, 75, 100 m), whatever a list says
  if (range < NM / 8 - 1) return `${Math.round(range)} m`;
  const own = ownRange(it, range);
  return it.labels?.[own] || `${distance(range, range, false)} nm`;
}

/* A ring's label, in the unit of the range it belongs to */
function distance(metres, range, metric) {
  if (metric) return String(Math.round(metres));
  const parts = Math.round((metres / NM) * 32);
  if (parts >= 32) return String(Math.round((metres / NM) * 100) / 100);
  let [top, under] = [parts, 32];
  while (top % 2 === 0 && top > 0) [top, under] = [top / 2, under / 2];
  return `${top}/${under}`;
}

/* The sectors that are not transmitted, as a Zeus3 shows them for as long as they are on: both edges from the boat outward, and
   three arcs between them that keep their place on the screen at every range */
const SECTOR_ARCS = [0.153, 0.506, 1.009];

function drawSectors(c, pane, x, y, half, colour) {
  const bow = turned(pane) * 2 * Math.PI;
  const far = Math.hypot(c.canvas.width, c.canvas.height);
  c.save();
  c.strokeStyle = colour;
  // as clear as on a Zeus3 (its pixels measured)
  c.lineWidth = 1.5;
  c.setLineDash([]);
  for (const id of SECTORS) {
    const sector = pane.controls[id];
    if (!sector?.enabled) continue;
    const [from, to] = [sector.value + bow, sector.endValue + bow];
    c.beginPath();
    for (const angle of [from, to]) {
      c.moveTo(x, y);
      c.lineTo(x + far * Math.sin(angle), y - far * Math.cos(angle));
    }
    for (const arc of SECTOR_ARCS) {
      c.moveTo(x + arc * half * Math.sin(from), y - arc * half * Math.cos(from));
      c.arc(x, y, arc * half, from - Math.PI / 2, to - Math.PI / 2);
    }
    c.stroke();
  }
  c.restore();
}

function scale(pane, width, height, x, y, pixels, range) {
  const c = pane.overlay.getContext("2d");
  c.clearRect(0, 0, width, height);
  c.lineWidth = 1;
  // rings, their figures and the bearing scale are see-through, so that land runs on under them, as on a Zeus3 (measured)
  const veil = (strength) => `rgba(${light() ? "0, 0, 0" : "255, 255, 255"}, ${strength})`;
  c.strokeStyle = veil(0.28);
  c.fillStyle = veil(0.49);
  c.font = "20px Open Sans, Segoe UI, sans-serif";
  c.textAlign = "center";
  c.textBaseline = "middle";
  // where the boat stands on the screen, for the plotter layer's pointer and symbols
  plotterLayer.geometry(pane, x, y, pixels / range, turned(pane) * 360 - (pane.heading || 0));
  // on the chart: no rings or scale of the radar, only our boat and the vessels
  if (view.chart) {
    if (view.overlay) drawSectors(c, pane, x, y, pixels, "rgba(140, 150, 155, 0.7)");
    if (plotterLayer.layer.on) plotterLayer.draw(c, pane, x, y, pixels / range);
    if (pane.heading === null) {
      c.fillStyle = "#000";
      c.textAlign = "left";
      c.fillText("No heading", 6, height - 28);
      chart.marks(c, width, height, x, y, pixels / range, null);
      return;
    }
    // no heading line, as on a Zeus3: Extension lines has one
    chart.marks(c, width, height, x, y, pixels / range, turned(pane) * 2 * Math.PI);
    return;
  }
  // Symbology off leaves the echoes only
  if (!view.symbology) return;
  // one picture above the other: no figures at the rings and only four bearings, as on a Zeus3
  const above = document.body.classList.contains("above");
  // a Zeus3 divides 3/4, 1.5, 3 and 6 nm in three, and the short ranges in two
  const rings = range <= NM / 4 + 1 ? 2 : [0.75, 1.5, 3, 6].some((nm) => Math.abs(range / NM - nm) < 0.02) ? 3 : 4;
  const beyond = Math.floor((Math.hypot(width, height) / pixels) * rings);
  for (let i = 1; i <= beyond; i++) {
    const r = (pixels * i) / rings;
    if (view.rings) {
      c.beginPath();
      c.arc(x, y, r, 0, 2 * Math.PI);
      c.stroke();
    }
    // just inside its ring, as on a Zeus3
    const at = [x + (r - 14) * Math.sin(2.3), y - (r - 14) * Math.cos(2.3)];
    if (view.markers && !above && at[0] < width - 20 && at[1] < height - 20) c.fillText(distance((range * i) / rings, range, rangeText(pane, range).endsWith(" m")), at[0], at[1]);
  }
  // the bearing scale: a band round the circle of the range in the middle of the pane. It stays there when the boat is moved
  // down to look ahead, as on a Zeus3; in a narrow pane its sides are cut straight
  const ink = light() ? "#000" : "#fff";
  const side = width / 2 - 46;
  const radius = pixels;
  const middle = height / 2 + 6;
  const BAND = radius * (above ? 0.125 : 0.05);
  if (view.compass) {
    const edge = (r, half) => {
      // where the circle meets the straight sides, from the horizontal
      const a = half < r ? Math.acos(half / r) : 0;
      c.moveTo(x - r * Math.cos(a), middle - r * Math.sin(a));
      c.arc(x, middle, r, Math.PI + a, 2 * Math.PI - a);
      c.arc(x, middle, r, a, Math.PI - a);
      c.closePath();
    };
    c.fillStyle = veil(0.05);
    c.beginPath();
    edge(radius + BAND, side + BAND);
    edge(radius, side);
    c.fill("evenodd");
    c.strokeStyle = veil(0.47);
    c.beginPath();
    edge(radius, side);
    c.stroke();
  }
  // from the boat to the scale, wherever the boat is in the pane
  const toScale = (a) => {
    const [sin, cos] = [Math.sin(a), Math.cos(a)];
    const up = y - middle;
    const toCircle = up * cos + Math.sqrt(Math.max(radius * radius - up * up * sin * sin, 0));
    return Math.min(toCircle, Math.abs(sin) > 1e-6 ? side / Math.abs(sin) : Infinity);
  };
  c.fillStyle = ink;
  c.font = "16px Open Sans, Segoe UI, sans-serif";
  // where the bow and north stand on the screen, in degrees clockwise from the top
  const bow = turned(pane) * 360;
  const north = bow - (pane.heading || 0);
  // the scale reads true or magnetic bearings, as the Bearings setting says, or bearings from the bow
  const zero = view.relativeBearings || pane.heading === null ? bow : north + plotterLayer.scaleOffset();
  for (let degrees = 0; view.compass && degrees < 360; degrees += above ? 90 : 15) {
    const a = ((degrees + zero) * Math.PI) / 180;
    const [sin, cos] = [Math.sin(a), Math.cos(a)];
    const r = toScale(a);
    const long = degrees % 45 === 0;
    // every 45 degrees a thick white mark, the others thin; the North indicator of a Zeus3 is a still thicker one at 000, no letter
    const indicator = degrees === 0 && view.northIndicator && pane.heading !== null && !view.relativeBearings;
    c.strokeStyle = long ? ink : light() ? "#000" : "#ccc";
    c.lineWidth = indicator ? 3.5 : long ? 2.2 : 1;
    c.beginPath();
    c.moveTo(x + r * sin, y - r * cos);
    c.lineTo(x + (r + (long ? BAND + 3 : BAND - 3)) * sin, y - (r + (long ? BAND + 3 : BAND - 3)) * cos);
    c.stroke();
    if (long) c.fillText(String(degrees).padStart(3, "0"), x + (r + BAND + 17) * sin, y - (r + BAND + 13) * cos);
  }
  c.lineWidth = 1;
  drawZones(c, pane, x, y, pixels / range);
  // the plotter layer draws the vessels itself, from the Signal K stream; without it only the training scenario's
  if (plotterLayer.layer.on) plotterLayer.draw(c, pane, x, y, pixels / range);
  else drawAis(c, pane, x, y, pixels / range);
  drawSectors(c, pane, x, y, pixels / rangeShare(), "#d485cf");
  // up to 100 m; at longer ranges a Zeus3 leaves her out
  if (plotterLayer.layer.on && range < NM / 8 - 1) {
    const antenna = { forward: value(pane, "antennaForward") ?? 0, starboard: value(pane, "antennaStarboard") ?? 0 };
    plotterLayer.drawOwnShip(c, x, y, pixels / range, (bow * Math.PI) / 180, antenna);
  }
  if (!view.headingLine) return;
  c.strokeStyle = ink;
  c.lineWidth = 1;
  c.beginPath();
  c.moveTo(x, y);
  // to the bearing scale, as a Zeus3 draws it
  const long = toScale((bow * Math.PI) / 180);
  c.lineTo(x + long * Math.sin((bow * Math.PI) / 180), y - long * Math.cos((bow * Math.PI) / 180));
  c.stroke();
}

/* A dial as on a Zeus3: a thin arc of 156 degrees with a hook at both ends, and round it a thick band over a part of it:
   up to the value, all of it in green for automatic gain, nothing for automatic sea clutter, and for the mode a block
   that moves up one step per mode */
const DIAL = { x: 83, y: 30, start: 192, sweep: 156 };

function dial(letter, text, [from, to], green) {
  const at = (radius, share) => {
    const angle = ((DIAL.start - DIAL.sweep * share) * Math.PI) / 180;
    return `${(DIAL.x + radius * Math.cos(angle)).toFixed(1)} ${(DIAL.y - radius * Math.sin(angle)).toFixed(1)}`;
  };
  const band = to > from ? `<path d="M${at(25.8, from)}A25.8 25.8 0 0 1 ${at(25.8, to)}" fill="none" stroke="${green ? "#118a11" : "#a8a8a8"}" stroke-width="5"/>` : "";
  // narrower letters, as the plotter's own, so that AUTO fits in the arc
  const word = (x, anchor, what) => `<text transform="translate(${x} ${DIAL.y + 6}) scale(0.9 1)" fill="#d2d2d2" stroke="#000" stroke-width="4" stroke-linejoin="round" paint-order="stroke" font-size="20" text-anchor="${anchor}">${what}</text>`;
  return `<svg width="118" height="53" viewBox="0 0 118 53">
    <path d="M${at(28, 0)}L${at(21.7, 0)}A21.7 21.7 0 0 1 ${at(21.7, 1)}L${at(28, 1)}" fill="none" stroke="#a0a0a0" stroke-width="1.3"/>
    ${band}${word(DIAL.x - 35, "end", letter)}${word(DIAL.x + 1, "middle", text)}</svg>`;
}

/* Which part of its dial has the band */
function dialBand(it, id) {
  const control = it.controls[id] || {};
  if (gone(it)) return [0, 0];
  if (id === "mode") {
    const modes = it.definitions.mode?.validValues ?? Object.keys(MODE_SHORT).map(Number);
    const step = modes.indexOf(control.value);
    return step < 0 ? [0, 0] : [step / modes.length, (step + 1) / modes.length];
  }
  // the sea of a 4G in Auto has the whole band, as its gain; that of a Halo has none
  if (control.auto) return id === "gain" || it.type === "4G" ? [0, 1] : [0, 0];
  return [0, Math.min(1, (value(it, id) || 0) / 100)];
}

/* ---------- one pane per channel ---------- */

/* The models whose settings and ranges are known from a plotter or a real radar; the others borrow them (owner 2026-12-22) */
const PROVEN = ["4G", "Halo20+", "Halo24"];

/* A radar (one range of it) as the reader gives it. `radar` is the record itself, so that what follows takes a record or a
   picture alike */
function radar(id, name, type) {
  const it = {
    id,
    note: PROVEN.includes(type) ? "" : "not verified",
    name,
    type,
    halo: type.startsWith("Halo"),
    // not among the reader's radars: a page's source that is not there
    missing: false,
    // was there, and its reader does not answer for it now
    lost: false,
    // true heading in degrees as the spokes give it
    heading: null,
    // the plotter's own, per radar source
    // the plotter's threshold: the chart's overlay has its own, as on a Zeus3 (30 and 50 % after Restore defaults)
    thresholds: { radar: 30, chart: 50 },
    get threshold() {
      return this.thresholds[view.chart ? "chart" : "radar"];
    },
    set threshold(percent) {
      this.thresholds[view.chart ? "chart" : "radar"] = percent;
    },
    // switched off from the Standby menu (a 4G)
    switchedOff: false,
    // its Power Save waits for a menu
    paused: false,
    seen: "",
    controls: {},
    // choices sent and not yet reported back
    pending: {},
    definitions: {},
    ranges: [],
    labels: {},
    legend: {},
    // since when its reader gives no answer
    silentSince: null,
    sectorShape: undefined,
  };
  it.radar = it;
  return it;
}

/* A picture on the page, of whatever radar it is given: both may show the same one. It answers for its radar in all that is
   the radar's own */
function pane() {
  const element = document.createElement("section");
  element.className = "pane";
  element.innerHTML = `<canvas class="chart" hidden></canvas><canvas class="echoes"></canvas><canvas class="scale"></canvas>
    <div class="title"><div class="name"></div><div class="proof"></div><div class="range"></div><div class="mode"></div></div>
    <div class="dials"></div><div class="timer"></div><div class="nearest" hidden></div><div class="quick" hidden></div><div class="standby"></div>
    <div class="zoom"><button type="button" data-step="1" aria-label="Range out">−</button>
    <button type="button" data-step="-1" aria-label="Range in">+</button></div>`;
  $("panes").append(element);
  const echoes = element.querySelector(".echoes");
  const it = {
    radar: radar("", "", ""),
    element,
    echoes,
    overlay: element.querySelector(".scale"),
    chart: element.querySelector(".chart"),
    // the picture and its spokes are there only while the radar is on a pane
    picture: null,
    socket: null,
    spokeRange: 0,
    drawn: "",
    // the dial whose settings are open on the picture
    quick: "",
  };
  for (const key of Object.keys(it.radar))
    if (key !== "radar") Object.defineProperty(it, key, { get: () => it.radar[key], set: (to) => (it.radar[key] = to) });
  // where a press began: a slider let go beside its box is no tap on the picture
  let pressedControl = false;
  element.addEventListener("pointerdown", (event) => (pressedControl = !!event.target.closest(PICTURE_KEYS)), true);
  element.addEventListener("click", (event) => {
    const slipped = pressedControl && !event.target.closest(PICTURE_KEYS);
    pressedControl = false;
    // for the plotter layer: this click puts no cursor
    if (slipped) return event.preventDefault();
    // moving an EBL/VRM marker on the picture is no tap on it; the first touch closes the menu, as on a Zeus3
    if (plotterLayer.layer.adjusting >= 0 && !covered() && !event.target.closest(".zoom, .dials, .quick")) return;
    // the first tap on the picture itself only closes what is open, a menu or a dial's settings; the next one sets the cursor
    const radarMenu = !$("menu").hidden && !FROM_HEADER.includes(path[0]);
    if (!event.target.closest(PICTURE_KEYS) && (!$("menu").hidden || panes.some((other) => !other.element.querySelector(".quick").hidden))) {
      event.preventDefault();
      $("menu").hidden = true;
      // the Power Save that waited for this menu goes on
      pauseWithMenu();
      for (const other of panes) {
        other.quick = "";
        popup(other);
      }
      show();
      return;
    }
    active = panes.indexOf(it);
    // a tap on a dial opens or closes its settings; a tap on the picture closes them
    const tapped = event.composedPath();
    const dialled = tapped.find((node) => node.dataset?.dial);
    const inside = tapped.some((node) => node.classList?.contains("quick"));
    for (const other of panes) {
      const open = other === it && dialled && value(it, "power") === 2 && it.quick !== dialled.dataset.dial;
      if (!inside) other.quick = open ? dialled.dataset.dial : "";
      popup(other);
    }
    const step = Number(event.target.dataset.step);
    if (step) zoom(it, step);
    show();
    // a menu still open shows this radar's settings
    if (!$("menu").hidden) {
      if (radarMenu) path = [];
      menu();
    }
  });
  plotterLayer.attach(it);
  return it;
}

const transparencyText = (v) => (Number(v) === 0 ? "Min" : Number(v) === TRANSPARENCY ? "Max" : String(v));

/* The chart or a radar page on the screen: the echoes have other colours on each */
function onChart(on) {
  if (view.chart === on) return;
  view.chart = on;
  plotterLayer.adjust(-1);
  for (const it of slots) it.picture?.paint(echoColours(it));
  paper();
  // the chart has no data window: its room is the chart's
  plotterLayer.render(true);
  size();
}

function value(it, id) {
  return it.controls[id]?.value;
}

function zoom(it, step) {
  if (gone(it)) return;
  const now = view.chart ? (it.chartRange ?? value(it, "range")) : value(it, "range");
  const nearest = it.ranges.reduce((best, r, i) => (Math.abs(r - now) < Math.abs(it.ranges[best] - now) ? i : best), 0);
  const next = it.ranges[nearest + step];
  if (next === undefined) return;
  if (view.chart) it.chartRange = next;
  if (!view.chart || view.overlay) set(it, "range", { value: next });
}

async function set(it, control, body) {
  // as on a Zeus3: a key for a radar that is not there does nothing
  if (it.missing || it.lost) return;
  // a radar reports a change up to a second later: show the choice at once, so that one click is seen to work.
  // Not for power, which passes through states of its own.
  if (control !== "power") {
    it.pending[control] = { body, until: Date.now() + 2500 };
    it.controls[control] = { ...it.controls[control], ...body };
    refresh();
  }
  try {
    await api(`/${it.id}/controls/${control}`, body);
  } catch (error) {
    delete it.pending[control];
    console.error(error);
  }
  await poll(it.radar);
}

/* Another radar in a picture: nothing of the one before stays */
function give(it, to) {
  if (it.radar === to) return;
  doze(it);
  Object.assign(it, { radar: to, quick: "", draft: null, chartRange: undefined, doppler: undefined, drawn: "" });
}

/* A radar that comes on a pane: its picture and its spokes */
function wake(it) {
  if (it.socket || it.missing) return;
  it.picture = renderer(it.echoes);
  it.picture?.paint(echoColours(it), it.legend.historyStart, it.legend);
  it.spokeRange = 0;
  it.drawn = "";
  listen(it);
}

/* A radar that leaves the panes gives both back. A canvas whose context was given back takes no new one. */
function doze(it) {
  if (!it.socket) return;
  const socket = it.socket;
  it.socket = null;
  socket.close();
  it.picture?.release();
  it.picture = null;
  const canvas = make("canvas", "", { className: "echoes" });
  it.echoes.replaceWith(canvas);
  it.echoes = canvas;
}

function listen(it) {
  const socket = new WebSocket(wsBase(`${RADARS}/${it.id}/spokes`));
  it.socket = socket;
  socket.binaryType = "arraybuffer";
  socket.onmessage = (event) => {
    spokes(new Uint8Array(event.data), (spoke) => {
      if (spoke.range !== it.spokeRange) {
        it.picture?.clear();
        it.spokeRange = spoke.range;
      }
      // every spoke with a heading says where the bow points
      if (scenes?.noHeading) it.heading = null;
      else if (spoke.bearing !== undefined) {
        const first = it.heading === null;
        it.heading = (((spoke.bearing - spoke.angle + SPOKES) % SPOKES) * 360) / SPOKES;
        // the menu offers the orientations once there is a heading
        if (first) refresh();
      }
      if (spoke.data) it.picture?.put(spoke.angle, spoke.data);
    });
  };
  socket.onclose = () => setTimeout(() => it.socket === socket && listen(it), 2000);
}


/* How far the picture stands turned from heading up, in turns */
function turned(it) {
  // the chart stands north up
  if (view.chart) return it.heading === null ? 0 : ((it.heading + 360) % 360) / 360;
  // course up without a route turns with the bow, as heading up: seen on a Zeus3 with the boat swinging at anchor
  if (it.heading === null || view.orientation !== 1) return 0;
  return ((it.heading + 360) % 360) / 360;
}

/* Up to which strength the plotter's threshold hides at so many percent: a Zeus3 shows what the radar sent from 15 times that share on,
   rounded down (seen at every step from 0 to 100 % with the test picture, VelocityTrack off and on, 2026-12-28) */
function hides(it, percent) {
  const lowest = Math.floor((percent * 15) / 100);
  return tracksSpeed(it) ? SENT.findLastIndex((sent) => sent < Math.max(lowest, 1)) : Math.max(lowest - 1, 0);
}

/* Weather and Bird show everything; else the plotter's threshold, in percent */
const threshold = (it) => (it.halo && [4, 5].includes(value(it, "mode")) ? 0 : it.threshold);

function frame() {
  for (const it of panes) {
    const { width, height } = it.element.getBoundingClientRect();
    if (!width) continue;
    const w = Math.round(width) - 6;
    const h = Math.round(height) - 6;
    // in standby no spoke says where north is: own heading does, so that the vessels and true bearings stay
    if (value(it, "power") !== 2 && !scenes?.noHeading) it.heading = plotterLayer.ownHeading() ?? it.heading;
    const range = gone(it) ? NO_RANGE : value(it, "range") || 1000;
    if (view.chart) it.chartRange ??= value(it, "range");
    // what the screen's scale stands for: on the chart its own zoom
    const shown = (view.chart && it.chartRange) || range;
    const x = w / 2;
    // on the chart the range reaches from the boat to the side edge, as a Zeus3 picks it
    const pixels = view.chart ? w / 2 : Math.min((h / 2) * rangeShare(), (w / 2) * 1.2);
    // looking ahead the boat stands low in the bearing scale, which itself stays where it is
    const y = view.chart ? h / 2 : h / 2 + 6 + (view.lookAhead ? pixels * 0.78 : 0);
    if (view.chart) plotterLayer.follow();
    const boat = view.chart ? plotterLayer.ownPosition() : null;
    const sectors = JSON.stringify(SECTORS.map((id) => it.controls[id]));
    const zones = JSON.stringify([...ZONES.map((id) => it.controls[id]), it.draft]);
    const key = `${w} ${h} ${y} ${range} ${shown} ${Object.values(view)} ${path} ${$("menu").hidden} ${sectors} ${zones} ${gone(it)} ${Math.round(turned(it) * 720)} ${it.heading === null ? "" : Math.round(it.heading)} ${JSON.stringify(scenes?.ais)} ${plotterLayer.key()} ${chart.key()} ${JSON.stringify(boat)}`;
    if (key !== it.drawn) {
      for (const canvas of [it.chart, it.echoes, it.overlay]) [canvas.width, canvas.height] = [w, h];
      it.element.classList.toggle("on-chart", view.chart);
      it.element.classList.toggle("no-overlay", view.chart && !view.overlay);
      it.chart.hidden = !view.chart;
      if (view.chart) chart.draw(it.chart.getContext("2d"), w, h, x, y, pixels / shown, boat);

      it.echoes.style.opacity = view.chart ? 1 - (0.85 * view.transparency) / TRANSPARENCY : "";
      scale(it, w, h, x, y, pixels, shown);
      it.drawn = key;
    }
    if (it.doppler !== value(it, "doppler")) {
      it.doppler = value(it, "doppler");
      it.picture?.paint(echoColours(it));
    }
    const transmitting = value(it, "power") === 2;
    // in Power Save the last picture stays on the screen, grey, until the radar transmits again
    if ((!transmitting && !saving(it)) || scenes?.radarLost) it.picture?.clear();
    it.echoes.classList.toggle("frozen", !transmitting && saving(it));
    it.echoes.hidden = view.chart && !(view.overlay && boat && it.heading !== null);
    it.picture?.draw(x, y, pixels * ((it.spokeRange || range) / shown), turned(it), hides(it, threshold(it)));
  }
  requestAnimationFrame(frame);
}

/* The settings of the dial tapped on a picture */
function popup(it) {
  const box = it.element.querySelector(".quick");
  const definition = it.definitions[it.quick];
  box.hidden = !definition || value(it, "power") !== 2;
  if (!box.hidden) box.replaceChildren(make("h2", NAMES[it.quick] || definition.name), ...(PAGES[it.quick] || PAGES.setting)(it, it.quick, true));
}

/* Automatic sea clutter as a Zeus3 writes it, on the dial and its slider: "Auto", or its shift once moved ("A+10") */
const shifted = (v) => (Number(v) ? `A${v > 0 ? "+" : ""}${v}` : "Auto");

function level(it, id) {
  const control = it.controls[id] || {};
  if (id === "mode") return MODE_SHORT[control.value] ?? "";
  if (id === "sea" && control.auto && it.type === "4G") return control.autoValue >= 1 ? "OfSh" : say("Hrbr");
  return control.auto ? (id === "sea" ? shifted(Math.round(control.autoValue ?? 0)) : "AUTO") : String(Math.round(control.value ?? 0));
}

/* The page is laid out once, for this much room, and scaled as a whole to the window: header, keys, menu and picture keep
   their proportions and all of it is always inside the window. It lies down, as a Zeus3's screen: a computer's window or an
   iPad held sideways. There is no layout for a window that is higher than wide, nor for a phone */
const DESIGN_WIDTH = 1120;
const DESIGN_HEIGHT = 918;

/* The plotter layer in the proportions of a Zeus3's radar page: for a height of 1, the picture is 1.17 wide, the data
   window 0.395 and the data bar 0.27. In a wider window all three widen together, so that nothing is left empty beside
   them; in a narrower one the picture gives its width, down to a square. With the data window off the picture has its room */
const BAR_WIDTH = 227;
const WINDOW_WIDTH = 332;
const PAGE_RATIO = 1.835;
const LAYER_WIDTH = 1400;

function fit() {
  const width = plotterLayer.layer.on ? LAYER_WIDTH : DESIGN_WIDTH;
  const scale = Math.min(innerWidth / width, innerHeight / DESIGN_HEIGHT) || 1;
  Object.assign(document.body.style, { zoom: scale, width: `${innerWidth / scale}px`, height: `${innerHeight / scale}px` });
  scaleText(scale);
}

/* Safari on an iPad scales the boxes of the page and not its text (WebKit bug 272339), so that text runs out of its place. But it does
   follow -webkit-text-size-adjust. So a line of text is measured with and without the page's scale: where the two differ, all text is
   adjusted by that much. In a browser that scales the text they are alike, and nothing is adjusted */
function scaleText(scale) {
  const { style } = document.body;
  const line = document.createElement("span");
  line.textContent = "0".repeat(20);
  line.style.cssText = "position: absolute; visibility: hidden; white-space: nowrap; font-size: 50px";
  document.body.append(line);
  style.webkitTextSizeAdjust = "100%";
  style.zoom = 1;
  const plain = line.offsetWidth;
  style.zoom = scale;
  const scaled = line.offsetWidth;
  line.remove();
  const part = scaled > 0 ? plain / scaled : 1;
  if (Math.abs(part - 1) > 0.02) style.webkitTextSizeAdjust = `${(100 * part).toFixed(1)}%`;
}

/* One radar: a square picture (with the plotter layer as wide as the room), as large as the room allows, with the plotter
   layer's data window and bar beside it. Two, as on a Zeus3: no data window, and the pictures share the whole height and
   width up to the data bar, cut off at their sides */
function size() {
  const room = $("panes");
  const dual = panes.length > 1;
  document.body.classList.toggle("dual", dual);
  // one above the other: each as wide as the page and half as high
  const above = dual && document.body.classList.contains("above");
  const count = dual && !above ? panes.length : 1;
  const layer = plotterLayer.layer.on;
  const stretch = Math.max(1, room.parentElement.clientWidth / (room.clientHeight * PAGE_RATIO) || 1);
  const bar = Math.round(BAR_WIDTH * stretch);
  const boxes = Math.round(WINDOW_WIDTH * stretch);
  // the data window lies three pixels over the picture's edge
  const beside = layer ? bar + (dual || view.chart || !plotterLayer.layer.dataBar ? 0 : boxes - 3) : 0;
  const across = Math.floor((room.parentElement.clientWidth - beside) / count);
  const height = dual ? Math.floor(room.clientHeight / (above ? panes.length : 1)) : Math.floor(Math.min(room.clientHeight, across));
  const width = layer || dual ? across : height;
  document.body.style.setProperty("--side", `${above ? room.clientHeight : height}px`);
  document.body.style.setProperty("--boxes", `${boxes}px`);
  document.body.style.setProperty("--bar", `${bar}px`);
  for (const it of panes) {
    it.element.style.width = `${width}px`;
    it.element.style.height = `${height}px`;
    // the corner texts shrink with a small picture
    it.element.style.setProperty("--k", above ? 1 : Math.max(0.5, Math.min(1, Math.min(width, height) / 750)));
    // and the dials in a square one, where the bearing scale leaves less room beside it; alone on the page as far apart as on a Zeus3
    it.element.style.setProperty("--dial", width < height * 1.1 ? (dual ? 0.78 : 0.94) : 1);
  }
}

function show() {
  for (const [i, it] of panes.entries()) {
    it.element.classList.toggle("active", i === active);
    it.element.querySelector(".name").textContent = gone(it) ? say("Unknown Radar Scanner") : it.name;
    it.element.querySelector(".proof").textContent = gone(it) ? "" : it.note;
    const range = gone(it) ? NO_RANGE : value(it, "range");
    const label = gone(it) ? "12 NM" : range ? rangeText(it, range) : "";
    const [figure, unit] = label.split(" ");
    it.element.querySelector(".mode").innerHTML = `${say(["HU", "NU", "CU"][it.heading === null ? 0 : view.orientation])}<br>RM`;
    it.element.querySelector(".range").innerHTML = figure ? `${figure}<small>${unit === "m" ? "m" : (unit || "").toUpperCase()}</small>` : "";
    const dials = ["gain", "sea", "rain", ...(it.halo && !gone(it) ? ["mode"] : [])]
      .map((id) => {
        const letter = id === "mode" ? say("Mode") : id[0].toUpperCase();
        return `<button type="button" data-dial="${id}" aria-label="${id}">${dial(letter, gone(it) ? "0" : level(it, id), dialBand(it, id), !gone(it) && it.controls[id]?.auto)}</button>`;
      })
      .join("");
    // only on a change: a button replaced under the finger loses the tap
    if (dials !== it.dialsShown) it.element.querySelector(".dials").innerHTML = it.dialsShown = dials;
    const power = value(it, "power");
    it.element.querySelector(".standby").textContent = say(message(it));
    const ring = timer(it);
    if (ring !== it.ringShown) it.element.querySelector(".timer").innerHTML = it.ringShown = ring;
  }
  statusIcons();
  size();
}

/* The status icons of a Zeus3's top bar. Every state differs in shape or movement, never in colour alone: no GPS takes the satellite
   away and puts a warning triangle, no radar takes the radar icon away, and a radar in standby blinks a pause sign. The elements stay
   in the page and only their classes change, or the turning sweep would start again at every poll (UI lessons). */
function statusIcons() {
  // an SVG element has no `hidden` property: the attribute itself is set
  const showIf = (id, on) => $(id).toggleAttribute("hidden", !on);
  const it = panes[active];
  const none = view.plotter === NO_PLOTTER;
  const power = it ? value(it, "power") : undefined;
  const there = Boolean(it) && !scenes?.radarLost && !it.lost && power > 0;
  const gps = plotterLayer.gpsFix();
  showIf("icon-gps", !none && gps);
  showIf("icon-warning", !none && !gps);
  showIf("icon-radar", !none && there);
  $("icon-radar").classList.toggle("turning", power === 2);
  showIf("saving", panes.some(saving));
  showIf("icon-net", !none && navigator.onLine);
  document.querySelector("header").classList.toggle("alarm", !none && !gps);
}

/* While Power Save stands by: the time until the radar transmits again, and a ring that fills as it passes */
function timer(it) {
  const seconds = value(it, "timedIdleCountdown");
  const whole = value(it, "timedIdleStandby");
  if (value(it, "timedIdle") !== 1 || value(it, "power") !== 1 || !(seconds > 0) || !whole) return "";
  const two = (n) => String(Math.floor(n)).padStart(2, "0");
  const gone = Math.max(0, Math.min(1, 1 - seconds / whole));
  const round = 2 * Math.PI * 18;
  return (
    `<span>${two(seconds / 60)}:${two(seconds % 60)}</span>` +
    '<svg viewBox="0 0 56 56" width="56" height="56" fill="none" stroke-width="16">' +
    '<circle cx="28" cy="28" r="18" stroke="#023a7a"/>' +
    `<circle cx="28" cy="28" r="18" stroke="#1585ff" stroke-dasharray="${gone * round} ${round}" transform="rotate(-90 28 28)"/></svg>`
  );
}

/* Power Save on the Standby menu: what it is set to, and start it */
function powerSave(it) {
  if (!it.definitions.timedIdle) return [it.halo ? absent("Power Save", "", "not offered by the radar") : null];
  return [
    // starting closes the menu: with it open the radar would be paused at once
    item("Power Save", "", () => {
      $("menu").hidden = true;
      return set(it, "timedIdle", { value: 1 });
    }),
    item("Power Save options", "", () => {
      $("menu").hidden = true;
      powerSaveSettings(it);
    }),
  ];
}

/* The plotter's own window for the two settings; nothing is sent before Set */
function powerSaveSettings(it) {
  const window_ = make("div", "", { className: "window" });
  const close = () => window_.remove();
  const choose = (label, id, choices, factor, unit) => {
    const select = make("select");
    for (const choice of choices) select.append(make("option", `${choice} ${unit}`, { value: choice * factor }));
    select.value = value(it, id) || choices[0] * factor;
    select.setAttribute("aria-label", say(label));
    return [make("label", label), select];
  };
  const scans = choose("Transmit (amount of scans)", "timedIdleScans", SAVE_SCANS, 1, "scans");
  const standby = choose("Standby period", "timedIdleStandby", SAVE_STANDBY, 60, "mins");
  const head = make("div", "", { className: "head" });
  head.append(make("h2", "Power Save settings"), make("button", "\u00d7", { type: "button", title: "Close", onclick: close }));
  const keys = make("div", "", { className: "keys" });
  keys.append(
    make("button", "Cancel", { type: "button", onclick: close }),
    make("button", "Set", {
      type: "button",
      onclick: async () => {
        close();
        for (const [id, select] of [["timedIdleScans", scans[1]], ["timedIdleStandby", standby[1]]]) {
          if (Number(select.value) !== value(it, id)) await set(it, id, { value: Number(select.value) });
        }
        refresh();
      },
    }),
  );
  const box = make("div", "", { className: "box" });
  box.append(head, make("p", "Power Save transmission information"), ...scans, ...standby, keys);
  window_.append(box);
  app.append(window_);
}

// milliseconds without an answer before a radar, or what the simulator says of its scenarios, counts as away: one answer missed is none
const AWAY = 3000;

async function poll(it) {
  try {
    const controls = await api(`/${it.id}/controls`);
    // back after it was away: it may be a newer one, with other controls. Taken in where it stands: no radar starts the page again or
    // closes a menu, as on a Zeus3 (owner 2027-01-02)
    if (it.lost) await comeBack(it);
    else it.controls = controls.controls || controls;
    it.silentSince = null;
  } catch (error) {
    it.silentSince ??= Date.now();
    if (!it.lost && Date.now() - it.silentSince < AWAY) return;
    Object.assign(it, { lost: true, paused: false, controls: {}, pending: {} });
  }
  // what was just chosen stays until the radar reports it, or has had time to and did not
  for (const [id, { body, until }] of Object.entries(it.pending)) {
    const reported = Object.entries(body).every(([key, wanted]) => it.controls[id]?.[key] === wanted);
    if (reported || Date.now() > until) delete it.pending[id];
    else it.controls[id] = { ...it.controls[id], ...body };
  }
  await pollTargets(it);
  show();
  // an open menu follows the radar, which another screen may also set; never under a held mouse button
  const seen = JSON.stringify(it.controls);
  if (!held && seen !== it.seen && it === panes[active]?.radar && !$("menu").hidden) menu();
  if (!held) it.seen = seen;
}

/* What a radar is and can do, asked from its reader */
async function learn(it) {
  const capabilities = await api(`/${it.id}/capabilities`);
  const controls = await api(`/${it.id}/controls`);
  const type = typeOf((controls.controls || controls).modelName?.value || "");
  const range = capabilities.controls.range;
  return Object.assign(it, {
    type,
    // A or B where the radar has two ranges
    name: /[AB]$/.test(it.id) ? `${type} ${it.id.slice(-1)}` : type,
    halo: type.startsWith("Halo"),
    note: PROVEN.includes(type) ? "" : "not verified",
    ranges: range.validValues || capabilities.supportedRanges,
    labels: range.descriptions || {},
    definitions: capabilities.controls,
    legend: capabilities.legend || {},
    controls: controls.controls || controls,
  });
}

/* A radar that was away: known anew, with an empty picture and new spokes */
async function comeBack(it) {
  await learn(it);
  if (!it.lost) return; // another round was first
  it.lost = false;
  for (const on of panes.filter((each) => each.radar === it && each.socket)) {
    on.picture?.clear();
    on.picture?.paint(echoColours(on), on.legend.historyStart, on.legend);
    const old = on.socket;
    listen(on);
    old.close();
  }
}

/* The ships a Halo follows by itself; the simulated radar tells them once a turn */
const TRACKED = "/emulator/tracked/";
const followsShips = (it) => Boolean(it.definitions?.autoTrack);

async function pollTargets(it) {
  if (!followsShips(it)) return;
  let answer = null;
  if (value(it, "power") === 2) answer = await fetch(TRACKED + it.id).then((r) => (r.ok ? r.json() : null)).catch(() => null);
  plotterLayer.takeTargets(it.id, it.name, answer);
}

/* "Stop watching" a target, by the radar's running number for it. Its row goes with the target, so the menu closes: a second tap would
   land on the row that slid up */
async function stopWatching(radar, places) {
  $("menu").hidden = true;
  const headers = { "Content-Type": "application/json" };
  for (const place of places) await fetch(TRACKED + radar, { method: "POST", headers, body: JSON.stringify({ stop: place }) }).catch(() => null);
  const it = all.find((each) => each.id === radar);
  if (it) await poll(it);
}

/* ---------- the menus, as a Zeus has them ---------- */

// the menus with their own button on the bar at the bottom
// Home opens the page with the gearwheel, whose Settings is the page "settings"; the others have a button of their own
// what lies on the picture and is no picture
const PICTURE_KEYS = ".zoom, .dials, .quick, .cursor";
const FROM_HEADER = ["home", "settings", "view", "plotter", "scenario"];
const HEADER_BUTTONS = ["home", "view", "plotter", "scenario"];

/* Training scenarios: the boat simulator (`serve-radar`, started with the desktop icon) holds them and says what AIS
   hears; the server passes the question on, and its answer is kept here. Null while it is not running. */
const SCENARIOS = "/scenes";
const OWN_BOATS = ["No scenario", "Moored in harbour", "At anchor", "Under way"];
let scenes = null;
let scenesShown = "";
let naturalShown;
let restarted = "";
// a choice that would stop a running anchor-watch test, until it is confirmed or dropped
let toConfirm = null;

/* The boat simulator's bench holds one world, owned by the anchor watch's test or by a radar scenario: it says who
   (`holder`), whether a test is running (`testRunning`) and whether it still waits for the watch (`waiting`).
   `serve-radar` has no test and says none of these. */
function chooseScene(choice) {
  if (scenes?.testRunning) {
    toConfirm = choice;
    refresh();
  } else {
    return askScenes(choice);
  }
}

let scenesSilent = null; // since when no answer came
async function askScenes(choice) {
  try {
    // text, so the browser sends it without asking first
    const options = choice ? { method: "POST", headers: { "Content-Type": "text/plain" }, body: JSON.stringify(choice) } : {};
    const answer = await fetch(SCENARIOS, options);
    scenes = answer.ok ? await answer.json() : null;
    scenesSilent = null;
    // the bench saw a test running that this page did not know of yet
    if (choice && scenes?.confirmNeeded) {
      toConfirm = choice;
      refresh();
      return;
    }
    // a choice made here, or (below) on another screen: the vessels of the old one go
    if (choice && "own" in choice) plotterLayer.forget(choice.own !== 0);
  } catch (error) {
    scenesSilent ??= Date.now();
    if (!choice && Date.now() - scenesSilent < AWAY) return;
    scenes = null;
  }
  // the menu is built again on a change of the choice only: a button replaced under the finger loses the tap
  const shown = scenes ? `${scenes.own} ${scenes.on} ${scenes.holder} ${Boolean(scenes.waiting)} ${Boolean(scenes.blocked)} ${aisSilent()}` : "none";
  // at once, not when the last reports are stale
  plotterLayer.showAis(view.ais && !aisSilent());
  if (shown !== scenesShown) {
    if (scenesShown && !choice) plotterLayer.forget(scenes?.own !== 0);
    scenesShown = shown;
    refresh();
  } else if (scenes?.natural !== naturalShown) {
    // the same boats, drawn another way: nothing is forgotten
    refresh();
  }
  naturalShown = scenes?.natural;
  pausedByTrainer(Boolean(scenes?.paused));
  plotterOfTrainer(scenes?.plotter);
  shipsOfTrainer(scenes?.ships);
  programme(scenes?.programme);
  sceneNote();
  for (const it of panes) {
    it.element.querySelector(".standby").textContent = say(message(it));
  }
}

/* In a training the trainer chooses which plotter a page imitates; no other is offered then */
function plotterOfTrainer(name) {
  const wanted = PLOTTERS.includes(name) && !LATER.includes(name) ? name : null;
  if (wanted === trainersPlotter) return;
  trainersPlotter = wanted;
  if (wanted && wanted !== view.plotter) choosePlotter(wanted);
  refresh();
}

/* The trainer puts the advised settings of Settings > Vessels on every page: once for each time they ask, so that a trainee can change them again */
const ADVISED = "plotter.advised";
function shipsOfTrainer(asked) {
  if (!asked?.stamp || kept(ADVISED) === String(asked.stamp)) return;
  try {
    localStorage.setItem(ADVISED, String(asked.stamp));
  } catch (error) {
    // without storage it would come back each second
    return;
  }
  plotterLayer.apply(plotterLayer.advised(asked));
  refresh();
}

/* A trainer who wants everybody's attention pauses the radars: nothing on the page takes a tap until they go on */
function pausedByTrainer(paused) {
  const there = document.getElementById("paused");
  if (paused === Boolean(there)) return;
  for (const part of document.body.children) part.inert = paused;
  if (!paused) {
    there.remove();
    return;
  }
  // a popover, as only that lies over the page's other popovers
  const cover = make("div", "", { id: "paused", popover: "manual" });
  cover.append(make("b", "Paused by your trainer"), make("p", "Your radar goes on as it was when the trainer continues."));
  document.body.append(cover);
  cover.showPopover?.();
}

/* Which scenario runs and what it does to the water: in the bar at the bottom, as the picture shows only what a plotter shows */
function sceneNote() {
  const running = (scenes?.list || []).filter((s) => scenes.on?.includes(s.n)).map((s) => `S${s.n} ${s.name}`);
  document.getElementById("scene-note").textContent = [running.join(", "), scenes?.status].filter(Boolean).join(" \u00b7 ");
}

/* A training programme's step in the header: its name, the time left, and a bar that shrinks */
function programme(step) {
  const place = document.getElementById("programme");
  place.hidden = !step;
  if (!step) return;
  const left = Math.max(0, Math.round(step.left));
  place.querySelector("b").textContent = step.name;
  place.querySelector("em").textContent = `${Math.floor(left / 60)}:${String(left % 60).padStart(2, "0")}`;
  place.querySelector("i").style.transform = `scaleX(${Math.min(1, Math.max(0, step.left / step.seconds))})`;
}

/* The plotter layer's own switch, first on the Scenario menu. Its settings are under Settings > Radar, as on a Zeus3 */
function layerRows() {
  if (view.plotter === NO_PLOTTER) return [];
  const rows = [
    tick("Plotter layer", plotterLayer.layer.on, () => {
      plotterLayer.setOn(!plotterLayer.layer.on);
      fit();
    }),
  ];
  return rows;
}

/* The AIS symbols are the screen's own: also a radar whose scenario is chosen elsewhere has the switch */
function aisRow() {
  if (aisSilent()) return absent("AIS layer", "off: switched off in the boat simulator");
  return tick("AIS layer", view.ais, () => {
    view.ais = !view.ais;
    plotterLayer.showAis(view.ais);
  });
}

/* The trainer can take AIS away from every scenario, so that only the echoes are left; without a scenario the harbour keeps hers */
const aisSilent = () => Boolean(scenes?.own) && scenes.aisOn === false;

function scenarioMenu(it) {
  if (!scenes) return [...layerRows(), absent("Scenarios", "start the Radar simulator with its desktop icon")];
  const { own, list } = scenes;
  if (scenes.blocked) {
    // the holder refuses a choice from here; what runs is told by its name
    const names = list.filter((s) => scenes.on.includes(s.n)).map((s) => `S${s.n} ${s.name}`);
    return [...layerRows(), aisRow(), absent("Scenario", names.join(", ") || "none"), absent("Chosen by your trainer", "", "")];
  }
  // radar scenarios only: the anchor watch's own are not offered, and are not kept running
  const radar = list.filter((s) => s.group !== "Anchor watch");
  const on = scenes.on.filter((n) => radar.some((s) => s.n === n));
  const head = (text) => make("h3", text, { className: "group" });
  // empty water needs a scenario boat of our own: without one the harbour's boats are there
  const clear = item("Clear scenarios", "empty water", () => chooseScene({ own: own || 1, on: [] }));
  const restart = item("Restart scenario", restarted, async () => {
    await chooseScene({ own, on });
    restarted = `from the start at ${new Date().toLocaleTimeString("en-GB")}`;
    refresh();
  });
  restart.disabled = !own;
  if (toConfirm) {
    const answer = (stop) => async () => {
      const choice = toConfirm;
      toConfirm = null;
      if (stop) await askScenes({ ...choice, stopTest: true });
      refresh();
    };
    return [
      head("An anchor-watch test is running"),
      make("p", "Stop it? Its result so far is lost.", { className: "ask" }),
      item("Stop the test", "the radar scenario takes over", answer(true)),
      item("Keep it", "nothing changes", answer(false)),
    ];
  }
  const holder = [];
  if (scenes.holder) holder.push(head(scenes.holder === "radar" ? "Radar scenario" : "Anchor-watch test"));
  if (scenes.waiting) holder.push(absent("Waiting for anchor-watch", "it lets go within seconds"));
  // how a scenario's echoes look, for every screen at once; it runs on. An older boat simulator does not know it
  const natural = scenes.natural === undefined ? [] : [tick("Natural echoes", scenes.natural, () => askScenes({ natural: !scenes.natural }))];
  // stays in its place without a scenario, so that the rows below do not move under the finger
  for (const row of natural) row.disabled = !own;
  const items = [...holder, ...layerRows(), aisRow(), ...natural, clear, restart, head("Our own boat")];
  OWN_BOATS.forEach((name, i) => {
    // with a bench there is no water without an owner: the first row is the way back to the anchor watch's test
    if (i === 0 && scenes.holder) {
      const back = scenes.holder === "radar";
      const row = item(back ? "Back to anchor-watch test" : "Anchor-watch test", back ? "from its start; arm the watch again" : "running", () => back && askScenes({ own: 0, on: [], back: true }), { className: back ? "" : "chosen" });
      items.push(row);
      return;
    }
    items.push(item(name, i ? "" : scenes.single ? "only our own boat" : "the harbour's own boats", () => chooseScene({ own: i, on }), { className: own === i ? "chosen" : "" }));
  });
  let group = "";
  for (const s of radar) {
    if (s.group !== group) items.push(head((group = s.group)));
    const ticked = on.includes(s.n);
    // alone it gets the own boat that serves it best, as the simulator says; the rows above still change it
    const boat = ticked || (on.length && !scenes.single) ? own || s.needs || 1 : s.best || s.needs || own || 1;
    const toggle = () => chooseScene({ own: boat, on: ticked ? on.filter((n) => n !== s.n) : [...on, s.n] });
    const only = s.halo && !it.halo ? " (HALO only)" : "";
    const [name, why] = [`S${s.n} ${s.name}`, (s.step ? `Step ${s.step}. ` : "") + s.why];
    const button = item(name, why + only, toggle, { className: ticked ? "tick on" : "tick" });
    button.disabled = Boolean(only);
    items.push(button);
  }
  items.push(head("Recordings"), absent("M9 Replay a recording", "tools\\replay-radar.ps1 in radar-simulator"));
  return items;
}

/* What AIS says is about: a triangle where the last report put her, pointing where it says, with her extension line */
function drawAis(c, pane, x, y, perMetre) {
  if (!view.ais || !view.symbology || pane.heading === null || !scenes?.ais?.length) return;
  const bow = turned(pane) * 360;
  const north = bow - pane.heading;
  const rad = (degrees) => ((degrees + north) * Math.PI) / 180;
  c.save();
  c.strokeStyle = "#4ec3ff";
  c.fillStyle = "#4ec3ff";
  c.lineWidth = 2;
  c.font = "14px sans-serif";
  c.textAlign = "left";
  for (const boat of scenes.ais) {
    const at = rad(boat.bearing);
    const [px, py] = [x + boat.range * perMetre * Math.sin(at), y - boat.range * perMetre * Math.cos(at)];
    const course = rad(boat.cog);
    const { otherCog, otherLength } = plotterLayer.layer;
    const ahead = otherCog && boat.sog > 0.05 ? plotterLayer.extension(otherLength, boat.sog) * perMetre : 0;
    c.globalAlpha = scenes.status.includes("AIS lost") && boat.age > 20 ? 0.4 : 1;
    c.setLineDash([6, 4]);
    c.beginPath();
    c.moveTo(px, py);
    c.lineTo(px + ahead * Math.sin(course), py - ahead * Math.cos(course));
    c.stroke();
    c.setLineDash([]);
    // without a heading the symbol points north, whatever she does
    const nose = rad(boat.heading ?? 0);
    const corner = (turn, length) => [px + length * Math.sin(nose + turn), py - length * Math.cos(nose + turn)];
    c.beginPath();
    c.moveTo(...corner(0, 13));
    c.lineTo(...corner(2.5, 9));
    c.lineTo(...corner(-2.5, 9));
    c.closePath();
    c.stroke();
  }
  c.restore();
}
// whose menus the page shows
/* "No plotter" is the radar on its own: no Home with its Settings, and nothing of the plotter layer */
const NO_PLOTTER = "No plotter";
const PLOTTERS = [NO_PLOTTER, "Zeus3", "Zeus3S", "Zeus S"];
let layerWas = null; // the plotter layer as it was before "No plotter"

function choosePlotter(name) {
  view.plotter = name;
  const none = name === NO_PLOTTER;
  $("plotter-button").textContent = none ? "Plotter" : name;
  $("home-button").style.visibility = none ? "hidden" : "";
  if (none) onChart(false);
  for (const it of panes) it.picture?.paint(echoColours(it));
  if (none && layerWas === null) {
    layerWas = plotterLayer.layer.on;
    plotterLayer.setOn(false, false);
  } else if (!none && layerWas !== null) {
    plotterLayer.setOn(layerWas, false);
    layerWas = null;
  }
  fit();
}
// not offered yet
const LATER = ["Zeus S"];
let trainersPlotter = null;
const SECTORS = [1, 2, 3, 4].map((n) => `noTransmitSector${n}`);
const MODE_SHORT = { 0: "Cus", 1: "Hbr", 2: "OfSh", 4: "Wx", 5: "Bird" };
// names the plotter uses where the radar's differ
const NAMES = {
  gain: "Gain", sea: "Sea clutter", rain: "Rain clutter", mode: "Mode", seaState: "Sea state",
  noiseRejection: "Noise rejection", targetExpansion: "Target expansion", interferenceRejection: "Interf. rej",
  targetSeparation: "Target separation", scanSpeed: "Fast scan", targetBoost: "Target boost",
  localInterferenceRejection: "Local IR", bearingAlignment: "Bearing alignment",
  sideLobeSuppression: "Sidelobe suppres...", accentLight: "Halo light", antennaForward: "Y-axis",
  antennaStarboard: "X-axis", antennaHeight: "Height", doppler: "VelocityTrack",
};
const SCAN_SPEEDS = { 4: ["Off", "Medium", "Medium-High"], halo: { 0: "Off", 1: "Medium", 2: "Medium-High", 3: "High" } };
// 6 is mayara's longest (10 minutes); it stands for the plotter's Continuous
const TRAILS = { 0: "Off|trail", 1: "15 s|trail", 2: "30 s|trail", 3: "1 min|trail", 4: "3 mins|trail", 6: "Continuous" };
const ORIENTATIONS = ["Heading up", "North up", "Course up"];
const VELOCITY_TRACK = { 0: "Off", 1: "Normal", 2: "Approaching only" };
const KNOT = NM / 3600;
// HALO timed transmit, which a B&G plotter calls Power Save: its choices on a Zeus
const SAVE_SCANS = [20, 30, 40, 50];
const SAVE_STANDBY = [3, 5, 10, 15, 30, 60];
// running or paused; the radar then changes between transmit and standby by itself
const saving = (it) => value(it, "timedIdle") > 0;
const stopSaving = (it) => {
  it.paused = false;
  return set(it, "timedIdle", { value: 0 });
};

/* As a Zeus3: Power Save pauses while the radar menu is open and goes on when it closes. Called where the menu opens or
   closes, never from the poll, and it only resumes a pause of its own. */
function pauseWithMenu() {
  const open = !$("menu").hidden && !FROM_HEADER.includes(path[0]);
  const it = panes[active];
  if (!it) return;
  if (open && !it.paused && value(it, "timedIdle") === 1) {
    it.paused = true;
    set(it, "timedIdle", { value: 2 });
  } else if (!open && it.paused) {
    it.paused = false;
    if (saving(it)) set(it, "timedIdle", { value: 1 });
  }
}
const POWERS = { 2: "Transmit", 3: "Starting", 1: "Standby", 0: "Off" };

// the way from the main menu to the page on show
let path = [];

/* Something lies over the picture: a menu or a dial's settings. The next touch of the picture closes it and does nothing else */
const covered = () => !$("menu").hidden || panes.some((it) => !it.element.querySelector(".quick").hidden);

/* A marker was saved: the page where it is placed is left */
function leaveMarker() {
  if (String(path.at(-1)).startsWith("markerAdjust")) path.pop();
}
// the mouse button is down: nothing may be redrawn under it
let held = false;

/* Every text of the page's own elements passes here, and is put in the language of this window. What is kept or compared stays English */
function make(tag, text, properties) {
  const element = Object.assign(document.createElement(tag), { textContent: say(text) }, properties);
  if (properties?.title) element.title = say(properties.title);
  return element;
}

/* A message of the plotter, closed with OK */
/* The title of a question or message: no key to close it, as on a Zeus3 */
function titled(text) {
  const head = make("div", "", { className: "head" });
  head.append(make("h2", text));
  return head;
}

function warn(text) {
  const window_ = make("div", "", { className: "window" });
  const keys = make("div", "", { className: "keys" });
  keys.append(make("button", "OK", { type: "button", onclick: () => window_.remove() }));
  const box = make("div", "", { className: "box" });
  box.append(titled("Warning"), make("p", text), keys);
  window_.append(box);
  app.append(window_);
}

/* The paper of the picture and of the data panel: palette 2 is black on white */
function paper() {
  for (const it of slots) it.element.style.background = view.chart ? "" : PALETTES[view.palette].back;
  document.body.classList.toggle("light", light());
}

const swatch = (button, palette) => {
  button.classList.add("swatch");
  button.insertAdjacentHTML("beforeend", sample(palette));
  return button;
};

function refresh() {
  const keep = keepSlider();
  paper();
  pauseWithMenu();
  show();
  panes.forEach(popup);
  if (!$("menu").hidden) menu();
  keep();
}

/* ---------- the sliders by keyboard, on a computer ---------- */

const SLIDER_KEYS = { ArrowUp: 1, ArrowRight: 1, "+": 1, "=": 1, ArrowDown: -1, ArrowLeft: -1, "-": -1, _: -1 };
const NUDGE = 150; // milliseconds: a key that is held down sends the radar no more than this often
let nudging = 0;

/* Every refresh makes the sliders anew. The one with the keyboard's focus gets it back, with the figure it stood at */
function keepSlider() {
  const old = document.activeElement;
  const place = old?.type === "range" && old.closest("#menu, .quick");
  if (!place) return () => {};
  return () => {
    const label = old.getAttribute("aria-label");
    const slider = [...place.querySelectorAll("input[type=range]")].find((other) => other.getAttribute("aria-label") === label);
    if (!slider || slider === old) return;
    slider.focus({ preventScroll: true });
    if (!nudging) return;
    slider.value = old.value;
    slider.dispatchEvent(new Event("input"));
  };
}

/* The arrow keys and + and - work the slider that was touched last, or the only one that is open */
function nudge(event) {
  const by = SLIDER_KEYS[event.key];
  if (!by || event.ctrlKey || event.altKey || event.metaKey || event.target.matches?.("select, input:not([type=range])")) return;
  const open = [...document.querySelectorAll("#menu:not([hidden]) input[type=range], .quick:not([hidden]) input[type=range], .upright input[type=range]")]
    .filter((other) => !other.closest(".held"));
  const slider = open.includes(document.activeElement) ? document.activeElement : open.length === 1 ? open[0] : null;
  if (!slider) return;
  event.preventDefault();
  slider.focus({ preventScroll: true });
  if (by > 0) slider.stepUp();
  else slider.stepDown();
  slider.dispatchEvent(new Event("input"));
  if (nudging) return;
  nudging = setTimeout(() => {
    nudging = 0;
    document.activeElement?.dispatchEvent(new Event("change"));
  }, NUDGE);
}
addEventListener("keydown", nudge);

function item(text, under, act, properties) {
  const button = make("button", text, { type: "button", ...properties });
  if (under !== "") button.append(make("small", under));
  button.onclick = async (event) => {
    // the button is replaced by the next page: keep the tap away from what lies under it
    event.stopPropagation();
    await act();
    refresh();
  };
  return button;
}

/* A way to another page, or a thing the plotter has that the simulator does not */
function to(text, page, under = "") {
  return item(text, under, () => path.push(page), { className: "to" });
}

function absent(text, under = "", why = "not simulated") {
  return item(text, under, () => {}, { disabled: true, title: why });
}

function tick(text, on, act) {
  return item(text, "", act, { className: on ? "tick on" : "tick" });
}

function names(it, id) {
  if (id === "scanSpeed") return it.halo ? SCAN_SPEEDS.halo : SCAN_SPEEDS[4];
  if (id === "doppler") return VELOCITY_TRACK;
  return it.definitions[id].descriptions;
}

/* What a setting is at now, in words */
function now(it, id) {
  const control = it.controls[id] || {};
  // as a Zeus3 writes them
  if (control.auto && id === "gain") return "AUTO";
  if (control.auto && id === "sea" && it.type === "4G") return `Auto ${seaModeNow(it)}`;
  if (control.auto) return "Auto";
  if (control.value === undefined) return "no data";
  if (it.definitions[id].units === "rad") return `${Math.round((control.value * 180) / Math.PI)}°`;
  return names(it, id)?.[control.value] ?? String(Math.round(control.value * 10) / 10);
}

/* A setting on a menu: its name and value, leading to its own page */
function setting(it, id, page = id) {
  if (!it.definitions[id]) return null;
  if (it.controls[id]?.allowed === false) return absent(NAMES[id], now(it, id), "set by the mode");
  return to(NAMES[id] || it.definitions[id].name, PAGES[page] ? page : `setting:${id}`, now(it, id));
}

function options(it, id) {
  const control = it.controls[id] || {};
  const labels = names(it, id);
  const allowed = it.definitions[id].validValues || Object.keys(labels).map(Number);
  return allowed
    .slice()
    .sort((a, b) => a - b)
    .map((choice) =>
      item(labels[choice], "", () => set(it, id, { value: choice }), { className: control.value === choice ? "chosen" : "" }),
    );
}

/* A slider with its figure; `act` gets the number when the slider is let go */
function bar(label, low, high, step, at, unit, act, show = (v) => `${v}${unit}`, first = show(at)) {
  const box = make("div", "", { className: "slider" });
  const figure = make("output", first);
  const slider = make("input", "", { type: "range", min: low, max: high, step });
  slider.value = at;
  slider.setAttribute("aria-label", say(label));
  slider.oninput = () => (figure.textContent = show(slider.value));
  slider.onchange = async () => {
    await act(Number(slider.value));
    refresh();
  };
  box.append(make("h3", label), slider, figure);
  return box;
}

/* Gain, sea and rain stand upright with + and -, as on a Zeus3; a key goes at the end it would pass */
function upright(box, act) {
  const [title, slider, figure] = box.children;
  const key = (text, by, end) =>
    make("button", text, {
      type: "button",
      className: "nudge",
      onclick: async () => {
        slider.focus({ preventScroll: true });
        await act(Math.min(Number(slider.max), Math.max(Number(slider.min), Number(slider.value) + by)));
        refresh();
      },
      style: Number(slider.value) === Number(end) ? "visibility: hidden" : "",
    });
  box.classList.add("vertical");
  box.append(title, figure, key("+", 1, slider.max), slider, key("\u2212", -1, slider.min));
  return box;
}

function slider(it, id) {
  const definition = it.definitions[id];
  const control = it.controls[id] || {};
  // the API gives angles in radians; they are shown and set in degrees
  const degrees = definition.units === "rad";
  const shown = (v) => (degrees ? Math.round((v * 180) / Math.PI) : Math.round(v * 10) / 10);
  const step = degrees ? 1 : definition.stepValue || 1;
  const unit = degrees ? "°" : definition.units === "m" ? " m" : "";
  const act = (v) => {
    const body = { value: degrees ? (v * Math.PI) / 180 : v };
    if (definition.hasAuto) body.auto = false;
    return set(it, id, body);
  };
  const box = bar(NAMES[id] || definition.name, shown(definition.minValue ?? 0), shown(definition.maxValue ?? 100), step,
    shown(control.value ?? 0), unit, act, undefined, control.auto ? "AUTO" : undefined);
  return ["gain", "sea", "rain"].includes(id) ? upright(box, act) : box;
}

function auto(it, id, text) {
  const on = !!it.controls[id]?.auto;
  return tick(text, on, () => set(it, id, { auto: !on }));
}

/* On auto a Zeus3 holds the slider in the middle and takes no tap on it, whatever value the radar goes on reporting: that is the last one
   by hand, which is back when auto goes off (seen on gain of a Halo20+ and a 4G, and on sea clutter of a 4G, 2026-12-28) */
function heldSlider(it, id, text) {
  const definition = it.definitions[id];
  const [low, high] = [definition.minValue ?? 0, definition.maxValue ?? 100];
  const nothing = () => {};
  const box = upright(bar(NAMES[id] || definition.name, low, high, 1, (low + high) / 2, "", nothing, () => text), nothing);
  box.classList.add("held");
  return box;
}

const gainSlider = (it) => (it.controls.gain?.auto ? heldSlider(it, "gain", "AUTO") : slider(it, "gain"));

/* One sea clutter slider, as on the plotter: while a HALO is on auto it sets how far below or above what it finds itself */
function seaSlider(it) {
  const definition = it.definitions.sea;
  if (it.type === "4G" && it.controls.sea?.auto) return heldSlider(it, "sea", say(`Auto ${seaModeNow(it)}`));
  if (!it.halo || !definition.hasAutoAdjustable || !it.controls.sea?.auto) return slider(it, "sea");
  const act = (v) => set(it, "sea", { auto: true, autoValue: v });
  return upright(bar(NAMES.sea || definition.name, definition.autoAdjustMinValue, definition.autoAdjustMaxValue, 1,
    Math.round(it.controls.sea.autoValue ?? 0), "", act,
    shifted), act);
}

/* Manual, harbour or offshore: the 4G's kinds of sea clutter */
const seaModeNow = (it) => (!it.controls.sea?.auto ? "Manual" : it.controls.sea.autoValue >= 1 ? "Offshore" : "Harbour");

function seaModes(it) {
  return ["Manual", "Harbour", "Offshore"].map((mode) =>
    item(mode === "Offshore" ? "Offshore|sea" : mode, "", () => set(it, "sea", mode === "Manual" ? { auto: false } : { auto: true, autoValue: mode === "Offshore" ? 1 : 0 }),
      { className: seaModeNow(it) === mode ? "chosen" : "" }),
  );
}

const wrap = (a) => a - 2 * Math.PI * Math.floor((a + Math.PI) / (2 * Math.PI));

/* A sector as the plotter shows it: the bearing of its middle and its width, in degrees */
function sector(it, id) {
  const { value: start = 0, endValue: end = 0, enabled = false } = it.controls[id] || {};
  const width = Math.round(((((end - start) * 180) / Math.PI) % 360 + 360) % 360);
  const bearing = Math.round(((((start * 180) / Math.PI + width / 2) % 360) + 360) % 360);
  return { bearing, width: width || 30, enabled };
}

function setSector(it, id, change) {
  const { bearing, width, enabled } = { ...sector(it, id), ...change };
  const radians = (degrees) => wrap((degrees * Math.PI) / 180);
  return set(it, id, { value: radians(bearing - width / 2), endValue: radians(bearing + width / 2), enabled });
}

/* The plotter's zones, kept in mayara's guard zones: two radii and two angles. A circle is all the way round; mayara takes
   two equal angles for that too, so a sector of no width is stored a tenth of a degree wide */
const ZONES = ["guardZone1", "guardZone2"];
const ZONE_COLOURS = ["#1bc4c4", "#3a6fe0"];
const ZONE_REACH = 1.8; // the outer edge goes to this many times the range of the picture

function zoneOf(it, id) {
  const { value: start = 0, endValue: end = 0, startDistance = 0, endDistance = 0, enabled = false } = it.controls[id] || {};
  const circle = end - start > 2 * Math.PI - 0.01;
  const width = circle ? 0 : Math.round(((((end - start) * 180) / Math.PI) % 360 + 360) % 360);
  const bearing = circle ? 0 : Math.round(((((start * 180) / Math.PI + width / 2) % 360) + 360) % 360) % 360;
  const range = Math.round(endDistance);
  return { id, circle, bearing, width, range, depth: Math.max(0, range - Math.round(startDistance)), enabled };
}

function zoneBody({ circle, bearing, width, range, depth, enabled }) {
  const radians = (degrees) => wrap((degrees * Math.PI) / 180);
  const half = Math.max(0.1, width) / 2;
  const [value, endValue] = circle ? [-Math.PI, Math.PI] : [radians(bearing - half), radians(bearing + half)];
  return { value, endValue, startDistance: range - depth, endDistance: range, enabled };
}

const writeZone = (it, zone) => set(it, zone.id, zoneBody(zone));

/* What is being adjusted is drawn filled, a saved zone as its two edges */
function drawZones(c, pane, x, y, perMetre) {
  if (lost(pane)) return;
  const open = !$("menu").hidden && path[path.length - 1] === `adjust:${pane.draft?.id}`;
  c.save();
  c.lineWidth = 1.5;
  for (const [i, id] of ZONES.entries()) {
    const draft = open && pane.draft.id === id;
    const zone = draft ? pane.draft : zoneOf(pane, id);
    if (!zone.enabled || !zone.range) continue;
    const outer = zone.range * perMetre;
    const inner = (zone.range - zone.depth) * perMetre;
    // a bearing is clockwise from the bow (which may stand turned on the screen), a canvas angle from the right
    const half = zone.circle ? 180 : zone.width / 2;
    const [from, to] = [zone.bearing - half - 90, zone.bearing + half - 90].map((d) => ((d + turned(pane) * 360) * Math.PI) / 180);
    c.strokeStyle = c.fillStyle = ZONE_COLOURS[i];
    c.beginPath();
    c.arc(x, y, outer, from, to);
    if (zone.circle) c.moveTo(x + inner * Math.cos(to), y + inner * Math.sin(to));
    c.arc(x, y, inner, to, from, true);
    if (!zone.circle) c.closePath();
    if (draft) {
      c.globalAlpha = 0.3;
      c.fill("evenodd");
      c.globalAlpha = 1;
    }
    c.stroke();
  }
  c.restore();
}

/* A zone's rows on a menu: its shape changes at once, its measures only with Save */
function zoneRows(it, id) {
  const zone = zoneOf(it, id);
  if (!zone.enabled) return [absent("Shape", zone.circle ? "Circle" : "Sector"), absent("Adjust", "", "the zone is off")];
  return [
    item("Shape", zone.circle ? "Circle" : "Sector", () => {
      // a circle has no bearing or width: the sector's are kept for the way back
      it.sectorShape ??= {};
      if (!zone.circle) it.sectorShape[id] = { bearing: zone.bearing, width: zone.width };
      return writeZone(it, { ...zone, ...(zone.circle ? it.sectorShape[id] : {}), circle: !zone.circle });
    }),
    to("Adjust", `adjust:${id}`),
  ];
}

function zoneTick(it, id, text) {
  if (!it.definitions[id]) return absent(text, "", "no zones in this mayara");
  const zone = zoneOf(it, id);
  return tick(text, zone.enabled, () => writeZone(it, { ...zone, enabled: !zone.enabled }));
}

/* Every radar, as the plotter's Sources lists them, and the only place where one is chosen (owner 2026-12-22). The choice is
   for the picture in use only, the other keeps its own; the list stays open, Back leads to Transmit (as on a Zeus3) */
function sources() {
  // a radar whose supply or reader is away: as a real one, below
  if (offer && (panes[active].missing || !gone(panes[active]))) {
    return offer.models.flatMap((m) =>
      (m.ranges.length ? m.ranges : [""]).map((range) => {
        const id = `emu${m.serial}${range}`;
        const type = typeOf(m.model);
        const name = range ? `${type} ${range}` : type;
        return item(name, PROVEN.includes(type) ? "" : "not verified", () => pick(m.model, id), { className: id === panes[active]?.id ? "chosen" : "" });
      }),
    );
  }
  // as on a Zeus3: a radar that is gone is listed only where the picture had it, and marked
  const now = panes[active];
  return [
    ...all.filter((it) => !gone(it)).map((it) => item(it.name, it.note, () => choose(it), { className: it === now.radar ? "chosen" : "" })),
    gone(now) && now.name ? item(invalid(now), "", () => {}, { className: "chosen" }) : null,
  ];
}

/* An emulator that is only the radars picked (mayara's `--emulator-one-model`): what it offers and which it is, one or, for two
   pictures, two; else null */
const EMULATOR = "/emulator";
const PICKED = "plotter.picked";
let offer = null;
const typeOf = (model) => (model.startsWith("HALO") ? model.replace("HALO", "Halo") : model || "Radar");

async function askOffer(choice) {
  try {
    const options = choice ? { method: "POST", headers: { "Content-Type": "text/plain" }, body: JSON.stringify(choice) } : {};
    const answer = await fetch(EMULATOR, options);
    return answer.ok ? await answer.json() : null;
  } catch (error) {
    return null;
  }
}

const pickedModels = (from) => [from.selected, from.beside].filter(Boolean);

/* A radar that is there only changes the picture's source. Another one comes in its place, on every page: each one sees that and
   starts again; this one comes back to the same list, as a Zeus3 keeps it open. The other picture keeps its radar, as on a Zeus3:
   that may be another one, a 4G beside a Halo */
function pick(model, id) {
  const there = own().find((it) => it.id === id);
  const other = saved.sources[1 - active];
  const beside = offer.models.find((m) => typeOf(m.model) === other?.type)?.model;
  if (pickedModels(offer).includes(model) && there) {
    choose(there);
    // a radar on neither side any more is let go
    const wanted = [...new Set([model, beside].filter(Boolean))];
    if (pickedModels(offer).every((name) => wanted.includes(name))) return;
  }
  sessionStorage.setItem(PICKED, JSON.stringify({ id, path, side: active }));
  askOffer({ model, beside });
}

/* The ids of the picked radars of an emulator */
const pickedIds = () =>
  (offer ? offer.models.filter((m) => pickedModels(offer).includes(m.model)) : []).flatMap((m) => (m.ranges.length ? m.ranges : [""]).map((range) => `emu${m.serial}${range}`));
const idsOf = (list) => Object.keys(list?.radars || list || {}).sort();

/* The radars there are. A page that comes back after another radar was picked waits for that one; else the page opens at once, and
   `arrivals` takes in what comes later */
async function radarsThere(wait) {
  for (let tries = 0; ; tries++) {
    const ids = idsOf(await api("").catch(() => null));
    if (tries > (wait ? 40 : 3) || pickedIds().every((id) => ids.includes(id))) return ids;
    await new Promise((done) => setTimeout(done, 250));
  }
}

/* A radar that came after the page opened: taken in where it stands, with the menu as it is */
let arriving = false;
async function arrivals() {
  const known = (id) => all.some((it) => it.id === id);
  if (arriving || editor || (!panes.some((it) => it.missing) && pickedIds().every(known))) return;
  arriving = true;
  try {
    offer ??= await askOffer();
    const fresh = idsOf(await api("")).filter((id) => !known(id));
    for (const id of fresh) all.push(await learn(radar(id, "", "")));
    if (!fresh.length) return;
    fillSources(panes.length);
    panes.forEach((it, i) => {
      const there = radarOf(saved.sources[i]);
      if (!there.missing) give(it, there);
    });
    place();
    keepPages();
    refresh();
  } catch (error) {
    // no answer now: the next round asks again
  } finally {
    arriving = false;
  }
}

/* What of the simulator is no plotter's: the radar's supply */
function views() {
  return [
    tick("Radar power", !antenna().every(lost), () => supply(antenna().every(lost))),
  ];
}

/* The radar with no supply, as the simulator has it: power off on both channels of the one antenna. The picture then says
   "No Radar" at once; "No Spoke Data" is an error of the radar, not a state (owner 2026-12-13). */
const lost = (it) => value(it, "power") === 0;
/* No radar to be heard, for whatever reason but the plotter's own Power off: a Zeus3 then shows an unknown scanner at 12 NM (seen 2027-01-02) */
const NO_RANGE = 12 * NM;
const gone = (it) => it.missing || it.lost || Boolean(scenes?.radarLost) || (lost(it) && !it.switchedOff);
/* Both channels of the radar in use */
/* A page of the installation: what is changed on it goes to the radar at once, as on a Zeus3; Save keeps it, Cancel puts back what there was */
function installationPage(it, id, rows) {
  if (it.before?.id !== id) {
    const { value, auto } = it.controls[id] || {};
    it.before = { id, body: auto === undefined ? { value } : { value, auto } };
  }
  const leave = () => {
    it.before = null;
    path.pop();
  };
  return [
    item("Save", "", leave),
    ...rows,
    item("Standby", "", () => set(it, "power", { value: 1 })),
    item("Cancel", "", async () => {
      const { body } = it.before;
      leave();
      await set(it, id, body);
    }),
  ];
}

const antenna = () => all.filter((it) => it.type === panes[active].type);

/* Ask in the page, as the plotter does: the radar's settings go back to those from the factory, how it is mounted stays */
function askReset(it) {
  const window_ = make("div", "", { className: "window" });
  const close = () => window_.remove();
  const keys = make("div", "", { className: "keys" });
  keys.append(
    make("button", "Yes", {
      type: "button",
      onclick: async () => {
        close();
        // the radar is made anew and every page starts again; this one comes back here
        sessionStorage.setItem(PICKED, JSON.stringify({ id: it.id, path, side: active }));
        await set(it, "restoreDefaults", { value: "" });
      },
    }),
    make("button", "No", { type: "button", onclick: close }),
  );
  const box = make("div", "", { className: "box" });
  box.append(titled("Reset radar"), make("p", "Are you sure you want to reset the radar to factory defaults?"), keys);
  window_.append(box);
  app.append(window_);
}

/* The question a Zeus3 asks before it turns a 4G off */
function askPowerOff(it) {
  const window_ = make("div", "", { className: "window" });
  const close = () => window_.remove();
  const keys = make("div", "", { className: "keys" });
  keys.append(
    make("button", "Yes", {
      type: "button",
      onclick: async () => {
        close();
        it.switchedOff = true;
        await set(it, "power", { value: 0 });
        refresh();
      },
    }),
    make("button", "No", { type: "button", onclick: close }),
  );
  const box = make("div", "", { className: "box" });
  box.append(titled("Radar"), make("p", "Are you sure you want to turn off radar power?"), keys);
  window_.append(box);
  app.append(window_);
}

async function powerOnAndTransmit(it) {
  it.switchedOff = false;
  await set(it, "power", { value: 1 });
  await set(it, "power", { value: 2 });
}

async function supply(on) {
  for (const it of antenna()) {
    if (!on && saving(it)) await stopSaving(it);
    await set(it, "power", { value: on ? 1 : 0 });
  }
}

/* What the plotter writes across the picture */
function message(it) {
  const power = value(it, "power");
  if (gone(it)) return "No Radar";
  if (power === 2) return "";
  if (power === 1) return "Radar is in Standby";
  if (power === 0 && it.switchedOff) return "Radar is Off";
  // not yet seen on a Zeus3: what it writes while a radar starts
  return power === 3 ? "Radar is starting" : "No Radar";
}

/* The gearwheel of the Zeus3's Home page, drawn */
const GEAR =
  '<svg viewBox="0 0 24 24" width="30" height="30" fill="none" stroke="currentColor" stroke-width="2" stroke-linejoin="round" aria-hidden="true"><path d="M10.3 2.5h3.4l.5 2.6 1.6.7 2.2-1.5 2.4 2.4-1.5 2.2.7 1.6 2.6.5v3.4l-2.6.5-.7 1.6 1.5 2.2-2.4 2.4-2.2-1.5-1.6.7-.5 2.6h-3.4l-.5-2.6-1.6-.7-2.2 1.5-2.4-2.4 1.5-2.2-.7-1.6-2.6-.5v-3.4l2.6-.5.7-1.6-1.5-2.2 2.4-2.4 2.2 1.5 1.6-.7z"/><circle cx="12" cy="12" r="3.2"/></svg>';

function gearItem() {
  const row = item("Settings", "", () => path.push("settings"), { className: "to gear" });
  row.prepend(make("span", ""));
  row.firstChild.innerHTML = GEAR;
  row.firstChild.style.display = "contents";
  return row;
}

const invalid = (it) => (it.name ? `${say("(Invalid)")} ${it.name}` : "");
const radarless = (it) => [item("Transmit", "", () => {}), to("Sources", "sources", invalid(it))];

const PAGES = {
  home: () => [
    // the simple chart is for simulated radars: a real one is shown on a plotter with its own charts (owner 2026-12-24)
    offer ? item("Chart", "", chartPage, { className: view.chart ? "chosen" : "" }) : null,
    item("Radar", "", fullPage, { className: view.chart || panes.length > 1 ? "" : "chosen" }),
    gearItem(),
  ],
  overlay: () =>
    ["Off", "Radar"].map((name) =>
      item(name, "", () => {
        view.overlay = name === "Radar";
        for (const each of panes) if (view.overlay && each.chartRange) set(each, "range", { value: each.chartRange });
        path.pop();
      }, { className: view.overlay === (name === "Radar") ? "chosen" : "" }),
    ),
  // the radar's settings under the overlay, as a Zeus3 groups them on its chart
  radarOptions(it) {
    if (gone(it)) return radarless(it);
    const power = value(it, "power");
    if (power !== 2 && power !== 3 && !saving(it))
      return [item("Transmit", "", () => set(it, "power", { value: 2 })), to("Sources", "sources", it.name), ...powerSave(it)];
    return [
      to("Adjust|overlay", "overlayAdjust"),
      to("Advanced", "advanced"),
      to("Transparency", "transparency", transparencyText(view.transparency)),
      to("More", "overlayMore"),
      absent("Range", rangeText(it, value(it, "range"))),
      item("Standby", "", () => (saving(it) ? stopSaving(it) : set(it, "power", { value: 1 })), { className: "stop" }),
    ];
  },
  overlayAdjust: (it) => [it.halo ? setting(it, "mode") : null, setting(it, "gain", "gain"), setting(it, "sea", "sea"), setting(it, "rain")],
  overlayMore: (it) => [
    it.definitions.doppler ? setting(it, "doppler") : null,
    to("Palette", "overlayPalette", view.overlayPalette),
  ],
  overlayPalette: () =>
    Object.keys(OVERLAY_PALETTES).map((name) =>
      item(name, "", () => {
        view.overlayPalette = name;
        for (const it of panes) it.picture?.paint(echoColours(it));
      }, { className: view.overlayPalette === name ? "chosen" : "" }),
    ),
  transparency: () => [
    upright(
      bar("Transparency", 0, TRANSPARENCY, 1, view.transparency, "", (v) => (view.transparency = v), transparencyText),
      (v) => (view.transparency = v),
    ),
  ],
  scenario: scenarioMenu,
  view: views,
  plotter: () =>
    PLOTTERS.filter((name) => !trainersPlotter || name === trainersPlotter).map((name) =>
      LATER.includes(name)
        ? absent(name, "not yet")
        : item(name, "", () => choosePlotter(name), { className: view.plotter === name ? "chosen" : "" }),
    ),
  // the radar's own menu, one step down while a cursor stands on the picture
  radar: (it) => PAGES.main(it),
  main(it) {
    if (view.chart)
      return [
        to("Overlay", "overlay", view.overlay ? "Radar" : "Off"),
        view.overlay ? to("Radar options", "radarOptions") : null,
      ];
    const power = value(it, "power");
    if (power === 0 && it.switchedOff) return [item("Transmit", "", () => powerOnAndTransmit(it)), to("Sources", "sources", it.name)];
    // as the Zeus3 has it for a radar that is gone: Transmit does nothing, the source is marked
    if (gone(it)) return radarless(it);
    // while Power Save runs an open menu has paused it: the menu is the one of a transmitting radar
    if (power !== 2 && power !== 3 && !saving(it)) {
      return [
        item("Transmit", "", () => set(it, "power", { value: 2 })),
        to("Sources", "sources", it.name),
        ...powerSave(it),
        // a HALO has no power off on the plotter
        power === 1 && !it.halo ? item("Power off", "", () => askPowerOff(it), { className: "stop" }) : null,
      ];
    }
    return [
      it.halo ? setting(it, "mode") : null,
      setting(it, "gain", "gain"),
      setting(it, "sea", "sea"),
      setting(it, "rain"),
      it.halo ? to("Target tracking", "tracking") : to("Guard zones", "guardZones"),
      to("Advanced", "advanced"),
      plotterLayer.layer.on && plotterLayer.targetPlaces(it.id).length
        ? item("Stop watching all", "", () => stopWatching(it.id, plotterLayer.targetPlaces(it.id)))
        : null,
      to("More", "more"),
      item("Standby", "", () => (saving(it) ? stopSaving(it) : set(it, "power", { value: 1 })), { className: "stop" }),
    ];
  },
  // the rows as the plotter lists them; the first depends on the plotter
  tracking: (it) => [
    followsShips(it)
      ? tick("AutoTrack", value(it, "autoTrack") > 0, () => set(it, "autoTrack", { value: value(it, "autoTrack") > 0 ? 0 : 1 }))
      : absent("AutoTrack"),
    tick("ZoneTrack", view.zoneTrack, () => (view.zoneTrack = !view.zoneTrack)),
    ...ZONES.map((id, i) =>
      view.zoneTrack && it.definitions[id] ? to(`Zone ${i + 1}`, `zone:${id}`) : absent(`Zone ${i + 1}`, "", "ZoneTrack is off"),
    ),
    plotterLayer.layer.on ? item("Settings", "", () => vesselsDialog()) : absent("Settings", "", needsLayer),
  ],
  zone: (it, id) => [
    zoneTick(it, id, "Show if in zone"),
    ...zoneRows(it, id),
    absent("Raise alarm"),
    absent("Alarm if", "Target in zone"),
  ],
  guardZones: (it) => [
    ...ZONES.flatMap((id, i) => [zoneTick(it, id, `Guard zone ${i + 1}`), ...zoneRows(it, id), absent("Alarm when", "Enter|zone")]),
  ],
  // kept aside until Save; leaving the page any other way stores nothing
  adjust(it, id) {
    if (it.draft?.id !== id) it.draft = zoneOf(it, id);
    const zone = it.draft;
    const top = Math.round(ZONE_REACH * value(it, "range"));
    const metres = (v) => (Number(v) < NM ? `${v} m` : `${Math.round((v / NM) * 10) / 10} NM`);
    const change = (change) => Object.assign(zone, change);
    return [
      item(it.halo ? "Save zone" : "Save guard zone", "", () => {
        writeZone(it, zone);
        it.draft = null;
        path.pop();
      }),
      // the outer edge never comes inside the inner one
      bar("Range", 0, Math.max(top, zone.range), 1, zone.range, "", (v) => change({ range: Math.max(v, zone.depth) }), metres),
      zone.range
        ? bar("Depth", 0, zone.range, 1, zone.depth, "", (v) => change({ depth: v }), metres)
        : absent("Depth", "", "set the range first"),
      zone.circle ? null : bar("Bearing", 0, 359, 1, zone.bearing, "°", (v) => change({ bearing: v })),
      zone.circle ? null : bar("Width", 0, 359, 1, zone.width, "°", (v) => change({ width: v })),
    ];
  },
  setting(it, id) {
    return names(it, id) ? options(it, id) : [slider(it, id)];
  },
  gain: (it) => [gainSlider(it), auto(it, "gain", "Auto gain")],
  seaMode: seaModes,
  sea(it, id, onPicture) {
    // the panel on the picture has no further pages
    const kind = () => (onPicture ? seaModes(it) : [to(NAMES.sea, "seaMode", seaModeNow(it) === "Offshore" ? "Offshore|sea" : seaModeNow(it))]);
    return [
      seaSlider(it),
      ...(it.type === "4G" ? kind() : [auto(it, "sea", "Auto sea clutter")]),
      // the sea state's choices are in the panel on the picture too
      ...(onPicture && it.definitions.seaState && it.controls.seaState?.allowed !== false
        ? [make("h2", NAMES.seaState), ...options(it, "seaState")]
        : [setting(it, "seaState")]),
    ];
  },
  advanced(it) {
    const expansion = () => {
      if (it.halo) return setting(it, "targetExpansion");
      const on = value(it, "targetExpansion") > 0;
      return tick("Target expansion", on, () => set(it, "targetExpansion", { value: on ? 0 : 1 }));
    };
    return [
      setting(it, "noiseRejection"),
      it.halo && [4, 5].includes(value(it, "mode"))
        ? absent("Threshold", "0%", "set by the mode")
        : it.halo && value(it, "mode") !== 0 ? absent("Threshold", `${it.threshold}%`, "set by the mode")
        : to("Threshold", "threshold", `${it.threshold}%`),
      expansion(),
      setting(it, "interferenceRejection"),
      setting(it, "targetSeparation"),
      setting(it, "scanSpeed"),
      it.halo ? null : setting(it, "targetBoost"),
    ];
  },
  more: (it) => [
    // a Zeus3 has VelocityTrack on the chart's radar overlay only; the radar on its own has no overlay
    view.plotter === NO_PLOTTER && it.definitions.doppler ? setting(it, "doppler") : null,
    to("Palette", "palette", PALETTES[view.palette].name),
    it.heading === null ? absent("Orientation", "Heading up", "no heading") : to("Orientation", "orientation", ORIENTATIONS[view.orientation]),
    to("Position", "position", view.lookAhead ? "Look ahead" : "Centre"),
    tick("Symbology", view.symbology, () => (view.symbology = !view.symbology)),
    it.definitions.targetTrails ? to("Target trails", "trails", TRAILS[value(it, "targetTrails")] ?? now(it, "targetTrails"))
      : absent("Target trails", "", "not in this mayara"),
    view.plotter === NO_PLOTTER ? null : plotterLayer.layer.on ? to("EBL/VRM", "ebl") : absent("EBL/VRM", "", needsLayer),
  ],
  // Settings > Radar > Data bar, as on a Zeus3
  dataBar: () => [
    tick("Show data bar", plotterLayer.layer.dataBar, () => plotterLayer.flip("dataBar")),
    tick("Show tracked targets first", plotterLayer.layer.trackedFirst, () => plotterLayer.flip("trackedFirst")),
  ],
  // the two markers: each on or off, and moved by a tap or dragging on the picture from Adjust until Save
  ebl: () => {
    const rows = [];
    plotterLayer.layer.markers.forEach((marker, i) => {
      rows.push(
        tick(`EBL/VRM ${i + 1}`, marker.on, () => plotterLayer.toggle(i)),
        marker.on ? to("Adjust...", `markerAdjust:${i}`) : absent("Adjust..."),
        absent("Set offset..."),
        absent("Data box", "", "needs an offset"),
      );
    });
    return rows;
  },
  markerAdjust: (it, id) => {
    plotterLayer.adjust(Number(id));
    return [
      item("Save EBL/VRM", "", () => {
        plotterLayer.adjust(-1);
        leaveMarker();
      }),
    ];
  },
  orientation: (it) =>
    ORIENTATIONS.map((name, i) =>
      item(name, "", () => {
        view.orientation = i;
      }, { className: view.orientation === i ? "chosen" : "" }),
    ),
  position: () => [
    item("Centre", "", () => (view.lookAhead = false), { className: view.lookAhead ? "" : "chosen" }),
    item("Look ahead", "", () => (view.lookAhead = true), { className: view.lookAhead ? "chosen" : "" }),
    absent("Offset..."),
    view.orientation === 0
      ? item("True motion", "", () => warn("True motion mode is not allowed under Head-up mode"))
      : absent("True motion"),
  ],
  threshold: (it) => [thresholdKeys(it, "menu")],
  // the plotter's list
  trails: (it) => [
    ...Object.entries(TRAILS).map(([v, text]) =>
      item(text, "", () => set(it, "targetTrails", { value: Number(v) }),
        { className: value(it, "targetTrails") === Number(v) ? "chosen" : "" }),
    ),
  ],
  doppler: (it) => [
    ...options(it, "doppler"),
    value(it, "doppler") ? to("Settings...", "dopplerSettings") : absent("Settings...", "", "VelocityTrack is off"),
  ],
  // the radar takes metres a second; a plotter shows knots
  dopplerSettings: (it) => [
    bar("Speed threshold", 0, 30, 0.1, Math.round((value(it, "dopplerSpeedThreshold") / KNOT) * 10) / 10 || 0, " kn",
      async (v) => {
        const body = { value: Math.round(v * KNOT * 100) / 100 };
        for (const other of view.thresholdForAll ? all.filter((o) => o.definitions.dopplerSpeedThreshold) : [it]) {
          await set(other, "dopplerSpeedThreshold", body);
        }
      }),
    tick("Use this speed threshold for all radar sources", view.thresholdForAll, () => (view.thresholdForAll = !view.thresholdForAll)),
  ],
  palette: () =>
    PALETTES.map((palette, i) =>
      swatch(item(palette.name, "", () => {
        view.palette = i;
        for (const it of panes) it.picture?.paint(echoColours(it));
        paper();
      }, { className: view.palette === i ? "chosen" : "", title: palette.about }), palette),
    ),
  sources,
  // as on a Zeus3: Home, Settings, then the group
  settings: () => [to("System", "systemSettings"), to("Radar", "radarSettings"), to("Vessels", "vesselsSettings")],
  systemSettings: () => [
    item("Language", LANGUAGES[language], () => languageDialog()),
    item("Boat settings...", "", () => boatDialog()),
  ],
  // as on a Zeus3; what this page does not have is only named
  vesselsSettings: () => [
    item("MMSI...", plotterLayer.layer.mmsi || "none", () => mmsiDialog()),
    item("Extension lines...", "", () => extensionDialog()),
    item("Vessels and Tracked Targets...", "", () => vesselsDialog()),
    to("Speed and course", "speedCourse", plotterLayer.layer.motion),
    to("AIS icon orientation", "aisOrientation", plotterLayer.layer.orientation),
    to("History length", "historyLength", `${plotterLayer.layer.history}|history`),
  ],
  speedCourse: () => choices("motion", ["Absolute", "Relative"]),
  aisOrientation: () => choices("orientation", ["Heading", "COG"]),
  historyLength: () => choices("history", Object.keys(plotterLayer.HISTORY), "|history"),
  radarSettings(it) {
    const shows = (text, key) => tick(text, view[key], () => (view[key] = !view[key]));
    return [
      shows("North indicator", "northIndicator"),
      shows("Range rings", "rings"),
      shows("Range markers", "markers"),
      shows("Compass", "compass"),
      shows("Heading line", "headingLine"),
      absent("Active route"),
      // °T/°M (magnetic once the variation is known) or from the bow; without a heading only the last, as on a Zeus3
      it.heading === null ? absent("Bearings", BEARING_NAMES.R, "no heading") : item("Bearings", BEARING_NAMES[plotterLayer.layer.bearings], () => {
        const modes = plotterLayer.BEARINGS;
        plotterLayer.setBearings(modes[(modes.indexOf(plotterLayer.layer.bearings) + 1) % modes.length]);
        view.relativeBearings = plotterLayer.layer.bearings === "R";
      }),
      // these belong to the plotter layer: with it off they are only named
      plotterLayer.layer.on ? to("Data bar", "dataBar") : absent("Data bar", "", needsLayer),
      plotterLayer.layer.on ? item("Vessels and Tracked Targets...", "", () => vesselsDialog()) : absent("Vessels and Tracked Targets...", "", needsLayer),
      plotterLayer.layer.on ? tick("Safe ring", plotterLayer.layer.safeRing, () => plotterLayer.flip("safeRing")) : absent("Safe ring", "", needsLayer),
      to("Installation...", "installation"),
    ];
  },
  installation(it) {
    // without a radar a Zeus3 greys all but the source (seen 2027-01-02)
    if (gone(it))
      return [
        to("Radar source", "sources", invalid(it)),
        ...["Radar status...", "Antenna setup...", "Adjust bearing alignment...", "Reset radar to factory defaults..."].map((text) => absent(text)),
      ];
    return [
      to("Radar source", "sources", it.name),
      to("Radar status...", "status"),
      it.definitions.antennaHeight ? item("Antenna setup...", "", () => antennaDialog(it)) : absent("Antenna setup..."),
      it.definitions.bearingAlignment ? to("Adjust bearing alignment...", "aligning") : null,
      it.definitions.sideLobeSuppression ? to("Sidelobe suppression...", "sidelobe") : null,
      it.halo ? to("Sector blanking...", "sectors") : null,
      !it.halo && it.definitions.localInterferenceRejection ? to("Adjust local interference rejection...", "localIr") : null,
      it.halo ? setting(it, "accentLight") : null,
      // of an emulated radar only: a real one is not reset from this page
      offer && it.definitions.restoreDefaults
        ? item("Reset radar to factory defaults...", "", () => askReset(it))
        : absent("Reset radar to factory defaults..."),
    ];
  },
  status(it) {
    const line = (text, under) => item(text, String(under ?? "no data"), () => {});
    const group = (text) => make("h3", text, { className: "group" });
    const heading = it.heading === null ? null : Math.round(it.heading + 360) % 360;
    return [
      group("Scanner info"),
      line("Type", it.type),
      line("Software version", it.controls.firmwareVersion?.value || "simulated"),
      it.halo ? line("Operating hours", Math.round((value(it, "transmitTime") || 0) / 3600)) : null,
      line("Serial number", it.controls.serialNumber?.value),
      // as a Zeus3 lists them for a 4G and for a Halo20+
      group("Scanner features"),
      line("Target boost", it.halo ? "no" : "yes"),
      line("Sea state", "yes"),
      line("Target tracking", "yes"),
      line("Local IR", it.halo ? "no" : "yes"),
      line("Fast scan|status", it.halo ? "Off/Medium/Medium-High/High" : "Off/Medium/Medium-High"),
      line("Sidelobe suppression", "yes"),
      line("Multiradar support", "yes"),
      line("Radar overlay status", "OK"),
      line("Target tracking status", "OK"),
      line("Heading on radar", heading === null ? "no" : `${say("yes")},${say("true")}: ${String(heading).padStart(3, "0")} °T`),
      heading === null ? null : line("Heading on network", "valid"),
      plotterLayer.gpsFix() ? line("GPS on network", "valid") : null,
      line("Error codes", "none"),
    ];
  },
  aligning: (it) => installationPage(it, "bearingAlignment", [slider(it, "bearingAlignment")]),
  localIr: (it) => installationPage(it, "localInterferenceRejection", options(it, "localInterferenceRejection")),
  sidelobe: (it) => installationPage(it, "sideLobeSuppression", [slider(it, "sideLobeSuppression"), auto(it, "sideLobeSuppression", "Auto sidelobe su...")]),
  sectors: (it) => SECTORS.map((id, i) => to(`Sector ${i + 1}`, `sector:${id}`)),
  sector(it, id) {
    const { bearing, width, enabled } = sector(it, id);
    return [
      tick("Enabled", enabled, () => setSector(it, id, { enabled: !enabled })),
      bar("Bearing", 0, 359, 1, bearing, "°", (v) => setSector(it, id, { bearing: v })),
      bar("Width", 1, 359, 1, width, "°", (v) => setSector(it, id, { width: v })),
    ];
  },
};

/* The name shown above an opened page; a setting's own page is named after the setting */
const MENU_TITLES = {
  radar: "Radar",
  scenario: "Scenario",
  advanced: "Advanced",
  doppler: "VelocityTrack",
  dopplerSettings: "VelocityTrack settings",
  gain: "Gain",
  guardZones: "Guard zones",
  installation: "Radar installation",
  more: "More",
  palette: "Palette",
  sea: "Sea clutter",
  seaMode: "Sea clutter",
  sectors: "Sector blanking",
  home: "Home",
  overlay: "Overlay",
  radarOptions: "Radar options",
  overlayAdjust: "Adjust|overlay",
  overlayMore: "More",
  overlayPalette: "Palette",
  transparency: "Transparency",
  settings: "Settings",
  radarSettings: "Radar",
  systemSettings: "System",
  vesselsSettings: "Vessels",
  historyLength: "History length",
  speedCourse: "Speed and course",
  aisOrientation: "AIS icon orientation",
  view: "View",
  plotter: "Plotter",
  sidelobe: "Sidelobe suppression",
  sources: "Radar source",
  orientation: "Orientation",
  position: "Position",
  threshold: "Threshold",
  tracking: "Target tracking",
  trails: "Target trails",
  adjust: "Adjust",
  ebl: "EBL/VRM",
  dataBar: "Data bar",
  markerAdjust: "EBL/VRM",
  status: "Radar status",
  aligning: "Adjust bearing alignment",
  localIr: "Adjust local interference rejection",
};

function menuTitle(it, page, id) {
  if (page === "setting") return NAMES[id] || it.definitions[id].name;
  if (page === "sector") return `Sector ${SECTORS.indexOf(id) + 1}`;
  if (page === "zone") return `Zone ${ZONES.indexOf(id) + 1}`;
  return MENU_TITLES[page];
}

/* The pages that are the radar's: without it an open one falls back to the page above them, by itself, as a Zeus3's radar menu shrinks to
   Transmit and Sources. The plotter's own pages, and a marker that is being placed, stay */
const RADARS_OWN = new Set([
  "advanced", "doppler", "dopplerSettings", "gain", "guardZones", "more", "palette", "sea", "seaMode", "sectors", "sector", "overlayAdjust", "overlayMore",
  "overlayPalette", "transparency", "sidelobe", "orientation", "position", "threshold", "tracking", "zone", "trails", "adjust", "setting", "status", "aligning", "localIr",
]);
function withoutRadar(way) {
  if (way.includes("ebl")) return way;
  const first = way.findIndex((page) => RADARS_OWN.has(page.split(":")[0]));
  return first < 0 ? way : way.slice(0, first);
}

function menu() {
  const it = panes[active];
  if (gone(it)) path = withoutRadar(path);
  const [page, id] = (path[path.length - 1] || "main").split(":");
  if (page !== "adjust") it.draft = null;
  // left with Back: the next time Cancel puts back what is there then
  for (const pane of panes) if (pane !== it || !["aligning", "sidelobe", "localIr"].includes(page)) pane.before = null;
  if (page !== "markerAdjust") plotterLayer.adjust(-1);
  // with a cursor on the picture a Zeus3 shows the cursor's own menu; the radar's is under More
  const forCursor = !path.length && plotterLayer.layer.on && plotterLayer.layer.cursor;
  const items = PAGES[page](it, id).filter(Boolean);
  if (forCursor) {
    const last = items[items.length - 1];
    const target = plotterLayer.chosenTarget();
    items.splice(
      0,
      items.length,
      ...[
        item("Clear cursor", "", () => {
          $("menu").hidden = true;
          plotterLayer.clearCursor();
        }),
        plotterLayer.layer.selected && !target &&
          item("AIS details", "", () => {
            $("menu").hidden = true;
            plotterLayer.showDetails();
          }, { disabled: !plotterLayer.hasVessel() }),
        absent("New waypoint", "", "no charts or routes here"),
        absent("Goto cursor", "", "no charts or routes here"),
        target &&
          item("Target details", "", () => {
            $("menu").hidden = true;
            plotterLayer.showDetails();
          }),
        absent("Watch target"),
        to("More", "radar"),
        last?.className === "stop" ? last : null,
      ].filter(Boolean),
    );
  }
  if (path.length) {
    // Settings and View are opened from the bar at the bottom, so Back from their first page closes the menu
    const leave = () => {
      if (FROM_HEADER.includes(path.pop()) && !path.length) $("menu").hidden = true;
    };
    const back = item("", "", leave, { className: "back", title: "Back" });
    back.setAttribute("aria-label", say("Back"));
    // drawn, not a font sign: every browser shows it
    back.innerHTML =
      '<svg viewBox="0 0 24 24" width="28" height="28" fill="none" stroke="currentColor" stroke-width="3" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M20 12H5M11 5l-7 7 7 7"/></svg>';
    const head = make("div", "", { className: "head" });
    head.append(back, make("h2", menuTitle(it, page, id)));
    items.unshift(head);
  }
  const scrolled = $("menu").dataset.page === path.join() ? $("menu").scrollTop : 0;
  $("menu").dataset.page = path.join();
  $("menu").dataset.place = { home: "left", settings: "left", view: "centre", plotter: "centre", scenario: "side" }[path[0]] ?? "right";
  $("menu").replaceChildren(...items);
  $("menu").scrollTop = scrolled;
  column();
}

/* ---------- the pages, as in the column of a Zeus3's Home ---------- */

/* A page says how many radar pictures it has and how two of them stand: a name of LAYOUTS. Which radar the first and which the
   second picture shows is one choice for the whole plotter, as on a Zeus3: `{ id, name, type }` for each, the same on every
   page. Kept in this browser. A new browser has one page with one radar, as every plotter starts */
const SAVED = "plotter.pages";
const LAST_RADAR = "plotter.radar"; // before there were pages
const MOST_PICTURES = 2;
const LAYOUTS = { one: 1, beside: 2, above: 2 };
let saved = { current: 0, list: [], sources: [] };
// a check that opens its own page by the address leaves the kept ones alone
let keeping = true;

function kept(key) {
  try {
    return localStorage.getItem(key);
  } catch (error) {
    return null;
  }
}

function loadPages() {
  try {
    const { current, list, sources } = JSON.parse(kept(SAVED));
    const good = list.filter((page) => LAYOUTS[page]);
    const radars = sources.slice(0, MOST_PICTURES).map(({ id, name, type }) => ({ id: String(id), name: String(name), type: String(type) }));
    saved = { current: good[current] ? current : 0, list: good, sources: radars };
  } catch (error) {
    // nothing kept, or not readable: the first page is made at the start
  }
}

function keepPages() {
  if (!keeping) return;
  try {
    localStorage.setItem(SAVED, JSON.stringify(saved));
  } catch (error) {
    // no storage: the pages last until the window closes
  }
}

const source = ({ id, name, type }) => ({ id, name, type });
/* The radars a page may show: of an emulator those picked, not one held for a program beside them */
const own = () => (offer ? all.filter((it) => pickedModels(offer).map(typeOf).includes(it.type)) : all);

/* The radar of a page's source. One that is not there stays the page's, as a Zeus3 keeps it; only where the emulator became
   another radar the same range of that one stands in for it, and the page keeps its own */
function radarOf(from) {
  const there = own();
  const same = there.find((it) => it.id === from.id);
  if (same) return same;
  // a page made while there was no radar takes the first one that comes
  if ((offer || !from.id) && there.length) return there.find((it) => it.id.slice(-1) === from.id.slice(-1)) || there[0];
  const it = radar(from.id, from.name, from.type);
  it.missing = true;
  return it;
}

/* The pictures of a page that never had a radar: A for the first and B for the second, of the same radar. One with a single range
   has another radar beside it, or else itself */
function fillSources(count) {
  const there = own().filter((it) => !gone(it));
  for (let i = 0; i < count; i++) {
    if (saved.sources[i]?.id) continue;
    const first = i ? radarOf(saved.sources[0]) : null;
    const alike = first ? there.filter((it) => it.type === first.type) : there;
    const it = alike.find((each) => each.id.endsWith("AB"[i])) || there.find((each) => each.id !== first?.id) || alike[0] || first;
    saved.sources[i] = it ? source(it) : { id: "", name: "", type: "" };
  }
}

/* Open a page. It starts and stops no radar: one that is not on show goes on as it was */
function openSaved(index) {
  // before the pictures change: a Power Save that waits for a menu belongs to the radar it was opened on
  $("menu").hidden = true;
  path = [];
  pauseWithMenu();
  saved.current = index;
  onChart(false);
  showPage();
  keepPages();
}

/* Home > Radar: one radar over the whole page, that of the first side, as on a Zeus3: the first page with one, or a new one */
function fullPage() {
  if (!saved.list.includes("one")) saved.list.push("one");
  openSaved(saved.list.indexOf("one"));
}

/* Home > Chart: the chart over the whole page, with the radar of the first side as its overlay */
function chartPage() {
  fullPage();
  onChart(true);
}

function showPage() {
  const count = LAYOUTS[saved.list[saved.current]];
  fillSources(count);
  panes = slots.slice(0, count);
  active = 0;
  panes.forEach((it, i) => give(it, radarOf(saved.sources[i])));
  place();
}

/* Another source for the picture in use, on every page; the other picture may show the same radar */
function choose(it) {
  give(panes[active], it.radar);
  saved.sources[active] = source(it);
  keepPages();
  place();
}

/* The pictures of the page from the left, or the first below and the second above it, as on a Zeus3 */
function place() {
  document.body.classList.toggle("above", saved.list[saved.current] === "above");
  for (const it of slots) {
    const on = panes.includes(it);
    it.element.style.display = on ? "" : "none";
    if (on) wake(it);
    else doze(it);
  }
}

/* Start again with what the reader has now, on the same page; not while a page is being made */
let editor = null;
function restart() {
  if (!editor) location.reload();
}

/* The radars were made new, for a new training: this plotter starts as new too, once for each time, without what this browser
   kept. The language stays, and the hull, which is no setting of a plotter. True when the page has to start again for it */
const MADE_NEW = "plotter.madeNew";
function asNew(when) {
  if (!when || kept(MADE_NEW) === String(when)) return false;
  try {
    localStorage.setItem(MADE_NEW, String(when));
    for (const key of [VIEW, SAVED, LAST_RADAR]) localStorage.removeItem(key);
    plotterLayer.startNew();
    sessionStorage.removeItem(PICKED);
  } catch (error) {
    // no storage: nothing was kept either
    return false;
  }
  forgotten = true;
  return true;
}

/* Small drawings: a page with one or two radars, and the marks and keys beside it */
const drawn = (size, body) =>
  `<svg viewBox="0 0 ${size}" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${body}</svg>`;
const SCOPE = (x) =>
  `<g transform="translate(${x} 34)"><circle r="24" fill="#031a14" stroke="#2f8f74"/><circle r="13" stroke="#1d5e4c"/><path d="M0 0L17 17M0 -24V-20M24 0H20M-24 0H-20" stroke="#5fd0ae"/>` +
  '<path d="M-14 -9l5 -3M-17 4l3 6M5 -15l6 3M9 -4l5 1M-6 13l6 2" stroke="#5fd0ae" stroke-width="3"/></g>';
const PICTURES = {
  one: drawn("124 68", SCOPE(62)),
  beside: drawn("124 68", SCOPE(32) + SCOPE(92)),
  above: drawn("124 68", `<g transform="translate(31 0) scale(0.5)">${SCOPE(62)}</g><g transform="translate(31 34) scale(0.5)">${SCOPE(62)}</g>`),
};
const MARKS = {
  plus: drawn("24 24", '<path d="M12 4v16M4 12h16" stroke-width="3"/>'),
  pencil: drawn("24 24", '<path d="M4 20l1-5L16 4l4 4L9 19zM13.500 6.500l4 4"/>'),
  spanner: drawn("24 24", '<path d="M4.500 19.500L13 11M13 11a4.800 4.800 0 0 1 6.200-6.200l-3 3 .5 2 2 .5 3-3A4.800 4.800 0 0 1 15 13" stroke-width="2.500"/>'),
  cross: drawn("24 24", '<path d="M6 6l12 12M18 6L6 18" stroke-width="3.500"/>'),
};
const PAGE_NAMES = { one: "One radar", beside: "Two radars side by side", above: "Two radars, one above the other" };

/* The column at the right of Home: the pages, + and Edit. Edit is a mode: each page then has a spanner and a cross */
let editing = false;
let columnShown = "";

function column() {
  const box = $("pages");
  const open = !$("menu").hidden && path.join() === "home";
  if (!open) editing = false;
  box.hidden = !open;
  if (!open || held) return;
  const state = JSON.stringify([saved, editing]);
  if (state === columnShown) return;
  columnShown = state;
  const key = (className, label, drawing, act) => {
    const button = make("button", "", { type: "button", className, title: label, innerHTML: drawing });
    button.setAttribute("aria-label", label);
    button.onclick = (event) => {
      event.stopPropagation();
      act();
      refresh();
    };
    return button;
  };
  const rows = saved.list.map((page, i) => {
    const row = make("div", "", { className: "saved" });
    row.append(key(i === saved.current ? "page now" : "page", PAGE_NAMES[page], PICTURES[page], () => !editing && openSaved(i)));
    if (editing) {
      row.append(key("mark spanner", "Change this page", MARKS.spanner, () => editPage(i)));
      if (saved.list.length > 1) row.append(key("mark cross", "Remove this page", MARKS.cross, () => removePage(i)));
    }
    return row;
  });
  const edit = key(editing ? "edit on" : "edit", "Edit", `${MARKS.pencil}<span>Edit</span>`, () => (editing = !editing));
  edit.setAttribute("aria-pressed", editing);
  box.replaceChildren(...rows, key("add", "New page", MARKS.plus, () => editPage(saved.list.length)), edit);
}

function removePage(index) {
  const shown = index === saved.current;
  saved.list.splice(index, 1);
  if (index < saved.current) saved.current--;
  saved.current = Math.min(saved.current, saved.list.length - 1);
  if (shown) showPage();
  keepPages();
}

/* The page editor: radars are dragged from the left into the page, two at most, which then stand side by side or one above the
   other. It is made once
   and changes only by what is done in it */
function editPage(index) {
  $("menu").hidden = true;
  path = [];
  let count = LAYOUTS[saved.list[index]] || 0;
  let above = saved.list[index] === "above";
  let choosing = false;
  let selected = 0;
  const window_ = make("div", "", { className: "window editor" });
  editor = window_;
  const close = () => {
    editor = null;
    window_.remove();
  };
  const head = make("div", "", { className: "head" });
  head.append(make("h2", "Page editor"), make("button", "\u00d7", { type: "button", title: "Close", onclick: close }));
  const tiles = make("div", "", { className: "tiles" });
  const tile = make("div", "", { className: "tile", innerHTML: `${PICTURES.one}<span>Radar</span>` });
  tiles.append(tile);
  const layout = make("div", "", { className: "layout" });
  const drop = make("div", "", { className: "drop" });
  const side = make("div", "", { className: "side" });
  const top_ = make("div", "", { className: "top" });
  top_.append(make("p", "Drag panels from the left-hand side to compose the page layout."), layout);
  side.append(top_, drop);
  const work = make("div", "", { className: "work" });
  work.append(tiles, side);
  const keys = make("div", "", { className: "keys" });
  const save = make("button", "Save", {
    type: "button",
    onclick: () => {
      close();
      saved.list[index] = layoutNow();
      openSaved(index);
      refresh();
    },
  });
  const clear = make("button", "Clear", {
    type: "button",
    onclick: () => {
      count = 0;
      above = choosing = false;
      draw();
    },
  });
  keys.append(clear, save, make("button", "Discard", { type: "button", onclick: close }));
  const layoutNow = () => (count < 2 ? "one" : above ? "above" : "beside");
  const draw = () => {
    tile.hidden = count >= MOST_PICTURES;
    save.disabled = !count;
    // the choice opens under the layout in use and offers what the number of pictures allows
    const now = layoutNow();
    const frame = (name) => {
      const button = make("button", "", { type: "button", className: name, title: PAGE_NAMES[name] });
      button.setAttribute("aria-label", PAGE_NAMES[name]);
      button.append(...Array.from({ length: LAYOUTS[name] }, () => make("i", "")));
      return button;
    };
    const key = frame(now);
    key.append(make("span", choosing ? "\u25b4" : "\u25be"));
    key.setAttribute("aria-expanded", choosing);
    key.onclick = () => {
      choosing = !choosing;
      draw();
    };
    layout.replaceChildren(key);
    if (choosing) {
      const list = make("div", "", { className: "list" });
      for (const name of Object.keys(LAYOUTS).filter((each) => LAYOUTS[each] === LAYOUTS[now])) {
        const option = frame(name);
        option.classList.toggle("on", name === now);
        option.onclick = () => {
          above = name === "above";
          choosing = false;
          draw();
        };
        list.append(option);
      }
      layout.append(list);
    }
    drop.classList.toggle("above", now === "above");
    const panel = (i) =>
      make("div", "", {
        className: i === selected ? "panel selected" : "panel",
        innerHTML: PICTURES.one,
        onclick: () => {
          selected = i;
          draw();
        },
      });
    drop.replaceChildren(...(count ? Array.from({ length: count }, (_, i) => panel(i)) : [make("p", "No panels added")]));
  };
  // dragged with the pointer's own events: a finger on an iPad gives no HTML drag
  let ghost = null;
  const at = (event) => {
    const unit = document.body.getBoundingClientRect().width / innerWidth;
    return [event.clientX * unit, event.clientY * unit];
  };
  const follow = (event) => {
    const box = work.getBoundingClientRect();
    const k = work.offsetWidth / box.width;
    const [x, y] = at(event);
    ghost.style.transform = `translate(${(x - box.left) * k}px, ${(y - box.top) * k}px) translate(-50%, -50%)`;
    const to = drop.getBoundingClientRect();
    const over = x > to.left && x < to.right && y > to.top && y < to.bottom;
    drop.classList.toggle("over", over);
    return over;
  };
  tile.addEventListener("pointerdown", (event) => {
    if (ghost) return;
    tile.setPointerCapture(event.pointerId);
    ghost = make("div", "", { className: "tile ghost", innerHTML: tile.innerHTML });
    work.append(ghost);
    follow(event);
  });
  tile.addEventListener("pointermove", (event) => ghost && follow(event));
  for (const end of ["pointerup", "pointercancel"])
    tile.addEventListener(end, (event) => {
      if (!ghost) return;
      const over = follow(event) && end === "pointerup";
      ghost.remove();
      ghost = null;
      drop.classList.remove("over");
      if (!over || count >= MOST_PICTURES) return;
      selected = count++;
      draw();
    });
  draw();
  const all_ = make("div", "", { className: "page" });
  all_.append(head, work, keys);
  window_.append(all_);
  app.append(window_);
}

/* Put the radar of `it` on the screen without the kept pages: the ?radar= of the checks, with ?radars=2 its other range too */
function showRadar(it, count) {
  keeping = false;
  saved = { current: 0, list: [count > 1 ? "beside" : "one"], sources: [source(it)] };
  showPage();
}

const BEARING_NAMES = { auto: "°T/°M", R: "°R" };

/* Settings > Radar > Vessels and Tracked Targets..., a dialog with Save and Cancel as on a Zeus3 */
function vesselsDialog() {
  const window_ = make("div", "", { className: "window" });
  const close = () => window_.remove();
  const chosen = {};
  const body = make("div", "", { className: "scroll" });
  const group = (text, note) => body.append(make("h3", text, { className: "group" }), ...(note ? [make("p", note)] : []));
  const choose = (text, name) => {
    const select = make("select");
    select.setAttribute("aria-label", say(text));
    for (const v of [...plotterLayer.STEPS[name]].sort((a, b) => a - b)) {
      select.append(make("option", plotterLayer.labelOf[name](v), { value: v }));
    }
    select.value = plotterLayer.layer[name];
    select.onchange = () => (chosen[name] = Number(select.value));
    body.append(make("label", text), select);
  };
  group("Dangerous targets", "Vessels are considered dangerous when their closest point of approach is predicted to be less than the following distance, within the specified time.");
  choose("Time to closest point of approach", "tcpa");
  choose("Closest point of approach", "cpa");
  group("Target of interest", "Vessels further than selected distance will be hidden.");
  choose("Range of interest", "range");
  group("Filtering", "Define here which AIS targets will be shown. If the amount of AIS targets exceeds the maximum number set, only the most dangerous and interesting targets will be shown.\nFor radars that support ZoneTrack, target filter settings will also apply to ZoneTrack targets.");
  choose("Show", "shown");
  // only with a radar that has AutoTrack
  if (panes.some(followsShips)) choose("Max AutoTrack targets", "mostTracked");
  choose("Max AIS targets", "most");
  choose("Hide slower than", "hideSlow");
  choose("Hide lost targets after", "lost");
  const head = make("div", "", { className: "head" });
  head.append(make("h2", "Vessels and tracked targets"), make("button", "\u00d7", { type: "button", title: "Close", onclick: close }));
  const keys = make("div", "", { className: "keys" });
  keys.append(
    make("button", "Save", { type: "button", onclick: () => (plotterLayer.apply(chosen), close(), refresh()) }),
    make("button", "Cancel", { type: "button", onclick: close }),
  );
  const box = make("div", "", { className: "box" });
  box.append(head, body, keys);
  window_.append(box);
  app.append(window_);
}

/* A short list of a Zeus3: the choice is kept at once and the list closes */
function choices(name, texts, place = "") {
  return texts.map((text) =>
    item(text + place, "", () => (plotterLayer.apply({ [name]: text }), path.pop()), { className: plotterLayer.layer[name] === text ? "chosen" : "" }),
  );
}

/* Threshold is a Zeus3's upright slider with + and -; a tap beside it closes it */
function thresholdSlider(it) {
  const window_ = make("div", "", { className: "window" });
  window_.onclick = (event) => {
    if (event.target === window_) window_.remove();
  };
  const box = make("div", "", { className: "upright" });
  box.append(make("h2", "Threshold"), thresholdKeys(it));
  window_.append(box);
  app.append(window_);
}

/* The slider itself, in the menu and in the panel's window: the figure stands above the handle, and a key goes at the end it would pass */
function thresholdKeys(it) {
  const box = make("div", "", { className: "threshold" });
  const slider = make("input", "", { type: "range", min: 0, max: 100, step: 10 });
  slider.setAttribute("aria-label", say("Threshold"));
  const figure = make("output", "");
  const more = make("button", "+", { type: "button", title: "More", onclick: () => to(it.threshold + 10) });
  const less = make("button", "\u2212", { type: "button", title: "Less", onclick: () => to(it.threshold - 10) });
  const draw = () => {
    slider.value = it.threshold;
    figure.textContent = `${it.threshold}%`;
    // the handle is 44 high and runs inside the track
    figure.style.bottom = `calc(${it.threshold / 100} * (100% - 44px) + 46px)`;
    more.style.visibility = it.threshold >= 100 ? "hidden" : "";
    less.style.visibility = it.threshold <= 0 ? "hidden" : "";
  };
  const to = (v) => {
    it.threshold = Math.min(100, Math.max(0, v));
    draw();
    show();
    plotterLayer.render(true);
  };
  slider.oninput = () => to(Number(slider.value));
  const track = make("div", "", { className: "track" });
  track.append(slider, figure);
  box.append(more, track, less);
  draw();
  return box;
}

/* A value of the data window opens its list, as on a Zeus3; the chosen one has a tick */
const POPUPS = { interferenceRejection: "Interf. rej", targetExpansion: "Target expansion", seaState: "Sea state", targetBoost: "Target boost", threshold: "Threshold" };

function valueDialog(id) {
  if (id === "threshold") return thresholdSlider(panes[active]);
  const it = panes[active];
  const window_ = make("div", "", { className: "window" });
  const close = () => window_.remove();
  // a tap beside the list closes it
  window_.onclick = (event) => event.target === window_ && close();
  const head = make("div", "", { className: "head" });
  head.append(make("h2", POPUPS[id]), make("button", "\u00d7", { type: "button", title: "Close", onclick: close }));
  const body = make("div", "", { className: "scroll list" });
  const entry = (label, chosen, act) =>
    make("button", `${chosen ? "\u2713 " : ""}${label}`, {
      type: "button",
      className: chosen ? "chosen" : "",
      onclick: () => {
        close();
        act();
      },
    });
  const labels = names(it, id);
  const allowed = it.definitions[id].validValues || Object.keys(labels).map(Number);
  for (const choice of allowed.slice().sort((a, b) => a - b))
    body.append(entry(labels[choice], value(it, id) === choice, () => set(it, id, { value: choice })));
  const box = make("div", "", { className: "box" });
  box.append(head, body);
  window_.append(box);
  app.append(window_);
}

/* Settings > System > Language, a list as on a Zeus3; the page starts again only after a Yes */
function languageDialog() {
  const window_ = make("div", "", { className: "window" });
  const close = () => window_.remove();
  const head = make("div", "", { className: "head" });
  head.append(make("h2", "Select language"), make("button", "\u00d7", { type: "button", title: "Close", onclick: close }));
  const body = make("div", "", { className: "scroll list" });
  for (const [name, text] of Object.entries(LANGUAGES)) {
    const chosen = name === language;
    body.append(
      make("button", `${chosen ? "\u2713 " : ""}${text}`, {
        type: "button",
        className: chosen ? "chosen" : "",
        onclick: () => {
          close();
          if (!chosen) askLanguage(name);
        },
      }),
    );
  }
  const box = make("div", "", { className: "box" });
  box.append(head, body);
  window_.append(box);
  app.append(window_);
}

function askLanguage(name) {
  const { title, text, yes, no } = QUESTIONS[name];
  const window_ = make("div", "", { className: "window" });
  const keys = make("div", "", { className: "keys" });
  keys.append(
    make("button", yes, { type: "button", onclick: () => changeLanguage(name) }),
    make("button", no, { type: "button", onclick: () => window_.remove() }),
  );
  const box = make("div", "", { className: "box" });
  box.append(titled(title), make("p", text, { style: "white-space: pre-line" }), keys);
  window_.append(box);
  app.append(window_);
}

/* A Zeus3's number pad for a figure in metres: a digit writes over the one under the cursor, which passes the point by itself. A figure
   that can be negative has its sign in front, and the keys - and + */
function figurePad(title, now, whole, decimals, signed, done) {
  const window_ = make("div", "", { className: "window" });
  const written = Math.min(Math.abs(now), 10 ** whole - 10 ** -decimals).toFixed(decimals).padStart(whole + 1 + decimals, "0");
  const digits = [...((signed ? (now < 0 ? "-" : "+") : "") + written)];
  const places = [...digits.keys()].filter((i) => /\d/.test(digits[i]));
  let at = 0;
  const shown = make("div", "", { className: "entry" });
  const show = () => {
    const cursor = places[at];
    shown.replaceChildren(digits.slice(0, cursor).join(""), make("mark", digits[cursor]), digits.slice(cursor + 1).join(""));
  };
  const close = () => {
    removeEventListener("keydown", typed, true);
    window_.remove();
  };
  const move = (by) => {
    at = Math.min(Math.max(at + by, 0), places.length - 1);
    show();
  };
  const press = (digit) => {
    digits[places[at]] = digit;
    move(1);
  };
  const sign = (text) => {
    if (signed) digits[0] = text;
    show();
  };
  const keep = () => {
    close();
    done(Number(digits.join("")));
  };
  const typed = (event) => {
    const acts = { Enter: keep, Escape: close, ArrowLeft: () => move(-1), ArrowRight: () => move(1), "-": () => sign("-"), "+": () => sign("+") };
    if (/^\d$/.test(event.key)) press(event.key);
    else if (acts[event.key]) acts[event.key]();
    else return;
    event.preventDefault();
    event.stopPropagation();
  };
  const pad = make("div", "", { className: "pad four" });
  const key = (text, act, label) => pad.append(make("button", text, { type: "button", onclick: act, title: label || text }));
  const signKey = (text) => pad.append(make("button", text, { type: "button", onclick: () => sign(text === "+" ? "+" : "-"), disabled: !signed }));
  const digitKeys = (row) => [...row].forEach((digit) => key(digit, () => press(digit)));
  digitKeys("123");
  signKey("\u2212");
  digitKeys("456");
  signKey("+");
  digitKeys("789");
  pad.append(make("span", ""));
  key("\u25c0", () => move(-1), "Left");
  digitKeys("0");
  key("\u25b6", () => move(1), "Right");
  const head = make("div", "", { className: "head" });
  head.append(make("h2", title), make("button", "\u00d7", { type: "button", title: "Close", onclick: close }));
  const keys = make("div", "", { className: "keys" });
  keys.append(make("button", "OK", { type: "button", onclick: keep }), make("button", "Cancel", { type: "button", onclick: close }));
  const box = make("div", "", { className: "box" });
  box.append(head, shown, pad, keys);
  window_.append(box);
  show();
  addEventListener("keydown", typed, true);
  app.append(window_);
}

/* Settings > System > Boat settings..., as on a Zeus3: the figures with their zeros in front, Save and Cancel */
const BOAT_FIGURES = [["Boat length (m)", "length", 3, 1], ["Boat draught (m)", "draught", 2, 2], ["Boat width (m)", "width", 3, 1], ["Boat height (m)", "height", 2, 1]];

function boatDialog() {
  const window_ = make("div", "", { className: "window" });
  const close = () => window_.remove();
  const boat = { ...plotterLayer.layer.boat };
  const rows = make("div", "", { className: "figures" });
  for (const [label, name, whole, decimals] of BOAT_FIGURES) {
    const text = () => boat[name].toFixed(decimals).padStart(whole + 1 + decimals, "0");
    const figure = make("button", text(), { type: "button" });
    figure.setAttribute("aria-label", say(label));
    figure.onclick = () => figurePad(label, boat[name], whole, decimals, false, (v) => {
      boat[name] = v;
      figure.textContent = text();
    });
    rows.append(make("span", label), figure);
  }
  const head = make("div", "", { className: "head" });
  head.append(make("h2", "Boat settings"), make("button", "\u00d7", { type: "button", title: "Close", onclick: close }));
  const keys = make("div", "", { className: "keys" });
  keys.append(
    // her size as it is typed takes the place of one from the page's address
    make("button", "Save", { type: "button", onclick: () => (plotterLayer.apply({ boat, hull: null }), close(), refresh()) }),
    make("button", "Cancel", { type: "button", onclick: close }),
  );
  const box = make("div", "", { className: "box" });
  box.append(head, rows, keys);
  window_.append(box);
  app.append(window_);
}

/* Settings > Radar > Installation > Antenna setup..., as on a Zeus3: the boat from above with her bow to the right, the radar a dot on her */
const ANTENNA_FIGURES = [["X-axis", "antennaStarboard", 2, true], ["Y-axis", "antennaForward", 2, true], ["Height", "antennaHeight", 2, false]];
// the simulated radar and a real one tell both offsets in one message: the second is sent once the first is told back
const OFFSET_PAUSE = 1500;

function antennaDialog(it) {
  const window_ = make("div", "", { className: "window" });
  const close = () => window_.remove();
  const at = Object.fromEntries(ANTENNA_FIGURES.map(([, id]) => [id, value(it, id) ?? 0]));
  const plan = make("div", "", { className: "plan" });
  const draw = () => {
    const { length, width } = plotterLayer.layer.boat;
    // she fills the drawing's length whatever her size
    const m = 300 / Math.max(length, 0.1);
    const half = Math.min((width / 2) * m, 45);
    const within = (v, most) => Math.min(Math.max(v, -most), most);
    const [x, y] = [220 + within(at.antennaForward * m, 200), 60 + within(at.antennaStarboard * m, 52)];
    plan.innerHTML =
      '<svg viewBox="0 0 440 120"><rect width="440" height="120" fill="#5a5a5a"/>' +
      `<path d="M70 ${60 - half * 0.75}Q72 ${60 - half} 95 ${60 - half}H330Q355 ${60 - half} 370 60Q355 ${60 + half} 330 ${60 + half}H95Q72 ${60 + half} 70 ${60 + half * 0.75}Z" fill="#000"/>` +
      '<path d="M50 60H390M220 6V114M56 56L50 60L56 64M384 56L390 60L384 64M216 12L220 6L224 12M216 108L220 114L224 108" fill="none" stroke="#999"/>' +
      '<g fill="#000" font-size="12"><text x="48" y="80">-Y</text><text x="378" y="80">+Y</text><text x="230" y="14">-X</text><text x="230" y="116">+X</text></g>' +
      `<circle cx="${x}" cy="${y}" r="5" fill="#fff"/></svg>`;
  };
  const rows = make("div", "", { className: "list" });
  for (const [label, id, whole, signed] of ANTENNA_FIGURES) {
    const under = make("small", "");
    const row = make("button", label, { type: "button" });
    const show = () => (under.textContent = `${at[id].toFixed(2)} m`);
    row.append(under);
    row.onclick = () => figurePad(`${say(label)} (m)`, at[id], whole, 2, signed, (v) => {
      at[id] = v;
      show();
      draw();
    });
    show();
    rows.append(row);
  }
  const save = async () => {
    close();
    const changed = ANTENNA_FIGURES.map(([, id]) => id).filter((id) => Math.abs(at[id] - (value(it, id) ?? 0)) > 0.004);
    if (changed.length) plotterLayer.apply({ hull: null });
    for (const [i, id] of changed.entries()) {
      if (i) await new Promise((wait) => setTimeout(wait, OFFSET_PAUSE));
      await set(it, id, { value: at[id] });
    }
    refresh();
  };
  const head = make("div", "", { className: "head" });
  head.append(make("h2", "Antenna setup"), make("button", "\u00d7", { type: "button", title: "Close", onclick: close }));
  const keys = make("div", "", { className: "keys" });
  keys.append(make("button", "Save", { type: "button", onclick: save }), make("button", "Cancel", { type: "button", onclick: close }));
  const box = make("div", "", { className: "box" });
  box.append(head, plan, make("p", "Set radar offset from the boat center. Make sure your Boat Settings are configured first."), rows, keys);
  window_.append(box);
  draw();
  app.append(window_);
}

/* Settings > Vessels > MMSI..., the number pad of a Zeus3: a digit writes over the one under the cursor */
function mmsiDialog() {
  const window_ = make("div", "", { className: "window" });
  let digits = plotterLayer.layer.mmsi;
  let at = 0;
  const shown = make("div", "", { className: "entry" });
  const show = () => shown.replaceChildren(digits.slice(0, at), make("mark", digits[at] ?? "\u00a0"), digits.slice(at + 1));
  const close = () => {
    removeEventListener("keydown", typed, true);
    window_.remove();
  };
  const move = (by) => {
    at = Math.min(Math.max(at + by, 0), Math.min(digits.length, 8));
    show();
  };
  const press = (digit) => {
    digits = (digits.slice(0, at) + digit + digits.slice(at + 1)).slice(0, 9);
    move(1);
  };
  const erase = () => {
    digits = digits.slice(0, Math.max(at - 1, 0)) + digits.slice(at);
    move(-1);
  };
  // nine digits, or none at all
  const done = () => {
    if (digits && !/^\d{9}$/.test(digits)) return void warn("An MMSI has nine digits.");
    plotterLayer.apply({ mmsi: digits });
    close();
    refresh();
  };
  const typed = (event) => {
    const act = { Enter: done, Escape: close, Backspace: erase, ArrowLeft: () => move(-1), ArrowRight: () => move(1) }[event.key];
    if (/^\d$/.test(event.key)) press(event.key);
    else if (act) act();
    else return;
    event.preventDefault();
    event.stopPropagation();
  };
  const pad = make("div", "", { className: "pad" });
  const key = (text, act, label) => pad.append(make("button", text, { type: "button", onclick: act, title: label || text }));
  for (const digit of "123456789") key(digit, () => press(digit));
  key("\u25c0", () => move(-1), "Left");
  key("0", () => press("0"));
  key("\u25b6", () => move(1), "Right");
  key("Clear", () => ((digits = ""), (at = 0), show()));
  const head = make("div", "", { className: "head" });
  head.append(make("h2", "MMSI"), make("button", "\u00d7", { type: "button", title: "Close", onclick: close }));
  const keys = make("div", "", { className: "keys" });
  keys.append(make("button", "OK", { type: "button", onclick: done }), make("button", "Cancel", { type: "button", onclick: close }));
  const box = make("div", "", { className: "box" });
  box.append(head, make("p", "Enter this vessel's MMSI"), shown, pad, keys);
  window_.append(box);
  show();
  addEventListener("keydown", typed, true);
  app.append(window_);
}

/* Settings > Vessels > Extension lines..., with the names, the choices and Save and Cancel of a Zeus3 */
function extensionDialog() {
  const window_ = make("div", "", { className: "window" });
  const close = () => window_.remove();
  const chosen = {};
  const body = make("div", "", { className: "scroll" });
  const group = (text) => body.append(make("h3", text, { className: "group" }));
  const ticked = (text, name) => {
    const box = make("input", "", { type: "checkbox", checked: plotterLayer.layer[name] });
    box.onchange = () => (chosen[name] = box.checked);
    const label = make("label", text, { className: "check" });
    label.append(box);
    body.append(label);
  };
  const length = (name) => {
    const select = make("select");
    select.setAttribute("aria-label", say("Length"));
    for (const v of plotterLayer.LENGTHS) select.append(make("option", v.endsWith("min") ? `${v}|line` : v, { value: v }));
    select.value = plotterLayer.layer[name];
    select.onchange = () => (chosen[name] = select.value);
    body.append(make("label", "Length"), select);
  };
  group("This vessel");
  ticked("Course Over Ground", "ownCog");
  ticked("Heading", "ownHeading");
  length("ownLength");
  group("Other vessels");
  ticked("Course Over Ground", "otherCog");
  length("otherLength");
  const head = make("div", "", { className: "head" });
  head.append(make("h2", "Extension lines"), make("button", "\u00d7", { type: "button", title: "Close", onclick: close }));
  const keys = make("div", "", { className: "keys" });
  keys.append(
    make("button", "Save", { type: "button", onclick: () => (plotterLayer.apply(chosen), close(), refresh()) }),
    make("button", "Cancel", { type: "button", onclick: close }),
  );
  const box = make("div", "", { className: "box" });
  box.append(head, body, keys);
  window_.append(box);
  app.append(window_);
}

/* The radar's settings and guard zones as the layer's data window shows them */
function facts(it) {
  const zone = (id) => {
    const z = zoneOf(it, id);
    if (!it.definitions[id] || !z.enabled) return "";
    const to = (metres) => (metres / NM).toFixed(2);
    return `${to(z.range - z.depth)} - ${to(z.range)}\n${z.circle ? "± 179" : `${String(z.bearing).padStart(3, "0")} ± ${Math.round(z.width / 2)}`}`;
  };
  const word = (id) => (it.definitions[id] ? now(it, id) : "no data");
  // which values open their list: on a Halo only Custom mode leaves the last three free, as on a Zeus3 in Harbour mode
  const free = !it.halo || value(it, "mode") === 0;
  const opens = (id) => Boolean(it.definitions[id]) && it.controls[id]?.allowed !== false;
  // without a radar a Zeus3 knows no model: all off, no fourth value, and guard zones; the threshold is its own and stays
  if (gone(it)) {
    const off = say("Off|zone");
    return { open: {}, ir: off, th: `${threshold(it)}%`, trail: "", te: off, fourth: ["", "", ""], zoneName: say("GUARD ZONE"), zones: ZONES.map(() => "") };
  }
  return {
    open: {
      interferenceRejection: opens("interferenceRejection"),
      threshold: free,
      targetExpansion: free && opens("targetExpansion"),
      seaState: free && opens("seaState"),
      targetBoost: opens("targetBoost"),
    },
    ir: word("interferenceRejection"),
    th: `${threshold(it)}%`,
    trail: value(it, "targetTrails") ? say(TRAILS[value(it, "targetTrails")] ?? now(it, "targetTrails")) : "",
    te: it.halo ? word("targetExpansion") : say(value(it, "targetExpansion") > 0 ? "On|expansion" : "Off|zone"),
    // the fourth is the sea state of a Halo and the target boost of a 4G, which also calls its zones guard zones
    fourth: it.halo ? ["SEA", word("seaState"), "seaState"] : ["Boost", word("targetBoost"), "targetBoost"],
    zoneName: it.halo ? "ZONE" : say("GUARD ZONE"),
    zones: ZONES.map(zone),
  };
}

async function start() {
  plotterLayer.start({
    compass: () => !scenes?.noHeading,
    window: $("layer-window"),
    bar: $("layer-bar"),
    pane: () => panes[active],
    panes: () => panes,
    transmits: (it) => !gone(it) && value(it, "power") === 2,
    facts,
    setting: valueDialog,
    held: () => held,
    transmitting: (pane) => value(pane, "power") === 2,
    onChart: () => view.chart,
    ink: () => (light() ? "#000" : "#fff"),
    danger: () => (view.chart ? PALETTES[0] : PALETTES[view.palette]).danger,
    range: () => (panes[active] ? value(panes[active], "range") : 0) || NM,
    covered,
    placed: leaveMarker,
  });
  view.relativeBearings = plotterLayer.layer.bearings === "R";
  plotterLayer.showAis(view.ais);
  // the GPS icon needs own ship's position, with or without the layer
  plotterLayer.follow();
  if (view.plotter === NO_PLOTTER) choosePlotter(NO_PLOTTER);
  fit();
  addEventListener("resize", fit);
  offer = await askOffer();
  if (asNew(offer?.madeNew)) return location.reload();
  for (const id of await radarsThere(sessionStorage.getItem(PICKED) !== null)) {
    // one that does not answer now is taken in later
    await learn(radar(id, "", "")).then((it) => all.push(it)).catch(() => {});
  }
  slots = [pane(), pane()];
  setInterval(arrivals, 2000);
  let picked = null;
  try {
    picked = JSON.parse(sessionStorage.getItem(PICKED));
    sessionStorage.removeItem(PICKED);
  } catch (error) {
    picked = null;
  }
  loadPages();
  if (!saved.list.length) {
    const first = own().find((it) => it.id === kept(LAST_RADAR)) || own()[0] || radar("", "", "");
    saved = { current: 0, list: ["one"], sources: [source(first)] };
  }
  openSaved(saved.current);
  if (picked) {
    active = Math.min(picked.side || 0, panes.length - 1);
    const it = own().find((other) => other.id === picked.id);
    if (it) choose(it);
  }
  setInterval(async () => {
    const is = offer && (await askOffer());
    if (!is) return;
    const other = String(pickedModels(is).sort()) !== String(pickedModels(offer).sort()) || is.resets !== offer.resets || is.madeNew !== offer.madeNew;
    // a new training starts every plotter as new, and a radar picked or reset here was asked for here: at once. What another window
    // did waits until nothing is open on this one
    const asked = (is.madeNew && is.madeNew !== offer.madeNew) || sessionStorage.getItem(PICKED) !== null;
    if (other && (asked || ($("menu").hidden && !app.querySelector(":scope > .window")))) restart();
  }, 1000);
  for (const it of all) {
    await poll(it);
  }
  // every second the radars on the panes and their other range, the rest once in ten
  let ticks = 0;
  setInterval(() => {
    ticks++;
    for (const it of all) if (panes.some((shown) => shown.radar === it) || it.type === panes[active]?.type || ticks % 10 === 0) poll(it);
  }, 1000);
  // each button on the bar opens its own menu, and closes it when that one is already open
  const open = (page) => {
    const same = !$("menu").hidden && (FROM_HEADER.includes(path[0]) ? path[0] : undefined) === page;
    $("menu").hidden = same;
    // while a marker is being placed the menu has only its Save, as on a Zeus3
    const placing = plotterLayer.layer.adjusting;
    path = page ? [page] : placing >= 0 ? ["more", "ebl", `markerAdjust:${placing}`] : [];
    pauseWithMenu();
    if (!same && panes.length) menu();
  };
  // the button whose menu is open stays pressed, however the menu was opened or closed
  const press = () => {
    column();
    const shown = $("menu").hidden ? "" : FROM_HEADER.includes(path[0]) ? path[0] : "menu";
    for (const name of ["menu", ...HEADER_BUTTONS]) $(`${name}-button`).setAttribute("aria-expanded", name === shown || (shown === "settings" && name === "home"));
  };
  new MutationObserver(press).observe($("menu"), { attributes: true });
  press();
  $("menu-button").onclick = () => open();
  for (const page of HEADER_BUTTONS) $(`${page}-button`).onclick = () => open(page);
  addEventListener("pointerdown", () => (held = true), true);
  for (const end of ["pointerup", "pointercancel"]) addEventListener(end, () => (held = false), true);
  // the room changes with the window, and when the menu opens or closes
  new ResizeObserver(size).observe($("panes").parentElement);
  setInterval(() => {
    $("clock").textContent = new Date().toLocaleTimeString("en-GB");
    // the depth stands beside the clock, as on a Zeus3
    $("depth").textContent = view.plotter === NO_PLOTTER ? "" : plotterLayer.depthText();
  }, 500);
  requestAnimationFrame(frame);
  await askScenes();
  setInterval(() => askScenes(), 1000);
  // a check of the layout opens a page of the menu by its address: ?radar=Halo20%2B&menu=settings,installation
  const asked = new URLSearchParams(location.search);
  const asking = all.find((it) => it.type === asked.get("radar"));
  if (asking) showRadar(asking, asked.get("radars") === "2" ? 2 : 1);
  // ?layer=1 puts the plotter layer on (?layer=0 off), ?markers=1 both EBL/VRM pairs, for the checks
  if (asked.has("layer")) {
    plotterLayer.setOn(asked.get("layer") !== "0");
    fit();
  }
  if (asked.has("markers")) {
    plotterLayer.toggle(0);
    plotterLayer.toggle(1);
  }
  // ?dialog=vessels opens the Vessels and Tracked Targets dialog, for the checks
  if (asked.get("dialog") === "vessels") vesselsDialog();
  if (asked.get("dialog") === "extension") extensionDialog();
  if (asked.get("dialog") === "language") languageDialog();
  if (asked.get("dialog") === "mmsi") mmsiDialog();
  if (asked.get("dialog") === "boat") boatDialog();
  if (asked.get("dialog") === "antenna") antennaDialog(panes[active]);
  if (asked.get("dialog") === "powerSave") powerSaveSettings(panes[active]);
  // ?editor=1 opens the page editor on a new page, ?editor=0 on the first; ?edit=1 with ?menu=home the column with its marks
  if (asked.has("editor")) editPage(Number(asked.get("editor")));
  if (asked.has("menu")) {
    path = asked.get("menu").split(",").filter(Boolean);
    $("menu").hidden = false;
    editing = asked.get("edit") === "1";
  }
  if (picked?.path?.length) {
    path = picked.path;
    $("menu").hidden = false;
    menu();
  }
  refresh();
}

/* Above whatever an extension lays over the page; where a browser has no popover the page is as before. Dialogs go inside
   this element too: added to the body they would lie under it. */
const app = $("app");
if (app.showPopover) {
  app.popover = "manual";
  app.showPopover();
}
start();
