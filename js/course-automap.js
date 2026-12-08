// Course Guide Creator — whole-course auto-map.
//
// js/ai-detect.js analyzes exactly the map view the user is already looking
// at (one hole's worth of satellite image). This module does the same kind
// of vision call repeatedly across a tiled grid that covers the ENTIRE
// course, then has to solve three problems single-hole detection never
// faced: (1) the same physical tee or green often gets seen in more than
// one overlapping tile and must be de-duplicated, (2) raw tee-box blobs and
// green blobs have to be paired up into "this tee complex feeds this green"
// corridors before they mean anything, and (3) a corridor has no idea which
// scorecard hole number it is until its measured yardage is matched against
// the pasted scorecard (js/scorecard-parse.js).
//
// Everything below the network boundary (detectTile/detectCourse) is pure
// — no DOM, no fetch — on purpose, per CLAUDE.md's "test before deploy"
// rule: the matching logic is the part most likely to have a subtle bug
// (two holes swapped, a tee assigned to the wrong green) and pure functions
// are what a plain `node` unit test can actually exercise.
//
// Same honesty rule as ai-detect.js: nothing here is ever written straight
// to the saved record. CourseAutoMap.run() returns a proposal; the review
// page (automap.html/js/automap.js) is what calls Store.mergeManualHole(),
// one hole at a time, only after the user accepts it — tagged
// source: "ai-assisted" exactly like the single-hole flow.
const CourseAutoMap = {
  MODEL: "claude-sonnet-5-5",
  MAX_IMAGE_PX: 1024,
  TILE_SPAN_M: 230, // wide enough to usually catch a tee complex AND its green in one frame on a mid-length par 4; small enough that turf texture stays legible at 1024px
  OVERLAP_FRAC: 0.3, // generous overlap on purpose — a feature cut in half at a tile edge is a worse failure mode than a duplicate detection, and duplicates get merged away in clusterPoints()
  TEE_DEDUPE_RADIUS_M: 18, // same physical tee box re-detected from two overlapping tiles rarely disagrees by more than this
  TEE_COMPLEX_RADIUS_M: 85, // distinct tee boxes of the same hole are typically within this of each other; different holes' tee complexes are typically well outside it
  GREEN_DEDUPE_RADIUS_M: 35,

  // ---- Geometry helpers (pure) ----------------------------------------

  metersPerDeg(lat0) {
    const mPerDegLat = 111320;
    const mPerDegLon = 111320 * Math.cos((lat0 * Math.PI) / 180);
    return { mPerDegLat, mPerDegLon };
  },

  // Splits a bounding box into a grid of overlapping sub-boxes, each
  // roughly TILE_SPAN_M square, stepped so consecutive tiles overlap by
  // OVERLAP_FRAC. The grid is centered on `bounds` rather than anchored to
  // its SW corner, so the margin (grid is almost always slightly larger
  // than the requested bounds) is spread evenly rather than piling up on
  // one edge.
  planTiles(bounds) {
    const { west, south, east, north } = bounds;
    if (!(east > west) || !(north > south)) throw new Error("planTiles: bounds must have east>west and north>south");
    const lat0 = (south + north) / 2;
    const { mPerDegLat, mPerDegLon } = CourseAutoMap.metersPerDeg(lat0);
    const widthM = (east - west) * mPerDegLon;
    const heightM = (north - south) * mPerDegLat;
    const step = CourseAutoMap.TILE_SPAN_M * (1 - CourseAutoMap.OVERLAP_FRAC);

    const nx = Math.max(1, Math.ceil((widthM - CourseAutoMap.TILE_SPAN_M) / step) + 1);
    const ny = Math.max(1, Math.ceil((heightM - CourseAutoMap.TILE_SPAN_M) / step) + 1);

    const tileWDeg = CourseAutoMap.TILE_SPAN_M / mPerDegLon;
    const tileHDeg = CourseAutoMap.TILE_SPAN_M / mPerDegLat;
    const stepWDeg = step / mPerDegLon;
    const stepHDeg = step / mPerDegLat;

    const gridWDeg = (nx - 1) * stepWDeg + tileWDeg;
    const gridHDeg = (ny - 1) * stepHDeg + tileHDeg;
    const startWest = west - (gridWDeg - (east - west)) / 2;
    const startSouth = south - (gridHDeg - (north - south)) / 2;

    const tiles = [];
    for (let row = 0; row < ny; row++) {
      for (let col = 0; col < nx; col++) {
        const w = startWest + col * stepWDeg;
        const s = startSouth + row * stepHDeg;
        tiles.push({ west: w, south: s, east: w + tileWDeg, north: s + tileHDeg, row, col });
      }
    }
    return tiles;
  },

  // Generic single-link clustering: groups points within `radiusM` of one
  // another (transitively — if A is near B and B is near C, all three end
  // up in one cluster even if A and C aren't directly within radius). Used
  // for both tee de-dup/complex-grouping and green de-dup, just with
  // different radii and a different `latLonOf` accessor.
  clusterPoints(points, radiusM, latLonOf) {
    const n = points.length;
    const parent = Array.from({ length: n }, (_, i) => i);
    const find = (i) => {
      while (parent[i] !== i) {
        parent[i] = parent[parent[i]];
        i = parent[i];
      }
      return i;
    };
    const union = (a, b) => {
      const ra = find(a), rb = find(b);
      if (ra !== rb) parent[ra] = rb;
    };
    for (let i = 0; i < n; i++) {
      const [lat1, lon1] = latLonOf(points[i]);
      for (let j = i + 1; j < n; j++) {
        const [lat2, lon2] = latLonOf(points[j]);
        const d = yardsBetween(lat1, lon1, lat2, lon2) / 1.09361; // back to meters
        if (d !== null && d <= radiusM) union(i, j);
      }
    }
    const groups = new Map();
    for (let i = 0; i < n; i++) {
      const root = find(i);
      if (!groups.has(root)) groups.set(root, []);
      groups.get(root).push(points[i]);
    }
    return Array.from(groups.values()).map((members) => {
      const lats = members.map((m) => latLonOf(m)[0]);
      const lons = members.map((m) => latLonOf(m)[1]);
      return {
        lat: lats.reduce((a, b) => a + b, 0) / lats.length,
        lon: lons.reduce((a, b) => a + b, 0) / lons.length,
        members,
      };
    });
  },

  // Raw tee detections (one per physical tee box, possibly duplicated
  // across overlapping tiles) -> per-hole tee complexes. Two-stage on
  // purpose: first collapse literal duplicates (tight radius), THEN group
  // the deduped tee boxes into complexes (wide radius) — doing it in one
  // pass with a single radius either merges distinct tee boxes of the same
  // complex into one point (losing the back/middle/forward distinction) or
  // fails to merge true duplicates, depending which radius you pick.
  clusterTees(teeDetections) {
    const deduped = CourseAutoMap.clusterPoints(teeDetections, CourseAutoMap.TEE_DEDUPE_RADIUS_M, (p) => [p.lat, p.lon]);
    const dedupedPoints = deduped.map((g) => ({ lat: g.lat, lon: g.lon, sources: g.members.length }));
    return CourseAutoMap.clusterPoints(dedupedPoints, CourseAutoMap.TEE_COMPLEX_RADIUS_M, (p) => [p.lat, p.lon]);
  },

  // Raw green detections -> one entry per physical green. Keeps the
  // member with the most polygon points as the representative shape (a
  // proxy for "the tile that got the cleanest look at this green"), and
  // falls back to a synthetic circle-ish centroid-only shape if no member
  // had a usable polygon.
  clusterGreens(greenDetections) {
    const clusters = CourseAutoMap.clusterPoints(greenDetections, CourseAutoMap.GREEN_DEDUPE_RADIUS_M, (p) => [p.lat, p.lon]);
    return clusters.map((g) => {
      const best = g.members.reduce(
        (a, b) => ((b.polygon || []).length > (a.polygon || []).length ? b : a),
        g.members[0]
      );
      return { lat: g.lat, lon: g.lon, polygon: best.polygon || [], sources: g.members.length };
    });
  },

  // ---- Assignment problem (pure) --------------------------------------

  // Classic O(n^3) Kuhn-Munkres / shortest-augmenting-path Hungarian
  // algorithm, minimizing total cost of a complete matching. Requires
  // rows <= cols (transposes and swaps back if not). Unassignable
  // row/column pairs should be given a very large (but finite — avoid
  // Infinity, which breaks the potential updates) cost rather than removed,
  // so the matrix stays rectangular.
  hungarianAssignment(costMatrix) {
    if (!costMatrix.length || !costMatrix[0].length) return [];
    let transposed = false;
    let cm = costMatrix;
    if (cm.length > cm[0].length) {
      transposed = true;
      const rows = cm.length, cols = cm[0].length;
      const t = Array.from({ length: cols }, () => new Array(rows));
      for (let i = 0; i < rows; i++) for (let j = 0; j < cols; j++) t[j][i] = cm[i][j];
      cm = t;
    }
    const n = cm.length, m = cm[0].length; // n <= m
    const INF = 1e15;
    const u = new Array(n + 1).fill(0);
    const v = new Array(m + 1).fill(0);
    const p = new Array(m + 1).fill(0); // p[j] = 1-indexed row assigned to column j
    const way = new Array(m + 1).fill(0);
    for (let i = 1; i <= n; i++) {
      p[0] = i;
      let j0 = 0;
      const minv = new Array(m + 1).fill(INF);
      const used = new Array(m + 1).fill(false);
      do {
        used[j0] = true;
        const i0 = p[j0];
        let delta = INF, j1 = -1;
        for (let j = 1; j <= m; j++) {
          if (!used[j]) {
            const cur = cm[i0 - 1][j - 1] - u[i0] - v[j];
            if (cur < minv[j]) { minv[j] = cur; way[j] = j0; }
            if (minv[j] < delta) { delta = minv[j]; j1 = j; }
          }
        }
        for (let j = 0; j <= m; j++) {
          if (used[j]) { u[p[j]] += delta; v[j] -= delta; }
          else { minv[j] -= delta; }
        }
        j0 = j1;
      } while (p[j0] !== 0);
      do {
        const j1 = way[j0];
        p[j0] = p[j1];
        j0 = j1;
      } while (j0 !== 0);
    }
    const rowToCol = new Array(n).fill(-1);
    for (let j = 1; j <= m; j++) if (p[j] > 0) rowToCol[p[j] - 1] = j - 1;

    if (!transposed) return rowToCol; // rowToCol[i] = assigned column, for original (rows<=cols) orientation
    // Transposed: rowToCol is actually "original column -> original row". Invert to "original row -> original column".
    const colToRow = new Array(costMatrix.length).fill(-1);
    for (let j = 0; j < rowToCol.length; j++) if (rowToCol[j] >= 0) colToRow[rowToCol[j]] = j;
    return colToRow;
  },

  // Pairs tee complexes to greens by nearest-neighbor, globally optimal
  // (minimizes total tee-to-green distance across all pairs, not just each
  // tee's own nearest green) via the Hungarian algorithm above. Equal
  // counts is the common case (one tee complex per green); when counts
  // differ (tiling missed a feature, or a stray bunker got misread as a
  // green) the shorter side is matched completely and the leftover items on
  // the longer side come back unmatched for the review screen to surface.
  buildCorridors(teeComplexes, greens) {
    if (!teeComplexes.length || !greens.length) return { corridors: [], unmatchedTees: teeComplexes, unmatchedGreens: greens };
    const cost = teeComplexes.map((t) => greens.map((g) => yardsBetween(t.lat, t.lon, g.lat, g.lon) ?? 1e6));
    const assignment = CourseAutoMap.hungarianAssignment(cost);
    const corridors = [];
    const usedGreens = new Set();
    assignment.forEach((greenIdx, teeIdx) => {
      if (greenIdx < 0 || greenIdx >= greens.length) return;
      usedGreens.add(greenIdx);
      corridors.push({
        tee: teeComplexes[teeIdx],
        green: greens[greenIdx],
        measuredYards: cost[teeIdx][greenIdx],
      });
    });
    const matchedTeeIdx = new Set(assignment.map((g, i) => (g >= 0 ? i : -1)).filter((i) => i >= 0));
    const unmatchedTees = teeComplexes.filter((_, i) => !matchedTeeIdx.has(i));
    const unmatchedGreens = greens.filter((_, i) => !usedGreens.has(i));
    return { corridors, unmatchedTees, unmatchedGreens };
  },

  // Matches corridors to scorecard hole numbers. Primary signal: yardage
  // fit (each corridor's measured tee-to-green distance vs. each hole's
  // longest-tee scorecard yardage — using the longest tee as the reference
  // because `measuredYards` is tee-complex-centroid to green-centroid,
  // closest to what the back tee actually plays). Hungarian assignment
  // again, this time minimizing total |measured - scorecard| residual
  // across all 18 pairings at once (matching each corridor to its own
  // nearest-yardage hole independently can produce duplicate hole numbers;
  // this can't).
  //
  // Then one bounded local-search pass: for any two holes whose yardage
  // residuals are close enough that the assignment was a coin flip (within
  // SWAP_TOLERANCE_YARDS of each other), try swapping their hole numbers
  // and keep the swap only if it strictly shortens the total walk from one
  // green to the next hole's tee (a routing-plausibility check — real
  // courses route holes so you don't trek across the whole property between
  // the 7th green and the 8th tee). This is the "typical course layout"
  // signal the user asked for, kept intentionally simple and bounded rather
  // than a full routing-graph solver.
  SWAP_TOLERANCE_YARDS: 20,

  matchToScorecard(corridors, scorecardHoles) {
    if (!corridors.length || !scorecardHoles.length) return [];
    const holeYardage = (h) => {
      const vals = Object.values(h.yardages || {});
      return vals.length ? Math.max(...vals) : null;
    };
    const cost = corridors.map((c) =>
      scorecardHoles.map((h) => {
        const y = holeYardage(h);
        return y === null ? 1e6 : Math.abs(c.measuredYards - y);
      })
    );
    const assignment = CourseAutoMap.hungarianAssignment(cost);
    let results = assignment.map((holeIdx, corridorIdx) => ({
      corridor: corridors[corridorIdx],
      hole: holeIdx >= 0 ? scorecardHoles[holeIdx] : null,
      residual: holeIdx >= 0 ? cost[corridorIdx][holeIdx] : null,
    }));

    const routeDistance = (ordered) => {
      let total = 0;
      for (let i = 0; i < ordered.length - 1; i++) {
        const a = ordered[i], b = ordered[i + 1];
        if (!a.hole || !b.hole) continue;
        total += yardsBetween(a.corridor.green.lat, a.corridor.green.lon, b.corridor.tee.lat, b.corridor.tee.lon) ?? 0;
      }
      return total;
    };

    for (let i = 0; i < results.length; i++) {
      for (let j = i + 1; j < results.length; j++) {
        const a = results[i], b = results[j];
        if (!a.hole || !b.hole || a.residual === null || b.residual === null) continue;
        if (Math.abs(a.residual - b.residual) > CourseAutoMap.SWAP_TOLERANCE_YARDS) continue;
        const before = routeDistance(results);
        const swapped = results.slice();
        [swapped[i], swapped[j]] = [
          { ...b, hole: a.hole, residual: Math.abs(b.corridor.measuredYards - (holeYardage(a.hole) ?? 0)) },
          { ...a, hole: b.hole, residual: Math.abs(a.corridor.measuredYards - (holeYardage(b.hole) ?? 0)) },
        ];
        const after = routeDistance(swapped);
        if (after < before - 1) results = swapped; // require a real improvement, not float noise
      }
    }

    return results.map((r) => ({
      ...r,
      confidence: CourseAutoMap.confidenceFor(r),
    }));
  },

  confidenceFor(matched) {
    if (!matched.hole || matched.residual === null) return "low";
    if (matched.corridor.tee.members.length < 1) return "low";
    if (matched.residual <= 15) return "high";
    if (matched.residual <= 40) return "medium";
    return "low";
  },

  // Within one matched corridor, assigns real tee-set names/colors/lat-lon
  // to the detected (deduped) tee points, using distance-to-green to order
  // them (farthest = longest tee) and zipping against the scorecard's own
  // yardage ordering for that hole (also farthest/longest first). Yardage
  // values come from the scorecard (authoritative) not from pixel geometry.
  // Extra detected points beyond the scorecard's tee-set count are kept as
  // unnamed low-confidence candidates rather than dropped, so the review
  // screen can still show them (they might be a false-positive detection,
  // or a tee set the pasted scorecard didn't include).
  assignTeeNames(corridorTee, green, scorecardHole) {
    const points = corridorTee.members && corridorTee.members.length ? corridorTee.members : [corridorTee];
    const ordered = points
      .map((p) => ({ lat: p.lat, lon: p.lon, distToGreen: yardsBetween(p.lat, p.lon, green.lat, green.lon) ?? 0 }))
      .sort((a, b) => b.distToGreen - a.distToGreen);
    const teeNames = Object.entries((scorecardHole && scorecardHole.yardages) || {}).sort((a, b) => b[1] - a[1]); // [name, yards] longest first
    const teeSets = [];
    const n = Math.max(ordered.length, teeNames.length);
    for (let i = 0; i < n; i++) {
      const pt = ordered[i];
      const named = teeNames[i];
      if (pt && named) {
        const preset = ScorecardParse.normalizeTeeName(named[0]);
        teeSets.push({ name: preset.name, color: preset.color, lat: pt.lat, lon: pt.lon, yardage: named[1] });
      } else if (pt && !named) {
        teeSets.push({ name: `Unidentified tee ${i + 1}`, color: "#999999", lat: pt.lat, lon: pt.lon, yardage: Math.round(pt.distToGreen) });
      }
      // if named but no detected point: scorecard has a tee set this pass never found a physical box for — left out,
      // review screen can note it's missing and the user can place it by hand in Hole Builder.
    }
    return teeSets;
  },

  // ---- Network-facing orchestration (impure) --------------------------

  buildTilePrompt(courseName, widthPx, heightPx) {
    const system =
      "You are a precise golf-course photo-interpretation assistant. You look at one overhead satellite tile that " +
      "is a SMALL PIECE of a larger golf course and report only what you can actually see in THIS tile — partial " +
      "features at the edge are expected and fine to report (they'll be matched up with the same feature seen in a " +
      "neighboring tile). No outside knowledge about the named course, no guessing at hole numbers. Respond with " +
      "ONLY a single JSON object — no prose, no markdown code fences.";
    const user =
      `This is a top-down satellite image tile (${widthPx}x${heightPx} px), one piece of the golf course "${courseName}". ` +
      `Identify every instance of the following that is AT LEAST PARTIALLY VISIBLE in this tile:\n\n` +
      `1. TEE BOXES: each distinct rectangular/oval patch of closely-mown teeing turf, reported individually (not ` +
      `grouped) — if you see three tee boxes in a row, that's three entries.\n` +
      `2. GREENS: each putting surface (distinctly shorter/smoother turf, usually rounded, often ringed by bunkers). ` +
      `For each, trace a visible outline with 6-12 points if you can get a clean edge; otherwise just its centre point.\n` +
      `3. HAZARDS: clearly visible bunkers (bare sand) and water hazards (ponds/lakes).\n\n` +
      `Return ONLY this JSON shape (all x/y are fractions of the image width/height, 0 = left/top edge, 1 = right/` +
      `bottom edge; omit anything you're not reasonably confident about rather than guessing):\n` +
      `{\n` +
      `  "tees": [ { "x": 0.0, "y": 0.0 } ],\n` +
      `  "greens": [ { "polygon": [ { "x": 0.0, "y": 0.0 } ], "center": { "x": 0.0, "y": 0.0 } } ],\n` +
      `  "hazards": [ { "type": "bunker", "x": 0.0, "y": 0.0 } ]\n` +
      `}`;
    return { system, user };
  },

  async detectTile(tile, { apiKey, courseName }) {
    const img = AIDetect.buildImageRequest(tile);
    const { base64, mediaType } = await AIDetect.fetchImageAsBase64(img.url);
    const { system, user } = CourseAutoMap.buildTilePrompt(courseName, img.widthPx, img.heightPx);
    const replyText = await ClaudeAPI.call({
      apiKey,
      model: CourseAutoMap.MODEL,
      system,
      content: [
        { type: "image", source: { type: "base64", media_type: mediaType, data: base64 } },
        { type: "text", text: user },
      ],
    });
    const reply = ClaudeAPI.parseJson(replyText);
    const toLL = (p) => AIDetect.fracToLatLon(p.x, p.y, tile);
    const tees = (reply.tees || []).filter((t) => typeof t.x === "number").map(toLL);
    const greens = (reply.greens || []).map((g) => {
      const polygon = Array.isArray(g.polygon) ? g.polygon.filter((p) => typeof p.x === "number").map(toLL) : [];
      const center = g.center && typeof g.center.x === "number" ? toLL(g.center) : polygon[0];
      return center ? { lat: center.lat, lon: center.lon, polygon } : null;
    }).filter(Boolean);
    const hazards = (reply.hazards || [])
      .filter((h) => typeof h.x === "number")
      .map((h) => ({ type: h.type === "water" ? "water" : "bunker", ...toLL(h) }));
    return { tees, greens, hazards };
  },

  // Runs detectTile across every planned tile with a small concurrency pool
  // (sequential would be safe but slow — a full-course tile grid is often
  // 20-40 tiles; unbounded parallel risks the API's own rate limits). A
  // single tile's failure doesn't abort the run — it's recorded and
  // surfaced, since a partial course map the user can patch by hand beats
  // throwing away every other tile's result.
  async detectCourse({ bounds, courseName, apiKey, onProgress, concurrency = 3 }) {
    const tiles = CourseAutoMap.planTiles(bounds);
    const results = new Array(tiles.length);
    const errors = [];
    let next = 0, done = 0;
    async function worker() {
      while (next < tiles.length) {
        const i = next++;
        try {
          results[i] = await CourseAutoMap.detectTile(tiles[i], { apiKey, courseName });
        } catch (e) {
          errors.push({ tile: tiles[i], message: e.message });
          results[i] = { tees: [], greens: [], hazards: [] };
        }
        done++;
        if (onProgress) onProgress(`Scanning tile ${done}/${tiles.length}…`);
      }
    }
    await Promise.all(Array.from({ length: Math.min(concurrency, tiles.length) }, worker));

    const allTees = results.flatMap((r) => r.tees);
    const allGreens = results.flatMap((r) => r.greens);
    const allHazards = results.flatMap((r) => r.hazards);
    return { tiles, allTees, allGreens, allHazards, errors };
  },

  // Top-level: frame -> tile -> detect -> cluster -> pair -> match ->
  // per-hole tee naming. Throws only on setup errors (no API key, bad
  // bounds); per-tile failures are collected in `.errors` instead.
  async run({ bounds, courseName, apiKey, scorecardHoles, onProgress }) {
    if (!apiKey) throw new Error("Add an Anthropic API key in Settings (on the course list page) first.");
    if (!scorecardHoles || !scorecardHoles.length) throw new Error("Parse a scorecard first — there's nothing to match detected holes against.");

    const { allTees, allGreens, allHazards, errors, tiles } = await CourseAutoMap.detectCourse({ bounds, courseName, apiKey, onProgress });
    if (onProgress) onProgress("Clustering detections across tiles…");
    const teeComplexes = CourseAutoMap.clusterTees(allTees);
    const greens = CourseAutoMap.clusterGreens(allGreens);

    if (onProgress) onProgress("Pairing tee complexes to greens…");
    const { corridors, unmatchedTees, unmatchedGreens } = CourseAutoMap.buildCorridors(teeComplexes, greens);

    if (onProgress) onProgress("Matching corridors to scorecard hole numbers…");
    const matched = CourseAutoMap.matchToScorecard(corridors, scorecardHoles);

    const proposedHoles = matched
      .filter((m) => m.hole)
      .map((m) => {
        const teeSets = CourseAutoMap.assignTeeNames(m.corridor.tee, m.corridor.green, m.hole);
        const nearbyHazards = allHazards.filter((h) => (yardsBetween(h.lat, h.lon, m.corridor.green.lat, m.corridor.green.lon) ?? 1e6) < 150);
        return {
          hole_number: m.hole.hole_number,
          par: m.hole.par,
          stroke_index: m.hole.stroke_index,
          confidence: m.confidence,
          residualYards: m.residual === null ? null : Math.round(m.residual),
          tee_sets: teeSets,
          green_data: {
            center_lat: m.corridor.green.lat,
            center_lon: m.corridor.green.lon,
            polygon: (m.corridor.green.polygon || []).map((p) => [p.lat, p.lon]),
          },
          hazards: nearbyHazards.map((h) => ({ type: h.type, lat: h.lat, lon: h.lon, note: "" })),
        };
      })
      .sort((a, b) => a.hole_number - b.hole_number);

    return {
      proposedHoles,
      unmatchedTees,
      unmatchedGreens,
      unmatchedScorecardHoles: scorecardHoles.filter((h) => !proposedHoles.some((p) => p.hole_number === h.hole_number)),
      tileCount: tiles.length,
      tileErrors: errors,
    };
  },
};
