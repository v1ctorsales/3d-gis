import { describe, it, expect } from "vitest";
import {
  buildVegetationGeometry,
  MAX_TREES_TOTAL,
} from "./buildVegetationGeometry";

// 1° of lon/lat = 1 scene unit, so polygon areas are easy to reason about.
const project = (lon, lat) => ({ x: lon, z: -lat });
const bbox = { west: -1000, south: -1000, east: 1000, north: 1000 };

const square = (id, kind, size) => ({
  id,
  kind,
  coords: [
    { lon: 0, lat: 0 },
    { lon: size, lat: 0 },
    { lon: size, lat: size },
    { lon: 0, lat: size },
  ],
});

const opts = (extra) => ({
  project,
  sceneElevation: () => 10,
  verticalScale: 0.5,
  bbox,
  ...extra,
});

const count = (r, kind) => r?.treeInstances[kind]?.length ?? 0;

describe("buildVegetationGeometry", () => {
  it("scales tree count with area and the density multiplier", () => {
    const one = buildVegetationGeometry([square(1, "forest", 10)], opts());
    const four = buildVegetationGeometry(
      [square(1, "forest", 10)],
      opts({ densityMultiplier: 4 }),
    );
    // 100 unit² × 2.5/unit² = 250 (rejection sampler may lose a handful)
    expect(count(one, "forest")).toBeGreaterThan(240);
    expect(count(one, "forest")).toBeLessThanOrEqual(250);
    expect(count(four, "forest")).toBeGreaterThan(3.8 * count(one, "forest"));
  });

  it("places trees on the terrain and inside the polygon", () => {
    const r = buildVegetationGeometry([square(1, "forest", 10)], opts());
    for (const t of r.treeInstances.forest) {
      expect(t.y).toBe(5);
      expect(t.x).toBeGreaterThanOrEqual(0);
      expect(t.x).toBeLessThanOrEqual(10);
      expect(t.scale).toBeGreaterThanOrEqual(0.7);
      expect(t.scale).toBeLessThanOrEqual(1.3);
    }
  });

  it("is deterministic per polygon id", () => {
    const a = buildVegetationGeometry([square(7, "park", 20)], opts());
    const b = buildVegetationGeometry([square(7, "park", 20)], opts());
    expect(a.treeInstances.park).toEqual(b.treeInstances.park);
  });

  it("thins every polygon to stay under the global cap", () => {
    const r = buildVegetationGeometry(
      [square(1, "forest", 200), square(2, "forest", 200)],
      opts({ densityMultiplier: 4 }),
    );
    expect(count(r, "forest")).toBeLessThanOrEqual(MAX_TREES_TOTAL);
    expect(count(r, "forest")).toBeGreaterThan(MAX_TREES_TOTAL * 0.9);
  });

  it("leaves holes (clearings) empty and sizes the count to the net area", () => {
    const poly = {
      ...square(3, "forest", 10),
      holes: [
        [
          { lon: 2, lat: 2 },
          { lon: 8, lat: 2 },
          { lon: 8, lat: 8 },
          { lon: 2, lat: 8 },
        ],
      ],
    };
    const r = buildVegetationGeometry([poly], opts());
    const trees = r.treeInstances.forest;
    // (100 − 36) unit² × 2.5 = 160
    expect(trees.length).toBeGreaterThan(150);
    expect(trees.length).toBeLessThanOrEqual(160);
    for (const t of trees) {
      const inHole = t.x > 2 && t.x < 8 && -t.z > 2 && -t.z < 8;
      expect(inHole).toBe(false);
    }
  });

  it("keeps forests full on steep ground", () => {
    const heightmap = { width: 4, height: 4 };
    const steep = new Float32Array(16).fill((40 * Math.PI) / 180);
    const bounds = { sceneWidth: 4000, sceneDepth: 4000 };
    const flat = buildVegetationGeometry([square(1, "forest", 10)], opts());
    const onSlope = buildVegetationGeometry(
      [square(1, "forest", 10)],
      opts({ slope: steep, heightmap, bounds }),
    );
    expect(count(onSlope, "forest")).toBe(count(flat, "forest"));
  });

  it("gives forests first claim on the instance budget", () => {
    const r = buildVegetationGeometry(
      [square(1, "forest", 100), square(2, "park", 200)],
      opts({ densityMultiplier: 2 }),
    );
    // forest wants 100² × 2.5 × 2 = 50k (fits); park gets the remaining 30k
    expect(count(r, "forest")).toBeGreaterThan(49_500);
    expect(count(r, "forest") + count(r, "park")).toBeLessThanOrEqual(
      MAX_TREES_TOTAL,
    );
    expect(count(r, "park")).toBeGreaterThan(25_000);
  });

  it("plants no trees for ground-only kinds", () => {
    expect(
      buildVegetationGeometry([square(1, "meadow", 10)], opts()),
    ).toBeNull();
  });
});
