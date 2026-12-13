/* A view of one radar's two channels laid out like a chart plotter's radar page, with the menus of a B&G Zeus for a 4G and a
 * HALO20+. It reads and controls the radars through the Radar API
 * only; the other views are untouched. Each spoke is drawn at its own `range` (the distance of its last pixel), which need not
 * be the selected range. */

import { apiBase, wsBase } from "./api.js";

const RADARS = "/signalk/v2/api/vessels/self/radars";
const SPOKES = 2048;
const SAMPLES = 1024;
const NM = 1852;
// the selected range reaches this far from the boat, as a share of half the pane's height (less in a narrow pane)
const RANGE_SHARE = 0.89;
// strength 0..15 to a colour: faint blue-green edges, solid red from a good echo up
const COLOURS = [
  [0, 0, 0, 0], [0, 60, 120, 110], [0, 110, 170, 140], [0, 160, 160, 180], [0, 200, 90, 255], [60, 220, 30, 255],
  [200, 220, 0, 255], [240, 140, 0, 255], ...Array(8).fill([225, 22, 8, 255]),
];
// past the strengths: as the strongest up to where this radar's legend starts its trails (a Halo's Doppler values are
// there), then the 32 ages of a target trail in mayara's grey, newest first
const SHADES = 64;
const shades = (colours, trails) => [
  ...colours,
  ...Array(trails - colours.length).fill(colours[15]),
  ...Array.from({ length: 32 }, (_, age) => [255 - 6 * age, 255 - 6 * age, 255 - 6 * age, 255]),
  ...Array(SHADES - trails - 32).fill([0, 0, 0, 0]),
];

