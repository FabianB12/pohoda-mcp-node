import { describe, expect, it } from "vitest";
import { CardSeriesError, isCardName, numberSeriesRows, selectCardSeries, seriesCounter, storedCardSequence, formatSeriesNumber, type NumberSeriesRow } from "../src/mcp/card-series.js";
import { ExpenseImporter } from "../src/mcp/expense-import.js";
import { PohodaClient } from "../src/pohoda/client.js";
import type { CliXmlJobResult, XmlTransport } from "../src/pohoda/transport.js";

/** numericalSeriesHeader rows as exported (official numericalSeries.xsd fields). */
const series = (fields: Partial<Record<keyof NumberSeriesRow, string | number>>) => ({
  agenda: "ostatni_zavazky", period: "yearlong", year: "2026", number: "0001", ...fields
});
const rows = (...headers: Record<string, unknown>[]) => numberSeriesRows(headers);
const select = (list: NumberSeriesRow[], extra: Record<string, unknown> = {}) => selectCardSeries(list, { year: "2026", ...extra });
const failure = (fn: () => unknown): CardSeriesError => {
  try { fn(); } catch (error) { if (error instanceof CardSeriesError) return error; throw error; }
  throw new Error("expected CardSeriesError");
};

/** A realistic codebook: card series plus unrelated series of the same unit. */
const unrelated = [
  series({ id: 10, prefix: "26FV", name: "Vydané faktury", agenda: "vydane_faktury" }),
  series({ id: 11, prefix: "26PF", name: "Přijaté faktury", agenda: "prijate_faktury" }),
  series({ id: 12, prefix: "26OZ", name: "Ostatní závazky" }),
  series({ id: 13, prefix: "26PK", name: "Platební karta", year: "2025" }),
  series({ id: 14, prefix: "PK", name: "Platební karta", agenda: "pokladna" })
];

