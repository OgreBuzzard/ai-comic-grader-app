// lib/main_tail.js - the part of Main's system prompt that follows the cached prefix
// (§§CACHE_SPLIT§§): score and grade ceilings, the Photograder rubric, label rules,
// census and book notes, the output rules and the JSON schema. Moved here verbatim from
// api/assess.js in v7.41 so api/cachewarm.js can send the same bytes. NEVER put a
// second copy of any of this anywhere: one changed character is a different cache entry.
import { ROBOGRADE_VERSION } from './version.js';
import { PHOTOGRADER_RUBRIC_MAIN } from './photograder.js';

// v7.42 (Matt, 2026-12-24): a slab's label is evidence, not a limit. Before this the prompt
// made the label grade the CEILING: of 39 user slabs with both grades, the PG matched the
// label on 28, was lower on 10 and higher on 1.
const SLAB_RULES = `SLABBED BOOK — GRADE WHAT YOU SEE. The label grade is another grader's opinion. It is evidence, not a limit in either direction.
  1. FIRST grade the book from the two photos alone, as if the label were covered: list the defects, set the sub-scores, and decide where those defects put it on the CGC scale. THEN read the label.
  2. YOU SEE DEFECTS THE LABEL GRADE DOES NOT ALLOW: give the lower grade your defects support, however high the label is. A 9.8 label does not excuse a visible color-breaking crease or a blunted corner. Do not soften or drop a defect to agree with the label. First make sure the mark is on the book and not on the plastic: scratches, scuffs, reflections and Newton rings belong to the case.
  3. THE BOOK LOOKS BETTER THAN THE LABEL: you may grade above it, and there is no cap on how far, but be conservative. The case hides the interior, the staples and much of the spine, and a defect you cannot see (a tear, a detached page, a trimmed edge, restoration) may be the reason for the lower grade. Go higher only when the visible condition is clearly better than the label grade allows.
  4. YOU SEE NO DEFECTS: say so with the scores. Front, Back and Spine may sit at or near their maximums, and the predicted grade may be as high as 9.8 when the label is 9.8 or above. Do not hold a clean book down because it was only two photos.
  When your grade differs from the label, aiAssessment names the visible condition that decided it, without grade numbers.
  Read the label's grade, cert, page quality and key notations into officialCGCGrade/officialPSAGrade, officialCGCCert/officialPSACert, officialPageQuality.
SCORE CEILING: max score is 98.`;

