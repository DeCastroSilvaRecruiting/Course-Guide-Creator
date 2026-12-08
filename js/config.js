// Course Guide Creator — configuration & small shared helpers.
// API keys are entered once in the Settings panel and kept in localStorage
// only (never committed to the repo), since this is a public GitHub Pages
// site. Mapbox public tokens are meant to be used client-side — restrict
// yours to your Pages domain in the Mapbox dashboard. OpenTopography keys
// are free/rate-limited, not secret, but we still keep them out of source.

const CONFIG = {
  NOMINATIM_ENDPOINT: "https://nominatim.openstreetmap.org/search",
  OVERPASS_ENDPOINT: "https://overpass-api.de/api/interpreter",
  OPENTOPOGRAPHY_ENDPOINT: "https://portal.opentopography.org/API/globaldem",
  STORAGE_PREFIX: "cgc:", // course-guide-creator
  SETTINGS_KEY: "cgc:settings",
};

const Settings = {
  get() {
    try {
      const raw = localStorage.getItem(CONFIG.SETTINGS_KEY);
      return raw ? JSON.parse(raw) : {};
    } catch (e) {
      return {};
    }
  },
  save(partial) {
    const current = Settings.get();
    const next = { ...current, ...partial };
    try {
      localStorage.setItem(CONFIG.SETTINGS_KEY, JSON.stringify(next));
    } catch (e) {
      console.warn("Could not save settings", e);
    }
    return next;
  },
  mapboxToken() {
    return Settings.get().mapboxToken || "";
  },
  opentopoKey() {
    return Settings.get().opentopoKey || "";
  },
  anthropicKey() {
    return Settings.get().anthropicKey || "";
  },
};

// Shared direct-browser-to-Claude-API helper. Added alongside the whole-
// course auto-map feature (js/course-automap.js) because that feature and
// js/ai-detect.js (single-hole auto-detect) and js/scorecard-parse.js
// (scorecard-text parsing) all need the exact same two things: POST a
// messages request with the user's own key, and parse a JSON-only reply
// that may have picked up a stray ```json fence. Centralizing it here (the
// "small shared helpers" file every page already loads) means a model-
// string bump or an API shape change happens in one place, not three.
const ClaudeAPI = {
  MODEL: "claude-sonnet-5-5",

  // `content` is either a plain string (text-only) or an array of content
  // blocks (e.g. an image block + a text block, for vision calls).
  async call({ apiKey, system, content, maxTokens = 2000, model = ClaudeAPI.MODEL }) {
    const resp = await fetch("https://api.anthropic.com/v1/messages", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-api-key": apiKey,
        "anthropic-version": "2023-06-01",
        "anthropic-dangerous-direct-browser-access": "true",
      },
      body: JSON.stringify({
        model,
        max_tokens: maxTokens,
        system,
        messages: [{ role: "user", content }],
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
};

// Mirrors the Python `course_file_slug()` helper — a filesystem/localStorage
// safe key namespaced per course so assets/records never collide.
function courseFileSlug(courseName) {
  return (courseName || "course")
    .toLowerCase()
    .trim()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 80) || "course";
}

function escapeHtml(value) {
  if (value === null || value === undefined) return "";
  return String(value)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function fmtNum(value, decimals = 0) {
  if (value === null || value === undefined || Number.isNaN(value)) return "—";
  return Number(value).toLocaleString(undefined, {
    minimumFractionDigits: decimals,
    maximumFractionDigits: decimals,
  });
}

// Great-circle distance in yards between two lat/lon points.
function yardsBetween(lat1, lon1, lat2, lon2) {
  if ([lat1, lon1, lat2, lon2].some((v) => v === null || v === undefined || Number.isNaN(v))) {
    return null;
  }
  const R = 6371000; // metres
  const toRad = (d) => (d * Math.PI) / 180;
  const dLat = toRad(lat2 - lat1);
  const dLon = toRad(lon2 - lon1);
  const a =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLon / 2) ** 2;
  const c = 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
  const metres = R * c;
  return metres * 1.09361; // yards
}
