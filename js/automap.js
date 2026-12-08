// Course Guide Creator — whole-course auto-map page controller.
// Orchestrates js/scorecard-parse.js + js/course-automap.js against the
// live map and renders the review/accept screen. Mirrors hole-builder.js's
// page-controller conventions (el(), a single state object, init() wiring
// buttons) so this file reads like the rest of the app rather than a
// one-off script.
const AutoMap = {
  state: {
    record: null,
    map: null,
    bounds: null, // {west, south, east, north} captured from the map view
    scorecard: null, // ScorecardParse.parse() result
    proposal: null, // CourseAutoMap.run() result
    entries: {}, // hole_number -> { data, markers: [...], cardEl }
  },

  el(id) {
    return document.getElementById(id);
  },

  init() {
    const params = new URLSearchParams(location.search);
    const slug = params.get("slug");
    const record = slug ? Store.load(slug) : null;
    if (!record) {
      document.querySelector(".content").innerHTML = `<div class="panel panel-red">No saved course found for this link. <a href="index.html">Go back</a> and open a course first.</div>`;
      return;
    }
    AutoMap.state.record = record;
    AutoMap.el("am-course-name").textContent = `— ${record.course_name}`;
    document.title = `Auto-map ${record.course_name} — Course Guide Creator`;

    if (!Settings.anthropicKey()) {
      AutoMap.el("am-no-key-panel").style.display = "";
    }

    AutoMap.initMap();
    AutoMap.el("am-use-view").addEventListener("click", AutoMap.onUseView);
    AutoMap.el("am-parse-scorecard").addEventListener("click", AutoMap.onParseScorecard);
    AutoMap.el("am-run").addEventListener("click", AutoMap.onRun);
    AutoMap.el("am-scorecard-text").addEventListener("input", AutoMap.updateDownloadEnabled);
    AutoMap.el("am-download-job").addEventListener("click", AutoMap.onDownloadJob);
    AutoMap.el("am-results-file").addEventListener("change", AutoMap.onLoadResultsFile);
  },

  initMap() {
    const record = AutoMap.state.record;
    const center = record.boundary && record.boundary.length ? record.boundary[0] : [record.lat ?? 25.2, record.lon ?? 55.3];
    const map = MapsHelper.init(AutoMap.el("am-map"), { center, zoom: 15 });
    AutoMap.state.map = map;
    if (!map) return; // MapsHelper already rendered the "add a Mapbox token" panel
    if (record.boundary && record.boundary.length > 2) {
      MapsHelper.polygon(map, "am-course-boundary", record.boundary, { fillColor: "#235aa3", opacity: 0.08, lineColor: "#235aa3" });
      map.once("load", () => MapsHelper.fitTo(map, record.boundary, 40));
    }
  },

  onUseView() {
    const map = AutoMap.state.map;
    if (!map) return;
    const b = map.getBounds();
    AutoMap.state.bounds = { west: b.getWest(), south: b.getSouth(), east: b.getEast(), north: b.getNorth() };
    const tiles = CourseAutoMap.planTiles(AutoMap.state.bounds);
    AutoMap.el("am-extent-status").textContent = `Extent set — this will scan ~${tiles.length} satellite tile${tiles.length === 1 ? "" : "s"}.`;
    AutoMap.updateRunEnabled();
    AutoMap.updateDownloadEnabled();
  },

  async onParseScorecard() {
    const rawText = AutoMap.el("am-scorecard-text").value;
    const statusEl = AutoMap.el("am-parse-status");
    const apiKey = Settings.anthropicKey();
    if (!apiKey) {
      statusEl.textContent = "Add an Anthropic API key in Settings first.";
      return;
    }
    AutoMap.el("am-parse-scorecard").disabled = true;
    statusEl.textContent = "Reading scorecard…";
    try {
      const parsed = await ScorecardParse.parse({
        apiKey,
        rawText,
        courseName: AutoMap.state.record.course_name,
        onProgress: (msg) => (statusEl.textContent = msg),
      });
      AutoMap.state.scorecard = parsed;
      statusEl.textContent = `Parsed ${parsed.holes.length} hole${parsed.holes.length === 1 ? "" : "s"}.`;
      AutoMap.renderParsedScorecard(parsed);
      AutoMap.updateRunEnabled();
    } catch (e) {
      statusEl.textContent = "";
      AutoMap.el("am-parse-result").innerHTML = `<div class="panel panel-red">Couldn't parse that scorecard: ${escapeHtml(e.message)}</div>`;
    } finally {
      AutoMap.el("am-parse-scorecard").disabled = false;
    }
  },

  renderParsedScorecard(parsed) {
    const teeNames = parsed.tee_sets.map((t) => t.name);
    const rows = parsed.holes
      .map((h) => {
        const yardageCells = teeNames.map((n) => `<td>${h.yardages[n] ?? "—"}</td>`).join("");
        return `<tr><td>${h.hole_number}</td><td>${h.par ?? "—"}</td><td>${h.stroke_index ?? "—"}</td>${yardageCells}</tr>`;
      })
      .join("");
    const warnings = parsed.warnings.length
      ? `<ul class="am-warnings">${parsed.warnings.map((w) => `<li>${escapeHtml(w)}</li>`).join("")}</ul>`
      : "";
    AutoMap.el("am-parse-result").innerHTML = `
      ${warnings ? `<div class="panel panel-amber">${warnings}</div>` : `<div class="panel panel-green">Looks complete.</div>`}
      <table class="data" style="margin-top:10px;">
        <thead><tr><th>Hole</th><th>Par</th><th>S.I.</th>${teeNames.map((n) => `<th>${escapeHtml(n)}</th>`).join("")}</tr></thead>
        <tbody>${rows}</tbody>
      </table>`;
  },

  updateRunEnabled() {
    const ready = !!(AutoMap.state.bounds && AutoMap.state.scorecard && AutoMap.state.scorecard.holes.length && Settings.anthropicKey());
    AutoMap.el("am-run").disabled = !ready;
  },

  // Option B (no API key) only needs a framed extent and *some* pasted
  // scorecard text — it doesn't need Settings.anthropicKey() or the
  // "Parse scorecard" button at all, since whoever processes the job file
  // (a human pasting it into a Claude chat) reads the raw text themselves.
  updateDownloadEnabled() {
    const rawText = AutoMap.el("am-scorecard-text").value;
    const ready = !!(AutoMap.state.bounds && rawText && rawText.trim());
    AutoMap.el("am-download-job").disabled = !ready;
  },

  // Packages just enough for someone (a person, or Claude in a chat) to
  // reproduce the exact same tiling this page would have run — course
  // name/slug for context, the framed bounds (CourseAutoMap.planTiles() is
  // a pure function of this, so whoever processes the job recomputes the
  // identical tile grid), and the raw pasted scorecard text, unparsed. No
  // API key, no network call, just a file download — the browser-side
  // equivalent of ExportGeometry.download() elsewhere in this app.
  onDownloadJob() {
    const { bounds, record } = AutoMap.state;
    const rawText = AutoMap.el("am-scorecard-text").value;
    if (!bounds || !rawText.trim()) return;
    const job = {
      format: "cgc-automap-job.v1",
      course_name: record.course_name,
      slug: record.slug,
      bounds,
      scorecard_raw_text: rawText,
    };
    const blob = new Blob([JSON.stringify(job, null, 2)], { type: "application/json" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = `${record.slug}-automap-job.json`;
    document.body.appendChild(a);
    a.click();
    a.remove();
    URL.revokeObjectURL(url);
    AutoMap.el("am-download-status").textContent = "Downloaded — send this file to Claude in a chat and ask it to process the course auto-map job, then load the result it sends back below.";
  },

  // Accepts whatever JSON file comes back from that chat. Deliberately
  // tolerant of a hand-assembled file missing an optional field (defaults
  // each array to empty / tileCount to 0) rather than throwing, since this
  // file isn't produced by this app's own tested code path — a person (or
  // Claude) wrote it by hand to match CourseAutoMap.run()'s result shape.
  onLoadResultsFile(ev) {
    const file = ev.target.files && ev.target.files[0];
    const statusEl = AutoMap.el("am-load-status");
    if (!file) return;
    const reader = new FileReader();
    reader.onload = () => {
      try {
        const parsed = JSON.parse(String(reader.result));
        if (!Array.isArray(parsed.proposedHoles)) throw new Error('missing a "proposedHoles" array');
        const proposal = {
          proposedHoles: parsed.proposedHoles,
          unmatchedTees: parsed.unmatchedTees || [],
          unmatchedGreens: parsed.unmatchedGreens || [],
          unmatchedScorecardHoles: parsed.unmatchedScorecardHoles || [],
          tileCount: parsed.tileCount || 0,
          tileErrors: parsed.tileErrors || [],
        };
        AutoMap.state.proposal = proposal;
        statusEl.textContent = `Loaded — ${proposal.proposedHoles.length} proposed hole(s).`;
        AutoMap.renderReview(proposal);
      } catch (e) {
        statusEl.textContent = `Couldn't read that file: ${e.message}`;
      }
    };
    reader.onerror = () => {
      statusEl.textContent = "Couldn't read that file.";
    };
    reader.readAsText(file);
  },

  async onRun() {
    const { bounds, scorecard, record } = AutoMap.state;
    const apiKey = Settings.anthropicKey();
    const statusEl = AutoMap.el("am-run-status");
    AutoMap.el("am-run").disabled = true;
    try {
      const proposal = await CourseAutoMap.run({
        bounds,
        courseName: record.course_name,
        apiKey,
        scorecardHoles: scorecard.holes,
        onProgress: (msg) => (statusEl.textContent = msg),
      });
      AutoMap.state.proposal = proposal;
      statusEl.textContent = `Done — proposed ${proposal.proposedHoles.length} of ${scorecard.holes.length} holes.`;
      AutoMap.renderReview(proposal);
    } catch (e) {
      statusEl.textContent = "";
      AutoMap.el("am-review-section").style.display = "";
      AutoMap.el("am-review-warnings").innerHTML = `<div class="panel panel-red">Auto-map failed: ${escapeHtml(e.message)}</div>`;
    } finally {
      AutoMap.el("am-run").disabled = false;
    }
  },

  renderReview(proposal) {
    const section = AutoMap.el("am-review-section");
    section.style.display = "";

    const warningLines = [];
    if (proposal.unmatchedScorecardHoles.length) {
      warningLines.push(
        `No confident match found for scorecard hole${proposal.unmatchedScorecardHoles.length === 1 ? "" : "s"}: ${proposal.unmatchedScorecardHoles
          .map((h) => h.hole_number)
          .join(", ")}. Place these by hand in Hole Builder.`
      );
    }
    if (proposal.unmatchedTees.length) warningLines.push(`${proposal.unmatchedTees.length} detected tee complex(es) didn't pair with a green — likely a false detection or a green outside the framed area.`);
    if (proposal.unmatchedGreens.length) warningLines.push(`${proposal.unmatchedGreens.length} detected green(s) didn't pair with a tee complex.`);
    if (proposal.tileErrors.length) warningLines.push(`${proposal.tileErrors.length} of ${proposal.tileCount} tile(s) failed to analyze and were skipped.`);
    AutoMap.el("am-review-warnings").innerHTML = warningLines.length
      ? `<div class="panel panel-amber"><ul class="am-warnings">${warningLines.map((w) => `<li>${escapeHtml(w)}</li>`).join("")}</ul></div>`
      : `<div class="panel panel-green">Every scorecard hole found a confident match.</div>`;

    const listEl = AutoMap.el("am-review-list");
    listEl.innerHTML = "";
    AutoMap.state.entries = {};
    proposal.proposedHoles.forEach((hole) => {
      const cardEl = document.createElement("div");
      cardEl.className = "am-hole-card";
      cardEl.innerHTML = AutoMap.cardHtml(hole);
      listEl.appendChild(cardEl);
      AutoMap.state.entries[hole.hole_number] = { data: hole, markers: [], cardEl };
      AutoMap.drawHoleOnMap(hole);
      cardEl.querySelector("[data-action=accept]").addEventListener("click", () => AutoMap.onAccept(hole.hole_number));
      cardEl.querySelector("[data-action=reject]").addEventListener("click", () => AutoMap.onReject(hole.hole_number));
    });
  },

  confidencePill(confidence) {
    const map = { high: ["pill-verified", "High confidence"], medium: ["pill-candidate", "Medium confidence"], low: ["pill-empty", "Low confidence"] };
    const [cls, label] = map[confidence] || map.low;
    return `<span class="pill ${cls}">${label}</span>`;
  },

  cardHtml(hole) {
    const teeList = hole.tee_sets
      .map((t) => `<span>${escapeHtml(t.name)}: ${fmtNum(t.yardage)}y</span>`)
      .join("");
    const greenNote = hole.green_data.polygon.length
      ? `${hole.green_data.polygon.length}-point outline traced`
      : "centre point only — trace the full outline by hand in Hole Builder";
    return `
      <div class="am-hole-head">
        <h4>Hole ${hole.hole_number} &middot; Par ${hole.par ?? "—"} &middot; S.I. ${hole.stroke_index ?? "—"}</h4>
        ${AutoMap.confidencePill(hole.confidence)}
      </div>
      <div class="am-tee-list">${teeList || "No tee boxes matched"}</div>
      <div class="am-tee-list">Green: ${greenNote}${hole.hazards.length ? ` &middot; ${hole.hazards.length} hazard(s) nearby` : ""}${hole.residualYards !== null ? ` &middot; yardage fit within ${hole.residualYards}y` : ""}</div>
      <div class="am-actions">
        <button class="btn small" type="button" data-action="accept">Accept &amp; save</button>
        <a class="btn secondary small" target="_blank" rel="noopener" href="hole-builder.html?slug=${encodeURIComponent(AutoMap.state.record.slug)}&hole=${hole.hole_number}">Fine-tune in Hole Builder</a>
        <button class="btn secondary small" type="button" data-action="reject">Reject</button>
      </div>`;
  },

  drawHoleOnMap(hole) {
    const map = AutoMap.state.map;
    if (!map) return;
    const entry = AutoMap.state.entries[hole.hole_number];
    const color = hole.confidence === "high" ? "#237044" : hole.confidence === "medium" ? "#c9a227" : "#b23926";
    hole.tee_sets.forEach((t) => {
      const marker = MapsHelper.marker(map, t.lat, t.lon, { color: t.color || color, label: `Hole ${hole.hole_number} — ${t.name}`, dashed: true });
      entry.markers.push(marker);
    });
    if (hole.green_data.polygon.length > 2) {
      MapsHelper.polygon(map, `am-green-${hole.hole_number}`, hole.green_data.polygon, { fillColor: color, opacity: 0.25, lineColor: color });
    } else if (hole.green_data.center_lat) {
      const marker = MapsHelper.marker(map, hole.green_data.center_lat, hole.green_data.center_lon, { color, label: `Hole ${hole.hole_number} green`, dashed: true });
      entry.markers.push(marker);
    }
  },

  clearHoleFromMap(holeNum) {
    const map = AutoMap.state.map;
    const entry = AutoMap.state.entries[holeNum];
    if (!entry) return;
    entry.markers.forEach((m) => m.remove());
    entry.markers = [];
    if (map && map.getSource(`am-green-${holeNum}`)) {
      map.removeLayer(`am-green-${holeNum}-fill`);
      map.removeLayer(`am-green-${holeNum}-line`);
      map.removeSource(`am-green-${holeNum}`);
    }
  },

  onAccept(holeNum) {
    const entry = AutoMap.state.entries[holeNum];
    if (!entry) return;
    const hole = entry.data;
    Store.mergeManualHole(AutoMap.state.record, holeNum, {
      par: hole.par,
      stroke_index: hole.stroke_index,
      tee_sets: hole.tee_sets,
      green_data: { center_lat: hole.green_data.center_lat, center_lon: hole.green_data.center_lon, polygon: hole.green_data.polygon },
      hazards: hole.hazards,
      source: "ai-assisted",
    });
    entry.cardEl.querySelector(".am-actions").innerHTML = `<span class="pill pill-verified">Saved</span>`;
  },

  onReject(holeNum) {
    AutoMap.clearHoleFromMap(holeNum);
    const entry = AutoMap.state.entries[holeNum];
    if (entry) entry.cardEl.remove();
    delete AutoMap.state.entries[holeNum];
  },
};

document.addEventListener("DOMContentLoaded", AutoMap.init);
