/* The simple chart under the radar echoes of the plotter view's Chart page: land, water and the shore line, north up, from a
 * file the server is given with `--chart` (rings of [lon, lat] per water area, drawn even-odd). No depths or buoys: it is there
 * to tell land from water and to see where a vessel lies, not to navigate. */

const DEGREE = 111320;
const LAND = "#f2e08c";
const WATER = "#72c4f2";
const SHORE = "#33424d";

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

/* The chart around `boat` ({lat, lon}), which stands at x, y; `perMetre` pixels to the metre */
export function draw(c, width, height, x, y, perMetre, boat) {
  if (chart === undefined) load();
  c.fillStyle = LAND;
  c.fillRect(0, 0, width, height);
  c.font = "14px Open Sans, Segoe UI, sans-serif";
  c.textBaseline = "bottom";
  c.textAlign = "left";
  // bottom left: the range keys stand in the middle
  const note = (text) => {
    c.fillStyle = "#000";
    c.fillText(text, 6, height - 4);
  };
  if (!chart?.water) return note(chart === null && version ? "No chart file" : "Loading the chart");
  if (!boat) return note("No position");
  const east = DEGREE * Math.cos((boat.lat * Math.PI) / 180) * perMetre;
  const north = DEGREE * perMetre;
  c.fillStyle = WATER;
  c.strokeStyle = SHORE;
  c.lineWidth = 1;
  for (const area of chart.water) {
    c.beginPath();
    for (const ring of area) {
      ring.forEach(([lon, lat], i) => c[i ? "lineTo" : "moveTo"](x + (lon - boat.lon) * east, y - (lat - boat.lat) * north));
      c.closePath();
    }
    c.fill("evenodd");
    c.stroke();
  }
  note(chart.source || "");
}
