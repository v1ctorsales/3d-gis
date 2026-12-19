import { describe, it, expect } from "vitest";
import {
  LANDUSE_CLASSES,
  landuseClassId,
  rasterizeLanduse,
  landuseAreaStats,
} from "./landuse";
import { landuseClassForTags, parseLandcover } from "../../services/osm";

// Tiny bbox near the equator: Mercator ≈ linear, so lat/lon map ~evenly.
const bbox = { west: 0, south: 0, east: 0.01, north: 0.01 };
const W = 10;
const H = 10;

const rect = (w, s, e, n) => [
  { lon: w, lat: s },
  { lon: e, lat: s },
  { lon: e, lat: n },
  { lon: w, lat: n },
];

function count(grid, id) {
  return grid.reduce((n, v) => n + (v === id ? 1 : 0), 0);
}

describe("rasterizeLanduse", () => {
  it("fills a polygon covering the whole bbox", () => {
    const grid = rasterizeLanduse(
      [{ cls: "forest", coords: rect(-1, -1, 1, 1) }],
      bbox,
      W,
      H,
    );
    expect(count(grid, landuseClassId("forest"))).toBe(W * H);
  });

  it("fills only the covered half and orients row 0 to the north", () => {
    const grid = rasterizeLanduse(
      [{ cls: "residential", coords: rect(-1, 0.005, 1, 1) }],
      bbox,
      W,
      H,
    );
    const id = landuseClassId("residential");
    expect(count(grid, id)).toBe(50);
    expect(grid[0]).toBe(id); // north-west corner
    expect(grid[W * H - 1]).toBe(0); // south-east corner
  });

  it("leaves holes empty", () => {
    const grid = rasterizeLanduse(
      [
        {
          cls: "agriculture",
          coords: rect(-1, -1, 1, 1),
          holes: [rect(0.002, 0.002, 0.008, 0.008)],
        },
      ],
      bbox,
      W,
      H,
    );
    expect(count(grid, 0)).toBe(36);
    expect(count(grid, landuseClassId("agriculture"))).toBe(64);
  });

  it("lets the more specific class win regardless of input order", () => {
    const grid = rasterizeLanduse(
      [
        { cls: "water", coords: rect(0.002, 0.002, 0.008, 0.008) },
        { cls: "residential", coords: rect(-1, -1, 1, 1) },
      ],
      bbox,
      W,
      H,
    );
    expect(count(grid, landuseClassId("water"))).toBe(36);
    expect(count(grid, landuseClassId("residential"))).toBe(64);
  });

  it("ignores unknown classes", () => {
    const grid = rasterizeLanduse(
      [{ cls: "nope", coords: rect(-1, -1, 1, 1) }],
      bbox,
      W,
      H,
    );
    expect(count(grid, 0)).toBe(W * H);
  });
});

describe("landuseAreaStats", () => {
  it("sums area per class and honours the mask", () => {
    const grid = new Uint8Array([0, 1, 1, LANDUSE_CLASSES.length]);
    const all = landuseAreaStats(grid, 10);
    expect(all.totalM2).toBe(40);
    expect(all.unclassifiedM2).toBe(10);
    expect(all.byClass[LANDUSE_CLASSES[0].key]).toBe(20);

    const masked = landuseAreaStats(grid, 10, (i) => i >= 2);
    expect(masked.totalM2).toBe(20);
    expect(masked.byClass[LANDUSE_CLASSES[0].key]).toBe(10);
  });
});

describe("landuseClassForTags", () => {
  it("maps OSM tags into the 7 classes", () => {
    expect(landuseClassForTags({ landuse: "farmland" })).toBe("agriculture");
    expect(landuseClassForTags({ landuse: "retail" })).toBe("industrial");
    expect(landuseClassForTags({ leisure: "park" })).toBe("grassland");
    expect(landuseClassForTags({ natural: "wetland" })).toBe("water");
    expect(landuseClassForTags({ landuse: "quarry" })).toBe("bare");
    expect(landuseClassForTags({ leisure: "nature_reserve" })).toBe(null);
    expect(landuseClassForTags({ building: "yes" })).toBe(null);
  });

  it("prefers natural=* over landuse=*", () => {
    expect(
      landuseClassForTags({ landuse: "residential", natural: "wood" }),
    ).toBe("forest");
  });
});

describe("parseLandcover", () => {
  const nodes = [
    [1, 0, 0],
    [2, 0, 1],
    [3, 1, 1],
    [4, 1, 0],
  ].map(([id, lat, lon]) => ({ type: "node", id, lat, lon }));

  it("splits ways into land-use and vegetation and stitches relations", () => {
    const data = {
      elements: [
        ...nodes,
        { type: "way", id: 10, nodes: [1, 2, 3, 4, 1], tags: { natural: "wood" } },
        { type: "way", id: 11, nodes: [1, 2, 3, 4, 1], tags: { leisure: "nature_reserve" } },
        { type: "way", id: 20, nodes: [1, 2, 3] },
        { type: "way", id: 21, nodes: [3, 4, 1] },
        {
          type: "relation",
          id: 30,
          tags: { type: "multipolygon", landuse: "farmland" },
          members: [
            { type: "way", ref: 20, role: "outer" },
            { type: "way", ref: 21, role: "outer" },
          ],
        },
      ],
    };
    const { landuse, vegetation } = parseLandcover(data);
    expect(landuse.map((p) => p.cls).sort()).toEqual(["agriculture", "forest"]);
    expect(vegetation.map((v) => v.kind).sort()).toEqual(["forest", "park"]);
    const farm = landuse.find((p) => p.cls === "agriculture");
    expect(farm.coords.length).toBe(5);
  });

  it("turns forest relations into vegetation with their holes", () => {
    const inner = [5, 6, 7, 8].map((id, i) => ({
      type: "node",
      id,
      lat: [0.4, 0.4, 0.6, 0.6][i],
      lon: [0.4, 0.6, 0.6, 0.4][i],
    }));
    const data = {
      elements: [
        ...nodes,
        ...inner,
        { type: "way", id: 40, nodes: [1, 2, 3, 4, 1] },
        { type: "way", id: 41, nodes: [5, 6, 7, 8, 5] },
        {
          type: "relation",
          id: 50,
          tags: { type: "multipolygon", landuse: "forest" },
          members: [
            { type: "way", ref: 40, role: "outer" },
            { type: "way", ref: 41, role: "inner" },
          ],
        },
      ],
    };
    const { landuse, vegetation } = parseLandcover(data);
    expect(landuse).toHaveLength(1);
    expect(vegetation).toHaveLength(1);
    expect(vegetation[0].kind).toBe("forest");
    expect(vegetation[0].holes).toHaveLength(1);
  });
});
