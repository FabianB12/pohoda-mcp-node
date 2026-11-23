/**
 * Card-purchase number series (Ostatní závazky paid by card).
 *
 * The importer reserves the next number of a real POHODA numericalSeries read from
 * the selected accounting unit. Client prefixes differ (PK26, 26PK, PK, ...), so the
 * series is never derived from a hardcoded prefix:
 *
 * - An explicit numberSeriesId and/or numberSeries (prefix) selects that series; it
 *   must still belong to agenda ostatni_zavazky and the VAT-period year.
 * - Otherwise the only eligible commitment series that is clearly a card series is
 *   chosen: card prefix (PK with an optional YY of the period year) and/or a card
 *   name (Platební karta, kartou, card). A series with both signals wins over
 *   one-signal candidates. Several equally plausible series, or none, fail closed.
 *
 * Export fields follow the official numericalSeries.xsd (version_2): id, prefix,
 * number (next counter, max 5 chars), topNumber (highest used, export only), name,
 * agenda (ftr:CRadyAgendaType), period (permanent|yearlong) and year (gYear).
 */

type Fields = Record<string, any>;
const text = (v: unknown): string => v == null ? "" : typeof v === "object" ? text((v as Fields)["#text"]) : String(v).trim();

/** ftr:CRadyAgendaType value of Ostatní závazky. */
export const CARD_SERIES_AGENDA = "ostatni_zavazky";

export type NumberSeriesRow = {
  id: number | undefined;
  prefix: string;
  number: string;
  topNumber: string;
  name: string;
  agenda: string;
  period: string;
  year: string;
};

export type CardSeriesSelector = { year: string; numberSeriesId?: unknown; numberSeries?: unknown };

export type CardSeriesCounter = { key: string; id: number | undefined; prefix: string; next: number; width: number; row: NumberSeriesRow };

export class CardSeriesError extends Error {
  readonly code: string;
  readonly candidates: string[];
  constructor(code: string, message: string, candidates: NumberSeriesRow[] = []) {
    super(candidates.length ? `${message} Candidates: ${candidates.map(describeSeries).join("; ")}.` : message);
    this.name = "CardSeriesError";
    this.code = code;
    this.candidates = candidates.map(describeSeries);
  }
}

export function describeSeries(row: NumberSeriesRow): string {
  const details = [row.id ? `ID ${row.id}` : "", row.name ? `"${row.name}"` : "", row.agenda || "no agenda", row.year || row.period || "no year"].filter(Boolean);
  return `${row.prefix || "(no prefix)"} (${details.join(", ")})`;
}

export function numberSeriesRows(headers: Fields[]): NumberSeriesRow[] {
  return headers.map((h) => {
    const id = Number(text(h.id));
    return {
      id: Number.isSafeInteger(id) && id > 0 ? id : undefined,
      prefix: text(h.prefix), number: text(h.number), topNumber: text(h.topNumber), name: text(h.name),
      agenda: text(h.agenda), period: text(h.period), year: text(h.year)
    };
  });
}

const fold = (value: string): string => value.normalize("NFD").replace(/[̀-ͯ]/g, "").toLowerCase();
const samePrefix = (a: string, b: string): boolean => a.trim().toUpperCase() === b.trim().toUpperCase();

/** PK, PK26, 26PK (optionally separated) for the period's two-digit year. */
export function isCardPrefix(prefix: string, yy: string): boolean {
  return new RegExp(`^(?:${yy}[-_./]?)?PK(?:[-_./]?${yy})?$`, "i").test(prefix.trim());
}

/** A PK prefix carrying a different two-digit year belongs to another period. */
function cardPrefixOfOtherYear(prefix: string, yy: string): boolean {
  const match = /^(?:(\d{2})[-_./]?)?PK(?:[-_./]?(\d{2}))?$/i.exec(prefix.trim());
  const year = match?.[1] ?? match?.[2];
  return year !== undefined && year !== yy;
}

/** Platební karta, Platby kartou, Karty, Card payments ... (not e.g. "Kartotéka"). */
export function isCardName(name: string): boolean {
  const folded = fold(name);
  return /(^|[^a-z])kart(a|y|u|e|ou|ami|ach|et|ovy|ove|ova|ovou|ovych)(?![a-z])/.test(folded) || /(^|[^a-z])(credit ?)?cards?(?![a-z])/.test(folded);
}

