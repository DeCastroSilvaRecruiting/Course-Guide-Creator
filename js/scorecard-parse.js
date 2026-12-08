// Course Guide Creator — scorecard paste-and-parse.
//
// Why this exists: the whole-course auto-map feature needs real yardages
// per hole/tee to (a) size each tee box's search area and (b) match a
// detected tee-to-green corridor to a scorecard hole number. Scraping a
// scorecard live from the course's own website would need a server-side
// fetch — this is a static GitHub Pages site with no backend, so any
// cross-origin fetch from the browser hits CORS and simply fails on most
// real golf-course sites. The reliable alternative: the user copies the
// scorecard text from wherever they found it (the course site, a PDF, a
// GPS app) and pastes it here; a single text-only Claude call turns
// whatever messy layout that is into structured per-hole data. No network
// fetch of a third-party site involved, so nothing to be blocked on.
const ScorecardParse = {
  // Canonical tee-set names this app already knows how to color/display
  // (see TEE_SET_PRESETS in storage.js). Scorecards name tees inconsistently
  // ("Tips", "Black", "Championship" all mean the same thing at different
  // courses) so every parse is normalized against this list: it keeps the
  // review UI's color swatches consistent and gives the matching algorithm
  // in course-automap.js a stable key to join scorecard yardages against
  // detected tee locations.
  CANONICAL_TEES: [
    { name: "Championship", color: "#1a1a1a", aliases: ["tips", "black", "pro", "tournament"] },
    { name: "Blue", color: "#235aa3", aliases: ["back"] },
    { name: "White", color: "#8d8d8d", aliases: ["middle", "mens", "men's", "regular"] },
    { name: "Gold", color: "#c9a227", aliases: ["senior", "yellow"] },
    { name: "Red (Forward)", color: "#b23926", aliases: ["forward", "ladies", "women's", "front"] },
  ],

  // Maps whatever name Claude extracted to a canonical preset when it
  // recognizes it; otherwise keeps the original name with a generic color
  // so nothing gets silently dropped just because a course uses an unusual
  // tee name (e.g. "Green" or a sponsor name).
  normalizeTeeName(rawName) {
    const n = (rawName || "").trim();
    const lower = n.toLowerCase();
    const exact = ScorecardParse.CANONICAL_TEES.find((t) => t.name.toLowerCase() === lower);
    if (exact) return { name: exact.name, color: exact.color };
    const byAlias = ScorecardParse.CANONICAL_TEES.find((t) => t.aliases.some((a) => lower.includes(a)));
    if (byAlias) return { name: n || byAlias.name, color: byAlias.color };
    return { name: n || "Tee", color: "#4b5a52" };
  },

  _system() {
    return `You read golf scorecards and extract structured data as JSON. The
text you're given was copied from a website, PDF, or GPS app and may be
messy: holes might run as columns or rows, tee-set names vary ("Tips",
"Black", "Championship", "Members", "Ladies" all appear), and stroke index
might be labeled "SI", "HDCP", "Hcp", or "Handicap". Front/back nine totals
or "OUT"/"IN" subtotal rows may be mixed in with the per-hole rows — ignore
those subtotal/total rows entirely and only extract the 18 (or however many
are present) individual hole rows.

Reply with ONLY a JSON object, no commentary, no markdown fence, in exactly
this shape:
{
  "course_name": "string or null if not stated in the text",
  "tee_sets": ["Championship", "Blue", ...]  // tee-set names in the order columns appeared, left to right
  "holes": [
    {
      "hole_number": 1,
      "par": 4,
      "stroke_index": 7,
      "yardages": { "Championship": 412, "Blue": 388 }  // one entry per tee set that had a number for this hole
    }
  ]
}

Rules:
- hole_number, par, stroke_index are integers. If a value is genuinely
  missing from the text, use null rather than guessing.
- yardages values are integers (yards). If the card is in meters, convert to
  yards (1 meter = 1.09361 yards) and round to the nearest whole yard — golf
  scorecards are yards by convention in most English-speaking markets, but
  some are meters; use context (very low numbers like 300-400 for a par 4
  usually mean meters).
- Extract every hole present in the text, even if some fields are null.
- Do not invent holes that aren't in the text.`;
  },

  // `rawText`: whatever the user pasted. `courseName`: optional, passed
  // through as context (helps Claude disambiguate a course-specific tee
  // name) but never trusted over what's actually in the text.
  async parse({ apiKey, rawText, courseName, onProgress }) {
    if (!rawText || !rawText.trim()) {
      throw new Error("Paste the scorecard text first — there's nothing to parse.");
    }
    if (onProgress) onProgress("Reading scorecard with Claude…");
    const user = `Course name (may be wrong or absent — trust the scorecard text itself): ${courseName || "(not given)"}\n\nScorecard text:\n\n${rawText}`;
    const replyText = await ClaudeAPI.call({
      apiKey,
      system: ScorecardParse._system(),
      content: user,
      maxTokens: 3000,
    });
    const parsed = ClaudeAPI.parseJson(replyText);
    return ScorecardParse._normalize(parsed);
  },

  // Sanitizes the model's reply into a predictable shape and normalizes tee
  // names, so nothing downstream has to defend against a missing field or
  // an unrecognized-but-still-valid tee name.
  _normalize(parsed) {
    const rawHoles = Array.isArray(parsed && parsed.holes) ? parsed.holes : [];
    const holes = rawHoles
      .map((h) => {
        const holeNumber = Number.isInteger(h.hole_number) ? h.hole_number : parseInt(h.hole_number, 10);
        if (!Number.isInteger(holeNumber)) return null;
        const yardages = {};
        const rawYardages = h.yardages && typeof h.yardages === "object" ? h.yardages : {};
        for (const [teeName, yards] of Object.entries(rawYardages)) {
          const n = Number(yards);
          if (!Number.isFinite(n) || n <= 0) continue;
          const { name } = ScorecardParse.normalizeTeeName(teeName);
          yardages[name] = Math.round(n);
        }
        return {
          hole_number: holeNumber,
          par: Number.isInteger(h.par) ? h.par : h.par ? parseInt(h.par, 10) || null : null,
          stroke_index: Number.isInteger(h.stroke_index) ? h.stroke_index : h.stroke_index ? parseInt(h.stroke_index, 10) || null : null,
          yardages,
        };
      })
      .filter(Boolean)
      .sort((a, b) => a.hole_number - b.hole_number);

    const teeSetNames = Array.from(
      new Set(
        (Array.isArray(parsed && parsed.tee_sets) ? parsed.tee_sets : [])
          .map((n) => ScorecardParse.normalizeTeeName(n).name)
          .concat(holes.flatMap((h) => Object.keys(h.yardages)))
      )
    );

    return {
      course_name: (parsed && parsed.course_name) || null,
      tee_sets: teeSetNames.map((name) => ScorecardParse.normalizeTeeName(name)),
      holes,
      warnings: ScorecardParse._warningsFor(holes),
    };
  },

  // Soft sanity checks surfaced in the review UI — never block saving on
  // these, since a scorecard legitimately missing a field (e.g. no stroke
  // index printed) is common and not an error in the parse itself.
  _warningsFor(holes) {
    const warnings = [];
    if (holes.length !== 18) {
      warnings.push(`Found ${holes.length} hole${holes.length === 1 ? "" : "s"} — expected 18. Check the pasted text covers the full card.`);
    }
    const numbers = holes.map((h) => h.hole_number);
    const dupes = numbers.filter((n, i) => numbers.indexOf(n) !== i);
    if (dupes.length) warnings.push(`Duplicate hole number(s): ${Array.from(new Set(dupes)).join(", ")}.`);
    const missingPar = holes.filter((h) => !h.par).map((h) => h.hole_number);
    if (missingPar.length) warnings.push(`Missing par for hole(s): ${missingPar.join(", ")}.`);
    const missingYardage = holes.filter((h) => Object.keys(h.yardages).length === 0).map((h) => h.hole_number);
    if (missingYardage.length) warnings.push(`No yardage found for hole(s): ${missingYardage.join(", ")}.`);
    return warnings;
  },
};
