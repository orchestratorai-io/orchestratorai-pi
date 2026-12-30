/**
 * Periods and rates read from prose, bound to their units, so deterministic
 * guards can compare "eighteen months" with "twelve (12) months" by value.
 * Shared by the partner follow-up findings and the attorney checklist guard.
 */
/**
 * A lookup table with no prototype: prose words index these tables, and a word
 * such as "constructor" must read as absent, not as `Object.prototype`'s own.
 */
const table = <T>(entries: Iterable<readonly [string, T]>): Record<string, T> =>
  Object.assign(Object.create(null) as Record<string, T>, Object.fromEntries(entries));
const NUMBER_WORDS: Record<string, number> = table<number>([
  ..."zero one two three four five six seven eight nine ten eleven twelve thirteen fourteen fifteen sixteen seventeen eighteen nineteen"
    .split(" ").map((word, value) => [word, value]),
  ..."twenty thirty forty fifty sixty seventy eighty ninety".split(" ").map((word, i) => [word, 20 + 10 * i]),
  ["hundred", 100], ["thousand", 1000],
]);
const UNITS: Record<string, string> = table(
  ["day", "week", "month", "year", "quarter", "hour"].flatMap((unit): Array<[string, string]> => [[unit, unit], [unit + "s", unit]]),
);
/**
 * Scale words that multiply the digits before them: "$5 million" is five
 * million, not five, so it cannot pass against "$5 billion". "$5 millions"
 * is five million too. Only whole words count ("millionth" and "bnb" do
 * not), and ambiguous abbreviations ("5m", "5k") are left as written.
 */
const SCALES: Record<string, number> = table<number>([
  ...Object.entries({ thousand: 3, million: 6, billion: 9, trillion: 12 }).flatMap(([w, s]): Array<[string, number]> => [[w, s], [w + "s", s]]),
  ["bn", 9],
]);
/**
 * Abbreviated scales written against the digits of an amount of money:
 * "$5K", "$5M", "$1.5MM", "$5B", "$5bn", "$2T". Only an amount counts, so
 * "5m" (minutes or metres), "5k", "Section 5b" and "$5max" stay as written.
 */
const COMPACT_SCALES: Record<string, number> = table(Object.entries({ k: 3, m: 6, mm: 6, b: 9, bn: 9, t: 12 }));
/** A currency symbol ("$", "€", "₹", "₩"): any one Unicode currency sign makes the number after it an amount of money. */
const CURRENCY_SIGN = /^\p{Sc}$/u;
/**
 * ISO 4217 codes that, written in capitals before the digits ("USD 5M",
 * "EUR5M"), make them an amount of money just as a symbol does. Only a
 * closed list of common codes counts, so "ABC 5M" or "SEC 5M" stays as written.
 * Codes that are also common English or legal words are left out: "TRY 5k"
 * and "SAR 5m" (a suspicious activity report, a stock appreciation right)
 * stay as written.
 */
const CURRENCY_CODES = new Set(
  "USD EUR GBP JPY CHF CAD AUD NZD CNY HKD SGD INR KRW SEK NOK DKK PLN CZK HUF MXN BRL ZAR ILS AED".split(" "),
);
/** Connectors across which a range of money carries its currency to the right bound: "USD 5-10M", "$5 to 10M". */
const MONEY_RANGE = new Set(["-", "\u2014", "to", "through"]);
const RANGE_WORDS = new Set(["to", "through", "or", "and"]);
/** Words that make the number after them a reference ("Clause 4(1)"), not a quantity restated. */
const REFERENCE_WORDS = new Set(["section", "clause", "article", "paragraph", "schedule", "exhibit", "item", "rule"]
  .flatMap((word) => [word, word + "s"]));
/** Units that measure the same thing; a restatement may only compare like with like. */
const dimension = (unit: string) => unit === "percent" ? "rate" : "time";
/**
 * Periods that convert exactly: a year is twelve months and a quarter three,
 * a week is seven days. Nothing else converts: a month is not thirty days, a
 * year is not 365 days, a day is not 24 hours, and a business day is its own
 * unit, so those must be quoted as written.
 */
