/* The simple chart under the radar echoes of the plotter view's Chart page: land, water and the shore line, north up, from a
 * file the server is given with `--chart` (rings of [lon, lat] per water area, drawn even-odd). No depths or buoys: it is there
 * to tell land from water and to see where a vessel lies, not to navigate. Outside the file's `area` ([west, south, east,
 * north]) it knows nothing: that part is striped, never drawn as land or water. */

const DEGREE = 111320;
const LAND = "#f2e08c";
const WATER = "#72c4f2";
const SHORE = "#33424d";
const NONE = "#c8c8c8";
const STRIPE = "#8a8a8a";

let chart; // undefined: not asked yet; null: none
let version = 0;

export const key = () => version;

function load() {
  chart = null;
  fetch("chart.json")
    .then((response) => (response.ok ? response.json() : null))
    .then((read) => {
      chart = read;
      version++;
    })
    .catch(() => version++);
}

// the file's own area; without one, as far as its points reach
function areaOf(read) {
  if (read.area) return read.area;
  const area = [180, 90, -180, -90];
  for (const rings of read.water)
    for (const ring of rings)
      for (const [lon, lat] of ring) {
        area[0] = Math.min(area[0], lon);
        area[1] = Math.min(area[1], lat);
        area[2] = Math.max(area[2], lon);
        area[3] = Math.max(area[3], lat);
      }
  return area;
}

function noChart(c, width, height) {
  c.fillStyle = NONE;
  c.fillRect(0, 0, width, height);
  c.strokeStyle = STRIPE;
  c.lineWidth = 2;
  c.beginPath();
  for (let at = -height; at < width; at += 24) {
    c.moveTo(at, height);
    c.lineTo(at + height, 0);
  }
  c.stroke();
}

/* The chart around `boat` ({lat, lon}), which stands at x, y; `perMetre` pixels to the metre */
export function draw(c, width, height, x, y, perMetre, boat) {
  if (chart === undefined) load();
  noChart(c, width, height);
  c.font = "14px Open Sans, Segoe UI, sans-serif";
  c.textBaseline = "bottom";
  c.textAlign = "left";
  // bottom left: the range keys stand in the middle
  const note = (text, line = 0) => {
    const at = height - 4 - 18 * line;
    c.fillStyle = "rgba(255, 255, 255, 0.8)";
    c.fillRect(4, at - 17, c.measureText(text).width + 6, 18);
    c.fillStyle = "#000";
    c.fillText(text, 7, at);
  };
  if (!chart?.water) return note(chart === null && version ? "No chart file" : "Loading the chart");
  if (!boat) return note("No position");
  const east = DEGREE * Math.cos((boat.lat * Math.PI) / 180) * perMetre;
  const north = DEGREE * perMetre;
  const px = (lon) => x + (lon - boat.lon) * east;
  const py = (lat) => y - (lat - boat.lat) * north;
  const [west, south, eastEdge, northEdge] = areaOf(chart);
  const left = px(west);
  const top = py(northEdge);
  const right = px(eastEdge);
  const bottom = py(south);
  c.save();
  c.beginPath();
  c.rect(left, top, right - left, bottom - top);
  c.clip();
  c.fillStyle = LAND;
  c.fillRect(0, 0, width, height);
  c.fillStyle = WATER;
  c.strokeStyle = SHORE;
  c.lineWidth = 1;
  for (const area of chart.water) {
    c.beginPath();
    for (const ring of area) {
      ring.forEach(([lon, lat], i) => c[i ? "lineTo" : "moveTo"](px(lon), py(lat)));
      c.closePath();
    }
    c.fill("evenodd");
    c.stroke();
  }
  c.restore();
  note(chart.source || "");
  if (boat.lon < west || boat.lon > eastEdge || boat.lat < south || boat.lat > northEdge) {
    c.font = "bold 28px Open Sans, Segoe UI, sans-serif";
    c.textAlign = "center";
    c.fillStyle = "#fff";
    c.fillRect(width / 2 - 100, height * 0.25 - 36, 200, 42);
    c.fillStyle = "#000";
    c.fillText("No chart here", width / 2, height * 0.25);
  } else if (left > 0 || top > 0 || right < width || bottom < height) {
    note("Stripes: no chart here", 3);
  }
}

const NM = 1852;
const LONGEST = 150; // of the scale bar, on a picture 1092 wide: five read on a Zeus3 were 63 to 100

/* The longest of 1, 2, 5, 10, ... that fits in `room` */
function step(room) {
  const ten = 10 ** Math.floor(Math.log10(room));
  return [5, 2, 1].find((n) => n * ten <= room) * ten;
}

/* What a Zeus3 draws over its chart, measured on the screen of 2026-12-29 (the chart 1092 pixels wide): our own boat as a black
 * shape of a fixed size, a north arrow at the top right and a scale bar at the bottom right. `bow` in radians clockwise from
 * north, null without a heading */
export function marks(c, width, height, x, y, perMetre, bow) {
  const k = width / 1092;
  const shape = (points) => {
    c.beginPath();
    points.forEach(([px, py], i) => c[i ? "lineTo" : "moveTo"](px * k, py * k));
  };
  c.save();
  c.lineJoin = "miter";
  if (bow !== null) {
    c.save();
    c.translate(x, y);
    c.rotate(bow);
    shape([[0, -17], [5.5, -4], [5.5, 10], [-5.5, 10], [-5.5, -4]]);
    c.closePath();
    c.fillStyle = "#000";
    c.fill();
    c.restore();
  }
  // each part twice: white and wider below, black on top
  const both = (paint) => {
    for (const [colour, more] of [["#fff", 2], ["#000", 0]]) {
      c.strokeStyle = c.fillStyle = colour;
      paint(more * k);
    }
  };
  c.save();
  c.translate(width - 41 * k, 58 * k);
  both((more) => {
    c.lineWidth = 2 * k + more;
    shape([[0, 10], [0, 19]]);
    c.stroke();
    shape([[0, -10], [0, -15]]);
    c.stroke();
    shape([[0, -25], [5.5, -13], [-5.5, -13]]);
    c.closePath();
    if (more) c.stroke();
    c.fill();
    c.lineWidth = 1.2 * k + more;
    c.beginPath();
    c.arc(0, 0, 9 * k, 0, 2 * Math.PI);
    c.stroke();
  });
  c.font = `bold ${13 * k}px Open Sans, Segoe UI, sans-serif`;
  c.textAlign = "center";
  c.textBaseline = "middle";
  c.fillText("N", 0, k);
  c.restore();
  const mile = NM * perMetre;
  const miles = (LONGEST * k) / mile;
  // under a tenth of a mile in metres, as its rings are
  const metres = miles < 0.1 ? step((LONGEST * k) / perMetre) : 0;
  const text = metres ? `${metres} m` : `${Number(step(miles).toPrecision(1))} NM`;
  const long = metres ? metres * perMetre : step(miles) * mile;
  const right = width - 11 * k;
  const foot = height - 10 * k;
  c.font = `${14 * k}px Open Sans, Segoe UI, sans-serif`;
  c.textAlign = "center";
  c.textBaseline = "alphabetic";
  both((more) => {
    c.lineWidth = 2 * k + more;
    c.beginPath();
    c.moveTo(right - long, foot - 5 * k);
    c.lineTo(right - long, foot);
    c.lineTo(right, foot);
    c.lineTo(right, foot - 5 * k);
    c.stroke();
    c.lineWidth = 3 * k;
    if (more) c.strokeText(text, right - long / 2, foot - 7 * k);
    c.fillText(text, right - long / 2, foot - 7 * k);
  });
  c.restore();
}