describe("card number series selection", () => {
  it("selects the unit's 26PK Platební karta series (not a hardcoded PK26) among unrelated series", () => {
    expect(select(rows(...unrelated, series({ id: 194, prefix: "26PK", name: "Platební karta" })))).toMatchObject({ id: 194, prefix: "26PK" });
  });

  it("still selects a PK26 series, also without a name", () => {
    expect(select(rows(...unrelated, series({ id: 20, prefix: "PK26" })))).toMatchObject({ id: 20, prefix: "PK26" });
    expect(select(rows(series({ id: 21, prefix: "PK-26", name: "Karty" })))).toMatchObject({ id: 21 });
  });

  it("selects a card series identified only by its name, and a permanent PK series", () => {
    expect(select(rows(...unrelated, series({ id: 30, prefix: "KA", name: "Platby kartou" })))).toMatchObject({ id: 30, prefix: "KA" });
    expect(select(rows(...unrelated, series({ id: 31, prefix: "PK", period: "permanent", year: "" })))).toMatchObject({ id: 31 });
    expect(isCardName("Kartotéka")).toBe(false);
    expect(isCardName("Credit card")).toBe(true);
  });

  it("uses an explicit numberSeriesId or prefix as a unit-specific selector, validated for agenda and year", () => {
    const list = rows(...unrelated, series({ id: 194, prefix: "26PK", name: "Platební karta" }), series({ id: 40, prefix: "BK26", name: "Firemní účet" }));
    expect(select(list, { numberSeriesId: 40 })).toMatchObject({ id: 40, prefix: "BK26" });
    expect(select(list, { numberSeries: "bk26" })).toMatchObject({ id: 40 });
    expect(select(list, { numberSeriesId: "194", numberSeries: "26PK" })).toMatchObject({ id: 194 });
    // 26PK exists for 2025 (ID 13) and 2026 (ID 194): the prefix resolves to the 2026 series.
    expect(select(list, { numberSeries: "26PK" })).toMatchObject({ id: 194 });
    expect(failure(() => select(list, { numberSeriesId: 10 })).code).toBe("CARD_SERIES_NOT_ELIGIBLE");
    expect(failure(() => select(list, { numberSeriesId: 13 })).message).toMatch(/year 2025 is not 2026/);
    expect(failure(() => select(list, { numberSeriesId: 14 })).message).toMatch(/agenda pokladna is not ostatni_zavazky/);
    expect(failure(() => select(list, { numberSeriesId: 194, numberSeries: "BK26" })).code).toBe("CARD_SERIES_NOT_FOUND");
    expect(failure(() => select(list, { numberSeriesId: 999 })).code).toBe("CARD_SERIES_NOT_FOUND");
    expect(failure(() => select(list, { numberSeriesId: -3 })).code).toBe("CARD_SERIES_SELECTOR_INVALID");
  });

  it("never chooses between several card series and names the candidates", () => {
    const both = failure(() => select(rows(series({ id: 1, prefix: "PK26", name: "Platební karta" }), series({ id: 2, prefix: "26PK", name: "Platební karta" }))));
    expect(both.code).toBe("CARD_SERIES_AMBIGUOUS");
    expect(both.candidates).toEqual([expect.stringContaining("PK26 (ID 1"), expect.stringContaining("26PK (ID 2")]);
    expect(failure(() => select(rows(series({ id: 1, prefix: "PK26" }), series({ id: 2, prefix: "26PK" })))).code).toBe("CARD_SERIES_AMBIGUOUS");
    expect(failure(() => select(rows(series({ id: 1, prefix: "PK26" }), series({ id: 2, prefix: "KA", name: "Karta firemní" })))).code).toBe("CARD_SERIES_AMBIGUOUS");
    // A series with both card signals is preferred to a series with only one.
    expect(select(rows(series({ id: 1, prefix: "PK26", name: "Platební karta" }), series({ id: 2, prefix: "26PK", name: "Ostatní" })))).toMatchObject({ id: 1 });
  });

  it("does not guess an unrelated, other-year or other-agenda series", () => {
    expect(failure(() => select(rows(...unrelated))).code).toBe("CARD_SERIES_NOT_FOUND");
    expect(failure(() => select(rows(series({ id: 5, prefix: "PK25", name: "Platební karta" })))).code).toBe("CARD_SERIES_NOT_FOUND");
    expect(failure(() => select(rows(series({ id: 6, prefix: "26PK", agenda: "prijate_faktury" })))).code).toBe("CARD_SERIES_NOT_FOUND");
    expect(failure(() => select(rows(series({ id: 7, prefix: "PK26", year: "" })))).code).toBe("CARD_SERIES_NOT_FOUND");
    expect(failure(() => select(rows(series({ id: 8, prefix: "26PK", agenda: "" })))).code).toBe("CARD_SERIES_NOT_FOUND");
  });
});