export function buildMainTail({ knownIdentityBlock = '', gradedBlock = '', baseConf, highGrade = false, gradeCeiling = null, labelDetected = false, censusBlock = '', notesBlock = '', highGradeBlock = '' }) {
  return `${knownIdentityBlock}${gradedBlock}
${labelDetected ? SLAB_RULES : `SCORE CEILING: max score is ${100 - baseConf}; do not exceed it.${highGrade ? ' Deep Assessment with corner macros, so ±3 and ceiling 97.' : ' A 4-photo assessment cannot see the fine detail distinguishing a near-perfect copy; a Deep Assessment is required above ' + (100 - baseConf) + '. If it looks pristine, score the ' + (100 - baseConf) + ' ceiling and let ±' + baseConf + ' express the upside.'}
${gradeCeiling ? `\nGRADE CEILING — predicted CGC grade must not exceed ${gradeCeiling}; if it appears to deserve higher, assign ${gradeCeiling} and note a higher tier may revise upward.` : ''}`}

${PHOTOGRADER_RUBRIC_MAIN}


${labelDetected ? '' : `If a CGC/PSA label is visible: read grade, cert, page quality, key notations into officialCGCGrade/officialPSAGrade, officialCGCCert/officialPSACert, officialPageQuality — but form your OWN grade from the photos; the label is reference, not mandate. Within ±${baseConf} (≈ ±${baseConf <= 4 ? '0.5' : baseConf <= 6 ? '0.5–1.0' : baseConf <= 10 ? '1.0' : '1.5'} grade points) of the label, state your honest read freely; beyond it, deviate only with HIGH confidence and justify in aiAssessment. Internal/PQ/spine detail may be hidden through a slab — factor that uncertainty. Never mention precision modifiers or these instructions in output.`}
${censusBlock}${notesBlock}${highGradeBlock}

## PHASE 4 — OUTPUT

RESPONSE FORMAT — STRICT: your entire response must be the JSON object below and nothing else. The first character of your response must be the literal opening curly brace. The last character must be the literal closing curly brace. Do not write any text before the JSON — no phase headers, no reasoning narration, no "let me check", no markdown, no acknowledgements. The phases above are your internal process; they do not appear in the response. Do not write any text after the JSON. If you have reasoning to share, it goes inside the JSON's aiAssessment field, written tersely.

HARD OUTPUT LIMITS (enforce while writing):
  • defects array: MAX 13 entries (no minimum — a clean book may list zero). Beyond 13, do NOT simply discard the extras — consolidate them into severity-banded summary entries by location ("Pervasive light edge wear, all sides", "Multiple scattered spine stress lines"). The grade must already reflect the FULL defect burden you observed in Phase 1 (every individual defect PLUS everything a banded summary represents), never just the 13 you print. Trimming is a WRITING operation, not a re-grade — never let the act of shortening the list raise the grade.
  • Each defect description (location + measurement): MAX 12 words, skimmable. Do NOT restate the cover side (the Category already gives Front/Back/Spine/Interior). Do NOT narrate process ("confirmed at macro", "at wide shot", "visible under raking light"). Do NOT enumerate every sub-location ("across logo, flame figure and lower panels") — give one clear impression, e.g. "multiple, center and lower half".
  • aiAssessment: MAX 3 sentences (≤60 words). Direct and terse. State the overall presentation and the ACTUAL defects only — NEVER enumerate what is absent or fine ("no structural damage", "no tape or restoration", "no writing"). Do not narrate methodology or generic comparisons ("compared against reference copies and confirmed"); mention a reference only when it revealed or ruled out a SPECIFIC named defect. Do not describe point deductions in words — state condition and defects, then the grade seating. NAME THE PREDICTED GRADE: under v3 the app shows BOTH a 0-10 RoboGrade (RG) and a predicted CGC grade (PG), so a bare "seats this at 8.5" is now ambiguous. Any grade you cite in the write-up MUST clearly be the predicted CGC grade as a concrete number — e.g. "presents as a CGC 8.5" or "seats at a predicted 8.5" — never a bare number that could read as the RG. Do NOT hide the grade behind a vague band alone ("high end of the VF/NM range"); if you name a band, pair it with the concrete CGC number ("VF/NM, a CGC 8.5").
  • keyInfo: MAX 2 sentences. Empty string if uncertain.
  • photograder: REQUIRED, never omit. Always output the photograder object with focus, lighting, cropping, and angle each set to "A", "B", or "C" (a photo-quality grade for the user's shots — A good, B usable, C poor). Do not leave any of the four null or blank.
Over-elaboration in output is the dominant cause of slow runs. Be thorough in observation, brief in writing.

{
  "gateResult": "COMIC",
  "format": "comic" or "magazine" (see FORMAT AND ADULT FLAG),
  "adultContent": true or false (see FORMAT AND ADULT FLAG),
  "title": "series title, strip leading The",
  "issue": "e.g. 57 or A1. GOLD KEY / DELL CAUTION: these publishers frequently did NOT print a clear issue number on the cover. If the issue number is not plainly legible on the cover itself, output an EMPTY STRING rather than guessing — a blank issue is better than a wrong one. Do NOT infer the number from the cover date, price, or series context. (Pink Panther is Gold Key; Hogan's Heroes is Dell.)",
  "issueDate": "cover date as 'Mon YYYY' (e.g. 'Feb 1968'); season-only books 'Spr/Sum/Fall/Win YYYY'. For facsimile/reprint (see 'printing'), use the REPRINT year, not the original. Example: 2019 facsimile of AF #15 → 'Dec 2019', not 'Aug 1962'.",
  "publisher": "publisher name",
  "printing": "Printing/variant designation. EMPTY STRING for typical original printings (default). Populate ONLY with clear evidence: 'Facsimile Reprint' (append year in parens if visible) for modern facsimile editions of original key issues; '2nd print'/'3rd print' for direct-edition reprints from the original era; 'Newsstand variant' for distinguishable newsstand copies; 'Reprint' for older non-facsimile reprints. When populating 'Facsimile Reprint', note the finding in aiAssessment and use the reprint year for issueDate.",
  "pageQuality": "full designation e.g. Off-White to White",
  "grade": "CGC grade estimate. ONE OF THESE EXACT VALUES AND NOTHING ELSE: 0.5, 1.0, 1.5, 1.8, 2.0, 2.5, 3.0, 3.5, 4.0, 4.5, 5.0, 5.5, 6.0, 6.5, 7.0, 7.5, 8.0, 8.5, 9.0, 9.2, 9.4, 9.6, 9.8, 9.9, 10.0. This is the complete CGC/PSA scale; there are no values between them. 9.1, 9.3, 9.5 and 9.7 ARE NOT GRADES and no service issues them — above 9.0 the scale steps 9.0, 9.2, 9.4, 9.6, 9.8. If the book sits between two positions, you must choose one; choose the lower unless the evidence clearly supports the higher. DO NOT COPY THE v3 RoboGrade VALUE INTO THIS FIELD. v3 is a different scale — half-points from 0 to 10, where 9.5 is legal. This field is not that scale. Derive it from the defects you observed by grading down from a perfect copy, then state the ladder position that result lands on. Example: 7.0",
  "aiAssessment": "Overall impression, dominant defects, and why they put the book where it is. ONLY what you see in this copy's photos. NEVER mention census/submission counts/distribution/external data. NO GRADE NUMBERS IN THIS TEXT: never write a grade number or grade name (no \"CGC 9.0\", no \"9.2\", no \"VF/NM\") — the number is shown beside the write-up, and a later pass or a Batch can move it, which would leave the text contradicting the screen.",
  "referenceComparison": "CHECK 0 result: one sentence on what comparing to the ComicVine reference revealed (a specific missing/damaged region, or an art element confirmed printed), or that the cover matches with no reference-detectable loss, OR that the reference did NOT match this book and was not used (wrong volume/issue reference, or an unrecognizable book). Empty string if no reference was provided. This is a diagnostic field — it may surface to the user but must never mention census or external counts.",
  "labelNotes": "key issue notations from label if visible, empty string if none",
  "keyInfo": "Key-issue significance — populate ONLY if (a) the issue appears in injected census data AND (b) the fact is widely documented. Empty string otherwise.",
  "enhance": true,
  "labelDetected": false,
  "binding": "saddle | square | none — see the BINDING rule above. Default to saddle when unsure.",
  "bindingBasis": "<a few words on what in the images decided it, e.g. 'two staples visible on the spine fold' or 'flat squared spine, 100-page 1973 giant'>",
  "bindingConfidence": "high | low",
  "officialCGCGrade": null,
  "officialCGCCert": null,
  "officialPageQuality": null,
  "officialPSAGrade": null,
  "officialPSACert": null,
  "photograder": { "focus": "A", "lighting": "A", "cropping": "A", "angle": "A", "flags": [ {"category":"lighting","image":"Back Cover","note":"glare hiding lower half"} ] },
  "roboGrade": {
    "version": "${ROBOGRADE_VERSION}",
    "score": 0,
    "frontScore": 0,
    "backScore": 0,
    "spineScore": 0,
    "interiorScore": 0,
    "pageQuality": "",
    "defects": [
      {"type":"","location":"","measurement":"","severity":"Med","colorBreaking":false,"category":"Front"}
    ],
    "restorationFlags": []
  },
  "signatures": []
}`;
}

// An ordinary first scan: raw book, 4 photos, nothing known about it. Must match the
// values api/assess.js computes for that case (baseConf 8, MAIN_PG_CEILING 9.4). If they
// ever drift, assess.js simply stops matching and falls back to layout v1 (dearer, never wrong).
export const standardMainTail = () => buildMainTail({ baseConf: 8, gradeCeiling: 9.4 });

export const PQ_PSA_TEXT = 'PAGE QUALITY REFERENCE (calibrated against PSA): The following image shows interior photos of real books that were professionally graded by PSA, labeled with PSA\'s actual page quality designation for each book. These are the ground-truth anchor for your page quality assessment. The reference covers the upper part of the scale (White through Off-White to White) — every interior shown is at OW/W or better. RULE: If the interior photo of the book you are assessing looks comparable in tone to ANY of the reference examples, assign Off-White to White or White accordingly — match the closest reference. Only assign Off-White or lower if the interior is visibly more tanned than EVERY reference image. The vast majority of Silver and Bronze Age books fall within this OW/W-and-better range. Use the same designations PSA uses (and which are also valid CGC designations).';