const EXACT: Record<string, [base: string, factor: number]> = table(Object.entries({
  year: ["month", 12], quarter: ["month", 3], month: ["month", 1], week: ["day", 7], day: ["day", 1],
} as Record<string, [base: string, factor: number]>));
/** A quantity in the unit it converts to exactly ("1 year" is "12 month"), or as written when it converts to none. */
const exact = (value: number, unit: string) => {
  const [base, factor] = EXACT[unit] ?? [unit, 1];
  return { base, amount: Math.round(value * factor * 1e9) / 1e9 };
};
/** Digits times the power of ten their scale word names, shifted in decimal so "2.3 billion" is exact. */
const times = (value: number, scale?: number) => scale ? Number(`${value}e${scale}`) : value;
const key = (value: number, unit: string) => { const { base, amount } = exact(value, unit); return `${amount} ${base}`; };

/** The value of a spelled cardinal such as "one hundred and eighty"; NaN when the words do not form one number. */
export function spelledNumber(words: string): number {
  const parts = words.toLowerCase().split(/[\s\-\u2010-\u2013\u2212]+/).filter(Boolean);
  if (parts.length === 1 && parts[0] === "zero") return 0;
  let total = 0, group = 0, last: "unit" | "teen" | "tens" | "hundred" | "thousand" | "and" | undefined;
  // Each word may follow only the words that can precede it in a cardinal.
  const after = (...allowed: Array<typeof last>) => allowed.includes(last);
  for (const word of parts) {
    const value = NUMBER_WORDS[word];
    if (word === "and") {
      if (!after("hundred", "thousand")) return NaN;
      last = "and";
    } else if (value === undefined || value === 0) {
      return NaN;
    } else if (word === "thousand") {
      if (!after(undefined, "unit", "teen", "tens", "hundred") || total) return NaN;
      total = (group || 1) * 1000;
      group = 0;
      last = "thousand";
    } else if (word === "hundred") {
      // "one thousand one hundred", never "one thousand hundred".
      if (!after(undefined, "unit") || group > 9) return NaN;
      group = (group || 1) * 100;
      last = "hundred";
    } else if (value >= 20) {
      if (!after(undefined, "hundred", "thousand", "and")) return NaN;
      group += value;
      last = "tens";
    } else {
      if (!after(undefined, "hundred", "thousand", "and", ...(value < 10 ? ["tens" as const] : []))) return NaN;
      group += value;
      last = value >= 10 ? "teen" : "unit";
    }
  }
  return last && last !== "and" ? total + group : NaN;
}

/** `at` and `to` are the token's offsets in the text, so spacing and line breaks between tokens can be checked. */
type NumberToken = ({ num: number; percent: boolean } | { word: string } | { mark: string }) & { at: number; to: number };
type Value = {
  values: number[]; spelled: boolean; unit?: string; malformed: boolean; contradiction: boolean; end: number;
  /** The digits restating a unitless spelled number, as in "five (5) million dollars". */
  numeral?: number;
  /** The power of ten a scale word after the digits multiplies them by ("5 million" is 6). */
  scale?: number;
};
/** A quantity read from text; `unit` is normalized ("month", "business day", "percent") when one is attached. */
export type Quantity = { value: number; unit?: string; spelled: boolean; malformed?: boolean; scale?: number };
export type NumberReading = { quantities: Quantity[]; contradictions: number };

function numberTokens(text: string): NumberToken[] {
  // Line wraps, NBSP and Unicode hyphens are spacing; Markdown emphasis is
  // dropped, so "**twenty‐four**\nmonths" reads as "twenty-four months".
  // A blank line ends a phrase. Hyphens, the figure dash, the en dash and the
  // minus sign join compounds and ranges; an em dash or horizontal bar is a
  // clause break ("Phase one — six months"), so it stays a separate mark.
  const normalized = text.replace(/[\u2010-\u2013\u2212]/g, "-");
  const tokens: NumberToken[] = [];
  // A leading-dot decimal (".5%") is half a percent, not five; a dot after a
  // letter or digit ("s.11", "11.5.3") is a reference, not a decimal point.
  const pattern = /(\n[^\S\n]*\n)|((?:\d{1,3}(?:,\d{3})+|\d+)(?:\.\d+)?|(?<![\p{L}\d.])\.\d+)(%)?|(\p{L}+)|[*_]|(\S)/gu;
  for (const match of normalized.matchAll(pattern)) {
    const [whole, paragraph, digits, percent, word, mark] = match;
    const at = match.index, to = at + whole.length;
    if (paragraph) tokens.push({ mark: "\n", at, to });
    else if (digits) tokens.push({ num: Number(digits.replace(/,/g, "")), percent: Boolean(percent), at, to });
    else if (word) tokens.push({ word: word.toLowerCase(), at, to });
    else if (mark) tokens.push({ mark, at, to });
  }
  return tokens;
}

