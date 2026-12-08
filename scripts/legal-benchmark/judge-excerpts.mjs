// Judge excerpts often drop Markdown emphasis that the report carries, for example
// `Schedule 3.12 (Customers): Discloses` for `**Schedule 3.12 (Customers):** Discloses`.
// The pinned scorer compares excerpts against the report exactly, so such a verdict
// is refused although every word matches. Before grading, each judge excerpt that is
// not already in the report is re-anchored to the exact report span it matches once
// emphasis markers are ignored. Only `*` runs that hug a word on one side are
// emphasis; a `*` with spaces on both sides (`2 * 3`) or inside a word or number on
// both sides (`2*3`) stays literal. Words, numbers, punctuation and their order must
// match exactly, and the span must start and end on whole tokens. The pinned scorer
// then checks the anchored span against the report with its own rules.

export const excerptAnchoringRevision = 'emphasis-tolerant-v1';

const WORD = /[\p{L}\p{M}\p{N}\p{Pc}]/u;
const SPACE = /\s/u;
const isWord = (char) => char !== undefined && WORD.test(char);
const isSpace = (char) => char === undefined || SPACE.test(char);

/** `text` without emphasis markers and with whitespace folded; `map[i]` is each kept character's index in `text`. */
export function projectEmphasis(text) {
  let out = '';
  const map = [];
  for (let i = 0; i < text.length;) {
    const char = text[i];
    if (SPACE.test(char)) {
      let j = i;
      while (j < text.length && SPACE.test(text[j])) j++;
      if (out && !out.endsWith(' ')) {
        out += ' ';
        map.push(i);
      }
      i = j;
      continue;
    }
    if (char === '*') {
      let j = i;
      while (text[j] === '*') j++;
      const before = text[i - 1];
      const after = text[j];
      const literal = j - i > 3 || (isSpace(before) && isSpace(after)) || (isWord(before) && isWord(after));
      if (literal) {
        for (; i < j; i++) {
          out += '*';
          map.push(i);
        }
      }
      i = j;
      continue;
    }
    out += char;
    map.push(i);
    i++;
  }
  if (out.endsWith(' ')) {
    out = out.slice(0, -1);
    map.pop();
  }
  return { text: out, map };
}

const fold = (text) => text.replace(/\s+/gu, ' ').trim();

const DIGIT = /\p{Nd}/u;
const isDigit = (char) => char !== undefined && DIGIT.test(char);
/** Does the token at `edge` continue into `next` (and `beyond`)? `5` + `,000`, `well` + `-known`, `don` + `'t`. */
function continues(edge, next, beyond) {
  if (isWord(edge) && isWord(next)) return true;
  if (isDigit(edge) && /[.,/]/u.test(next ?? '') && isDigit(beyond)) return true;
  return isWord(edge) && /[-'\u2019\u2010\u2011]/u.test(next ?? '') && isWord(beyond);
}

function wholeTokenAt(haystack, start, end) {
  return !continues(haystack[start], haystack[start - 1], haystack[start - 2]) &&
    !continues(haystack[end - 1], haystack[end], haystack[end + 1]);
}

function occursWhole(haystack, needle) {
  for (let at = haystack.indexOf(needle); at !== -1; at = haystack.indexOf(needle, at + 1)) {
    if (wholeTokenAt(haystack, at, at + needle.length)) return true;
  }
  return false;
}

/** The excerpt itself when the report already contains it, else the emphasis-tolerant report span, else the excerpt unchanged. */
export function anchorExcerpt(report, excerpt) {
  if (typeof report !== 'string' || typeof excerpt !== 'string') return excerpt;
  const needle = fold(excerpt);
  if (!needle || occursWhole(fold(report), needle)) return excerpt;
  const projected = projectEmphasis(report);
  const target = projectEmphasis(excerpt).text;
  if (!target) return excerpt;
  for (let at = projected.text.indexOf(target); at !== -1; at = projected.text.indexOf(target, at + 1)) {
    const end = at + target.length;
    if (!wholeTokenAt(projected.text, at, end)) continue;
    return report.slice(projected.map[at], projected.map[end - 1] + 1);
  }
  return excerpt;
}

/** A copy of the judge verdict with report excerpts re-anchored, and how many changed. */
export function anchorVerdictExcerpts(report, verdict) {
  let anchored = 0;
  const anchor = (value) => {
    const span = anchorExcerpt(report, value);
    if (span !== value) anchored++;
    return span;
  };
  const list = (items, key) => Array.isArray(items)
    ? items.map((item) => item && typeof item === 'object' && typeof item[key] === 'string'
      ? { ...item, [key]: anchor(item[key]) } : item)
    : items;
  const copy = { ...verdict };
  for (const [field, key] of [['issues', 'evidence'], ['unsupported_claims', 'excerpt'], ['additional_source_quotes', 'text']]) {
    if (Object.hasOwn(verdict, field)) copy[field] = list(verdict[field], key);
  }
  return { verdict: copy, anchored };
}
