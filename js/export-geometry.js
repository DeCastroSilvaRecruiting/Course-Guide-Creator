// Course Guide Creator — "Measured geometry" export.
//
// Why this exists: the course-guide-builder pipeline some users run
// downstream of this app (a separate research/writing job that turns a
// course's real data into a prose yardage-book guide) has a strict rule —
// it will only ever state a hazard carry, a tee-to-green distance, a
// fairway width or a green size if it was handed real *measured geometry*
// for that hole. Until now this app had no way to hand that pipeline
// anything but the printable HTML booklet, so a course with real GPS data
// on file (every tee, hazard and green outline placed by hand in
// Hole Builder on the live satellite map) still produced a guide with no
// hole images, no distances and no green diagrams, because there was no
// machine-readable export of the numbers this page already computes for
// itself.
//
// This module is intentionally standalone (only depends on the small pure
// helpers in config.js — yardsBetween, fmtNum, courseFileSlug — already
// loaded on every page) rather than reusing Guide's internals, so it can be
// safely included on index.html too without pulling in guide.js's own
// DOMContentLoaded auto-init (which redirects to index.html if there's no
// ?slug= in the URL — exactly what we must NOT trigger from index.html).
//
// Two things get exported together, matching the two source types a
// careful guide-writing brief asks for distances to be split into:
//   - measured_geometry: real distances computed from real lat/lon points
//     already on the record (tee_sets, hazards, green_data.polygon) — only
//     ever present for a hole that's actually been mapped in Hole Builder.
//     A hole that hasn't been mapped yet reports mapped:false and no
//     invented numbers.
//   - hand_entered: the course's own typed/observed notes (scorecard
//     yardages, hazard labels, green-reading notes) — real information, but
//     not geometry, so it's kept in its own clearly-labelled section rather
//     than mixed in with computed distances.
const ExportGeometry = {
  // Centroid of a [[lat,lon], ...] polygon — same definition Guide.renderAll
  // uses for the printable booklet, duplicated here (not imported from
  // guide.js) so this module has no dependency on guide.js at all.
  _centroid(polygon) {
    const n = polygon.length;
    if (!n) return null;
    const sum = polygon.reduce((acc, p) => [acc[0] + p[0], acc[1] + p[1]], [0, 0]);
    return [sum[0] / n, sum[1] / n];
  },

  // Projects the green outline onto the tee->green line of play, returning
  // real front/back/left/right points and the green's own length/width in
  // yards — identical math to guide.js's Guide.greenAxes (kept in sync by
  // hand; both are short and unlikely to drift, and this keeps the two
  // modules fully independent of each other).
  _greenAxes(polygon, teeLat, teeLon) {
    if (!polygon || polygon.length < 3 || teeLat == null || teeLon == null) return null;
    const c = ExportGeometry._centroid(polygon);
    const bearing = Math.atan2(c[1] - teeLon, c[0] - teeLat);
    const ux = Math.cos(bearing), uy = Math.sin(bearing);
    const px = -uy, py = ux;
    let minProj = Infinity, maxProj = -Infinity, frontPt = polygon[0], backPt = polygon[0];
    let minPerp = Infinity, maxPerp = -Infinity, leftPt = polygon[0], rightPt = polygon[0];
    polygon.forEach((p) => {
      const proj = (p[0] - teeLat) * ux + (p[1] - teeLon) * uy;
      if (proj < minProj) { minProj = proj; frontPt = p; }
      if (proj > maxProj) { maxProj = proj; backPt = p; }
      const perp = (p[0] - c[0]) * px + (p[1] - c[1]) * py;
      if (perp < minPerp) { minPerp = perp; leftPt = p; }
      if (perp > maxPerp) { maxPerp = perp; rightPt = p; }
    });
    return {
      centroid: c,
      front: frontPt,
      back: backPt,
      left: leftPt,
      right: rightPt,
      lengthYards: yardsBetween(frontPt[0], frontPt[1], backPt[0], backPt[1]),
      widthYards: yardsBetween(leftPt[0], leftPt[1], rightPt[0], rightPt[1]),
    };
  },

  // The longest mapped tee on file — same "headline scorecard tee" convention
  // guide.js uses as the green's own canonical length/width reference.
  _primaryMappedTee(hole) {
    const mapped = (hole.tee_sets || []).filter((t) => t.lat != null && t.lon != null);
    if (!mapped.length) return null;
    return mapped.reduce((longest, t) => ((t.yardage || 0) > (longest.yardage || 0) ? t : longest), mapped[0]);
  },

  // One hole's real, computed geometry — null distances only where there's
  // genuinely no GPS point to compute from.
  _measuredHole(hole) {
    const mappedTees = (hole.tee_sets || []).filter((t) => t.lat != null && t.lon != null);
    const hasGreenPolygon = !!(hole.green_data && hole.green_data.polygon && hole.green_data.polygon.length >= 3);
    const primary = ExportGeometry._primaryMappedTee(hole);
    const greenAxesPrimary = hasGreenPolygon && primary ? ExportGeometry._greenAxes(hole.green_data.polygon, primary.lat, primary.lon) : null;

    const tees = mappedTees.map((t) => {
      const hazards = (hole.hazards || [])
        .filter((hz) => hz.lat != null && hz.lon != null)
        .map((hz, i) => ({
          label: hz.note && hz.note.trim() ? hz.note.trim() : `${hz.type ? hz.type[0].toUpperCase() + hz.type.slice(1) : "Hazard"} ${i + 1}`,
          type: hz.type || null,
          carry_yards: Math.round(yardsBetween(t.lat, t.lon, hz.lat, hz.lon)),
        }));

      let to_green = null;
      if (hasGreenPolygon) {
        const axes = ExportGeometry._greenAxes(hole.green_data.polygon, t.lat, t.lon);
        if (axes) {
          to_green = {
            front_yards: Math.round(yardsBetween(t.lat, t.lon, axes.front[0], axes.front[1])),
            center_yards: Math.round(yardsBetween(t.lat, t.lon, axes.centroid[0], axes.centroid[1])),
            back_yards: Math.round(yardsBetween(t.lat, t.lon, axes.back[0], axes.back[1])),
          };
        }
      } else if (hole.green_data && hole.green_data.center_lat != null) {
        // Green centre point placed but no full outline yet — still a real
        // measured distance, just without a front/back split.
        to_green = { center_yards: Math.round(yardsBetween(t.lat, t.lon, hole.green_data.center_lat, hole.green_data.center_lon)) };
      }

      return { tee_name: t.name, hazards, to_green };
    });

    return {
      hole_number: hole.hole_number,
      par: hole.par ?? null,
      stroke_index: hole.stroke_index ?? null,
      mapped: mappedTees.length > 0,
      // "hand-digitized": every point was placed by a human looking at the
      // satellite map. "ai-assisted-reviewed": this hole's points started
      // from the app's AI auto-detect feature (satellite imagery read by
      // Claude's vision) and were then reviewed/adjusted by the user before
      // saving — still real GPS points taken from the actual satellite
      // image, not invented or estimated from memory, but worth flagging
      // since the initial placement wasn't independently chosen by a human.
      // See usage_notes below for exactly how a downstream job should treat
      // each value.
      geometry_source: hole.source === "ai-assisted" ? "ai-assisted-reviewed" : "hand-digitized",
      green: greenAxesPrimary
        ? {
            length_yards: Math.round(greenAxesPrimary.lengthYards),
            width_yards: Math.round(greenAxesPrimary.widthYards),
            reference_tee: primary.name,
          }
        : null,
      tees,
    };
  },

  // Section "2b"-shaped: the course's own hand-typed/observed notes, kept
  // separate from computed geometry so a reader never mistakes one for the
  // other.
  _handEntered(record) {
    return {
      course: record.course_name,
      location: record.location || null,
      elevation: record.elevation && !record.elevation.unavailable
        ? {
            min_ft: record.elevation.min_ft ?? null,
            max_ft: record.elevation.max_ft ?? null,
            diff_ft: record.elevation.diff_ft ?? null,
          }
        : null,
      holes: record.holes
        .slice()
        .sort((a, b) => a.hole_number - b.hole_number)
        .map((h) => ({
          hole_number: h.hole_number,
          hole_name: h.hole_name || null,
          tee_yardages: (h.tee_sets || []).map((t) => ({ name: t.name, yardage: t.yardage ?? null })),
          hazard_notes: (h.hazards || [])
            .filter((hz) => hz.note && hz.note.trim())
            .map((hz) => ({ type: hz.type || null, note: hz.note.trim() })),
          landing_zone_notes: (h.strategy_data?.landing_zones || [])
            .filter((lz) => lz.note && lz.note.trim())
            .map((lz) => ({ name: lz.name || null, carry_yards: lz.carry_yards ?? null, note: lz.note.trim() })),
          green_notes: h.green_reading_data?.green_notes || null,
          slope_note: h.green_reading_data?.slope_note || null,
        })),
    };
  },

  // The full export object — what Download writes to disk.
  build(record) {
    const holes = record.holes
      .slice()
      .sort((a, b) => a.hole_number - b.hole_number)
      .map((h) => ExportGeometry._measuredHole(h));
    const mappedCount = holes.filter((h) => h.mapped && h.green).length;
    return {
      schema: "cgs.measured_geometry.v1",
      generated_at: new Date().toISOString(),
      course: record.course_name,
      unit: "yd",
      holes_fully_mapped: mappedCount,
      holes_total: holes.length,
      measured_geometry: holes,
      hand_entered: ExportGeometry._handEntered(record),
      usage_notes: [
        "measured_geometry: real distances computed from GPS points placed in this app's Hole Builder (tee_sets, hazards, green_data.polygon) against the real satellite imagery, not an estimate from memory or course description. A hole with mapped:false, or a tee with to_green:null, genuinely has no GPS fix yet; do not invent a value for it — wait until it's mapped, or state plainly that it's unmeasured.",
        "Each hole also reports geometry_source. \"hand-digitized\" means every point was placed by a human. \"ai-assisted-reviewed\" means the points started from this app's AI satellite-vision auto-detect feature and were then reviewed/adjusted by a human before saving — the numbers are still real GPS positions read off the actual satellite image (safe to state as this hole's real yardages/distances), but treat them as slightly lower-confidence than hand-digitized: it's reasonable to phrase distances for an ai-assisted-reviewed hole a touch more cautiously (e.g. \"roughly\" rather than an unqualified exact figure), and especially so for any hazard on such a hole, since hazard outlines aren't captured at all (only a centre point) and a carry distance to it is to that single point.",
        "hand_entered: the course's own typed/observed notes (scorecard yardages, hazard labels, green-reading notes) — real information from a human, but not geometry. Keep it labelled separately from measured_geometry.",
        "Every yardage here is in the `unit` field above (yards). Round-trip this file's numbers as-is — don't re-derive or re-round them.",
      ],
    };
  },

  // Triggers a real browser file download of build(record) as pretty JSON.
  download(record) {
    const data = ExportGeometry.build(record);
    const blob = new Blob([JSON.stringify(data, null, 2)], { type: "application/json" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = `${record.slug || courseFileSlug(record.course_name) || "course"}-measured-geometry.json`;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  },
};