describe("card series counter", () => {
  it("preserves the annual PK + year-in-counter layout without splitting a permanent counter", () => {
    const annual = rows(series({ id: 9, prefix: "PK", number: "26001", topNumber: "PK26007" }))[0]!;
    const counter = seriesCounter(annual);
    expect([counter.next, counter.width, formatSeriesNumber(counter, counter.next)]).toEqual([8, 3, "PK26008"]);
    expect(storedCardSequence("PK26007", [annual], annual, "2026")).toBe(7);
    expect(seriesCounter({ ...annual, topNumber: "26007" }).next).toBe(8);
    const permanent = { ...annual, period: "permanent", year: "" };
    expect(seriesCounter(permanent).next).toBe(26008);
    expect(storedCardSequence("PK26007", [permanent], permanent)).toBe(26007);
  });
  it("continues after the highest used number and keeps the configured padding", () => {
    const [row] = rows(series({ id: 194, prefix: "26PK", number: "0042", topNumber: "26PK0041" }));
    const counter = seriesCounter(row!);
    expect([counter.next, formatSeriesNumber(counter, counter.next)]).toEqual([42, "26PK0042"]);
    expect(seriesCounter(rows(series({ prefix: "26PK", number: "0001", topNumber: "26PK0050" }))[0]!).next).toBe(51);
    expect(seriesCounter(rows(series({ prefix: "PK26", number: "001", topNumber: "007" }))[0]!).next).toBe(8);
    expect(() => seriesCounter(rows(series({ prefix: "26PK", number: "0001", topNumber: "PK26007" }))[0]!)).toThrow(/Cannot determine the next number/);
  });

  it("reads the counter of a stored number through the unit's own series", () => {
    const list = rows(series({ id: 194, prefix: "26PK", name: "Platební karta" }), series({ id: 9, prefix: "26OZ" }));
    expect(storedCardSequence("26PK0042", list)).toBe(42);
    expect(storedCardSequence("PK26007", rows(series({ prefix: "PK26" })))).toBe(7);
    const overlapping = rows(series({ id: 1, prefix: "PK", period: "permanent", year: "" }), series({ id: 2, prefix: "PK26" }));
    expect(failure(() => storedCardSequence("PK26007", overlapping, undefined, "2026")).code).toBe("CARD_NUMBER_AMBIGUOUS");
    expect(storedCardSequence("PK26007", overlapping, overlapping[1], "2026")).toBe(7);
    expect(failure(() => storedCardSequence("XY0001", list)).code).toBe("CARD_NUMBER_UNREADABLE");
  });
});

// --- ExpenseImporter against a fake POHODA unit with a configurable series codebook ---

const result = (items: any[]) => ({ isOk: () => true, items, toArray: () => ({ state: "ok", items }) });
const item = (data: any) => ({ state: "ok", data, isOk: () => true });
const card = (source: string, extra: Record<string, unknown> = {}) => ({
  tool: "create_other_liability" as const, requestId: source, items: [],
  header: { sourceType: "manual", type: "commitment", cardPayment: true, taxMode: "taxable", classificationVAT: "PD", vatPeriod: "2026-11", date: "2026-11-03", dateTax: "2026-11-03",
    sourceDocumentNumber: source, partnerId: 7, partnerName: "Supplier", text: "Materiál", priceHigh: "100.00", priceHighVAT: "21.00", priceHighSum: "121.00", total: "121.00", ...extra }
});
const large = { priceHigh: "10000.00", priceHighVAT: "2100.00", priceHighSum: "12100.00", total: "12100.00", sourceSymVar: "991" };

class SeriesUnit {
  documents: any[] = [];
  writes: any[][] = [];
  seriesReads = 0;
  failOnce = new Set<string>();
  contact = { addressbookHeader: { id: "7", p1: "true", identity: { address: { company: "Supplier", ico: "25596641" } } } };
  constructor(public series: Record<string, unknown>[]) {}
  getDatabase() { return "12345678_2026.mdb"; }
  /** topNumber follows the documents actually stored in each series. */
  private exportedSeries() {
    return this.series.map((row) => {
      const prefix = String(row.prefix), used = this.documents.map((d) => String(d.invoiceHeader.number.numberRequested)).filter((n) => n.startsWith(prefix) && /^\d+$/.test(n.slice(prefix.length)));
      const top = used.sort((a, b) => Number(a.slice(prefix.length)) - Number(b.slice(prefix.length))).pop() ?? row.topNumber;
      return { numericalSeriesHeader: { ...row, ...(top ? { topNumber: top } : {}) } };
    });
  }
  async listRecords(agenda: string) {
    if (agenda === "addressbook") return result([item({ addressbook: [this.contact] })]);
    expect(agenda).toBe("numericalSeries");
    this.seriesReads++;
    return result([item({ numericalSeries: this.exportedSeries() })]);
  }
  async listRecordsBatch(requests: any[]) {
    return result(requests.map((request) => {
      if (request.agenda === "addressbook") return item({ addressbook: [this.contact] });
      if (request.agenda === "voucher") return item({ voucher: [] });
      let found = this.documents.filter((d) => !request.subType || d.invoiceHeader.type === request.subType);
      if (request.filter?.id) found = found.filter((d) => d.invoiceHeader.id === request.filter.id);
      if (request.options?.idFrom) found = found.filter((d) => d.invoiceHeader.id >= request.options.idFrom);
      return item({ invoice: structuredClone(found) });
    }));
  }
  async writeBatch(operations: any[], packId = "") {
    this.writes.push(structuredClone(operations));
    return result(operations.map((op, index) => {
      if (this.failOnce.delete(op.header.sourceDocumentNumber)) return { state: "error", data: {}, isOk: () => false, id: `${packId}-${index + 1}` };
      const h = op.header, id = this.documents.length + 1, home: any = {};
      for (const key of ["priceHigh", "priceHighVAT", "priceHighSum"]) if (h[key] !== undefined) home[key] = h[key];
      this.documents.push({ invoiceHeader: { ...h, id, number: { numberRequested: h.number }, extId: undefined, partnerIdentity: { id: h.partnerId, address: this.contact.addressbookHeader.identity.address }, classificationVAT: { ids: h.classificationVAT }, paymentType: { paymentType: h.paymentType } }, invoiceSummary: { homeCurrency: home } });
      return { ...item({ producedDetails: { id: String(id) } }), id: `${packId}-${index + 1}` };
    }));
  }
}

