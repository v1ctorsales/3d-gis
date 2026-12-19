import { useEffect, useMemo, useRef, useState } from "react";
import * as THREE from "three";
import { Canvas } from "@react-three/fiber";
import { OrbitControls } from "@react-three/drei";
import {
  fetchElevation,
  fetchSatelliteTexture,
  elevationSource,
  textureSource,
} from "../../services/elevation";
import {
  fetchBuildings,
  fetchWater,
  fetchRoads,
  fetchLandcover,
} from "../../services/osm";
import { buildTerrainGeometry } from "./buildTerrainGeometry";
import {
  buildHypsometricCanvas,
  suggestHypsometricBandWidth,
} from "./hypsometric";
import {
  buildSlopeCanvas,
  buildAspectCanvas,
  buildHillshadeCanvas,
} from "./surfaceTextures";
import {
  suggestHillshadeZFactor,
  assessTerrainQuality,
  computeSlope,
} from "./terrainAnalysis";
import { buildBuildingsGeometry } from "./buildBuildingsGeometry";
import {
  buildInlandWaterGeometry,
  buildWaterwayRibbonGeometry,
} from "./buildWaterGeometry";
import { buildRoadsGeometry } from "./buildRoadsGeometry";
import {
  buildVegetationGeometry,
  VEGETATION_KINDS,
  MAX_TREES_TOTAL,
} from "./buildVegetationGeometry";
import {
  LANDUSE_CLASSES,
  rasterizeLanduse,
  rasterizePolygons,
  paintClassGrid,
  buildLanduseCanvas,
  landuseAreaStats,
} from "./landuse";
import Terrain from "./Terrain";
import Buildings from "./Buildings";
import Water from "./Water";
import Roads from "./Roads";
import Vegetation from "./Vegetation";
import Contours from "./Contours";
import ProfileLine from "./ProfileLine";
import ProfilePanel from "../ProfilePanel/ProfilePanel";
import { sampleProfile } from "./profileSampling";
import styles from "./Viewer3D.module.css";
import {
  makeProject,
  makeSampleElevation,
  makeSceneXZElevationSampler,
} from "../../utils/geo";
import SceneExporter from "./SceneExporter";
import PanelSection from "./PanelSection";
import InfoPopover from "./InfoPopover";
import { buildShareUrl } from "../../utils/shareState";
import { useLanguage } from "../../contexts/LanguageContext";

const OSM_ATTRIBUTION = "© OpenStreetMap contributors";
const PANEL_HIDDEN_KEY = "gis3d.panelHidden";

function InfoTooltip({ text }) {
  const [pos, setPos] = useState(null);
  const iconRef = useRef(null);

  const show = () => {
    const rect = iconRef.current?.getBoundingClientRect();
    if (!rect) return;
    setPos({
      top: rect.top - 8,
      right: window.innerWidth - rect.right + rect.width,
    });
  };

  return (
    <span
      ref={iconRef}
      className={styles.infoIcon}
      onMouseEnter={show}
      onMouseLeave={() => setPos(null)}
    >
      ⓘ
      {pos && (
        <span
          className={styles.tooltip}
          style={{
            position: "fixed",
            top: pos.top,
            right: pos.right,
            transform: "translateY(-100%)",
          }}
        >
          {text}
        </span>
      )}
    </span>
  );
}