/**
 * Every period and rate in the text, bound to its unit. Spelled words count
 * only with a unit attached ("eighteen months", "thirty days’ notice", "ten
 * percent"), so "one of the parties" is not a number. A spelled range
 * ("twelve to eighteen months") yields both bounds. Words and digits that
 * restate each other ("eighteen (18) months", "18 (eighteen) months",
 * "ten percent (10%)") must agree, as must digits restating digits with the
 * unit named ("15% (10%)", "30 (45) days"); a mismatch counts as a
 * contradiction, and so must a gloss in a unit that converts exactly
 * ("12 months (1 year)" agrees, "12 months (2 years)" does not). "Working
 * days" are business days, and ".5%" is half a percent.
 */
export function readQuantities(text: string): NumberReading {
  const tokens = numberTokens(text);
  const word = (i: number) => { const t = tokens[i]; return t && "word" in t ? t.word : undefined; };
  const mark = (i: number) => { const t = tokens[i]; return t && "mark" in t ? t.mark : undefined; };
  const numberWord = (i: number) => { const w = word(i); return w !== undefined && w in NUMBER_WORDS; };
  // The text between two tokens: whether they touch, and whether a line break separates them.
  const between = (i: number, j: number) => text.slice(tokens[i]?.to ?? 0, tokens[j]?.at ?? text.length);
  // "Section 4", "s. 4", "§ 4": the number at `i` is a reference.
  const reference = (i: number) => REFERENCE_WORDS.has(word(i - 1) ?? "") || mark(i - 1) === "§" ||
    mark(i - 1) === "." && word(i - 2) === "s";

  // A scale word ("million") on the same line, right after the token before it.
  const scaleAt = (i: number) => {
    const w = word(i);
    return w !== undefined && w in SCALES && /^[^\S\n]*$/.test(between(i - 1, i)) ? SCALES[w] : undefined;
  };

  // Whether the token at `i` marks money: a currency symbol, or an ISO code
  // written in capitals ("USD") that is a word of its own. A code joined to an
  // identifier before it ("X_USD", "FOO_USD", "5USD") is part of a name, but
  // brackets and quotes may enclose it ("(USD 5M)", "[USD 5M]", "\"USD 5M\"").
  const currency = (i: number) => {
    const t = tokens[i];
    if (!t) return false;
    if ("mark" in t) return CURRENCY_SIGN.test(t.mark);
    return "word" in t && CURRENCY_CODES.has(text.slice(t.at, t.to)) && !/[\p{L}\p{N}_]/u.test(text[t.at - 1] ?? "");
  };
  // The currency mark right before the digits at `i`, on the same line: "$5", "€ 5", "USD 5", "USD5".
  const currencyAt = (i: number) => currency(i - 1) && /^[^\S\n]*$/.test(between(i - 1, i));
  // The currency mark right after an abbreviated scale touching the digits at
  // `i`, on the same line: "5M USD", "2.5B EUR", "5M€", "5M €". A code must
  // end a word as well as start one ("5M USDX" and "5M USD_X" are names), and
  // a mark that leads digits of its own on the same line ("5m USD 10",
  // "5m €10") belongs to them, so it does not make the number before it money.
  // A reference stays one: "Rule 5k USD" cites a rule.
  const trailingAt = (i: number) => {
    const t = tokens[i], scale = tokens[i + 1], c = tokens[i + 2], next = tokens[i + 3];
    return Boolean(t && "num" in t && !t.percent && !reference(i) && scale && "word" in scale &&
      scale.word in COMPACT_SCALES && scale.at === t.to && c && currency(i + 2) &&
      /^[^\S\n]*$/.test(between(i + 1, i + 2)) &&
      !("word" in c && /[\p{L}\p{N}_]/u.test(text[c.to] ?? "")) &&
      !(next && "num" in next && /^[^\S\n]*$/.test(between(i + 2, i + 3))));
  };
  // A range of money whose currency follows its right bound: "5-10M USD",
  // "5M-10M USD", "5 to 10M EUR", "5–10M GBP". The left bound takes the
  // currency after the range, on the same line. An em dash stays a clause
  // break here, so "Tranche 2 — 5M USD" does not make 2 an amount, and a
  // reference stays one: "Section 5M-10M USD" cites a section.
  const trailingRangeAt = (i: number) => {
    const t = tokens[i];
    if (!t || !("num" in t) || t.percent || reference(i)) return false;
    const s = word(i + 1);
    const j = s !== undefined && s in COMPACT_SCALES && tokens[i + 1]!.at === t.to ? i + 2 : i + 1;
    const connector = word(j) ?? mark(j);
    return connector !== undefined && connector !== "\u2014" && MONEY_RANGE.has(connector) && trailingAt(j + 1) &&
      !between(i, j + 3).includes("\n");
  };
  // An abbreviated scale touching the digits at `i` of an amount of money
  // ("$5M"), and not running on into more digits ("$5M2" is a label).
  // `money` marks a bound of a range of money that takes its currency from
  // the other bound: "USD 5-10M" before the range, "5M-10M USD" after it.
  const compactAt = (i: number, money = false) => {
    const t = tokens[i], w = word(i + 1), next = tokens[i + 2];
    if (!t || !("num" in t) || t.percent || w === undefined || !(w in COMPACT_SCALES) ||
        !(money || currencyAt(i) || trailingAt(i)) || tokens[i + 1]!.at !== t.to ||
        next && "num" in next && next.at === tokens[i + 1]!.to) return;
    return COMPACT_SCALES[w];
  };

  const unitAt = (i: number): { unit: string; end: number } | undefined => {
    let j = mark(i) === "-" ? i + 1 : i;
    let qualifier = "";
    // A working day is a business day; a calendar day is a day.
    if (word(j) === "business" || word(j) === "working" || word(j) === "calendar") {
      qualifier = word(j) === "calendar" ? "" : "business ";
      j += mark(j + 1) === "-" ? 2 : 1;
    }
    const w = word(j);
    if (w && UNITS[w]) return { unit: qualifier + UNITS[w], end: j + 1 };
    if (qualifier) return;
    if (w === "percent") return { unit: "percent", end: j + 1 };
    if (w === "per" && word(j + 1) === "cent") return { unit: "percent", end: j + 2 };
    if (mark(j) === "%") return { unit: "percent", end: j + 1 };
  };

  // A spelled cardinal: number words joined by spaces or hyphens.
  // `hyphens` lists the word positions that follow a hyphen or dash.
  const run = (i: number): { words: string[]; hyphens: number[]; end: number } | undefined => {
    if (!numberWord(i)) return;
    const words = [word(i)!];
    const hyphens: number[] = [];
    let j = i + 1;
    while (numberWord(j) || numberWord(j + 1) && (mark(j) === "-" || word(j) === "and")) {
      if (word(j) === "and") words.push("and");
      else if (numberWord(j)) words.push(word(j)!);
      else hyphens.push(words.length);
      j++;
    }
    return { words, hyphens, end: j };
  };

  // One number as written, with the restatement that may follow in parentheses.
  const value = (i: number, nested = false, money = false): Value | undefined => {
    const t = tokens[i];
    if (t && "num" in t) {
      const result: Value = {
        values: [t.num], spelled: false, unit: t.percent ? "percent" : undefined,
        malformed: false, contradiction: false, end: i + 1,
      };
      if (!nested && mark(i + 1) === "(" && run(i + 2)) {
        const inner = value(i + 2, true)!;
        const innerUnit = unitAt(inner.end);
        const close = innerUnit?.end ?? inner.end;
        // "Phase 1 (six months)" is a label and a period, not a restatement:
        // words restate digits only when the unit sits outside the
        // parentheses or both sides measure the same thing.
        const restates = !innerUnit || Boolean(result.unit && dimension(result.unit) === dimension(innerUnit.unit));
        if (restates && mark(close) === ")") {
          result.contradiction = inner.malformed || inner.values.length !== 1 || inner.values[0] !== t.num ||
            Boolean(result.unit && innerUnit && innerUnit.unit !== result.unit);
          result.unit ??= innerUnit?.unit;
          result.end = close + 1;
        }
      }
      // "30 (45) days": digits restating digits before the unit. A unit must
      // follow on the same line, with no dash between, and a space must come
      // before the parenthesis: "Clause 4(1) days", "Section 4(1)\nDay-to-day"
      // and "Clause 4(1) - Day-to-day" are references, not restatements.
      const numeral = tokens[i + 2];
      if (!nested && mark(i + 1) === "(" && numeral && "num" in numeral && !numeral.percent && !result.unit &&
          mark(i + 3) === ")" && mark(i + 4) !== "-" && unitAt(i + 4) && /^\s+$/.test(between(i, i + 1)) &&
          !between(i, i + 4).includes("\n") && !reference(i)) {
        result.contradiction = numeral.num !== t.num;
        result.end = i + 4;
      }
      const scale = scaleAt(result.end) ?? (result.end === i + 1 ? compactAt(i, money) : undefined);
      if (!nested && !result.unit && scale !== undefined) {
        result.scale = scale;
        result.end++;
      }
      return result;
    }
    const words = run(i);
    if (!words) return;
    const whole = spelledNumber(words.words.join(" "));
    let values = [whole];
    if (Number.isNaN(whole)) {
      // "between two and three years": a range, when each side is a cardinal.
      for (let k = 1; k < words.words.length - 1 && values.length === 1; k++) {
        if (words.words[k] !== "and") continue;
        const low = spelledNumber(words.words.slice(0, k).join(" "));
        const high = spelledNumber(words.words.slice(k + 1).join(" "));
        if (!Number.isNaN(low) && !Number.isNaN(high)) values = [low, high];
      }
      // "twelve–eighteen months", "two-three years": a dashed range, when each
      // side is a cardinal and the bounds ascend.
      for (const k of words.hyphens) {
        if (values.length === 2) break;
        const low = spelledNumber(words.words.slice(0, k).join(" "));
        const high = spelledNumber(words.words.slice(k).join(" "));
        if (!Number.isNaN(low) && !Number.isNaN(high) && low < high) values = [low, high];
      }
    }
    const result: Value = {
      values: values.length === 2 ? values : [whole], spelled: true,
      malformed: values.length === 1 && Number.isNaN(whole), contradiction: false, end: words.end,
    };
    const inner = tokens[words.end + 1];
    if (!nested && mark(words.end) === "(" && inner && "num" in inner) {
      const innerUnit = inner.percent ? { unit: "percent", end: words.end + 2 } : unitAt(words.end + 2);
      const close = innerUnit?.end ?? words.end + 2;
      // "Phase one (6 months)" is a label and a period, not a restatement.
      if (!innerUnit && mark(close) === ")") {
        result.contradiction = result.values.length !== 1 || result.values[0] !== inner.num;
        result.numeral = inner.num;
        result.end = close + 1;
        // "five (5) million dollars": the scale after the numeral applies to it.
        const scale = scaleAt(result.end);
        if (scale !== undefined) { result.scale = scale; result.end++; }
      }
    }
    return result;
  };

  const quantities: Quantity[] = [];
  let contradictions = 0;
  for (let i = 0; i < tokens.length;) {
    const trailingRange = trailingRangeAt(i);
    const first = value(i, false, trailingRange);
    if (!first) { i++; continue; }
    const parts = [first];
    let end = first.end;
    const connector = word(end) ?? mark(end);
    // "$5 to $10 million", "USD 5 to USD 10M": the right bound may repeat the currency.
    const secondAt = currency(end + 1) ? end + 2 : end + 1;
    // "USD 5-10M", "$5 to 10M", "USD 5M—10M": the right bound of a range of
    // money on one line is money too, so its abbreviated scale binds. An em
    // dash is otherwise a clause break, so it joins a range only of money
    // whose right bound is scaled. "5-10M USD", "5 to 10M EUR": a currency
    // after the range makes both bounds money as well.
    const moneyRange = trailingRange || connector !== undefined && MONEY_RANGE.has(connector) && currencyAt(i) &&
      !first.unit && !first.spelled && !between(i, secondAt).includes("\n");
    const ranged = connector && (RANGE_WORDS.has(connector) || connector === "-")
      ? value(secondAt, false, moneyRange) : undefined;
    const dashed = connector === "\u2014" && moneyRange ? value(secondAt, false, true) : undefined;
    const second = ranged ?? (dashed?.scale !== undefined ? dashed : undefined);
    if (second) parts.push(second), end = second.end;
    // "5 to 10 thousand days", "$5 to $10 million": the scale after the range
    // applies to an unscaled left bound in digits, which then shares the unit
    // after the range too, so the left bound is 5,000 days, never 5 days.
    // "5 thousand to 10 thousand days" shares the unit as well, but "$5
    // million to 10 thousand days" does not: an amount of money is not a
    // period. "Section 5 and 10 million" stays a reference and an amount.
    let shared = false;
    if (second) {
      const money = currency(i - 1) || currency(secondAt - 1) || trailingRange || trailingAt(secondAt);
      if (second.scale !== undefined && first.scale === undefined && !first.unit && !first.spelled &&
          !reference(i)) {
        first.scale = second.scale;
        shared = !money;
      } else if (first.scale !== undefined && second.scale !== undefined) {
        shared = !money;
      }
    }

    const after = parts.at(-1)!.unit ? undefined : unitAt(end);
    const unit = after?.unit ?? parts.at(-1)!.unit;
    if (after) end = after.end;
    // "ten percent (10%)", "thirty days (30 days)": a restatement after the
    // unit. A parenthetical in another dimension ("ten percent (six months)")
    // is a separate quantity and is read on its own.
    const restated = unit && mark(end) === "(" && parts.length === 1 && first.values.length === 1
      ? value(end + 1, true) : undefined;
    if (restated) {
      const restatedUnit = restated.unit ? undefined : unitAt(restated.end);
      const close = restatedUnit?.end ?? restated.end;
      const other = restated.unit ?? restatedUnit?.unit;
      // Digits restating digits ("15% (10%)", "30 days (45 days)") must name
      // the unit again on the same line; a bare "(3)" after a rate may be a
      // list number, and "30 days (1 month)" or "48 hours (2 days)" is a
      // gloss in a unit that does not convert, read as a quantity of its own.
      // A gloss in a unit that converts exactly ("12 months (1 year)", "one
      // year (12 months)", "14 days (2 weeks)") is a restatement and must
      // agree once converted; "12 months (2 years)" is a contradiction.
      // Words glossed in digits of a unit that does not convert ("eighteen
      // days (18 months)") still contradict. Both sides compare once scaled:
      // "5 thousand days (5,000 days)" agrees, "5 thousand days (50 days)" does not.
      const converts = Boolean(other && exact(1, other).base === exact(1, unit).base);
      const mixed = restated.spelled !== first.spelled;
      const restates = !other ? mixed
        : converts ? mixed || !between(end - 1, end + 1).includes("\n") : mixed && dimension(other) === dimension(unit);
      if (mark(close) === ")" && restates) {
        if (restated.malformed || restated.values.length !== 1 || (other && !converts) ||
            key(times(restated.values[0], restated.scale), other ?? unit) !==
              key(times(first.values[0], first.scale), unit)) contradictions++;
        end = close + 1;
      }
    }

    for (const part of parts) {
      if (part.contradiction) contradictions++;
      // "$5 million and 5 thousand days": an amount already scaled does not take the unit after the range.
      // "Section 5 to 10 thousand days": a reference is not a period, so the
      // left bound takes neither the scale nor the unit after the range.
      const cited = part === first && parts.length > 1 && !part.unit && reference(i);
      const partUnit = part.unit ??
        (cited || part.scale !== undefined && part !== parts.at(-1) && !shared ? undefined : unit);
      // Spelled words without a unit are ordinary prose, not a number, but
      // the digits restating them still count: "five (5) million dollars" is 5.
      if (part.spelled && !partUnit) {
        if (part.numeral !== undefined) {
          quantities.push({ value: part.numeral, spelled: false, ...(part.scale !== undefined && { scale: part.scale }) });
        }
        continue;
      }
      for (const number of part.values) {
        quantities.push({
          value: number, unit: partUnit, spelled: part.spelled,
          ...(part.malformed && { malformed: true }), ...(part.scale !== undefined && { scale: part.scale }),
        });
      }
    }
    i = Math.max(end, i + 1);
  }
  return { quantities, contradictions };
}

