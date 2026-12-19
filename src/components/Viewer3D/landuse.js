// Land-use classification raster: OSM polygons → per-pixel class grid aligned
// with the heightmap / satellite canvas (both are the same Web Mercator crop
// of the bbox), then a satellite-blended texture and per-class area stats.

/**
 * Classes in paint order (generic → specific). Later classes overwrite
 * earlier ones where polygons overlap, so a park inside a residential area
 * or a pond inside farmland shows the more specific class. Grid value is
 * index + 1; 0 means "no OSM land-use here".
 */
export const LANDUSE_CLASSES = [
  { key: "agriculture", color: [232, 210, 77] },
  { key: "residential", color: [235, 140, 80] },
  { key: "industrial", color: [168, 92, 196] },
  { key: "grassland", color: [150, 200, 100] },
  { key: "bare", color: [160, 135, 120] },
  { key: "forest", color: [40, 120, 50] },
  { key: "water", color: [60, 130, 240] },
];

const CLASS_ID = Object.fromEntries(
  LANDUSE_CLASSES.map((c, i) => [c.key, i + 1]),
);

export function landuseClassId(key) {
  return CLASS_ID[key] ?? 0;
}

function mercY(lat) {
  const r = (lat * Math.PI) / 180;
  return Math.log(Math.tan(Math.PI / 4 + r / 2));
}

/**
 * Fill polygons into a Uint8Array class grid (row 0 = north, col 0 = west).
 * Each polygon is `{cls, coords: [{lat,lon}], holes?: [[{lat,lon}]]}`; rings
 * are filled even-odd, sampling pixel centres. Rows follow Web Mercator so
 * the grid lines up with the tile-stitched satellite/heightmap canvases.
 */
export function rasterizeLanduse(polygons, bbox, width, height) {
  return rasterizePolygons(polygons, bbox, width, height, (p) =>
    landuseClassId(p.cls),
  );
}

/**
 * Generic form of rasterizeLanduse: `idOf(polygon)` gives the grid value
 * (0 = skip). Polygons are painted in ascending id order, so higher ids win.
 */
export function rasterizePolygons(polygons, bbox, width, height, idOf) {
  const grid = new Uint8Array(width * height);
  const x0 = bbox.west;
  const xSpan = bbox.east - bbox.west;
  const yTop = mercY(bbox.north);
  const ySpan = yTop - mercY(bbox.south);
  if (xSpan <= 0 || ySpan <= 0) return grid;

  const toPx = (p) => ({
    x: ((p.lon - x0) / xSpan) * width,
    y: ((yTop - mercY(p.lat)) / ySpan) * height,
  });

  const ordered = polygons
    .map((p) => ({ p, id: idOf(p) }))
    .filter((e) => e.id > 0)
    .sort((a, b) => a.id - b.id);

  const xs = [];
  for (const { p, id } of ordered) {
    const rings = [p.coords, ...(p.holes || [])]
      .filter((r) => r && r.length >= 3)
      .map((r) => r.map(toPx));
    if (rings.length === 0) continue;

    let minY = Infinity;
    let maxY = -Infinity;
    for (const pt of rings[0]) {
      if (pt.y < minY) minY = pt.y;
      if (pt.y > maxY) maxY = pt.y;
    }
    const rowStart = Math.max(0, Math.ceil(minY - 0.5));
    const rowEnd = Math.min(height - 1, Math.floor(maxY - 0.5));

    for (let row = rowStart; row <= rowEnd; row++) {
      const cy = row + 0.5;
      xs.length = 0;
      for (const ring of rings) {
        for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
          const a = ring[i];
          const b = ring[j];
          if (a.y > cy !== b.y > cy) {
            xs.push(a.x + ((cy - a.y) / (b.y - a.y)) * (b.x - a.x));
          }
        }
      }
      if (xs.length < 2) continue;
      xs.sort((m, n) => m - n);
      const base = row * width;
      for (let k = 0; k + 1 < xs.length; k += 2) {
        const c0 = Math.max(0, Math.ceil(xs[k] - 0.5));
        const c1 = Math.min(width - 1, Math.floor(xs[k + 1] - 0.5));
        for (let c = c0; c <= c1; c++) grid[base + c] = id;
      }
    }
  }
  return grid;
}

/**
 * Per-class area. `mask(i)` (optional) selects which grid cells count.
 * Returns `{byClass: {key: m²}, unclassifiedM2, totalM2}`.
 */
export function landuseAreaStats(grid, pixelAreaM2, mask) {
  const counts = new Array(LANDUSE_CLASSES.length + 1).fill(0);
  for (let i = 0; i < grid.length; i++) {
    if (mask && !mask(i)) continue;
    counts[grid[i]]++;
  }
  const byClass = {};
  let total = 0;
  LANDUSE_CLASSES.forEach((c, i) => {
    byClass[c.key] = counts[i + 1] * pixelAreaM2;
    total += counts[i + 1];
  });
  return {
    byClass,
    unclassifiedM2: counts[0] * pixelAreaM2,
    totalM2: (total + counts[0]) * pixelAreaM2,
  };
}

/**
 * Land-use over satellite imagery: classified pixels get the class colour
 * blended at `opacity`; unclassified pixels keep the raw imagery.
 */
export function buildLanduseCanvas(grid, satellite, opacity = 0.65) {
  return paintClassGrid(
    satellite,
    grid,
    LANDUSE_CLASSES.map((c) => c.color),
    opacity,
  );
}

/**
 * Copy `base` (any canvas) and tint each cell whose grid value is id > 0
 * with `colors[id - 1]` at `opacity`. The grid may have a different size
 * than the canvas; it is sampled nearest-neighbour.
 */
export function paintClassGrid(base, grid, colors, opacity, gridSize) {
  const { width, height } = base;
  const gW = gridSize?.width ?? width;
  const gH = gridSize?.height ?? height;
  const canvas = document.createElement("canvas");
  canvas.width = width;
  canvas.height = height;
  const ctx = canvas.getContext("2d");
  ctx.drawImage(base, 0, 0);
  const img = ctx.getImageData(0, 0, width, height);
  const px = img.data;
  const inv = 1 - opacity;
  const same = gW === width && gH === height;
  for (let i = 0; i < width * height; i++) {
    let id;
    if (same) id = grid[i];
    else {
      const gx = Math.min(gW - 1, Math.floor(((i % width) * gW) / width));
      const gy = Math.min(gH - 1, Math.floor((Math.floor(i / width) * gH) / height));
      id = grid[gy * gW + gx];
    }
    if (id === 0) continue;
    const [r, g, b] = colors[id - 1];
    const o = i * 4;
    px[o] = px[o] * inv + r * opacity;
    px[o + 1] = px[o + 1] * inv + g * opacity;
    px[o + 2] = px[o + 2] * inv + b * opacity;
  }
  ctx.putImageData(img, 0, 0);
  return canvas;
}
