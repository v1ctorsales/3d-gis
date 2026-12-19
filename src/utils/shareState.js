// Shareable view state ⇄ URL query string.
//
// Only what differs from a fresh viewer is written, so links stay short.
// Decoding is defensive: anything malformed or out of range is dropped (or
// clamped) instead of breaking the viewer, and an invalid bbox rejects the
// whole link.

import { computeAreaKm2, MAX_AREA_KM2 } from "./geo";

export const SURFACES = [
  "imagery",
  "hypsometric",
  "hillshade",
  "slope",
  "aspect",
  "landuse",
];

// Layer toggles, one letter each in the `l` param.
const LAYERS = {
  b: "showBuildings",
  w: "showWater",
  r: "showRoads",
  v: "showVegetation",
  c: "showContours",
};

// Numeric params: [state key, min, max, decimals]. Ranges mirror the sliders.
const NUMBERS = {
  ex: ["exaggeration", 1, 8, 1],
  cs: ["contourSpacing", 5, 200, 0],
  cw: ["contourWidth", 1, 6, 1],
  co: ["contourOpacity", 0.2, 1, 2],
  hz: ["hillshadeZ", 1, 20, 1],
  hb: ["hypsoBandM", 1, 500, 0],
  lo: ["landuseOpacity", 0.1, 1, 2],
  td: ["treeDensity", 0.25, 4, 2],
  wo: ["waterOffset", -50, 50, 1],
};

const fmt = (n, d) => String(Number(n.toFixed(d)));

/**
 * @param {object} s  `{bbox, surface?, layers?: {showX: bool}, camera?:
 *   {position: [x,y,z], target: [x,y,z]}, contourColor?, ...NUMBERS keys}`
 * @returns {string} query string without the leading "?"
 */
export function encodeShareState(s) {
  const p = new URLSearchParams();
  const { west, south, east, north } = s.bbox;
  p.set("bbox", [west, south, east, north].map((v) => fmt(v, 6)).join(","));
  if (s.surface && s.surface !== "imagery") p.set("s", s.surface);

  const layers = Object.entries(LAYERS)
    .filter(([, key]) => s.layers?.[key])
    .map(([letter]) => letter)
    .join("");
  if (layers) p.set("l", layers);

  for (const [param, [key, , , d]] of Object.entries(NUMBERS)) {
    if (Number.isFinite(s[key])) p.set(param, fmt(s[key], d));
  }
  if (s.contourColor) p.set("cc", s.contourColor.replace(/^#/, ""));

  if (s.camera) {
    const cam = [...s.camera.position, ...s.camera.target];
    if (cam.length === 6 && cam.every(Number.isFinite)) {
      p.set("cam", cam.map((v) => fmt(v, 1)).join(","));
    }
  }
  return p.toString();
}

/**
 * @param {string} search  e.g. `location.search`
 * @returns {object|null}  same shape as encodeShareState's input, or null
 *   when there is no valid bbox.
 */
export function decodeShareState(search) {
  const p = new URLSearchParams(search);
  const raw = p.get("bbox");
  if (!raw) return null;
  const parts = raw.split(",").map(Number);
  if (parts.length !== 4 || !parts.every(Number.isFinite)) return null;
  const [west, south, east, north] = parts;
  if (
    west < -180 || east > 180 || south < -85 || north > 85 ||
    west >= east || south >= north
  )
    return null;
  const bbox = { west, south, east, north };
  if (computeAreaKm2(bbox) > MAX_AREA_KM2) return null;

  const state = { bbox, layers: {} };

  const surface = p.get("s");
  if (SURFACES.includes(surface)) state.surface = surface;

  for (const letter of p.get("l") ?? "") {
    if (LAYERS[letter]) state.layers[LAYERS[letter]] = true;
  }

  for (const [param, [key, min, max]] of Object.entries(NUMBERS)) {
    if (!p.has(param)) continue;
    const v = Number(p.get(param));
    if (Number.isFinite(v)) state[key] = Math.min(max, Math.max(min, v));
  }

  const cc = p.get("cc");
  if (cc && /^[0-9a-f]{6}$/i.test(cc)) state.contourColor = `#${cc}`;

  const cam = (p.get("cam") ?? "").split(",").map(Number);
  if (cam.length === 6 && cam.every(Number.isFinite)) {
    state.camera = { position: cam.slice(0, 3), target: cam.slice(3) };
  }
  return state;
}

/** Full shareable URL for the current page origin + path. */
export function buildShareUrl(state, location = window.location) {
  return `${location.origin}${location.pathname}?${encodeShareState(state)}`;
}