/** Spelled quantities ("eighteen months", "thirty (30) days") as numbers; NaN for a malformed cardinal. */
export function spelledQuantities(text: string): number[] {
  return readQuantities(text).quantities.filter(({ spelled }) => spelled).map(({ value }) => value);
}

/**
 * Every number in the claim must appear in the verified quotes. A number
 * with a unit must appear with the same unit, so an analysis that says
 * "eighteen months" cannot pass against "18 days" or "twelve (12) months",
 * and "ten years" cannot pass against "10%". "10%", "10 percent" and "ten
 * per cent" are the same rate. Periods that convert exactly are the same
 * period: "one year" passes against "twelve (12) months", "two weeks"
 * against "14 days" and "one quarter" against "three months", but "one
 * month" does not pass against "30 days", nor "one day" against "24 hours".
 * A bare number need only appear somewhere.
 * Malformed spelled cardinals and words that contradict their digits, on
 * either side, hold the finding for attorney review.
 */
export function unsupportedNumbers(claim: string, evidence: string): boolean {
  return unsupported(claim, evidence, true);
}

/**
 * Like `unsupportedNumbers`, but only periods and rates must appear in the
 * evidence. Bare numbers ("MSA s.11", "R-1", "$5 million") are left out:
 * an attorney checklist item routinely names references its one quotation
 * does not repeat. A period or rate it states is the term the quotation is
 * there to prove, so "survives eighteen months" cannot pass against "twelve
 * (12) months". Contradictory or malformed numbers still count.
 */
