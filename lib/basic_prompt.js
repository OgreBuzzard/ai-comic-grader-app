// lib/basic_prompt.js — the BASIC (1-star) assessment prompt, DERIVED FROM MAIN.
// =============================================================================
// WHY THIS IS A LIBRARY FILE AND NOT A COPY OF THE PROMPT
//
// Basic is Main with parts taken out. It is built at run time from the exact text
// Main sends (lib/main_prompt.js -> buildMainPrefix), by applying the edits listed
// in BASIC_EDITS below. So every fix to a Main check - tape, paper loss, colour
// breaks, art-vs-damage - reaches Basic automatically, and Main itself is never
// touched (its cached prefix stays byte-for-byte the same).
//
// Endpoints live in api/ (api/assess_basic.js is the Basic endpoint). Shared code
// that more than one endpoint uses lives in lib/ - this file is used by
// api/assess_basic.js and by api/probe.js (question 'basic', the test tool).
//
// WHAT BASIC IS (Matt, 2026-12-13)
//   Two photos: FRONT and BACK cover. No interior photo, no spine photo, no
//   reference cover. Output: the defect list and the three RoboGrade sub-scores
//   (Front 0-50, Back 0-20, Spine 0-20). The server adds them up for the RG
//   (0-90, so a Basic RG tops out at 9.0). No PG, no page quality, no FMV, no
//   written summary, no binding, no signatures, no restoration notes.
//
// ADAPTING OR ABRIDGING BASIC LATER
//   Add an entry to BASIC_EDITS. Three kinds:
//     remove  - delete from the line starting `from` up to (not including) the
//               line starting `to`.
//     replace - replace the exact text `find` with `repl`.
//     insert  - put `text` on its own line(s) straight after the line starting `after`.
//   Every edit FAILS LOUD: if its marker is not in Main's text (because Main was
//   reworded), buildBasicPrompt() throws and the endpoint refuses to run, rather
//   than quietly sending Basic a prompt that still contains a part it should not.
//   When that happens, fix the marker here in the same change as the Main edit.
import { buildMainPrefix } from './main_prompt.js';

const BASIC_NOTE = `THIS IS A BASIC ASSESSMENT. You have exactly two photos: photo 1 is the FRONT cover, photo 2 is the BACK cover. There is no interior photo, no spine photo and no reference cover. Wherever an instruction below refers to an interior photo, a spine photo, page quality or a reference cover, skip that part. Judge the spine only from the spine edge visible on the two covers (the left edge of the front photo, the right edge of the back photo). You produce the defect list and the three RoboGrade sub-scores - Front, Back and Spine - and nothing else.`;

export const BASIC_EDITS = [
  // Opening: Main derives three grades (RG, CGC, PSA). Basic scores three faces.
  { kind: 'replace', find: 'then derive three independent grades from those observations.',
    repl: 'then score the three RoboGrade faces (Front, Back, Spine) from those observations.' },
  { kind: 'insert', after: 'You are an expert comic book condition analyst.', text: BASIC_NOTE },

  // Basic has no written assessment, so Main's "say it in aiAssessment" asides go.
  { kind: 'replace', find: ' and say so in aiAssessment: the back cover was not photographed.', repl: ': the back cover was not photographed.' },
  { kind: 'replace', find: ' You may mention it in aiAssessment; never as a defect.', repl: ' Never list it as a defect.' },
  { kind: 'replace', find: ', state it in aiAssessment', repl: '' },
  { kind: 'replace', find: ' (mention in aiAssessment if notable)', repl: '' },
  // Image-first: nobody tells Basic the year.
  { kind: 'replace', find: 'You are given the issue year.', repl: 'Read the year from the cover date.' },

  // Phase 1: no reference cover in Basic.
  { kind: 'remove', from: 'CHECK 0 — REFERENCE COMPARISON', to: 'CHECK 1b — TAPE PULL' },
  // Page quality is an interior judgement; Basic has no interior photo.
  { kind: 'remove', from: 'PAGE-QUALITY WORDING —', to: 'DEFECT LOCATIONS —' },
  { kind: 'replace', find: 'best judged from the oblique spine photo.',
    repl: 'with no spine photo, report it only when the spine edge on the covers plainly shows it.' },
  { kind: 'remove', from: 'PAGE QUALITY: phone cameras', to: '## PHASE 2' },

  // Phase 2: RoboGrade only, three faces, no Interior.
  { kind: 'replace', find: '## PHASE 2 — THREE GRADES', repl: '## PHASE 2 — ROBOGRADE' },
  { kind: 'replace', find: 'ROBOGRADE (primary): four integer components summed to final.',
    repl: 'ROBOGRADE: three integer sub-scores. Basic has no Interior sub-score.' },
  { kind: 'replace', find: ' | Interior 0–10 (PQ 1:1 map). Final = sum (0–100).', repl: '' },
  { kind: 'remove', from: '  Interior (10): 1:1 from PQ.', to: 'BOTTOM-OF-SCALE' },
  { kind: 'insert', after: 'BOTTOM-OF-SCALE',
    text: 'BETWEEN TWO BANDS: when a face could sit in either of two adjacent bands, give it the score from the LOWER band.' },
  { kind: 'remove', from: 'SIGNATURES: only an ADDED signature', to: 'SEVERITY WORDS:' },
  { kind: 'remove', from: '      PAGE QUALITY: for a modern glossy-stock book', to: '      STAPLES: a glue-bound' },
  { kind: 'remove', from: 'BINDING — REPORT WHICH OF THREE CONSTRUCTIONS', to: 'DEFECT FIELDS ARE DESCRIPTIVE ONLY' },
  { kind: 'remove', from: 'CRITICAL: final = Front+Back+Spine+Interior exactly.', to: 'CONSOLIDATION:' },
  { kind: 'replace', find: ' Interior: always include one defects entry describing PQ (category Interior), even at full marks.', repl: '' },
  { kind: 'remove', from: 'PAGE QUALITY IN DEFECTS (hard rule)', to: 'COLOR-BREAKING CALIBRATION:' },

  // Phase 3 (CGC tier confirmation, multi-defect CGC ceilings) is Main only.
  // The severity calibration after it stays: it decides High/Med/Low.
  { kind: 'remove', from: '## PHASE 3 — CONFIRMING THE GRADE', to: 'SEVERITY CALIBRATION —' },
  { kind: 'remove', from: '  Page quality is NEVER assigned a severity', to: 'DEFECT NAMING DISCIPLINE' },
];

