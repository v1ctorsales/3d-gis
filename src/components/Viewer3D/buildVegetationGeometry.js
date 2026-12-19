import { clipPolygonToBbox } from "../../utils/geo";

// Vegetation ground cover is painted into the terrain texture (see
// VEGETATION_KINDS + rasterizePolygons in Viewer3D); this module only places
// the 3D trees.

/** Paint order for the ground tint: later kinds win where polygons overlap. */
export const VEGETATION_KINDS = [
  { key: "meadow", color: [183, 228, 199] },
  { key: "scrub", color: [116, 198, 157] },
  { key: "park", color: [82, 183, 136] },
  { key: "forest", color: [45, 106, 79] },
];

/**
 * Trees per scene unit² at density multiplier 1. Expressed in scene units
 * (not km²) because the tree model has a fixed scene size: the same value
 * gives the same visual canopy cover whatever the AOI size. A canopy has a
 * radius of ~0.18 units, so 2.5/unit² reads as a dense but not solid forest.
 */
const BASE_TREE_DENSITY = { forest: 2.5, park: 0.6 };

/** Hard cap on instances across all polygons, to keep the GPU happy. */
export const MAX_TREES_TOTAL = 80_000;

/**
 * Even-odd test over an outer ring plus its holes. A hole lying outside the
 * outer ring adds no crossings inside it, so relations can hand every hole to
 * every outer ring safely.
 */
function pointInRings(x, z, rings) {
  let inside = false;
  for (const points of rings) {
    for (let i = 0, j = points.length - 1; i < points.length; j = i++) {
      const xi = points[i].x, zi = points[i].z;
      const xj = points[j].x, zj = points[j].z;
      if (zi !== zj && z >= Math.min(zi, zj) && z < Math.max(zi, zj)) {
        const xCross = xi + ((z - zi) / (zj - zi)) * (xj - xi);
        if (x < xCross) inside = !inside;
      }
    }
  }
  return inside;
}

/** Outer area minus the holes that sit inside it. */
function netArea(rings) {
  const [outer, ...holes] = rings;
  let a = polygonArea(outer);
  for (const h of holes) {
    if (pointInRings(h[0].x, h[0].z, [outer])) a -= polygonArea(h);
  }
  return Math.max(0, a);
}

function polygonArea(points) {
  let a = 0;
  for (let i = 0, j = points.length - 1; i < points.length; j = i++) {
    a += (points[j].x - points[i].x) * (points[j].z + points[i].z);
  }
  return Math.abs(a) / 2;
}

// Small seeded PRNG so a polygon always yields the same tree sequence: moving
// the density slider adds/removes trees at the end instead of reshuffling.
function mulberry32(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function hashSeed(id) {
  const s = String(id);
  let h = 2166136261;
  for (let i = 0; i < s.length; i++) h = Math.imul(h ^ s.charCodeAt(i), 16777619);
  return h >>> 0;
}

/**
 * Rejection sampler: up to `count` points inside the outer ring and outside
 * its holes. Gives up after 20× attempts so slivers can't stall the loop.
 */
function samplePointsInRings(rings, count, rand) {
  let minX = Infinity, maxX = -Infinity, minZ = Infinity, maxZ = -Infinity;
  for (const p of rings[0]) {
    if (p.x < minX) minX = p.x;
    if (p.x > maxX) maxX = p.x;
    if (p.z < minZ) minZ = p.z;
    if (p.z > maxZ) maxZ = p.z;
  }
  const w = maxX - minX;
  const d = maxZ - minZ;
  const result = [];
  if (w <= 0 || d <= 0) return result;
  const maxAttempts = count * 20;
  for (let i = 0; i < maxAttempts && result.length < count; i++) {
    const x = minX + rand() * w;
    const z = minZ + rand() * d;
    if (pointInRings(x, z, rings)) result.push({ x, z, r: rand() });
  }
  return result;
}

function sampleSlopeDeg(slope, heightmap, bounds, x, z) {
  const { sceneWidth, sceneDepth } = bounds;
  const { width, height } = heightmap;
  const u = Math.max(0, Math.min(1, (x + sceneWidth / 2) / sceneWidth));
  const v = Math.max(0, Math.min(1, (z + sceneDepth / 2) / sceneDepth));
  const px = Math.round(u * (width - 1));
  const py = Math.round(v * (height - 1));
  return (slope[py * width + px] * 180) / Math.PI;
}

// Per-tree keep probability for parks: fewer trees on steep ground. Forests
// are exempt — they should fill their whole footprint, and steep forested
// slopes are common in reality.
function slopeKeep(slopeDeg) {
  if (slopeDeg > 30) return 0.3;
  if (slopeDeg > 15) return 0.6;
  return 1;
}

/**
 * Tree placements from parsed OSM vegetation polygons.
 *
 * Returns `{ treeInstances }` or null when nothing is placed.
 * `treeInstances` maps "forest"/"park" to `{x, y, z, scale, rotation}[]` in
 * scene space. `densityMultiplier` scales BASE_TREE_DENSITY. MAX_TREES_TOTAL
 * is shared out forests first, so forests stay full and parks absorb the
 * thinning; if forests alone exceed it, they are thinned uniformly.
 */
export function buildVegetationGeometry(
  polygons,
  {
    project,
    sceneElevation,
    verticalScale,
    bbox,
    slope,
    heightmap,
    bounds,
    densityMultiplier = 1,
  },
) {
  if (!polygons || polygons.length === 0) return null;

  const toScene = (ring) => {
    const clipped = clipPolygonToBbox(ring, bbox);
    return clipped.length >= 3
      ? clipped.map(({ lat, lon }) => project(lon, lat))
      : null;
  };

  const plans = [];
  const wanted = { forest: 0, park: 0 };
  for (const poly of polygons) {
    const base = BASE_TREE_DENSITY[poly.kind];
    if (!base || !poly.coords || poly.coords.length < 3) continue;
    const outer = toScene(poly.coords);
    if (!outer) continue;
    const rings = [outer, ...(poly.holes || []).map(toScene).filter(Boolean)];
    const count = netArea(rings) * base * densityMultiplier;
    plans.push({ poly, rings, count });
    wanted[poly.kind] += count;
  }

  // Forests get first claim on the instance budget; parks share the rest.
  const forestBudget = Math.min(1, MAX_TREES_TOTAL / (wanted.forest || 1));
  const parkRoom = Math.max(0, MAX_TREES_TOTAL - wanted.forest * forestBudget);
  const budget = {
    forest: forestBudget,
    park: Math.min(1, parkRoom / (wanted.park || 1)),
  };

  const treeInstances = {};
  for (const { poly, rings, count } of plans) {
    const rand = mulberry32(hashSeed(poly.id));
    const target = Math.round(count * budget[poly.kind]);
    if (target === 0) continue;
    const out = (treeInstances[poly.kind] ??= []);
    for (const { x, z, r } of samplePointsInRings(rings, target, rand)) {
      if (poly.kind !== "forest" && slope && heightmap && bounds) {
        if (r > slopeKeep(sampleSlopeDeg(slope, heightmap, bounds, x, z)))
          continue;
      }
      const elevM = sceneElevation ? sceneElevation(x, z) : 0;
      out.push({
        x,
        y: elevM * verticalScale,
        z,
        scale: 0.7 + rand() * 0.6,
        rotation: rand() * Math.PI * 2,
      });
    }
  }

  for (const k of Object.keys(treeInstances)) {
    if (treeInstances[k].length === 0) delete treeInstances[k];
  }
  if (Object.keys(treeInstances).length === 0) return null;
  return { treeInstances };
}