/** Agenda/year eligibility of a series for a card commitment in `year`; undefined when eligible. */
export function seriesIneligibility(row: NumberSeriesRow, year: string): string | undefined {
  if (row.agenda !== CARD_SERIES_AGENDA) return `agenda ${row.agenda || "(missing)"} is not ${CARD_SERIES_AGENDA}`;
  if (row.year) { if (row.year !== year) return `year ${row.year} is not ${year}`; }
  else if (row.period !== "permanent") return `year is missing for a ${row.period || "(unknown period)"} series`;
  if (cardPrefixOfOtherYear(row.prefix, year.slice(2, 4))) return `prefix ${row.prefix} names another year than ${year}`;
  return undefined;
}

function explicitSelector(selector: CardSeriesSelector): { id: number | undefined; prefix: string } {
  const rawId = selector.numberSeriesId;
  let id: number | undefined;
  if (rawId != null && text(rawId) !== "") {
    id = Number(text(rawId));
    if (!Number.isSafeInteger(id) || id <= 0) throw new CardSeriesError("CARD_SERIES_SELECTOR_INVALID", `numberSeriesId ${text(rawId)} is not a positive POHODA series ID.`);
  }
  return { id, prefix: text(selector.numberSeries) };
}

/**
 * The single numericalSeries to number a card commitment for `selector.year`.
 * Throws CardSeriesError (no write has happened) when none or several qualify.
 */
export function selectCardSeries(rows: NumberSeriesRow[], selector: CardSeriesSelector): NumberSeriesRow {
  const year = text(selector.year);
  if (!/^\d{4}$/.test(year)) throw new CardSeriesError("CARD_SERIES_YEAR_REQUIRED", "Card numbering requires the VAT-period year.");
  const yy = year.slice(2, 4);
  const explicit = explicitSelector(selector);
  const eligible = (row: NumberSeriesRow) => seriesIneligibility(row, year) === undefined;
  const label = [explicit.prefix, explicit.id ? `ID ${explicit.id}` : ""].filter(Boolean).join(" / ");

  if (explicit.id !== undefined || explicit.prefix) {
    const named = rows.filter((row) => (explicit.id === undefined || row.id === explicit.id) && (!explicit.prefix || samePrefix(row.prefix, explicit.prefix)));
    if (!named.length) throw new CardSeriesError("CARD_SERIES_NOT_FOUND", `Selected card number series ${label} does not exist in this accounting unit.`, rows.filter((row) => row.agenda === CARD_SERIES_AGENDA));
    const valid = named.filter(eligible);
    if (valid.length === 1) return valid[0]!;
    if (!valid.length) {
      const reasons = named.map((row) => `${describeSeries(row)}: ${seriesIneligibility(row, year)}`).join("; ");
      throw new CardSeriesError("CARD_SERIES_NOT_ELIGIBLE", `Selected card number series ${label} cannot number an Ostatní závazek in ${year}: ${reasons}.`);
    }
    throw new CardSeriesError("CARD_SERIES_AMBIGUOUS", `Selected card number series ${label} matches several eligible series; select it by numberSeriesId.`, valid);
  }

  const candidates = rows.filter(eligible);
  const byPrefix = candidates.filter((row) => isCardPrefix(row.prefix, yy));
  const byName = candidates.filter((row) => isCardName(row.name));
  const both = byPrefix.filter((row) => byName.includes(row));
  if (both.length === 1) return both[0]!;
  if (both.length > 1) throw new CardSeriesError("CARD_SERIES_AMBIGUOUS", `Several card number series qualify for Ostatní závazky ${year}; select one explicitly by numberSeriesId.`, both);
  const either = [...new Set([...byPrefix, ...byName])];
  if (either.length === 1) return either[0]!;
  if (either.length > 1) throw new CardSeriesError("CARD_SERIES_AMBIGUOUS", `Several card number series qualify for Ostatní závazky ${year}; select one explicitly by numberSeriesId.`, either);
  throw new CardSeriesError("CARD_SERIES_NOT_FOUND", `No card number series (prefix PK/PK${yy}/${yy}PK or a card name such as Platební karta) exists for Ostatní závazky ${year} in this accounting unit; select the real series explicitly by numberSeriesId.`, candidates);
}

