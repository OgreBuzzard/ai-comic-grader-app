// lib/pq_defects.js - v7.05 (Matt, 6th report): a page-quality "defect" must
// read as the designation ("Page quality - Off-White to White"), never as
// "Page quality - interior pages". The model writes a generic location on
// nearly every one ("interior pages" on 35 of the last 200 books), and every
// screen that lists defects formats them itself - the app panel, the app
// lightbox, the summary image, the admin defect table, the admin edit list and
// the admin lightbox. Fixing it one screen at a time is why it kept coming
// back: the next screen (or a new one) printed "type - location" again.
// So the server now cleans the record itself: a generic location is removed,
// the designation goes in `measurement`, and a specific place ("centerfold")
// is kept because it says something.
const GENERIC_LOC = /^(the\s+)?((all|visible|most|first|last)\s+)?((interior|inside|internal)\s*)?(pages?|paper|interior)?$/i;
export function isPageQualityDefect(d) {
  return !!d && /^\s*page[\s-]*quality\b/i.test(String(d.type || ''));
}
export function normalizePageQualityDefects(parsed) {
  const rg = parsed && parsed.roboGrade;
  if (!rg || !Array.isArray(rg.defects)) return parsed;
  const pq = String(rg.pageQuality || (parsed && parsed.pageQuality) || '').trim();
  for (const d of rg.defects) {
    if (!isPageQualityDefect(d)) continue;
    d.type = 'Page quality';
    if (GENERIC_LOC.test(String(d.location || '').trim())) d.location = '';
    if (pq && !String(d.measurement || '').trim()) d.measurement = pq;
  }
  return parsed;
}