const BASIC_OUTPUT = `
## PHASE 3 — OUTPUT

RESPONSE FORMAT — STRICT: your entire response must be the JSON object below and nothing else. The first character of your response must be the literal opening curly brace and the last character the literal closing curly brace. No text before or after it, no markdown fences, no commentary. There is no written assessment in a Basic result: do not add one.

HARD OUTPUT LIMITS:
  • defects array: MAX 13 entries (no minimum — a clean book may list zero). Beyond 13, consolidate into severity-banded summary entries by location rather than dropping them.
  • Each defect's location + measurement: MAX 12 words.
  • Every face scored below its maximum must have at least one defect in that category.

{
  "gateResult": "COMIC",
  "format": "comic" or "magazine",
  "adultContent": true or false,
  "title": "series title, strip leading The",
  "issue": "issue number as printed; EMPTY STRING if it is not plainly legible on the cover",
  "issueDate": "cover date as 'Mon YYYY', or EMPTY STRING if not legible",
  "publisher": "publisher name",
  "printing": "EMPTY STRING for an ordinary original printing; 'Facsimile Reprint', '2nd print' etc. only on clear evidence",
  "frontScore": 0,
  "backScore": 0,
  "spineScore": 0,
  "defects": [
    {"type":"","location":"","measurement":"","severity":"Low|Med|High","colorBreaking":false,"category":"Front|Back|Spine"}
  ]
}`;

function lineStartIndex(text, marker, fromIdx = 0) {
  // The marker must begin a line (start of text, or right after a newline).
  let i = text.indexOf(marker, fromIdx);
  while (i !== -1) {
    if (i === 0 || text[i - 1] === '\n') return i;
    i = text.indexOf(marker, i + 1);
  }
  return -1;
}

export function applyBasicEdits(text, edits = BASIC_EDITS) {
  let t = text;
  for (const e of edits) {
    if (e.kind === 'remove') {
      const a = lineStartIndex(t, e.from);
      if (a === -1) throw new Error(`basic_prompt: remove marker not found: "${e.from}"`);
      const b = lineStartIndex(t, e.to, a + e.from.length);
      if (b === -1) throw new Error(`basic_prompt: remove end marker not found after "${e.from}": "${e.to}"`);
      t = t.slice(0, a) + t.slice(b);
    } else if (e.kind === 'replace') {
      const n = t.split(e.find).length - 1;
      if (n !== 1) throw new Error(`basic_prompt: replace text found ${n} times (need exactly 1): "${e.find.slice(0, 60)}"`);
      t = t.replace(e.find, () => e.repl);
    } else if (e.kind === 'insert') {
      const a = lineStartIndex(t, e.after);
      if (a === -1) throw new Error(`basic_prompt: insert marker not found: "${e.after}"`);
      const eol = t.indexOf('\n', a);
      const at = eol === -1 ? t.length : eol;
      t = t.slice(0, at) + '\n\n' + e.text + t.slice(at);
    } else {
      throw new Error('basic_prompt: unknown edit kind ' + e.kind);
    }
  }
  return t;
}

let _cache = null;
// Returns { system, userText }. `system` is the whole Basic system prompt (cache it
// as one block). `userText` goes after the two images in the user turn.
export function buildBasicPrompt() {
  if (_cache) return _cache;
  const system = applyBasicEdits(buildMainPrefix(null)).replace(/\n{3,}/g, '\n\n').trimEnd() + '\n' + BASIC_OUTPUT;
  _cache = { system, userText: 'Photo 1 is the FRONT cover. Photo 2 is the BACK cover. Return the JSON only.' };
  return _cache;
}