export function unsupportedTerms(claim: string, evidence: string): boolean {
  return unsupported(claim, evidence, false);
}

/**
 * Why `unsupportedTerms` holds a claim, so the attorney is told which side
 * to fix: "quote" when the quotation itself states a period or rate
 * inconsistently ("six (7) years"), "claim" when the claim does, and
 * "missing" when the claim states a period or rate the quotation does not.
 * A problem in the quotation is reported first: it is the source's wording.
 */
export type TermMismatch = "quote" | "claim" | "missing";
export function termMismatch(claim: string, evidence: string): TermMismatch | undefined {
  return termMismatchDetails(claim, evidence)?.kind;
}

export type QuantityMismatch = { kind: "quote" | "claim" }
  | { kind: "missing"; terms: Array<{ value: number; unit?: string }> };

/** The same comparison as termMismatch, with the unmatched values for repair messages. */
export function termMismatchDetails(claim: string, evidence: string): QuantityMismatch | undefined {
  return mismatch(claim, evidence, false);
}

/** The amount a quantity states once its scale word applies, shifted in decimal so "2.3 billion" is exact. */
const scaled = ({ value, scale }: Quantity) => times(value, scale);

const inconsistent = ({ contradictions, quantities }: NumberReading) =>
  contradictions > 0 || quantities.some(({ malformed }) => malformed);

function unsupported(claim: string, evidence: string, bare: boolean): boolean {
  return mismatch(claim, evidence, bare) !== undefined;
}

function mismatch(claim: string, evidence: string, bare: boolean): QuantityMismatch | undefined {
  const stated = readQuantities(claim);
  const quoted = readQuantities(evidence);
  if (inconsistent(quoted)) return { kind: "quote" };
  if (inconsistent(stated)) return { kind: "claim" };
  // Periods compare once converted, so "one year" is supported by "twelve (12) months",
  // and amounts once scaled, so "$1.5 million" is "$1,500,000" and never "$1.5 billion".
  const withUnit = new Set(quoted.quantities.filter(({ unit }) => unit).map(q => key(scaled(q), q.unit!)));
  const anywhere = new Set(quoted.quantities.map(scaled));
  const missing = stated.quantities.filter(q => q.unit ? !withUnit.has(key(scaled(q), q.unit)) : bare && !anywhere.has(scaled(q)));
  if (missing.length) return { kind: "missing", terms: missing.map(q => ({ value: scaled(q), unit: q.unit })) };
}
