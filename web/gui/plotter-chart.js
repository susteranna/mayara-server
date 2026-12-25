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
