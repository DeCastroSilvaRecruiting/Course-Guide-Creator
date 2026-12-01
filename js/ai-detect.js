// Course Guide Creator — "Auto-detect from satellite" (AI vision).
//
// Why this exists: Hole Builder's click-to-place workflow is accurate but
// slow — 18 holes x (2-4 tees + a green outline + hazards) is 80-150 clicks
// for one course, and some courses (e.g. ones with no OpenStreetMap hole
// tagging at all) have nothing to click against except guesswork. This
// module sends the real satellite image the user is already looking at in
// Hole Builder to Claude's vision, asks it to propose tee box, green outline
// and bunker/water pixel locations, and converts those back to real lat/lon
// so they can be dropped onto the map as draggable, clearly-labelled DRAFT
// markers — the user reviews/nudges/deletes instead of placing from scratch.
//
// Honesty rule this module exists to protect (same one export-geometry.js
// and studio.html's CGC fallback already enforce): an AI's guess from a
// photo is not survey-grade truth. Nothing this module returns is ever
// written to the saved course record directly — Builder.onAutoDetect() only
// stages markers, and Store.mergeManualHole() is only called when the user
// clicks "Save hole" after looking at the result, at which point the hole is
// tagged source: "ai-assisted" (distinct from "verified" / fully hand-placed)
// so every downstream consumer can tell the two apart. See storage.js and
// export-geometry.js for where that tag is read.
const AIDetect = {
  MODEL: "claude-sonnet-5-5",
  MAX_IMAGE_PX: 1024, // Esri's export endpoint throttles above ~1000-1100px on the long edge (same limit guide.js's Illustrate module found empirically)

  // ---- 1. Frame the shot: the Mapbox LngLatBounds the user is currently
  // looking at in Hole Builder becomes the exact satellite crop sent to
  // Claude, and the exact frame pixel coordinates are converted back
  // against. "What you're looking at is what gets analyzed" — no separate
  // radius/zoom controls needed.
  boundsFromMap(map) {
    const b = map.getBounds();
    return { west: b.getWest(), south: b.getSouth(), east: b.getEast(), north: b.getNorth() };
  },

  // Esri World Imagery's keyless "export" endpoint with bboxSR=4326 and
  // imageSR=4326 returns a plain equirectangular crop: pixel x maps linearly
  // to longitude and pixel y maps linearly (inverted) to latitude, with no
  // Mercator warping to undo — the same endpoint/shape js/guide.js's
  // Illustrate.buildEsriSquareUrl already relies on, just with an arbitrary
  // (not necessarily square) bbox here since Hole Builder's map view usually
  // isn't square either.
  buildImageRequest(bounds) {
    const { west, south, east, north } = bounds;
    const lat0 = (south + north) / 2;
    const mPerDegLat = 111320;
    const mPerDegLon = 111320 * Math.cos((lat0 * Math.PI) / 180);
    const widthM = Math.max(1, (east - west) * mPerDegLon);
    const heightM = Math.max(1, (north - south) * mPerDegLat);
    const aspect = widthM / heightM;
    let widthPx, heightPx;
    if (aspect >= 1) {
      widthPx = AIDetect.MAX_IMAGE_PX;
      heightPx = Math.max(64, Math.round(AIDetect.MAX_IMAGE_PX / aspect));
    } else {
      heightPx = AIDetect.MAX_IMAGE_PX;
      widthPx = Math.max(64, Math.round(AIDetect.MAX_IMAGE_PX * aspect));
    }
    const url =
      `https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/export` +
      `?bbox=${west},${south},${east},${north}&bboxSR=4326&imageSR=4326` +
      `&size=${widthPx},${heightPx}&format=jpg&f=image`;
    return { url, widthPx, heightPx, bounds };
  },

  // Fractional image coords (0-1 from top-left) -> real lat/lon, using the
  // same linear bbox mapping the image request above was built from.
  fracToLatLon(fx, fy, bounds) {
    const lon = bounds.west + fx * (bounds.east - bounds.west);
    const lat = bounds.north - fy * (bounds.north - bounds.south); // y=0 is the north edge
    return { lat, lon };
  },

  async fetchImageAsBase64(url) {
    const resp = await fetch(url);
    if (!resp.ok) throw new Error(`Satellite image request failed (HTTP ${resp.status})`);
    const blob = await resp.blob();
    if (blob.size < 500) throw new Error("Satellite image came back empty — this area may be outside Esri's imagery coverage.");
    const mediaType = blob.type && blob.type.startsWith("image/") ? blob.type : "image/jpeg";
    const base64 = await new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => resolve(String(reader.result).split(",")[1] || "");
      reader.onerror = () => reject(new Error("Could not read the satellite image"));
      reader.readAsDataURL(blob);
    });
    return { base64, mediaType };
  },

  // The prompt asks for fractional (0-1) image coordinates rather than
  // pixels, so there's no risk of the model reasoning in a different pixel
  // grid than the one actually sent (it's told the image's real size too,
  // belt-and-braces, but fractions are what gets parsed).
  buildPrompt(courseName, holeNum, widthPx, heightPx) {
    const system =
      "You are a precise golf-course photo-interpretation assistant. You look at one overhead satellite image " +
      "and report only what you can actually see in THIS image — no outside knowledge about the named course, " +
      "no guessing at hole numbers or yardages, no invented hazards. If something isn't visible or you aren't " +
      "reasonably confident, say so in the notes field and omit it rather than guessing. Respond with ONLY a " +
      "single JSON object — no prose, no markdown code fences.";
    const user =
      `This is a top-down satellite image (${widthPx}x${heightPx} px) of golf hole ${holeNum} at "${courseName}" ` +
      `(or the area around it — framing may be imperfect). Identify what you can actually see:\n\n` +
      `1. TEE BOXES: each distinct rectangular/oval patch of closely-mown teeing turf. There are usually 2-5, often ` +
      `clustered in a line. For each, give its centre point and label it by its position along that line relative ` +
      `to the others — the one farthest from the green as "Back tee", the one closest as "Forward tee", and any ` +
      `in between as "Middle tee 1", "Middle tee 2", etc (do not guess real tee-set names like 'Blue' or 'Black' — ` +
      `you cannot see tee-marker colors from this altitude).\n` +
      `2. GREEN: the putting surface — distinctly shorter/smoother turf, usually a rounded shape, often ringed by ` +
      `bunkers. Trace its visible outline with 6-12 points going around the edge in order (clockwise or ` +
      `counter-clockwise, just be consistent). If you can only make out roughly where the green is but not a clean ` +
      `edge, return just its centre point instead and say so in notes.\n` +
      `3. HAZARDS: clearly visible bunkers (bare sand, usually tan/white/light-colored patches) and water hazards ` +
      `(ponds/lakes, blue or dark-toned). Give each a centre point and type.\n\n` +
      `Return ONLY this JSON shape (all x/y are fractions of the image width/height, 0 = left/top edge, 1 = right/` +
      `bottom edge; omit any array entry you're not reasonably confident about rather than guessing):\n` +
      `{\n` +
      `  "hole_visible": true/false,\n` +
      `  "warning": "<string, e.g. 'more than one hole appears in frame' or 'green partially obscured by trees' — empty string if none>",\n` +
      `  "tees": [ { "label": "Back tee", "x": 0.0, "y": 0.0 } ],\n` +
      `  "green": { "polygon": [ { "x": 0.0, "y": 0.0 } ], "center": { "x": 0.0, "y": 0.0 }, "note": "<string, empty if none>" },\n` +
      `  "hazards": [ { "type": "bunker", "x": 0.0, "y": 0.0, "note": "<short description, e.g. 'greenside left'>" } ],\n` +
      `  "notes": "<any other caveats about what you could/couldn't make out>"\n` +
      `}`;
    return { system, user };
  },

  async callClaude({ apiKey, system, user, imageBase64, mediaType }) {
    const resp = await fetch("https://api.anthropic.com/v1/messages", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-api-key": apiKey,
        "anthropic-version": "2023-06-01",
        "anthropic-dangerous-direct-browser-access": "true",
      },
      body: JSON.stringify({
        model: AIDetect.MODEL,
        max_tokens: 2000,
        system,
        messages: [
          {
            role: "user",
            content: [
              { type: "image", source: { type: "base64", media_type: mediaType, data: imageBase64 } },
              { type: "text", text: user },
            ],
          },
        ],
      }),
    });
    const data = await resp.json().catch(() => null);
    if (!resp.ok) {
      const msg = (data && data.error && data.error.message) || `HTTP ${resp.status}`;
      throw new Error(`Claude API error: ${msg}`);
    }
    const text = data && data.content && data.content[0] && data.content[0].text;
    if (!text) throw new Error("Claude's response had no text content.");
    return text;
  },

  // Strips a ```json ... ``` fence if present (models do this even when told
  // not to) and parses. Throws with the raw text attached so the caller can
  // show the user what actually came back rather than a bare "invalid JSON".
  parseJson(text) {
    let cleaned = text.trim();
    const fenced = cleaned.match(/```(?:json)?\s*([\s\S]*?)```/i);
    if (fenced) cleaned = fenced[1].trim();
    try {
      return JSON.parse(cleaned);
    } catch (e) {
      const err = new Error("Claude's reply wasn't valid JSON — it may have added commentary outside the JSON object.");
      err.raw = text;
      throw err;
    }
  },

  // Top-level orchestration: frame -> fetch image -> call Claude -> parse ->
  // convert every point back to real lat/lon. Returns a plain result object;
  // throws (with a human-readable .message) on any failure — the caller is
  // responsible for showing that message and changing nothing on error.
  async detect({ map, courseName, holeNum, apiKey, onProgress }) {
    if (!apiKey) throw new Error("Add an Anthropic API key in Settings (on the course list page) first.");
    const bounds = AIDetect.boundsFromMap(map);
    const img = AIDetect.buildImageRequest(bounds);

    if (onProgress) onProgress("Fetching satellite imagery for the current map view…");
    const { base64, mediaType } = await AIDetect.fetchImageAsBase64(img.url);

    if (onProgress) onProgress("Asking Claude to identify tees, green and hazards (10-30s)…");
    const { system, user } = AIDetect.buildPrompt(courseName, holeNum, img.widthPx, img.heightPx);
    const replyText = await AIDetect.callClaude({ apiKey, system, user, imageBase64: base64, mediaType });
    const reply = AIDetect.parseJson(replyText);

    const toLL = (p) => AIDetect.fracToLatLon(p.x, p.y, bounds);
    const tees = Array.isArray(reply.tees)
      ? reply.tees
          .filter((t) => typeof t.x === "number" && typeof t.y === "number")
          .map((t) => ({ label: t.label || "AI tee", ...toLL(t) }))
      : [];
    const greenPolygon =
      reply.green && Array.isArray(reply.green.polygon)
        ? reply.green.polygon.filter((p) => typeof p.x === "number" && typeof p.y === "number").map(toLL)
        : [];
    const greenCenter =
      reply.green && reply.green.center && typeof reply.green.center.x === "number" ? toLL(reply.green.center) : null;
    const hazards = Array.isArray(reply.hazards)
      ? reply.hazards
          .filter((h) => typeof h.x === "number" && typeof h.y === "number")
          .map((h) => ({ type: h.type === "water" ? "water" : "bunker", note: h.note || "", ...toLL(h) }))
      : [];

    return {
      holeVisible: reply.hole_visible !== false,
      warning: reply.warning || "",
      notes: reply.notes || "",
      greenNote: (reply.green && reply.green.note) || "",
      tees,
      greenPolygon,
      greenCenter,
      hazards,
      imageUrl: img.url,
      bounds,
    };
  },
};