/**
 * Next free number of a series. Live POHODA exports `number` as the next counter and
 * `topNumber` as the highest number already used (full document number or digits);
 * documents numbered above the counter (e.g. numberRequested) are skipped. The padded
 * width of the configured counter is preserved.
 */
export function seriesCounter(row: NumberSeriesRow): CardSeriesCounter {
  const layout = seriesLayout(row);
  const configured = layout.number;
  const tail = row.topNumber.startsWith(layout.prefix) ? row.topNumber.slice(layout.prefix.length)
    : layout.prefix !== row.prefix && row.topNumber.startsWith(row.year.slice(2)) ? row.topNumber.slice(2) : row.topNumber;
  if (!row.prefix || !/^\d+$/.test(configured) || (tail && !/^\d+$/.test(tail))) {
    throw new CardSeriesError("CARD_SERIES_COUNTER_UNREADABLE", `Cannot determine the next number of card series ${describeSeries(row)} (number ${configured || "(empty)"}, topNumber ${row.topNumber || "(empty)"}); inspect the series.`);
  }
  const next = Math.max(Number(configured), tail ? Number(tail) + 1 : 1);
  if (!Number.isSafeInteger(next) || next <= 0) throw new CardSeriesError("CARD_SERIES_COUNTER_UNREADABLE", `Card series ${describeSeries(row)} has no usable next number.`);
  return { key: row.id ? `id:${row.id}` : `prefix:${row.prefix}`, id: row.id, prefix: layout.prefix, next, width: Math.max(configured.length, tail.length), row };
}

/** Preserve the supported annual PK + YYNNN layout; permanent counters are never split. */
function seriesLayout(row: NumberSeriesRow): { prefix: string; number: string } {
  const yy = row.year.slice(2);
  if (samePrefix(row.prefix, "PK") && row.period === "yearlong" && /^\d{4}$/.test(row.year)
    && /^\d+$/.test(row.number) && row.number.startsWith(yy) && row.number.length > 2) {
    return { prefix: `${row.prefix}${yy}`, number: row.number.slice(2) };
  }
  return { prefix: row.prefix, number: row.number };
}

export function formatSeriesNumber(counter: Pick<CardSeriesCounter, "prefix" | "width">, sequence: number): string {
  return `${counter.prefix}${String(sequence).padStart(counter.width, "0")}`;
}

/**
 * Card sequence (the N of K<N>/VS N) of a number already stored in POHODA. The
 * prefix comes from the unit's own commitment series, never from the current period:
 * restricted to `selected` (the explicit/current card series) when that series
 * produced the number, otherwise exactly one commitment series must own it.
 */
export function storedCardSequence(number: string, rows: NumberSeriesRow[], selected?: NumberSeriesRow, year = ""): number {
  const owns = (row: NumberSeriesRow) => {
    const prefix = seriesLayout(row).prefix;
    return prefix !== "" && number.startsWith(prefix) && /^\d+$/.test(number.slice(prefix.length));
  };
  const sequenceOf = (row: NumberSeriesRow) => {
    const value = Number(number.slice(seriesLayout(row).prefix.length));
    if (!Number.isSafeInteger(value) || value <= 0) throw new CardSeriesError("CARD_NUMBER_UNREADABLE", `Existing card number ${number} has no positive counter after prefix ${row.prefix}.`);
    return value;
  };
  if (!number) throw new CardSeriesError("CARD_NUMBER_UNREADABLE", "The existing card document has no readable document number.");
  if (selected && owns(selected)) return sequenceOf(selected);
  let owners = [...new Map(rows.filter((row) => row.agenda === CARD_SERIES_AGENDA && owns(row)).map((row) => [row.prefix, row])).values()];
  // Overlapping prefixes (PK and PK26) are narrowed to the series valid in the document's year only.
  if (owners.length > 1 && year) {
    const current = owners.filter((row) => seriesIneligibility(row, year) === undefined);
    if (current.length) owners = current;
  }
  if (owners.length === 1) return sequenceOf(owners[0]!);
  if (!owners.length) throw new CardSeriesError("CARD_NUMBER_UNREADABLE", `Existing card number ${number} does not belong to any Ostatní závazky number series of this accounting unit.`);
  throw new CardSeriesError("CARD_NUMBER_AMBIGUOUS", `Existing card number ${number} fits several Ostatní závazky number series; select the series explicitly by numberSeriesId.`, owners);
}
