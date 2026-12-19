import { describe, it, expect } from "vitest";
import { encodeShareState, decodeShareState } from "./shareState";

const bbox = { west: -47.1, south: -22.92, east: -47.05, north: -22.88 };

describe("share state", () => {
  it("round-trips a full view", () => {
    const state = {
      bbox,
      surface: "landuse",
      layers: { showBuildings: true, showVegetation: true },
      exaggeration: 2.5,
      contourSpacing: 25,
      contourColor: "#ff8800",
      treeDensity: 1.75,
      waterOffset: -2.5,
      camera: { position: [120.4, 80, -33.1], target: [1.5, 0, -2] },
    };
    const decoded = decodeShareState(`?${encodeShareState(state)}`);
    expect(decoded.bbox).toEqual(bbox);
    expect(decoded.surface).toBe("landuse");
    expect(decoded.layers).toEqual({
      showBuildings: true,
      showVegetation: true,
    });
    expect(decoded.exaggeration).toBe(2.5);
    expect(decoded.contourSpacing).toBe(25);
    expect(decoded.contourColor).toBe("#ff8800");
    expect(decoded.treeDensity).toBe(1.75);
    expect(decoded.waterOffset).toBe(-2.5);
    expect(decoded.camera).toEqual(state.camera);
  });

  it("keeps links short by omitting defaults and unset values", () => {
    const q = encodeShareState({ bbox, surface: "imagery", layers: {} });
    expect(q).toBe("bbox=-47.1%2C-22.92%2C-47.05%2C-22.88");
  });

  it("returns null without a valid bbox", () => {
    expect(decodeShareState("")).toBeNull();
    expect(decodeShareState("?bbox=1,2,3")).toBeNull();
    expect(decodeShareState("?bbox=a,b,c,d")).toBeNull();
    expect(decodeShareState("?bbox=3,0,1,1")).toBeNull(); // west > east
    expect(decodeShareState("?bbox=0,0,10,10")).toBeNull(); // over area cap
  });

  it("drops or clamps bad values instead of failing", () => {
    const d = decodeShareState(
      "?bbox=-47.1,-22.92,-47.05,-22.88&s=bogus&l=bxz&ex=99&td=abc&cc=red&cam=1,2",
    );
    expect(d.surface).toBeUndefined();
    expect(d.layers).toEqual({ showBuildings: true });
    expect(d.exaggeration).toBe(8);
    expect(d.treeDensity).toBeUndefined();
    expect(d.contourColor).toBeUndefined();
    expect(d.camera).toBeUndefined();
  });
});