export default function Viewer3D({ bbox, initialView, onBack }) {
  // Settings from a shared link (see utils/shareState.js), or {} for defaults.
  const iv = initialView ?? {};
  const ivLayers = iv.layers ?? {};
  const { t, lang } = useLanguage();
  const [panelOpen, setPanelOpen] = useState(false); // mobile bottom sheet
  // Desktop show/hide, remembered across visits.
  const [panelHidden, setPanelHidden] = useState(() => {
    try {
      return localStorage.getItem(PANEL_HIDDEN_KEY) === "1";
    } catch {
      return false;
    }
  });
  const togglePanelHidden = () =>
    setPanelHidden((hidden) => {
      try {
        localStorage.setItem(PANEL_HIDDEN_KEY, hidden ? "0" : "1");
      } catch {
        // Storage blocked (private mode): the toggle still works, just isn't remembered.
      }
      return !hidden;
    });
  // Side-panel sections that are expanded. Surface + overlays start open:
  // they're what people reach for first.
  const [openSections, setOpenSections] = useState(
    () => new Set(["surface", "overlays"]),
  );
  const toggleSection = (id) =>
    setOpenSections((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  // --- Terrain data (loaded once per bbox) ---
  const [terrain, setTerrain] = useState({ status: "loading" });
  const [trackedBbox, setTrackedBbox] = useState(bbox);
  // Reset to "loading" the moment bbox changes (React 19's setState-during-render
  // pattern — keeps the lint rule happy and avoids a flash of stale data).
  if (trackedBbox !== bbox) {
    setTrackedBbox(bbox);
    setTerrain({ status: "loading" });
  }

  useEffect(() => {
    let cancelled = false;
    Promise.all([fetchElevation(bbox), fetchSatelliteTexture(bbox)])
      .then(([heightmap, satellite]) => {
        if (cancelled) return;
        setTerrain({ status: "ready", heightmap, satellite });
      })
      .catch((err) => {
        if (cancelled) return;
        setTerrain({ status: "error", error: err.message });
      });
    return () => {
      cancelled = true;
    };
  }, [bbox]);

  // --- View options ---
  const [exaggeration, setExaggeration] = useState(iv.exaggeration ?? 1);
  const [surface, setSurface] = useState(iv.surface ?? "imagery"); // 'imagery' | 'hypsometric'
  const [showBuildings, setShowBuildings] = useState(!!ivLayers.showBuildings);
  const [showWater, setShowWater] = useState(!!ivLayers.showWater);
  const [waterOffset, setWaterOffset] = useState(iv.waterOffset ?? 0); // meters
  const [waterSettingsOpen, setWaterSettingsOpen] = useState(false);
  const [showRoads, setShowRoads] = useState(!!ivLayers.showRoads);
  const [roads, setRoads] = useState({ status: "idle" });
  const [showVegetation, setShowVegetation] = useState(
    !!ivLayers.showVegetation,
  );
  // One land-cover fetch feeds both the 3D vegetation layer and the land-use
  // surface texture.
  const [landcover, setLandcover] = useState({ status: "idle" });
  const [landuseOpacity, setLanduseOpacity] = useState(
    iv.landuseOpacity ?? 0.65,
  );
  const [treeDensity, setTreeDensity] = useState(iv.treeDensity ?? 1); // multiplier
  const [showContours, setShowContours] = useState(!!ivLayers.showContours);
  const [contourSpacing, setContourSpacing] = useState(iv.contourSpacing ?? 50); // meters
  const [contourSettingsOpen, setContourSettingsOpen] = useState(false);
  const [contourColor, setContourColor] = useState(
    iv.contourColor ?? "#ffffff",
  );
  const [contourWidth, setContourWidth] = useState(iv.contourWidth ?? 2);
  const [contourOpacity, setContourOpacity] = useState(
    iv.contourOpacity ?? 0.9,
  );
  const [profileTool, setProfileTool] = useState(false);
  const [profilePoints, setProfilePoints] = useState([]); // [{x,y,z}, ...] in scene coords
  const [previewPoint, setPreviewPoint] = useState(null); // live cursor while picking second point
  const [hoveredProfileIndex, setHoveredProfileIndex] = useState(null);
  const [hillshadeZ, setHillshadeZ] = useState(1);
  const [hillshadeZAuto, setHillshadeZAuto] = useState(null); // last computed auto value
  const [hypsoBandM, setHypsoBandM] = useState(50);
  const [hypsoBandAuto, setHypsoBandAuto] = useState(null);
  const roadsCacheRef = useRef({});
  const landcoverCacheRef = useRef({});
  const exporterRef = useRef(null);
  const [exporting, setExporting] = useState(false);

  // --- Derived terrain artifacts ---
  const buildResult = useMemo(() => {
    if (terrain.status !== "ready") return null;
    return buildTerrainGeometry(terrain.heightmap, bbox, exaggeration);
  }, [terrain, bbox, exaggeration]);

  const hypsometricCanvas = useMemo(() => {
    if (terrain.status !== "ready") return null;
    const center =
      (terrain.heightmap.minElevation + terrain.heightmap.maxElevation) / 2;
    return buildHypsometricCanvas(terrain.heightmap, {
      bandWidthM: hypsoBandM,
      centerM: center,
    });
  }, [terrain, hypsoBandM]);

  const pixelSizeM = useMemo(() => {
    if (terrain.status !== "ready" || !buildResult) return null;
    return buildResult.scale.widthM / terrain.heightmap.width;
  }, [terrain, buildResult]);

  const slopeCanvas = useMemo(() => {
    if (terrain.status !== "ready" || !pixelSizeM) return null;
    return buildSlopeCanvas(terrain.heightmap, pixelSizeM);
  }, [terrain, pixelSizeM]);

  const aspectCanvas = useMemo(() => {
    if (terrain.status !== "ready" || !pixelSizeM) return null;
    return buildAspectCanvas(terrain.heightmap, pixelSizeM);
  }, [terrain, pixelSizeM]);

  const hillshadeCanvas = useMemo(() => {
    if (terrain.status !== "ready" || !pixelSizeM) return null;
    return buildHillshadeCanvas(
      terrain.heightmap,
      pixelSizeM,
      undefined,
      hillshadeZ,
    );
  }, [terrain, pixelSizeM, hillshadeZ]);

  // Land-use class grid at satellite resolution (same Web Mercator crop as
  // the heightmap), reused by the texture and the per-class area stats.
  const landuseGrid = useMemo(() => {
    if (terrain.status !== "ready" || landcover.status !== "ready") return null;
    const { width, height } = terrain.satellite;
    return {
      cells: rasterizeLanduse(landcover.data.landuse, bbox, width, height),
      width,
      height,
    };
  }, [terrain, landcover, bbox]);

  const landuseCanvas = useMemo(() => {
    if (!landuseGrid || surface !== "landuse") return null;
    return buildLanduseCanvas(
      landuseGrid.cells,
      terrain.satellite,
      landuseOpacity,
    );
  }, [landuseGrid, surface, terrain, landuseOpacity]);

  // Area of one land-use grid cell, derived from the heightmap's pixel size.
  const landusePixelAreaM2 = useMemo(() => {
    if (!landuseGrid || !pixelSizeM) return null;
    const { width: hmW, height: hmH } = terrain.heightmap;
    return (
      (pixelSizeM * pixelSizeM * hmW * hmH) /
      (landuseGrid.width * landuseGrid.height)
    );
  }, [landuseGrid, pixelSizeM, terrain]);

  const landuseStats = useMemo(() => {
    if (!landuseGrid || !landusePixelAreaM2) return null;
    return landuseAreaStats(landuseGrid.cells, landusePixelAreaM2);
  }, [landuseGrid, landusePixelAreaM2]);

  const baseTexture = (() => {
    if (terrain.status !== "ready") return null;
    switch (surface) {
      case "imagery":
        return terrain.satellite;
      case "hypsometric":
        return hypsometricCanvas;
      case "slope":
        return slopeCanvas;
      case "aspect":
        return aspectCanvas;
      case "hillshade":
        return hillshadeCanvas;
      case "landuse":
        // Fall back to imagery while the land-cover fetch is in flight.
        return landuseCanvas ?? terrain.satellite;
      default:
        return terrain.satellite;
    }
  })();

  // Vegetation ground cover, painted into the terrain texture instead of
  // floating planes, so it drapes over relief exactly like the imagery.
  const vegetationGrid = useMemo(() => {
    if (!showVegetation || terrain.status !== "ready") return null;
    if (landcover.status !== "ready") return null;
    const { width, height } = terrain.satellite;
    const idOf = (p) => VEGETATION_KINDS.findIndex((k) => k.key === p.kind) + 1;
    return {
      cells: rasterizePolygons(
        landcover.data.vegetation,
        bbox,
        width,
        height,
        idOf,
      ),
      width,
      height,
    };
  }, [showVegetation, terrain, landcover, bbox]);

  // In land-use mode the classes already paint vegetation, so skip the tint.
  const activeTexture = useMemo(() => {
    if (!baseTexture || !vegetationGrid || surface === "landuse")
      return baseTexture;
    return paintClassGrid(
      baseTexture,
      vegetationGrid.cells,
      VEGETATION_KINDS.map((k) => k.color),
      0.55,
      vegetationGrid,
    );
  }, [baseTexture, vegetationGrid, surface]);

  // Projector + sampler tied to current scale/heightmap
  const project = useMemo(
    () => (buildResult ? makeProject(bbox, buildResult.scale) : null),
    [bbox, buildResult],
  );
  const sampleElevation = useMemo(
    () =>
      terrain.status === "ready"
        ? makeSampleElevation(terrain.heightmap, bbox)
        : null,
    [terrain, bbox],
  );
  const terrainQuality = useMemo(
    () =>
      terrain.status === "ready"
        ? assessTerrainQuality(terrain.heightmap)
        : null,
    [terrain],
  );

  // --- Reverse-geocode the bbox centre for a human-readable region label ---
  const centerLat = (bbox.south + bbox.north) / 2;
  const centerLon = (bbox.west + bbox.east) / 2;
  const [region, setRegion] = useState({ status: "idle" });
  const regionCacheRef = useRef({});

  useEffect(() => {
    if (terrain.status !== "ready") return;

    const key = `${centerLat.toFixed(3)},${centerLon.toFixed(3)},${lang}`;
    const cached = regionCacheRef.current[key];
    if (cached) {
      setRegion({ status: "ready", data: cached });
      return;
    }

    let cancelled = false;
    setRegion({ status: "loading" });

    fetch(
      `https://nominatim.openstreetmap.org/reverse?lat=${centerLat}&lon=${centerLon}&format=json&accept-language=${lang}`,
      { headers: { "User-Agent": "gis-3d-webapp" } },
    )
      .then((res) => res.json())
      .then((data) => {
        if (cancelled) return;
        regionCacheRef.current[key] = data;
        setRegion({ status: "ready", data });
      })
      .catch(() => {
        if (cancelled) return;
        setRegion({ status: "error" });
      });

    return () => {
      cancelled = true;
    };
  }, [terrain.status, centerLat, centerLon, lang]);

  // --- Lazy OSM loading ---
  const [buildings, setBuildings] = useState({ status: "idle" });
  const [water, setWater] = useState({ status: "idle" });

  const buildingsCacheRef = useRef({});
  const waterCacheRef = useRef({});

  useEffect(() => {
    if (!showBuildings) return;

    const key = `${bbox.west},${bbox.south},${bbox.east},${bbox.north}`;
    const cached = buildingsCacheRef.current[key];
    if (cached) {
      setBuildings({ status: "ready", data: cached });
      return;
    }

    let cancelled = false;
    setBuildings({ status: "loading" });

    fetchBuildings(bbox)
      .then((data) => {
        if (cancelled) return;
        buildingsCacheRef.current[key] = data;
        setBuildings({ status: "ready", data });
      })
      .catch((err) => {
        if (cancelled) return;
        setBuildings({ status: "error", error: err.message });
      });

    return () => {
      cancelled = true;
    };
  }, [showBuildings, bbox]);

  useEffect(() => {
    if (!showWater) return;

    const key = `${bbox.west},${bbox.south},${bbox.east},${bbox.north}`;
    const cached = waterCacheRef.current[key];
    if (cached) {
      setWater({ status: "ready", data: cached });
      return;
    }

    let cancelled = false;
    setWater({ status: "loading" });

    fetchWater(bbox)
      .then((data) => {
        if (cancelled) return;
        waterCacheRef.current[key] = data;
        setWater({ status: "ready", data });
      })
      .catch((err) => {
        if (cancelled) return;
        setWater({ status: "error", error: err.message });
      });

    return () => {
      cancelled = true;
    };
  }, [showWater, bbox]);

  useEffect(() => {
    if (!showRoads) return;
    const key = `${bbox.west},${bbox.south},${bbox.east},${bbox.north}`;
    const cached = roadsCacheRef.current[key];
    if (cached) {
      setRoads({ status: "ready", data: cached });
      return;
    }
    let cancelled = false;
    setRoads({ status: "loading" });
    fetchRoads(bbox)
      .then((data) => {
        if (cancelled) return;
        roadsCacheRef.current[key] = data;
        setRoads({ status: "ready", data });
      })
      .catch((err) => {
        if (cancelled) return;
        setRoads({ status: "error", error: err.message });
      });
    return () => {
      cancelled = true;
    };
  }, [showRoads, bbox]);

  const needLandcover = showVegetation || surface === "landuse";
  useEffect(() => {
    if (!needLandcover) return;
    const key = `${bbox.west},${bbox.south},${bbox.east},${bbox.north}`;
    const cached = landcoverCacheRef.current[key];
    if (cached) {
      setLandcover({ status: "ready", data: cached });
      return;
    }
    let cancelled = false;
    setLandcover({ status: "loading" });
    fetchLandcover(bbox)
      .then((data) => {
        if (cancelled) return;
        landcoverCacheRef.current[key] = data;
        setLandcover({ status: "ready", data });
      })
      .catch((err) => {
        if (cancelled) return;
        setLandcover({ status: "error", error: err.message });
      });
    return () => {
      cancelled = true;
    };
  }, [needLandcover, bbox]);

  // A shared link overrides the auto-picked defaults below, but only for the
  // AOI it was made for.
  const sharedFor = (key) => (iv.bbox === bbox ? iv[key] : undefined);

  // Auto-pick a hillshade z-factor so the first paint has visible contrast.
  // setState-during-render: re-runs once per heightmap, not every render.
  const [hillshadeInitForHM, setHillshadeInitForHM] = useState(null);
  if (
    terrain.status === "ready" &&
    pixelSizeM &&
    hillshadeInitForHM !== terrain.heightmap
  ) {
    setHillshadeInitForHM(terrain.heightmap);
    const z = suggestHillshadeZFactor(terrain.heightmap, pixelSizeM);
    setHillshadeZAuto(z);
    setHillshadeZ(sharedFor("hillshadeZ") ?? z);
  }

  // Auto-stretch the hypsometric ramp to the AOI's elevation range. Same
  // setState-during-render pattern as the block above.
  const [hypsoInitForHM, setHypsoInitForHM] = useState(null);
  if (terrain.status === "ready" && hypsoInitForHM !== terrain.heightmap) {
    setHypsoInitForHM(terrain.heightmap);
    const b = suggestHypsometricBandWidth(
      terrain.heightmap.minElevation,
      terrain.heightmap.maxElevation,
    );
    setHypsoBandAuto(b);
    setHypsoBandM(sharedFor("hypsoBandM") ?? Math.max(1, Math.round(b)));
  }

  // --- Overlay geometries ---
  const buildingsGeometry = useMemo(() => {
    if (!showBuildings || buildings.status !== "ready" || !project) return null;
    return buildBuildingsGeometry(buildings.data, {
      project,
      sampleElevation,
      verticalScale: buildResult.scale.verticalScale,
    });
  }, [showBuildings, buildings, project, sampleElevation, buildResult]);

  const waterInlandParts = useMemo(() => {
    if (!showWater || water.status !== "ready" || !project) return null;
    return buildInlandWaterGeometry(water.data.polygons, {
      project,
      sampleElevation,
      verticalScale: buildResult.scale.verticalScale,
      bbox,
    });
  }, [showWater, water, project, sampleElevation, buildResult, bbox]);

  const waterwayGeometry = useMemo(() => {
    if (!showWater || water.status !== "ready" || !project) return null;
    const lines = water.data.lines;
    if (!lines || lines.length === 0) return null;
    return buildWaterwayRibbonGeometry(lines, {
      project,
      sampleElevation,
      verticalScale: buildResult.scale.verticalScale,
      metersToUnits: buildResult.scale.metersToUnits,
      bbox,
    });
  }, [showWater, water, project, sampleElevation, buildResult, bbox]);

  const seaPlane = useMemo(() => {
    if (!showWater || !buildResult || terrain.status !== "ready") return null;
    if (terrain.heightmap.minElevation > 0) return null;
    const sampler = makeSceneXZElevationSampler(
      terrain.heightmap,
      buildResult.bounds,
    );
    return {
      width: buildResult.bounds.sceneWidth,
      depth: buildResult.bounds.sceneDepth,
      sampler,
    };
  }, [showWater, buildResult, terrain]);

  const roadsGeometry = useMemo(() => {
    if (!showRoads || roads.status !== "ready" || !project) return null;
    return buildRoadsGeometry(roads.data, {
      project,
      sampleElevation,
      verticalScale: buildResult.scale.verticalScale,
      metersToUnits: buildResult.scale.metersToUnits,
    });
  }, [showRoads, roads, project, sampleElevation, buildResult]);

  const vegetationSlope = useMemo(() => {
    if (!showVegetation || terrain.status !== "ready" || !pixelSizeM)
      return null;
    return computeSlope(terrain.heightmap, pixelSizeM);
  }, [showVegetation, terrain, pixelSizeM]);

  const vegetationGeometry = useMemo(() => {
    if (!showVegetation || landcover.status !== "ready" || !project)
      return null;
    return buildVegetationGeometry(landcover.data.vegetation, {
      project,
      sceneElevation: makeSceneXZElevationSampler(
        terrain.heightmap,
        buildResult.bounds,
      ),
      verticalScale: buildResult.scale.verticalScale,
      bbox,
      slope: vegetationSlope,
      heightmap: terrain.heightmap,
      bounds: buildResult.bounds,
      densityMultiplier: treeDensity,
    });
  }, [
    showVegetation,
    landcover,
    project,
    buildResult,
    terrain,
    bbox,
    vegetationSlope,
    treeDensity,
  ]);

  const treeCount = useMemo(() => {
    if (!vegetationGeometry) return 0;
    return Object.values(vegetationGeometry.treeInstances).reduce(
      (n, list) => n + list.length,
      0,
    );
  }, [vegetationGeometry]);

  const sharedCamera = sharedFor("camera");
  const cameraTarget = sharedCamera?.target ?? [0, 0, 0];
  const cameraPosition = useMemo(() => {
    if (sharedCamera) return sharedCamera.position;
    if (!buildResult) return [200, 200, 200];
    const d = Math.max(
      buildResult.bounds.sceneWidth,
      buildResult.bounds.sceneDepth,
    );
    return [d * 0.9, d * 0.8, d * 0.9];
  }, [buildResult, sharedCamera]);

  // --- Share link ---
  const controlsRef = useRef(null);
  const [shareStatus, setShareStatus] = useState("idle"); // 'idle' | 'copied' | 'failed'
  const shareTimerRef = useRef(null);
  useEffect(() => () => clearTimeout(shareTimerRef.current), []);

  const handleShare = async () => {
    const controls = controlsRef.current;
    const url = buildShareUrl({
      bbox,
      surface,
      layers: {
        showBuildings,
        showWater,
        showRoads,
        showVegetation,
        showContours,
      },
      exaggeration,
      contourSpacing,
      contourColor,
      contourWidth,
      contourOpacity,
      hillshadeZ,
      hypsoBandM,
      landuseOpacity,
      treeDensity,
      waterOffset,
      camera: controls
        ? {
            position: controls.object.position.toArray(),
            target: controls.target.toArray(),
          }
        : undefined,
    });
    // Keep the address bar in sync, so a reload restores the same view.
    window.history.replaceState(null, "", url);
    let status = "copied";
    try {
      await navigator.clipboard.writeText(url);
    } catch {
      status = "failed";
    }
    setShareStatus(status);
    clearTimeout(shareTimerRef.current);
    shareTimerRef.current = setTimeout(() => setShareStatus("idle"), 2000);
  };

  const osmInUse =
    (showBuildings && buildings.status === "ready") ||
    (showWater && water.status === "ready") ||
    (showRoads && roads.status === "ready") ||
    ((showVegetation || surface === "landuse") && landcover.status === "ready");

  const handleTerrainClick = (point) => {
    if (!profileTool) return;
    setProfilePoints((prev) => {
      if (prev.length >= 2) return [{ x: point.x, y: point.y, z: point.z }];
      return [...prev, { x: point.x, y: point.y, z: point.z }];
    });
    setPreviewPoint(null);
    setHoveredProfileIndex(null);
  };

  const handleTerrainPointerMove = (point) => {
    if (!profileTool) return;
    if (profilePoints.length !== 1) return;
    setPreviewPoint({ x: point.x, y: point.y, z: point.z });
  };

  // Map a scene-space (x, z) point to heightmap pixel coords.
  const sceneToPx = useMemo(() => {
    if (terrain.status !== "ready" || !buildResult) return null;
    const { sceneWidth, sceneDepth } = buildResult.bounds;
    const { width: W, height: H } = terrain.heightmap;
    const startX = -sceneWidth / 2;
    const startZ = -sceneDepth / 2;
    return (p) => ({
      x: ((p.x - startX) / sceneWidth) * (W - 1),
      y: ((p.z - startZ) / sceneDepth) * (H - 1),
    });
  }, [terrain, buildResult]);

  // Turn an array of {distancePx, x, y, elevation} samples into the draped
  // scene-space Vector3 points used by ProfileLine.
  const samplesToScenePoints = useMemo(() => {
    if (!buildResult || terrain.status !== "ready") return null;
    const { sceneWidth, sceneDepth } = buildResult.bounds;
    const { width: W, height: H } = terrain.heightmap;
    const { verticalScale } = buildResult.scale;
    const startX = -sceneWidth / 2;
    const startZ = -sceneDepth / 2;
    const Y_LIFT_UNITS = 0.4;
    return (samples) =>
      samples.map(
        (s) =>
          new THREE.Vector3(
            startX + (s.x / (W - 1)) * sceneWidth,
            s.elevation * verticalScale + Y_LIFT_UNITS,
            startZ + (s.y / (H - 1)) * sceneDepth,
          ),
      );
  }, [terrain, buildResult]);

  const profileSamples = useMemo(() => {
    if (
      profilePoints.length < 2 ||
      terrain.status !== "ready" ||
      !buildResult ||
      !pixelSizeM ||
      !sceneToPx
    )
      return null;
    const samples = sampleProfile(
      terrain.heightmap,
      sceneToPx(profilePoints[0]),
      sceneToPx(profilePoints[1]),
      128,
    );
    const totalDistanceM = samples[samples.length - 1].distancePx * pixelSizeM;
    return { samples, totalDistanceM };
  }, [profilePoints, terrain, buildResult, pixelSizeM, sceneToPx]);

  // Draped scene points for the committed line.
  const committedProfileLinePoints = useMemo(() => {
    if (!profileSamples || !samplesToScenePoints) return null;
    return samplesToScenePoints(profileSamples.samples);
  }, [profileSamples, samplesToScenePoints]);

  // Draped scene points + live distance for the rubber-band preview.
  const previewProfile = useMemo(() => {
    if (
      !profileTool ||
      profilePoints.length !== 1 ||
      !previewPoint ||
      terrain.status !== "ready" ||
      !buildResult ||
      !pixelSizeM ||
      !sceneToPx ||
      !samplesToScenePoints
    )
      return null;
    const samples = sampleProfile(
      terrain.heightmap,
      sceneToPx(profilePoints[0]),
      sceneToPx(previewPoint),
      32,
    );
    const points = samplesToScenePoints(samples);
    const distanceM = samples[samples.length - 1].distancePx * pixelSizeM;
    return { points, distanceM };
  }, [
    profileTool,
    profilePoints,
    previewPoint,
    terrain,
    buildResult,
    pixelSizeM,
    sceneToPx,
    samplesToScenePoints,
  ]);

  const regionAddress = region.status === "ready" ? region.data?.address : null;
  const regionPlace = regionAddress
    ? (regionAddress.city ??
      regionAddress.town ??
      regionAddress.village ??
      regionAddress.county ??
      regionAddress.state)
    : null;
  const regionCountry = regionAddress?.country;

  // One-line state shown on collapsed section headers.
  const surfaceSummary = {
    imagery: t.satelliteImagery,
    hypsometric: t.hypsometricTint,
    hillshade: t.hillshade,
    slope: t.slope,
    aspect: t.aspect,
    landuse: t.landuse,
  }[surface];
  const activeOverlays = [
    showBuildings,
    showWater,
    showRoads,
    showVegetation,
  ].filter(Boolean).length;
  const overlaysSummary = t.activeCount(activeOverlays);
  const terrainSummary = `${exaggeration.toFixed(1)}×${
    showContours ? ` · ${t.contourLines}` : ""
  }`;
  const toolsSummary = profileTool ? t.measureTool : null;

  return (
    <div className={styles.viewer}>
      {terrain.status === "loading" && (
        <div className={styles.statusOverlay}>{t.loadingTerrain}</div>
      )}
      {terrain.status === "error" && (
        <div className={styles.statusOverlay}>
          {t.errorPrefix} {terrain.error}
        </div>
      )}

      {buildResult && (
        <Canvas
          shadows
          camera={{
            position: cameraPosition,
            fov: 45,
            near: 0.1,
            far: 5000,
          }}
        >
          <color attach="background" args={["#0a0a0a"]} />
          <ambientLight intensity={0.5} />
          <directionalLight
            position={[300, 500, 200]}
            intensity={1.2}
            castShadow
            shadow-mapSize={[2048, 2048]}
            shadow-camera-left={-300}
            shadow-camera-right={300}
            shadow-camera-top={300}
            shadow-camera-bottom={-300}
            shadow-camera-near={0.1}
            shadow-camera-far={1500}
          />

          <Terrain
            buildResult={buildResult}
            textureCanvas={activeTexture}
            onTerrainClick={profileTool ? handleTerrainClick : undefined}
            onTerrainPointerMove={
              profileTool && profilePoints.length === 1
                ? handleTerrainPointerMove
                : undefined
            }
          />
          {showContours && (
            <Contours
              heightmap={terrain.heightmap}
              bounds={buildResult.bounds}
              scale={buildResult.scale}
              spacing={contourSpacing}
              color={contourColor}
              lineWidth={contourWidth}
              opacity={contourOpacity}
            />
          )}
          {committedProfileLinePoints && (
            <ProfileLine points={committedProfileLinePoints} />
          )}
          {previewProfile && (
            <ProfileLine points={previewProfile.points} dashed opacity={0.75} />
          )}
          {committedProfileLinePoints &&
            hoveredProfileIndex != null &&
            hoveredProfileIndex >= 0 &&
            hoveredProfileIndex < committedProfileLinePoints.length && (
              <mesh
                position={committedProfileLinePoints[hoveredProfileIndex]}
                renderOrder={6}
              >
                <sphereGeometry args={[1.6, 16, 16]} />
                <meshBasicMaterial color="#ffd84d" depthTest={false} />
              </mesh>
            )}
          {buildingsGeometry && <Buildings geometry={buildingsGeometry} />}
          {roadsGeometry && <Roads geometry={roadsGeometry} />}
          {vegetationGeometry && <Vegetation geometry={vegetationGeometry} />}
          {(waterInlandParts || waterwayGeometry || seaPlane) && (
            <Water
              inlandParts={waterInlandParts}
              waterwayGeometry={waterwayGeometry}
              seaPlane={seaPlane}
              yOffsetUnits={waterOffset * buildResult.scale.verticalScale}
            />
          )}

          <gridHelper
            args={[600, 30, "#333", "#1f1f1f"]}
            position={[0, buildResult.bounds.minY - 0.5, 0]}
          />
          <SceneExporter ref={exporterRef} />
          <OrbitControls
            ref={controlsRef}
            enableDamping
            dampingFactor={0.05}
            minDistance={50}
            maxDistance={1500}
            target={cameraTarget}
          />
        </Canvas>
      )}

      <div className={styles.toolbar}>
        <button
          type="button"
          className={`${styles.toolbarButton} ${styles.backButton}`}
          onClick={onBack}
        >
          {t.backToMap}
        </button>
        {terrain.status === "ready" && buildResult && (
          <InfoPopover label={t.infoSection}>
            <div className={styles.infoGrid}>
              <span>{t.infoRegion}</span>
              <span className={styles.infoValue}>
                {region.status === "loading" && (
                  <span className={styles.muted}>{t.infoLoading}</span>
                )}
                {region.status === "ready" && regionPlace && (
                  <>
                    {regionPlace}
                    {regionCountry && (
                      <>
                        <br />
                        {regionCountry}
                      </>
                    )}
                  </>
                )}
              </span>

              <span>{t.infoCenter}</span>
              <span className={styles.infoValue}>
                {Math.abs(centerLat).toFixed(5)}° {centerLat >= 0 ? "N" : "S"}
                {"  "}
                {Math.abs(centerLon).toFixed(5)}° {centerLon >= 0 ? "E" : "W"}
              </span>

              <span>{t.infoBounds}</span>
              <span className={styles.infoValue}>
                W {bbox.west.toFixed(2)}° E {bbox.east.toFixed(2)}° S{" "}
                {bbox.south.toFixed(2)}° N {bbox.north.toFixed(2)}°
              </span>

              <span>{t.areaLabel}</span>
              <span className={styles.infoValue}>
                {(
                  (buildResult.scale.widthM * buildResult.scale.depthM) /
                  1_000_000
                ).toFixed(1)}{" "}
                km²
              </span>

              <span>{t.elevationLabel}</span>
              <span className={styles.infoValue}>
                {Math.round(terrain.heightmap.minElevation)}–
                {Math.round(terrain.heightmap.maxElevation)} m
              </span>

              {pixelSizeM != null && (
                <>
                  <span>{t.infoDEMRes}</span>
                  <span className={styles.infoValue}>
                    ~{Math.round(pixelSizeM)}m / px
                  </span>
                </>
              )}

              {terrainQuality && (
                <>
                  <span>{t.terrainQualityLabel}</span>
                  <span className={styles.infoValue}>
                    <span style={{ color: terrainQuality.color }}>
                      {
                        {
                          excellent: t.qualityExcellent,
                          good: t.qualityGood,
                          moderate: t.qualityModerate,
                          low: t.qualityLow,
                        }[terrainQuality.key]
                      }
                    </span>{" "}
                    <InfoTooltip text={t.terrainQualityInfo} />
                  </span>
                </>
              )}
            </div>
          </InfoPopover>
        )}
      </div>

      {terrain.status === "ready" && buildResult && (
        <button
          type="button"
          className={`${styles.toolbarButton} ${styles.panelToggle}${
            panelHidden ? ` ${styles.panelToggleCollapsed}` : ""
          }`}
          onClick={togglePanelHidden}
          aria-label={panelHidden ? t.showPanel : t.hidePanel}
          aria-expanded={!panelHidden}
          title={panelHidden ? t.showPanel : t.hidePanel}
        >
          <svg
            width="16"
            height="16"
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            strokeWidth="2"
            strokeLinecap="round"
            strokeLinejoin="round"
            aria-hidden="true"
          >
            {/* » hides (panel slides out right), « brings it back */}
            {panelHidden ? (
              <>
                <polyline points="11 17 6 12 11 7" />
                <polyline points="18 17 13 12 18 7" />
              </>
            ) : (
              <>
                <polyline points="13 17 18 12 13 7" />
                <polyline points="6 17 11 12 6 7" />
              </>
            )}
          </svg>
        </button>
      )}

      {terrain.status === "ready" && buildResult && (
        <div
          className={`${styles.panel}${panelOpen ? ` ${styles.panelOpen}` : ""}${
            panelHidden ? ` ${styles.panelHidden}` : ""
          }`}
        >
          <div
            className={styles.panelHandle}
            onClick={() => setPanelOpen((o) => !o)}
            role="button"
            aria-label={panelOpen ? "Recolher painel" : "Expandir painel"}
          >
            <div className={styles.panelHandlePill} />
            <svg
              className={`${styles.chevronIcon}${panelOpen ? ` ${styles.chevronFlipped}` : ""}`}
              width="14"
              height="14"
              viewBox="0 0 24 24"
              fill="none"
              stroke="currentColor"
              strokeWidth="2.5"
              strokeLinecap="round"
              strokeLinejoin="round"
              aria-hidden="true"
            >
              <polyline points="6 9 12 15 18 9" />
            </svg>
          </div>
          <div className={styles.panelScroll}>
            <PanelSection
              id="surface"
              icon="surface"
              title={t.surface}
              summary={surfaceSummary}
              open={openSections.has("surface")}
              onToggle={() => toggleSection("surface")}
            >
              <label className={styles.radio}>
                <input
                  type="radio"
                  name="surface"
                  checked={surface === "imagery"}
                  onChange={() => setSurface("imagery")}
                />
                {t.satelliteImagery}
              </label>
              <label className={styles.radio}>
                <input
                  type="radio"
                  name="surface"
                  checked={surface === "hypsometric"}
                  onChange={() => setSurface("hypsometric")}
                />
                {t.hypsometricTint}
              </label>
              <label className={styles.radio}>
                <input
                  type="radio"
                  name="surface"
                  checked={surface === "hillshade"}
                  onChange={() => setSurface("hillshade")}
                />
                {t.hillshade}
              </label>
              <label className={styles.radio}>
                <input
                  type="radio"
                  name="surface"
                  checked={surface === "slope"}
                  onChange={() => setSurface("slope")}
                />
                {t.slope}
              </label>
              <label className={styles.radio}>
                <input
                  type="radio"
                  name="surface"
                  checked={surface === "aspect"}
                  onChange={() => setSurface("aspect")}
                />
                {t.aspect}
              </label>
              <label className={styles.radio}>
                <input
                  type="radio"
                  name="surface"
                  checked={surface === "landuse"}
                  onChange={() => setSurface("landuse")}
                />
                {t.landuse}
                {surface === "landuse" && landcover.status === "loading" && (
                  <span className={styles.muted}> {t.loading}</span>
                )}
                {surface === "landuse" && landcover.status === "error" && (
                  <span className={styles.error}> {t.failed}</span>
                )}
              </label>
              {surface === "landuse" && (
                <>
                  <label className={styles.slider}>
                    <span>{t.opacity}</span>
                    <span className={styles.value}>
                      {Math.round(landuseOpacity * 100)}%
                    </span>
                    <input
                      type="range"
                      min={0.1}
                      max={1}
                      step={0.05}
                      value={landuseOpacity}
                      onChange={(e) =>
                        setLanduseOpacity(parseFloat(e.target.value))
                      }
                    />
                  </label>
                  {landuseStats && (
                    <ul className={styles.legend}>
                      {LANDUSE_CLASSES.map((c) => (
                        <li key={c.key}>
                          <span
                            className={styles.swatch}
                            style={{
                              background: `rgb(${c.color.join(",")})`,
                            }}
                          />
                          <span>{t.landuseClasses[c.key]}</span>
                          <span className={styles.muted}>
                            {(
                              (landuseStats.byClass[c.key] /
                                landuseStats.totalM2) *
                              100
                            ).toFixed(1)}
                            %
                          </span>
                        </li>
                      ))}
                      <li className={`${styles.muted} ${styles.legendNote}`}>
                        {t.landuseUnmapped}{" "}
                        {(
                          (landuseStats.unclassifiedM2 / landuseStats.totalM2) *
                          100
                        ).toFixed(1)}
                        %
                      </li>
                    </ul>
                  )}
                </>
              )}
              {surface === "hillshade" && (
                <label className={styles.slider}>
                  <span>{t.zFactor}</span>
                  <span className={styles.value}>
                    {hillshadeZ.toFixed(1)}×
                    {hillshadeZAuto != null && (
                      <span className={styles.muted}>
                        {" "}
                        ({t.auto} {hillshadeZAuto.toFixed(1)}×)
                      </span>
                    )}
                  </span>
                  <input
                    type="range"
                    min={1}
                    max={20}
                    step={0.5}
                    value={hillshadeZ}
                    onChange={(e) => setHillshadeZ(parseFloat(e.target.value))}
                  />
                </label>
              )}
              {surface === "hypsometric" && (
                <label className={styles.slider}>
                  <span>{t.bandWidth}</span>
                  <span className={styles.value}>
                    {hypsoBandM} m
                    {hypsoBandAuto != null && (
                      <span className={styles.muted}>
                        {" "}
                        ({t.auto} {Math.round(hypsoBandAuto)})
                      </span>
                    )}
                  </span>
                  <input
                    type="range"
                    min={1}
                    max={500}
                    step={1}
                    value={hypsoBandM}
                    onChange={(e) =>
                      setHypsoBandM(parseInt(e.target.value, 10))
                    }
                  />
                </label>
              )}
            </PanelSection>
            <PanelSection
              id="overlays"
              icon="overlays"
              title={t.overlays}
              summary={overlaysSummary}
              open={openSections.has("overlays")}
              onToggle={() => toggleSection("overlays")}
            >
              <label className={styles.check}>
                <input
                  type="checkbox"
                  checked={showBuildings}
                  onChange={(e) => setShowBuildings(e.target.checked)}
                />
                {t.buildings}
                {buildings.status === "loading" && (
                  <span className={styles.muted}> {t.loading}</span>
                )}
                {buildings.status === "error" && (
                  <span className={styles.error}> {t.failed}</span>
                )}
              </label>
              <div className={styles.checkRow}>
                <label className={styles.check}>
                  <input
                    type="checkbox"
                    checked={showWater}
                    onChange={(e) => setShowWater(e.target.checked)}
                  />
                  {t.water}
                  {water.status === "loading" && (
                    <span className={styles.muted}> {t.loading}</span>
                  )}
                  {water.status === "error" && (
                    <span className={styles.error}> {t.failed}</span>
                  )}
                  {water.status === "ready" &&
                    water.data.tier &&
                    water.data.tier !== "full" && (
                      <span
                        className={styles.muted}
                        title={water.data.tierDescription}
                      >
                        {" "}
                        ({t.reducedPrefix} {water.data.tier})
                      </span>
                    )}
                </label>
                <button
                  type="button"
                  className={`${styles.gearButton} ${
                    waterSettingsOpen ? styles.gearActive : ""
                  }`}
                  onClick={() => setWaterSettingsOpen(!waterSettingsOpen)}
                  disabled={!showWater}
                  aria-label={t.waterSettings}
                  title={t.waterSettings}
                >
                  <svg
                    width="14"
                    height="14"
                    viewBox="0 0 24 24"
                    fill="none"
                    stroke="currentColor"
                    strokeWidth="2"
                    strokeLinecap="round"
                    strokeLinejoin="round"
                  >
                    <circle cx="12" cy="12" r="3" />
                    <path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 0 1 0 2.83 2 2 0 0 1-2.83 0l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 0 1-2 2 2 2 0 0 1-2-2v-.09A1.65 1.65 0 0 0 9 19.4a1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 0 1-2.83 0 2 2 0 0 1 0-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 0 1-2-2 2 2 0 0 1 2-2h.09A1.65 1.65 0 0 0 4.6 9a1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 0 1 0-2.83 2 2 0 0 1 2.83 0l.06.06a1.65 1.65 0 0 0 1.82.33H9a1.65 1.65 0 0 0 1-1.51V3a2 2 0 0 1 2-2 2 2 0 0 1 2 2v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 0 1 2.83 0 2 2 0 0 1 0 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82V9a1.65 1.65 0 0 0 1.51 1H21a2 2 0 0 1 2 2 2 2 0 0 1-2 2h-.09a1.65 1.65 0 0 0-1.51 1z" />
                  </svg>
                </button>
              </div>
              <label className={styles.check}>
                <input
                  type="checkbox"
                  checked={showRoads}
                  onChange={(e) => setShowRoads(e.target.checked)}
                />
                {t.roads}
                {roads.status === "loading" && (
                  <span className={styles.muted}> {t.loading}</span>
                )}
                {roads.status === "error" && (
                  <span className={styles.error}> {t.failed}</span>
                )}
              </label>
              <label className={styles.check}>
                <input
                  type="checkbox"
                  checked={showVegetation}
                  onChange={(e) => setShowVegetation(e.target.checked)}
                />
                {t.vegetation}
                {showVegetation && landcover.status === "loading" && (
                  <span className={styles.muted}> {t.loading}</span>
                )}
                {showVegetation && landcover.status === "error" && (
                  <span className={styles.error}> {t.failed}</span>
                )}
              </label>
              {showVegetation && (
                <div className={styles.subPanel}>
                  <label className={styles.slider}>
                    <span>{t.treeDensity}</span>
                    <span className={styles.value}>
                      {treeDensity.toFixed(2)}×
                      {vegetationGeometry && (
                        <span className={styles.muted}>
                          {" "}
                          ({treeCount.toLocaleString(lang)} {t.trees}
                          {treeCount >= MAX_TREES_TOTAL * 0.95
                            ? `, ${t.treeCap}`
                            : ""}
                          )
                        </span>
                      )}
                    </span>
                    <input
                      type="range"
                      min={0.25}
                      max={4}
                      step={0.25}
                      value={treeDensity}
                      onChange={(e) =>
                        setTreeDensity(parseFloat(e.target.value))
                      }
                    />
                  </label>
                </div>
              )}
              {showWater && waterSettingsOpen && (
                <div className={styles.subPanel}>
                  <label className={styles.slider}>
                    <span>{t.yOffset}</span>
                    <span className={styles.value}>
                      {waterOffset >= 0 ? "+" : ""}
                      {waterOffset.toFixed(1)} m
                    </span>
                    <input
                      type="range"
                      min={-50}
                      max={50}
                      step={0.5}
                      value={waterOffset}
                      onChange={(e) =>
                        setWaterOffset(parseFloat(e.target.value))
                      }
                    />
                  </label>
                </div>
              )}
            </PanelSection>
            <PanelSection
              id="terrain"
              icon="terrain"
              title={t.terrain}
              summary={terrainSummary}
              open={openSections.has("terrain")}
              onToggle={() => toggleSection("terrain")}
            >
              <label className={styles.slider}>
                <span>{t.verticalExaggeration}</span>
                <span className={styles.value}>{exaggeration.toFixed(1)}×</span>
                <input
                  type="range"
                  min={1}
                  max={8}
                  step={0.5}
                  value={exaggeration}
                  onChange={(e) => setExaggeration(parseFloat(e.target.value))}
                />
              </label>
              <div className={styles.checkRow}>
                <label className={styles.check}>
                  <input
                    type="checkbox"
                    checked={showContours}
                    onChange={(e) => setShowContours(e.target.checked)}
                  />
                  {t.contourLines}
                </label>
                <button
                  type="button"
                  className={`${styles.gearButton} ${
                    contourSettingsOpen ? styles.gearActive : ""
                  }`}
                  onClick={() => setContourSettingsOpen(!contourSettingsOpen)}
                  disabled={!showContours}
                  aria-label={t.contourSettings}
                  title={t.contourSettings}
                >
                  <svg
                    width="14"
                    height="14"
                    viewBox="0 0 24 24"
                    fill="none"
                    stroke="currentColor"
                    strokeWidth="2"
                    strokeLinecap="round"
                    strokeLinejoin="round"
                  >
                    <circle cx="12" cy="12" r="3" />
                    <path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 0 1 0 2.83 2 2 0 0 1-2.83 0l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 0 1-2 2 2 2 0 0 1-2-2v-.09A1.65 1.65 0 0 0 9 19.4a1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 0 1-2.83 0 2 2 0 0 1 0-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 0 1-2-2 2 2 0 0 1 2-2h.09A1.65 1.65 0 0 0 4.6 9a1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 0 1 0-2.83 2 2 0 0 1 2.83 0l.06.06a1.65 1.65 0 0 0 1.82.33H9a1.65 1.65 0 0 0 1-1.51V3a2 2 0 0 1 2-2 2 2 0 0 1 2 2v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 0 1 2.83 0 2 2 0 0 1 0 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82V9a1.65 1.65 0 0 0 1.51 1H21a2 2 0 0 1 2 2 2 2 0 0 1-2 2h-.09a1.65 1.65 0 0 0-1.51 1z" />
                  </svg>
                </button>
              </div>
              {showContours && (
                <label className={styles.slider}>
                  <span>{t.contourSpacing}</span>
                  <span className={styles.value}>{contourSpacing} m</span>
                  <input
                    type="range"
                    min={5}
                    max={200}
                    step={5}
                    value={contourSpacing}
                    onChange={(e) =>
                      setContourSpacing(parseInt(e.target.value, 10))
                    }
                  />
                </label>
              )}
              {showContours && contourSettingsOpen && (
                <div className={styles.subPanel}>
                  <label className={styles.slider}>
                    <span>{t.color}</span>
                    <input
                      type="color"
                      value={contourColor}
                      onChange={(e) => setContourColor(e.target.value)}
                    />
                  </label>
                  <label className={styles.slider}>
                    <span>{t.lineWidth}</span>
                    <span className={styles.value}>
                      {contourWidth.toFixed(1)} px
                    </span>
                    <input
                      type="range"
                      min={1}
                      max={6}
                      step={0.5}
                      value={contourWidth}
                      onChange={(e) =>
                        setContourWidth(parseFloat(e.target.value))
                      }
                    />
                  </label>
                  <label className={styles.slider}>
                    <span>{t.opacity}</span>
                    <span className={styles.value}>
                      {contourOpacity.toFixed(2)}
                    </span>
                    <input
                      type="range"
                      min={0.2}
                      max={1}
                      step={0.05}
                      value={contourOpacity}
                      onChange={(e) =>
                        setContourOpacity(parseFloat(e.target.value))
                      }
                    />
                  </label>
                </div>
              )}
            </PanelSection>
            <PanelSection
              id="tools"
              icon="tools"
              title={t.tools}
              summary={toolsSummary}
              open={openSections.has("tools")}
              onToggle={() => toggleSection("tools")}
            >
              <label className={styles.check}>
                <input
                  type="checkbox"
                  checked={profileTool}
                  onChange={(e) => {
                    setProfileTool(e.target.checked);
                    if (!e.target.checked) {
                      setProfilePoints([]);
                      setPreviewPoint(null);
                      setHoveredProfileIndex(null);
                    }
                  }}
                />
                {t.measureTool}
              </label>
              {profileTool && (
                <div className={styles.muted}>
                  {profilePoints.length === 0 && t.clickToSetStart}
                  {profilePoints.length === 1 && t.clickToSetEnd}
                  {profilePoints.length === 2 && t.clickToReset}
                </div>
              )}
              {profileTool && previewProfile && (
                <div className={styles.stats}>
                  {t.distanceLabel}{" "}
                  {(previewProfile.distanceM / 1000).toFixed(2)} km
                </div>
              )}
            </PanelSection>
          </div>

          <div className={styles.panelFooter}>
            <fieldset className={styles.group}>
              <legend>{t.export}</legend>
              <div className={styles.exportRow}>
                <button
                  type="button"
                  className={styles.exportButton}
                  disabled={exporting}
                  onClick={() => {
                    setExporting(true);
                    exporterRef.current?.export(
                      () => setExporting(false),
                      () => setExporting(false),
                    );
                  }}
                >
                  {exporting ? t.exporting : t.exportGlb}
                </button>
                <button
                  type="button"
                  className={`${styles.exportButton} ${styles.shareButton}`}
                  onClick={handleShare}
                  aria-label={t.share}
                >
                  <svg
                    width="18"
                    height="18"
                    viewBox="0 0 24 24"
                    fill="none"
                    stroke="currentColor"
                    strokeWidth="2"
                    strokeLinecap="round"
                    strokeLinejoin="round"
                    aria-hidden="true"
                  >
                    <circle cx="18" cy="5" r="3" />
                    <circle cx="6" cy="12" r="3" />
                    <circle cx="18" cy="19" r="3" />
                    <line x1="8.59" y1="13.51" x2="15.42" y2="17.49" />
                    <line x1="15.41" y1="6.51" x2="8.59" y2="10.49" />
                  </svg>
                  <span
                    className={`${styles.shareHint}${
                      shareStatus !== "idle"
                        ? ` ${styles.shareHintVisible}`
                        : ""
                    }`}
                    role="status"
                  >
                    {shareStatus === "copied"
                      ? t.linkCopied
                      : shareStatus === "failed"
                        ? t.linkCopyFailed
                        : t.share}
                  </span>
                </button>
              </div>
            </fieldset>
          </div>
        </div>
      )}
      {profileSamples && (
        <ProfilePanel
          samples={profileSamples.samples}
          totalDistanceM={profileSamples.totalDistanceM}
          onClose={() => {
            setProfilePoints([]);
            setHoveredProfileIndex(null);
          }}
          onHoverIndex={setHoveredProfileIndex}
          hoveredIndex={hoveredProfileIndex}
        />
      )}

      <div
        className={`${styles.attribution}${
          panelHidden ? ` ${styles.attributionWide}` : ""
        }`}
      >
        {elevationSource.attribution} · {textureSource.attribution}
        {osmInUse && ` · ${OSM_ATTRIBUTION}`}
      </div>
    </div>
  );
}