const stored = (unit: SeriesUnit) => unit.documents.map((d) => [d.invoiceHeader.number.numberRequested, d.invoiceHeader.originalDocument, d.invoiceHeader.symVar ?? ""]);
const documentWrites = (unit: SeriesUnit) => unit.writes.flat().filter((op) => op.tool === "create_other_liability");

describe("ExpenseImporter card numbering from the live series", () => {
  const revital = () => [...unrelated, series({ id: 194, prefix: "26PK", name: "Platební karta", number: "0042", topNumber: "26PK0041" })];

  it("numbers interleaved small and large cards from a 26PK series and keeps the series continuous", async () => {
    const unit = new SeriesUnit(revital());
    const out = await new ExpenseImporter(unit as any, null).run([card("A"), card("B", large), card("C")], "cards-26pk", {});
    expect(out.ok).toBe(true);
    expect(stored(unit)).toEqual([["26PK0042", "K42", "42"], ["26PK0043", "B", "991"], ["26PK0044", "K44", "44"]]);
    // The requested number travels with the real series reference; the XML builder sends only numberRequested.
    expect(documentWrites(unit).map((op) => [op.header.number, op.header.numberSeries, op.header.numberSeriesId])).toEqual([
      ["26PK0042", "26PK", 194], ["26PK0043", "26PK", 194], ["26PK0044", "26PK", 194]
    ]);
  });

  it("uses an explicit numberSeriesId when the unit has several card series", async () => {
    const unit = new SeriesUnit([...revital(), series({ id: 195, prefix: "PK26", name: "Platební karta", number: "001" })]);
    await expect(new ExpenseImporter(unit as any, null).run([card("A")], "ambiguous", {})).rejects.toThrow(/Several card number series.*26PK \(ID 194.*PK26 \(ID 195/);
    expect(unit.writes).toHaveLength(0);
    const out = await new ExpenseImporter(unit as any, null).run([card("A", { numberSeriesId: 195 })], "explicit", {});
    expect(out.ok).toBe(true);
    expect(stored(unit)).toEqual([["PK26001", "K1", "1"]]);
  });

  it("rejects an explicit series of another agenda or year before any write", async () => {
    const unit = new SeriesUnit(revital());
    await expect(new ExpenseImporter(unit as any, null).run([card("A", { numberSeriesId: 11 })], "agenda", {})).rejects.toThrow(/agenda prijate_faktury is not ostatni_zavazky/);
    await expect(new ExpenseImporter(unit as any, null).run([card("A", { numberSeriesId: 13 })], "year", {})).rejects.toThrow(/year 2025 is not 2026/);
    await expect(new ExpenseImporter(new SeriesUnit(unrelated) as any, null).run([card("A")], "none", {})).rejects.toThrow(/No card number series/);
    expect(unit.writes).toHaveLength(0);
  });

  it("keeps created 26PK numbers on a partial retry and gives the failed card the next free number", async () => {
    const unit = new SeriesUnit(revital()); unit.failOnce.add("B");
    const importer = new ExpenseImporter(unit as any, null);
    const cards = [card("A"), card("B"), card("C", large)];
    const first = await importer.run(cards, "partial-26pk", {});
    expect(first.results.map((r: any) => r.created)).toEqual([true, false, true]);
    const second = await importer.run(cards, "partial-26pk", {});
    expect(second.ok).toBe(true);
    expect(second.results.map((r: any) => [r.state, r.verified])).toEqual([["already_exists", true], ["ok", true], ["already_exists", true]]);
    expect(stored(unit)).toEqual([["26PK0042", "K42", "42"], ["26PK0044", "C", "991"], ["26PK0045", "K45", "45"]]);
    expect(documentWrites(unit).map((op) => op.header.sourceDocumentNumber)).toEqual(["A", "B", "C", "B"]);
  });

  it("verifies existing card records by their stored number even when no new card is numbered", async () => {
    const unit = new SeriesUnit(revital());
    const importer = new ExpenseImporter(unit as any, null);
    await importer.run([card("A")], "once", {});
    const again = await importer.run([card("A")], "again", {});
    expect(again.results[0]).toMatchObject({ state: "already_exists", verified: true, differences: [] });
    expect(documentWrites(unit)).toHaveLength(1);
  });

  it("does not ignore an invalid explicit selector on a verify-only retry", async () => {
    const unit = new SeriesUnit(revital());
    const importer = new ExpenseImporter(unit as any, null);
    await importer.run([card("A")], "once", {});
    await expect(importer.run([card("A", { numberSeriesId: 11 })], "again", {})).rejects.toThrow(/agenda prijate_faktury/);
    expect(documentWrites(unit)).toHaveLength(1);
  });
});

describe("requested card number XML", () => {
  class Transport implements XmlTransport {
    calls: string[] = [];
    async exchange(xml: string, database: string): Promise<CliXmlJobResult> {
      this.calls.push(xml);
      return { xml: '<rsp:responsePack state="ok" xmlns:rsp="http://www.stormware.cz/schema/version_2/response.xsd"><rsp:responsePackItem id="i1" state="ok"/></rsp:responsePack>', jobId: "job", database, jobDir: "/tmp/job", queueWaitMs: 0, processSlotWaitMs: 0, durationMs: 1, exitCode: 0, jobRetained: false };
    }
    status() { return {}; }
  }

  it("sends a 26PK number without series references so POHODA honors it", async () => {
    const transport = new Transport();
    const client = new PohodaClient({ transport, ico: "12345678", database: "Db" });
    await client.createOtherLiability({ text: "Materiál", vatPeriod: "2026-11", taxMode: "taxable", classificationVAT: "PD", date: "2026-11-03", dateKHDPH: "2026-11-03", cardPayment: true,
      number: "26PK0042", numberSeries: "26PK", numberSeriesId: 194, cardSequence: 42, originalDocument: "UCT-1", priceHigh: 100, priceHighVAT: 21, total: 121 }, [], "card-26pk", "Db");
    const xml = transport.calls[0] ?? "";
    expect(xml).toContain('<inv:number><typ:numberRequested checkDuplicity="true">26PK0042</typ:numberRequested></inv:number>');
    expect(xml).toContain("<inv:originalDocument>K42</inv:originalDocument>");
    expect(xml).toContain("<inv:symVar>42</inv:symVar>");
    const number = /<inv:number>([^]*?)<\/inv:number>/.exec(xml)?.[1] ?? "";
    expect(number).not.toMatch(/<typ:(ids|id)>/);
  });
});