const $ = (id) => document.getElementById(id);
// every range of every radar, and those of the radar on show
const all = [];
let panes = [];
let active = 0;
let single = true;
// what the plotter itself remembers, for every radar
const view = { rings: true, markers: true, compass: true, headingLine: true, lookAhead: false, palette: 0, plotter: "Zeus3", zoneTrack: false };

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
void main() {
  vec2 d = gl_FragCoord.xy - boat;
  float r = length(d) / reach;
  if (r >= 1.0) discard;
  float turn = fract(atan(d.x, d.y) / 6.28318530718);
  float strength = texture2D(picture, vec2(r, turn)).r * 255.0;
  gl_FragColor = texture2D(colours, vec2((strength + 0.5) / 64.0, 0.5));
}`;

// the plotter's palettes: red on black, red on white, green, yellow
const PALETTES = [
  { name: "Red on black", back: "#000", colours: COLOURS },
  { name: "Red on white", back: "#fff", colours: COLOURS },
  { name: "Green", back: "#000", colours: COLOURS.map(([r, g, b, a]) => [0, Math.max(r, g), 0, a]) },
  { name: "Yellow", back: "#000", colours: COLOURS.map(([r, g, b, a]) => [Math.max(r, g), Math.max(r, g), 0, a]) },
];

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
  texture(1, gl.RGBA, SHADES, 1, new Uint8Array(shades(PALETTES[view.palette].colours, trails).flat()));
  const empty = new Uint8Array(SAMPLES * SPOKES);
  texture(0, gl.LUMINANCE, SAMPLES, SPOKES, empty);
  gl.uniform1i(gl.getUniformLocation(program, "picture"), 0);
  gl.uniform1i(gl.getUniformLocation(program, "colours"), 1);
  const boat = gl.getUniformLocation(program, "boat");
  const reach = gl.getUniformLocation(program, "reach");
  gl.activeTexture(gl.TEXTURE0);
  return {
    paint(colours, from = trails) {
      trails = from;
      gl.activeTexture(gl.TEXTURE1);
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, SHADES, 1, 0, gl.RGBA, gl.UNSIGNED_BYTE, new Uint8Array(shades(colours, trails).flat()));
      gl.activeTexture(gl.TEXTURE0);
    },
    put(angle, data) {
      const length = Math.min(data.length, SAMPLES);
      gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, angle % SPOKES, length, 1, gl.LUMINANCE, gl.UNSIGNED_BYTE, data.subarray(0, length));
    },
    clear() {
      gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, SAMPLES, SPOKES, gl.LUMINANCE, gl.UNSIGNED_BYTE, empty);
    },
    draw(x, y, pixels) {
      gl.viewport(0, 0, canvas.width, canvas.height);
      gl.clear(gl.COLOR_BUFFER_BIT);
      gl.uniform2f(boat, x, canvas.height - y);
      gl.uniform1f(reach, pixels);
      gl.drawArrays(gl.TRIANGLES, 0, 3);
    },
  };
}

/* ---------- rings, bearing scale and heading line ---------- */

/* A ring's label, in the unit of the range it belongs to */
function distance(metres, range) {
  if (range < NM / 8 - 1) return String(Math.round(metres));
  const parts = Math.round((metres / NM) * 32);
  if (parts >= 32) return String(Math.round((metres / NM) * 2) / 2);
  let [top, under] = [parts, 32];
  while (top % 2 === 0 && top > 0) [top, under] = [top / 2, under / 2];
  return `${top}/${under}`;
}

function scale(pane, width, height, x, y, pixels, range) {
  const c = pane.overlay.getContext("2d");
  c.clearRect(0, 0, width, height);
  c.lineWidth = 1;
  c.strokeStyle = "#777";
  c.fillStyle = "#999";
  c.font = "20px Open Sans, Segoe UI, sans-serif";
  c.textAlign = "center";
  c.textBaseline = "middle";
  const rings = range <= NM / 4 + 1 ? 2 : 4;
  const beyond = Math.floor((Math.hypot(width, height) / pixels) * rings);
  for (let i = 1; i <= beyond; i++) {
    const r = (pixels * i) / rings;
    if (view.rings) {
      c.beginPath();
      c.arc(x, y, r, 0, 2 * Math.PI);
      c.stroke();
    }
    const at = [x + r * Math.sin(2.6), y - r * Math.cos(2.6)];
    if (view.markers && at[0] < width - 20 && at[1] < height - 20) c.fillText(distance((range * i) / rings, range), at[0] + 16, at[1]);
  }
  // the bearing scale: a circle with its sides cut straight, inside the pane
  const side = width / 2 - 36;
  const radius = Math.max(height / 2 - 28, 60);
  const middle = height / 2 + 6;
  c.strokeStyle = "#ccc";
  c.fillStyle = "#fff";
  c.font = "16px Open Sans, Segoe UI, sans-serif";
  for (let degrees = 0; view.compass && degrees < 360; degrees += 15) {
    const a = (degrees * Math.PI) / 180;
    const [sin, cos] = [Math.sin(a), Math.cos(a)];
    // from the boat to the scale, wherever the boat is in the pane
    const up = y - middle;
    const toCircle = up * cos + Math.sqrt(Math.max(radius * radius - up * up * sin * sin, 0));
    const toSide = Math.abs(sin) > 1e-6 ? side / Math.abs(sin) : Infinity;
    const r = Math.min(toCircle, toSide);
    const long = degrees % 45 === 0;
    c.beginPath();
    c.moveTo(x + r * sin, y - r * cos);
    c.lineTo(x + (r - (long ? 16 : 8)) * sin, y - (r - (long ? 16 : 8)) * cos);
    c.stroke();
    if (long) c.fillText(String(degrees).padStart(3, "0"), x + (r + 15) * sin, y - (r + 13) * cos);
  }
  drawZones(c, pane, x, y, pixels / range);
  // the sectors that are not transmitted, while their menu is open
  if (!$("menu").hidden && path[path.length - 1]?.startsWith("sector")) {
    c.strokeStyle = "#e6e";
    for (const id of SECTORS) {
      const sector = pane.controls[id];
      if (!sector?.enabled) continue;
      for (const angle of [sector.value, sector.endValue]) {
        c.beginPath();
        c.moveTo(x, y);
        c.lineTo(x + height * Math.sin(angle), y - height * Math.cos(angle));
        c.stroke();
      }
    }
  }
  if (!view.headingLine) return;
  c.strokeStyle = "#fff";
  c.lineWidth = 1.5;
  c.beginPath();
  c.moveTo(x, y);
  c.lineTo(x, y - (y - middle + radius));
  c.stroke();
}

function dial(letter, text, share) {
  const angle = Math.PI * (1 + share);
  const end = `${34 + 20 * Math.cos(angle)} ${24 + 20 * Math.sin(angle)}`;
  return `<svg width="76" height="42" viewBox="0 0 76 42">
    <path d="M14 24A20 20 0 0 1 54 24" fill="none" stroke="#555" stroke-width="4"/>
    <path d="M14 24A20 20 0 0 1 ${end}" fill="none" stroke="#1a9a1a" stroke-width="4"/>
    <text x="6" y="38" fill="#bbb" font-size="17" text-anchor="middle">${letter}</text>
    <text x="38" y="38" fill="#bbb" font-size="15" text-anchor="middle">${text}</text></svg>`;
}

/* ---------- one pane per channel ---------- */

function pane(id, name, type) {
  const element = document.createElement("section");
  element.className = "pane";
  element.innerHTML = `<canvas class="echoes"></canvas><canvas class="scale"></canvas>
    <div class="title"><div class="name"></div><div class="range"></div><div class="mode">HU<br>RM</div></div>
    <div class="dials"></div><div class="timer"></div><div class="quick" hidden></div><div class="standby"></div>
    <div class="zoom"><button type="button" data-step="-1" aria-label="Range in">−</button>
    <button type="button" data-step="1" aria-label="Range out">+</button></div>`;
  $("panes").append(element);
  element.querySelector(".name").textContent = name;
  const echoes = element.querySelector(".echoes");
  const it = {
    id,
    element,
    echoes,
    overlay: element.querySelector(".scale"),
    picture: renderer(echoes),
    name,
    type,
    halo: type !== "4G",
    seaMode: "Harbour",
    seen: "",
    controls: {},
    // choices sent and not yet reported back
    pending: {},
    definitions: {},
    ranges: [],
    labels: {},
    spokeRange: 0,
    drawn: "",
    // the dial whose settings are open on the picture
    quick: "",
  };
  element.addEventListener("click", (event) => {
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
    // an open menu stays, and shows this radar's settings
    if (!$("menu").hidden) {
      path = [];
      menu();
    }
  });
  return it;
}

function value(it, id) {
  return it.controls[id]?.value;
}

function zoom(it, step) {
  const now = value(it, "range");
  const nearest = it.ranges.reduce((best, r, i) => (Math.abs(r - now) < Math.abs(it.ranges[best] - now) ? i : best), 0);
  const next = it.ranges[nearest + step];
  if (next !== undefined) set(it, "range", { value: next });
}

async function set(it, control, body) {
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
  await poll(it);
}

function listen(it) {
  const socket = new WebSocket(wsBase(`${RADARS}/${it.id}/spokes`));
  socket.binaryType = "arraybuffer";
  socket.onmessage = (event) => {
    spokes(new Uint8Array(event.data), (spoke) => {
      if (spoke.range !== it.spokeRange) {
        it.picture?.clear();
        it.spokeRange = spoke.range;
      }
      if (spoke.data) it.picture?.put(spoke.angle, spoke.data);
    });
  };
  socket.onclose = () => setTimeout(() => listen(it), 2000);
}


function frame() {
  for (const it of panes) {
    const { width, height } = it.element.getBoundingClientRect();
    if (!width) continue;
    const w = Math.round(width) - 6;
    const h = Math.round(height) - 6;
    const range = value(it, "range") || 1000;
    const x = w / 2;
    const y = view.lookAhead ? h * 0.83 : h / 2 + 6;
    const pixels = Math.min((h / 2) * RANGE_SHARE, (w / 2) * 1.2);
    const sectors = JSON.stringify(SECTORS.map((id) => it.controls[id]));
    const zones = JSON.stringify([...ZONES.map((id) => it.controls[id]), it.draft]);
    const key = `${w} ${h} ${y} ${range} ${Object.values(view)} ${path} ${$("menu").hidden} ${sectors} ${zones} ${lost(it)}`;
    if (key !== it.drawn) {
      for (const canvas of [it.echoes, it.overlay]) [canvas.width, canvas.height] = [w, h];
      scale(it, w, h, x, y, pixels, range);
      it.drawn = key;
    }
    const transmitting = value(it, "power") === 2;
    // in Power Save the last picture stays on the screen, grey, until the radar transmits again
    if (!transmitting && !saving(it)) it.picture?.clear();
    it.echoes.classList.toggle("frozen", !transmitting && saving(it));
    it.picture?.draw(x, y, pixels * ((it.spokeRange || range) / range));
  }
  requestAnimationFrame(frame);
}

/* The settings of the dial tapped on a picture */
function popup(it) {
  const box = it.element.querySelector(".quick");
  const definition = it.definitions[it.quick];
  box.hidden = !definition || value(it, "power") !== 2;
  if (!box.hidden) box.replaceChildren(make("h2", definition.name), ...(PAGES[it.quick] || PAGES.setting)(it, it.quick, true));
}

function level(it, id) {
  const control = it.controls[id] || {};
  if (id === "mode") return MODE_SHORT[control.value] ?? "";
  return control.auto ? "AUTO" : String(Math.round(control.value ?? 0));
}

/* The page is laid out once, for this much room, and scaled as a whole to the window: header, menu and picture keep
   their proportions and all of it is always inside the window */
const DESIGN_WIDTH = 1120;
const DESIGN_HEIGHT = 880;

/* A window taller than it is wide (an iPad held upright) has the menu under the picture */
const TALL_WIDTH = 834;
const TALL_HEIGHT = 1112;
const MENU_UNDER = 270; // the least height the menu keeps there

const tall = () => innerHeight > innerWidth;

function fit() {
  document.body.classList.toggle("tall", tall());
  const [width, height] = tall() ? [TALL_WIDTH, TALL_HEIGHT] : [DESIGN_WIDTH, DESIGN_HEIGHT];
  const scale = Math.min(innerWidth / width, innerHeight / height) || 1;
  Object.assign(document.body.style, { zoom: scale, width: `${innerWidth / scale}px`, height: `${innerHeight / scale}px` });
}

/* Each radar picture is a square, as large as the room beside the menu or the data bar allows, and the menu is as high */
function size() {
  const room = $("panes");
  const under = tall();
  const height = under ? room.parentElement.clientHeight - MENU_UNDER : room.clientHeight;
  const side = Math.floor(Math.min(height, room.clientWidth / (single ? 1 : panes.length || 1)));
  room.style.height = under ? `${side}px` : "";
  for (const it of panes) {
    it.element.style.width = it.element.style.height = `${side}px`;
    // the corner texts shrink with a small picture
    it.element.style.setProperty("--k", Math.max(0.5, Math.min(1, side / 750)));
  }
  if (panes.length) $("menu").style.height = under ? "" : `${side}px`;
}

function show() {
  remember(panes[active]?.id);
  for (const [i, it] of panes.entries()) {
    it.element.classList.toggle("active", i === active);
    it.element.style.display = single && i !== active ? "none" : "";
    const range = value(it, "range");
    const metric = range < NM / 8 - 1;
    const label = range ? (metric ? `${range} m` : it.labels[range] || `${range} m`) : "";
    const [figure, unit] = label.split(" ");
    it.element.querySelector(".range").innerHTML = figure ? `${figure}<small>${(unit || "").toUpperCase()}</small>` : "";
    const dials = ["gain", "sea", "rain", ...(it.halo ? ["mode"] : [])]
      .map((id) => {
        const full = id === "mode" ? 5 : 100;
        const share = lost(it) ? 0 : it.controls[id]?.auto ? 0.75 : (value(it, id) || 0) / full;
        const letter = id === "mode" ? "M" : id[0].toUpperCase();
        return `<button type="button" data-dial="${id}" aria-label="${id}">${dial(letter, lost(it) ? "0" : level(it, id), share)}</button>`;
      })
      .join("");
    // only on a change: a button replaced under the finger loses the tap
    if (dials !== it.dialsShown) it.element.querySelector(".dials").innerHTML = it.dialsShown = dials;
    const power = value(it, "power");
    it.element.querySelector(".standby").textContent = message(it);
    const ring = timer(it);
    if (ring !== it.ringShown) it.element.querySelector(".timer").innerHTML = it.ringShown = ring;
  }
  // an SVG element has no `hidden` property: the attribute itself is set
  $("saving").toggleAttribute("hidden", !panes.some(saving));
  size();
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
  if (!it.definitions.timedIdle) return [it.halo ? absent("Power Save", "not offered by the radar") : null];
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
    select.setAttribute("aria-label", label);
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
  document.body.append(window_);
}

async function poll(it) {
  try {
    const controls = await api(`/${it.id}/controls`);
    it.controls = controls.controls || controls;
    // the simulator was away and is back: it may be a newer one, with other controls
    if (it.lost) location.reload();
  } catch (error) {
    it.lost = true;
    it.controls = {};
    it.pending = {};
  }
  // what was just chosen stays until the radar reports it, or has had time to and did not
  for (const [id, { body, until }] of Object.entries(it.pending)) {
    const reported = Object.entries(body).every(([key, wanted]) => it.controls[id]?.[key] === wanted);
    if (reported || Date.now() > until) delete it.pending[id];
    else it.controls[id] = { ...it.controls[id], ...body };
  }
  show();
  // an open menu follows the radar, which another screen may also set; never under a held mouse button
  const seen = JSON.stringify(it.controls);
  if (!held && seen !== it.seen && it === panes[active] && !$("menu").hidden) menu();
  if (!held) it.seen = seen;
}

/* ---------- the menus, as a Zeus has them ---------- */

// the menus with their own button on the header bar
const FROM_HEADER = ["settings", "view", "plotter"];
// whose menus the page shows. A Zeus3 lists VelocityTrack where a Zeus3S or Zeus S has AutoTrack
const PLOTTERS = ["Zeus3", "Zeus3S", "Zeus S"];
// not offered yet
const LATER = ["Zeus S"];
const SECTORS = [1, 2, 3, 4].map((n) => `noTransmitSector${n}`);
const MODE_SHORT = { 0: "Cus", 1: "Hbr", 2: "OfSh", 4: "Wthr", 5: "Bird" };
// names the plotter uses where the radar's differ
const NAMES = {
  gain: "Gain", sea: "Sea clutter", rain: "Rain clutter", mode: "Mode", seaState: "Sea state",
  noiseRejection: "Noise rejection", targetExpansion: "Target expansion", interferenceRejection: "Interf. rej",
  targetSeparation: "Target separation", scanSpeed: "Fast scan", targetBoost: "Target boost",
  localInterferenceRejection: "Local interference rejection", bearingAlignment: "Bearing alignment",
  sideLobeSuppression: "Sidelobe suppression", accentLight: "Halo light", antennaForward: "Y-axis (forward)",
  antennaStarboard: "X-axis (starboard)", antennaHeight: "Height", doppler: "VelocityTrack",
};
const SCAN_SPEEDS = { 4: ["Off", "Medium", "Medium-High"], halo: { 0: "Off", 1: "Medium", 2: "Medium-High", 3: "High" } };
const TRAILS = { 0: "Off", 1: "15 s", 2: "30 s", 3: "1 min", 4: "3 min" };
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
// the mouse button is down: nothing may be redrawn under it
let held = false;

function make(tag, text, properties) {
  return Object.assign(document.createElement(tag), { textContent: text }, properties);
}

function refresh() {
  pauseWithMenu();
  show();
  panes.forEach(popup);
  if (!$("menu").hidden) menu();
}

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

function absent(text, under = "not simulated") {
  return item(text, under, () => {}, { disabled: true });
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
  if (control.auto) return "Auto";
  if (control.value === undefined) return "no data";
  if (it.definitions[id].units === "rad") return `${Math.round((control.value * 180) / Math.PI)}°`;
  return names(it, id)?.[control.value] ?? String(Math.round(control.value * 10) / 10);
}

/* A setting on a menu: its name and value, leading to its own page */
function setting(it, id, page = id) {
  if (!it.definitions[id]) return null;
  if (it.controls[id]?.allowed === false) return absent(NAMES[id], `${now(it, id)} (set by the mode)`);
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
function bar(label, low, high, step, at, unit, act, show = (v) => `${v}${unit}`) {
  const box = make("div", "", { className: "slider" });
  const figure = make("output", show(at));
  const slider = make("input", "", { type: "range", min: low, max: high, step });
  slider.value = at;
  slider.setAttribute("aria-label", label);
  slider.oninput = () => (figure.textContent = show(slider.value));
  slider.onchange = async () => {
    await act(Number(slider.value));
    refresh();
  };
  box.append(make("h3", label), slider, figure);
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
  return bar(NAMES[id] || definition.name, shown(definition.minValue ?? 0), shown(definition.maxValue ?? 100), step,
    shown(control.value ?? 0), unit, (v) => {
      const body = { value: degrees ? (v * Math.PI) / 180 : v };
      if (definition.hasAuto) body.auto = false;
      return set(it, id, body);
    });
}

function auto(it, id, text) {
  const on = !!it.controls[id]?.auto;
  return tick(text, on, () => set(it, id, { auto: !on }));
}

/* One sea clutter slider, as on the plotter: while a HALO is on auto it sets how far below or above what it finds itself */
function seaSlider(it) {
  const definition = it.definitions.sea;
  if (!definition.hasAutoAdjustable || !it.controls.sea?.auto) return slider(it, "sea");
  return bar(NAMES.sea || definition.name, definition.autoAdjustMinValue, definition.autoAdjustMaxValue, 1,
    Math.round(it.controls.sea.autoValue ?? 0), "", (v) => set(it, "sea", { auto: true, autoValue: v }),
    (v) => (Number(v) ? `A${v > 0 ? "+" : ""}${v}` : "Auto"));
}

/* Manual, harbour or offshore: the 4G's kinds of sea clutter */
const seaModeNow = (it) => (it.controls.sea?.auto ? it.seaMode : "Manual");

function seaModes(it) {
  return ["Manual", "Harbour", "Offshore"].map((mode) =>
    item(mode, "", () => {
      it.seaMode = mode;
      return set(it, "sea", { auto: mode !== "Manual" });
    }, { className: seaModeNow(it) === mode ? "chosen" : "" }),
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
    // a bearing is clockwise from the bow, a canvas angle from the right
    const half = zone.circle ? 180 : zone.width / 2;
    const [from, to] = [zone.bearing - half - 90, zone.bearing + half - 90].map((d) => (d * Math.PI) / 180);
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
  if (!zone.enabled) return [absent("Shape", zone.circle ? "Circle" : "Sector"), absent("Adjust", "the zone is off")];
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
  if (!it.definitions[id]) return absent(text, "no zones in this mayara");
  const zone = zoneOf(it, id);
  return tick(text, zone.enabled, () => writeZone(it, { ...zone, enabled: !zone.enabled }));
}

function sources() {
  return all.map((it) =>
    item(it.name, "", () => {
      showRadar(it);
      path = [];
    }, { className: it === panes[active] ? "chosen" : "" }),
  );
}

/* One picture (A or B) or both side by side */
function views() {
  const choice = (text, chosen, act) => item(text, "", act, { className: chosen ? "chosen" : "" });
  return [
    ...panes.map((it, i) =>
      choice(`Single ${it.id.slice(-1)}`, single && i === active, () => {
        single = true;
        active = i;
      }),
    ),
    panes.length > 1 ? choice("Dual A and B", !single, () => (single = false)) : null,
    tick("Radar power", !panes.every(lost), () => supply(panes.every(lost))),
  ];
}

/* The radar with no supply, as the simulator has it: power off on both channels of the one antenna. The picture then says
   "No Radar" at once; "No Spoke Data" is an error of the radar, not a state (owner 2026-12-13). */
const lost = (it) => value(it, "power") === 0;

async function supply(on) {
  for (const it of panes) {
    if (!on && saving(it)) await stopSaving(it);
    await set(it, "power", { value: on ? 1 : 0 });
  }
}

/* What the plotter writes across the picture */
function message(it) {
  const power = value(it, "power");
  if (power === 2) return "";
  if (power === 1) return "Radar is in Standby";
  // not yet seen on a Zeus3: what it writes while a radar starts
  return power === 3 ? "Radar is starting" : "No Radar";
}

const PAGES = {
  view: views,
  plotter: () =>
    PLOTTERS.map((name) =>
      LATER.includes(name)
        ? absent(name, "not yet")
        : item(name, "", () => {
            view.plotter = name;
            $("plotter-button").textContent = name;
          }, { className: view.plotter === name ? "chosen" : "" }),
    ),
  main(it) {
    const power = value(it, "power");
    // as the Zeus3 has it for a radar that is gone: Transmit does nothing, the source is marked
    if (power === 0) return [item("Transmit", "", () => {}), to("Sources", "sources", `(Invalid) ${it.name}`)];
    // while Power Save runs an open menu has paused it: the menu is the one of a transmitting radar
    if (power !== 2 && power !== 3 && !saving(it)) {
      return [
        item("Transmit", "", () => set(it, "power", { value: 2 })),
        to("Sources", "sources", it.name),
        ...powerSave(it),
        // a HALO has no power off on the plotter
        power === 1 && !it.halo ? item("Power off", "", () => set(it, "power", { value: 0 }), { className: "stop" }) : null,
      ];
    }
    return [
      it.halo ? setting(it, "mode") : null,
      setting(it, "gain", "gain"),
      setting(it, "sea", "sea"),
      setting(it, "rain"),
      it.halo ? to("Target tracking", "tracking") : to("Guard zones", "guardZones"),
      to("Advanced", "advanced"),
      to("More", "more"),
      item("Standby", "", () => (saving(it) ? stopSaving(it) : set(it, "power", { value: 1 })), { className: "stop" }),
    ];
  },
  // the rows as the plotter lists them; the first depends on the plotter
  tracking: (it) => [
    view.plotter === "Zeus3" ? setting(it, "doppler") : absent("AutoTrack", "not simulated yet"),
    tick("ZoneTrack", view.zoneTrack, () => (view.zoneTrack = !view.zoneTrack)),
    ...ZONES.map((id, i) =>
      view.zoneTrack && it.definitions[id] ? to(`Zone ${i + 1}`, `zone:${id}`) : absent(`Zone ${i + 1}`, "ZoneTrack is off"),
    ),
    absent("Settings", "not simulated yet"),
  ],
  zone: (it, id) => [
    zoneTick(it, id, "Show if in zone"),
    ...zoneRows(it, id),
    absent("Raise alarm", "not in mayara"),
    absent("Alarm if", "not in mayara"),
  ],
  guardZones: (it) => [
    absent("Sensitivity", "not in mayara"),
    ...ZONES.flatMap((id, i) => [zoneTick(it, id, `Guard zone ${i + 1}`), ...zoneRows(it, id), absent("Alarm when", "not in mayara")]),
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
        : absent("Depth", "set the range first"),
      zone.circle ? null : bar("Bearing", 0, 359, 1, zone.bearing, "°", (v) => change({ bearing: v })),
      zone.circle ? null : bar("Width", 0, 359, 1, zone.width, "°", (v) => change({ width: v })),
    ];
  },
  setting(it, id) {
    return names(it, id) ? options(it, id) : [slider(it, id)];
  },
  gain: (it) => [slider(it, "gain"), auto(it, "gain", "Auto gain")],
  seaMode: seaModes,
  sea(it, id, onPicture) {
    // the panel on the picture has no further pages
    const kind = () => (onPicture ? seaModes(it) : [to(NAMES.sea, "seaMode", seaModeNow(it))]);
    return [
      seaSlider(it),
      ...(it.halo ? [auto(it, "sea", "Auto sea clutter")] : kind()),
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
      absent("Threshold", "30% (the plotter's own)"),
      expansion(),
      setting(it, "interferenceRejection"),
      setting(it, "targetSeparation"),
      setting(it, "scanSpeed"),
      it.halo ? null : setting(it, "targetBoost"),
    ];
  },
  more: (it) => [
    to("Palette", "palette", PALETTES[view.palette].name),
    absent("Orientation", "Heading up"),
    item("Position", view.lookAhead ? "Look ahead" : "Centre", () => (view.lookAhead = !view.lookAhead)),
    absent("Symbology"),
    it.definitions.targetTrails ? to("Target trails", "trails", TRAILS[value(it, "targetTrails")] ?? now(it, "targetTrails"))
      : absent("Target trails", "not in this mayara"),
    absent("EBL/VRM"),
  ],
  // the plotter's list; mayara has no continuous trails
  trails: (it) => [
    ...Object.entries(TRAILS).map(([v, text]) =>
      item(text, "", () => set(it, "targetTrails", { value: Number(v) }),
        { className: value(it, "targetTrails") === Number(v) ? "chosen" : "" }),
    ),
    absent("Continuous", "not in mayara"),
  ],
  doppler: (it) => [
    ...options(it, "doppler"),
    value(it, "doppler") ? to("Settings", "dopplerSettings") : absent("Settings", "VelocityTrack is off"),
  ],
  // the radar takes metres a second; a plotter shows knots
  dopplerSettings: (it) => [
    bar("Speed threshold", 0, 30, 0.1, Math.round((value(it, "dopplerSpeedThreshold") / KNOT) * 10) / 10 || 0, " kn",
      (v) => set(it, "dopplerSpeedThreshold", { value: Math.round(v * KNOT * 100) / 100 })),
  ],
  palette: () =>
    PALETTES.map((palette, i) =>
      item(palette.name, "", () => {
        view.palette = i;
        for (const it of all) {
          it.picture?.paint(palette.colours);
          it.element.style.background = palette.back;
        }
      }, { className: view.palette === i ? "chosen" : "" }),
    ),
  sources,
  settings() {
    const shows = (text, key) => tick(text, view[key], () => (view[key] = !view[key]));
    return [
      absent("North indicator"),
      shows("Range rings", "rings"),
      shows("Range markers", "markers"),
      shows("Compass", "compass"),
      shows("Heading line", "headingLine"),
      absent("Active route"),
      absent("Bearings"),
      absent("Data bar"),
      absent("Vessels and Tracked Targets"),
      absent("Safe ring"),
      to("Installation", "installation"),
    ];
  },
  installation(it) {
    return [
      to("Radar source", "sources", it.name),
      to("Radar status", "status"),
      to("Antenna setup", "antenna"),
      setting(it, "bearingAlignment"),
      setting(it, "sideLobeSuppression", "sidelobe"),
      it.halo ? to("Sector blanking", "sectors") : setting(it, "localInterferenceRejection"),
      it.halo ? setting(it, "accentLight") : null,
      absent("Reset radar to factory defaults"),
    ];
  },
  status(it) {
    const line = (text, under) => item(text, String(under ?? "no data"), () => {});
    return [
      line("Type", it.type),
      line("Software version", it.controls.firmwareVersion?.value || "simulated"),
      line("Operating hours", Math.round((value(it, "transmitTime") || 0) / 3600)),
      line("Serial number", it.controls.serialNumber?.value),
      line("Error codes", "none"),
    ];
  },
  antenna: (it) => ["antennaStarboard", "antennaForward", "antennaHeight"]
    .map((id) => (it.definitions[id] ? slider(it, id) : null)),
  sidelobe: (it) => [slider(it, "sideLobeSuppression"), auto(it, "sideLobeSuppression", "Auto sidelobe suppression")],
  sectors: (it) => SECTORS.map((id, i) => to(`Sector ${i + 1}`, `sector:${id}`, sector(it, id).enabled ? "on" : "off")),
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
  advanced: "Advanced",
  doppler: "VelocityTrack",
  dopplerSettings: "VelocityTrack settings",
  antenna: "Antenna setup",
  gain: "Gain",
  guardZones: "Guard zones",
  installation: "Installation",
  more: "More",
  palette: "Palette",
  sea: "Sea clutter",
  seaMode: "Sea clutter",
  sectors: "Sector blanking",
  settings: "Settings",
  view: "View",
  plotter: "Plotter",
  sidelobe: "Sidelobe suppression",
  sources: "Radar source",
  tracking: "Target tracking",
  trails: "Target trails",
  adjust: "Adjust",
  status: "Radar status",
};

function menuTitle(it, page, id) {
  if (page === "setting") return it.definitions[id].name;
  if (page === "sector") return `Sector ${SECTORS.indexOf(id) + 1}`;
  if (page === "zone") return `Zone ${ZONES.indexOf(id) + 1}`;
  return MENU_TITLES[page];
}

function menu() {
  const it = panes[active];
  const [page, id] = (path[path.length - 1] || "main").split(":");
  if (page !== "adjust") it.draft = null;
  const items = PAGES[page](it, id).filter(Boolean);
  if (path.length) {
    // Settings and View are opened from the header bar, so Back from their first page closes the menu
    const leave = () => {
      if (FROM_HEADER.includes(path.pop()) && !path.length) $("menu").hidden = true;
    };
    const back = item("", "", leave, { className: "back", title: "Back" });
    back.setAttribute("aria-label", "Back");
    // drawn, not a font sign: every browser shows it
    back.innerHTML =
      '<svg viewBox="0 0 24 24" width="28" height="28" fill="none" stroke="currentColor" stroke-width="3" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M20 12H5M11 5l-7 7 7 7"/></svg>';
    const head = make("div", "", { className: "head" });
    head.append(back, make("h2", menuTitle(it, page, id)));
    items.unshift(head);
  }
  const scrolled = $("menu").dataset.page === path.join() ? $("menu").scrollTop : 0;
  $("menu").dataset.page = path.join();
  $("menu").replaceChildren(...items);
  $("menu").scrollTop = scrolled;
}

/* The radar last on the screen, kept in the browser for the next start; storage may be absent or refuse */
const LAST_RADAR = "plotter.radar";

function remember(id) {
  try {
    if (id && localStorage.getItem(LAST_RADAR) !== id) localStorage.setItem(LAST_RADAR, id);
  } catch (error) {
    // not remembered: the next start takes the first radar
  }
}

function remembered() {
  try {
    return localStorage.getItem(LAST_RADAR);
  } catch (error) {
    return null;
  }
}

/* Put the radar of `it` on the screen, with that range selected */
function showRadar(it) {
  panes = all.filter((other) => other.type === it.type);
  active = panes.indexOf(it);
  for (const other of all) if (other.type !== it.type) other.element.style.display = "none";
}

async function start() {
  fit();
  addEventListener("resize", fit);
  const list = await api("");
  for (const id of Object.keys(list.radars || list).sort()) {
    const capabilities = await api(`/${id}/capabilities`);
    const controls = await api(`/${id}/controls`);
    const model = (controls.controls || controls).modelName?.value || "";
    const type = model.startsWith("HALO") ? model.replace("HALO", "Halo") : model || "Radar";
    const it = pane(id, `${type} ${id.slice(-1)}`, type);
    const range = capabilities.controls.range;
    it.ranges = range.validValues || capabilities.supportedRanges;
    it.labels = range.descriptions || {};
    it.definitions = capabilities.controls;
    it.picture?.paint(PALETTES[view.palette].colours, capabilities.legend?.historyStart);
    all.push(it);
  }
  if (!all.length) $("panes").textContent = "No Radar";
  else showRadar(all.find((it) => it.id === remembered()) || all[0]);
  for (const it of all) {
    await poll(it);
    listen(it);
    setInterval(() => poll(it), 1000);
  }
  // each header button opens its own menu, and closes it when that one is already open
  const open = (page) => {
    const same = !$("menu").hidden && (FROM_HEADER.includes(path[0]) ? path[0] : undefined) === page;
    $("menu").hidden = same;
    path = page ? [page] : [];
    pauseWithMenu();
    if (!same && panes.length) menu();
  };
  // the header button whose menu is open stays pressed, however the menu was opened or closed
  const press = () => {
    const shown = $("menu").hidden ? "" : FROM_HEADER.includes(path[0]) ? path[0] : "menu";
    for (const name of ["menu", ...FROM_HEADER]) $(`${name}-button`).setAttribute("aria-expanded", name === shown);
  };
  new MutationObserver(press).observe($("menu"), { attributes: true });
  press();
  $("menu-button").onclick = () => open();
  for (const page of FROM_HEADER) $(`${page}-button`).onclick = () => open(page);
  addEventListener("pointerdown", () => (held = true), true);
  for (const end of ["pointerup", "pointercancel"]) addEventListener(end, () => (held = false), true);
  // the room changes with the window, and when the menu opens or closes
  new ResizeObserver(size).observe($("panes"));
  setInterval(() => ($("clock").textContent = new Date().toLocaleTimeString("en-GB")), 500);
  requestAnimationFrame(frame);
  // a check of the layout opens a page of the menu by its address: ?radar=Halo20%2B&menu=settings,installation
  const asked = new URLSearchParams(location.search);
  const radar = all.find((it) => it.type === asked.get("radar"));
  if (radar) showRadar(radar);
  if (asked.has("menu")) {
    path = asked.get("menu").split(",").filter(Boolean);
    $("menu").hidden = false;
  }
  refresh();
}

start();
