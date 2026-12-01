import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import ExcelJS from "exceljs";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ExpenseImporter } from "../src/mcp/expense-import.js";
import { ExpenseReviewService } from "../src/mcp/expense-review.js";
import { REVIEW_ACTION_LABELS, REVIEW_COLUMNS } from "../src/mcp/review-workbook.js";
import { PohodaClient } from "../src/pohoda/client.js";
import { PdfArchive } from "../src/pohoda/pdf-archive.js";
import { writePagedPdf } from "./support/pdf-fixtures.js";

/**
 * Full path: prepare (real XLSX) -> reviewer edits actions in Excel -> inspect -> approved
 * import through the real ExpenseImporter against a fake POHODA unit. The fake renders every
 * write with the real XML builder so the partnerIdentity sent to POHODA is asserted, not assumed.
 *
 * Reviewed exceptions (Importovat in the approved workbook): an unlinked supplier and a
 * distinct document sharing supplier + number with an existing record. Neither weakens the
 * MCP-ID / PDF-page retry identity, and a recorded success never replaces a fresh scan.
 */

const DB = "12345678_2026.mdb";
const TARGET = { databaseOverride: DB, dataPackIco: "12345678" };
const result = (items: any[]) => ({ isOk: () => items.every((i) => i.state === "ok"), items, toArray: () => ({ state: "ok", items }) });
const item = (data: any) => ({ state: "ok", data, isOk: () => true });
const PRICES = ["priceNone", "priceLow", "priceLowVAT", "priceLowSum", "priceHigh", "priceHighVAT", "priceHighSum", "price3", "price3VAT", "price3Sum"];

class FakePohoda {
  contacts: any[] = [{ addressbookHeader: { id: "7", p1: "true", identity: { address: { company: "Dodavatel s.r.o.", ico: "25596641", dic: "CZ25596641" } } } }];
  invoices: any[] = [];
  writes: any[][] = [];
  xml: string[] = [];
  scans: any[] = [];
  nextId = 1;
  private readonly xmlClient = new PohodaClient({ ico: "12345678", database: DB, transport: { exchange: async (xml: string) => { this.xml.push(xml); throw new Error("captured"); }, status: () => ({}) } as any });
  getDatabase() { return DB; }
  validateWriteBatch(ops: any[]) { this.xmlClient.validateWriteBatch(ops); }
  async listRecords() { return result([item({})]); }
  seed(header: any, home: any) {
    const id = this.nextId++;
    this.invoices.push({ invoiceHeader: { type: "receivedInvoice", invoiceType: "receivedInvoice", ...header, id }, invoiceSummary: { homeCurrency: home } });
    return id;
  }
  async listRecordsBatch(requests: any[], _filter: string, target: any) {
    this.scans.push({ requests: structuredClone(requests), target });
    return result(requests.map((r) => {
      if (r.agenda === "addressbook") return item({ addressbook: structuredClone(this.contacts) });
      if (r.agenda === "voucher") return item({ voucher: [] });
      let docs = this.invoices.filter((d) => !r.subType || d.invoiceHeader.invoiceType === r.subType);
      if (r.filter?.id) docs = docs.filter((d) => d.invoiceHeader.id === r.filter.id);
      if (r.options?.idFrom) docs = docs.filter((d) => d.invoiceHeader.id >= r.options.idFrom);
      return item({ invoice: structuredClone(docs) });
    }));
  }
  async writeBatch(ops: any[], packId: string, target: any) {
    this.writes.push(structuredClone(ops));
    await this.xmlClient.writeBatch(ops, packId, target).catch((error: Error) => { if (error.message !== "captured") throw error; });
    return result(ops.map((op, index) => {
      if (op.tool === "manage_address") throw new Error("reviewed exceptions never create contacts");
      const h = op.header, id = this.nextId++;
      const contact = Number(h.partnerId) > 0 ? this.contacts.find((c) => Number(c.addressbookHeader.id) === Number(h.partnerId)) : undefined;
      const partnerIdentity = contact ? { id: Number(h.partnerId), address: contact.addressbookHeader.identity.address }
        : h.partnerName ? { address: { company: h.partnerName, street: h.partnerStreet, city: h.partnerCity, zip: h.partnerZip, country: h.partnerCountry ? { ids: h.partnerCountry } : undefined } } : undefined;
      const home: any = {};
      for (const key of PRICES) if (h[key] !== undefined) home[key] = h[key];
      if (h.roundingAmount) home.round = { priceRound: h.roundingAmount };
      this.invoices.push({ invoiceHeader: { ...h, id, invoiceType: h.type, number: { numberRequested: `FP26${String(id).padStart(3, "0")}` }, partnerIdentity, classificationVAT: { ids: h.classificationVAT } },
        invoiceSummary: { homeCurrency: home }, attachments: h.sourcePdfArchivePath ? { shortcut: { target: h.sourcePdfArchivePath } } : undefined });
      return { ...item({ producedDetails: { id: String(id) } }), id: `${packId}-${index + 1}` };
    }));
  }
  /** Rendered dataPackItem of the last document write containing the given source number. */
  xmlItemOf(number: string): string {
    const items = this.xml.flatMap((xml) => xml.split(/<dat:dataPackItem\b/).slice(1));
    const found = items.filter((x) => x.includes(`>${number}<`));
    if (!found.length) throw new Error(`no XML for ${number}`);
    return found.at(-1)!;
  }
}

let dir: string, pdf: string, pohoda: FakePohoda, service: ExpenseReviewService;
beforeEach(async () => {
  dir = await mkdtemp(path.join(tmpdir(), "reviewed-exceptions-"));
  pdf = path.join(dir, "batch.pdf");
  await writePagedPdf(pdf, 6, "batch");
  pohoda = new FakePohoda();
  const importer = new ExpenseImporter(pohoda as any, null, new PdfArchive({ rootDir: path.join(dir, "archive") }));
  service = new ExpenseReviewService({ client: pohoda as any, importer, directory: path.join(dir, "reviews") });
});
afterEach(async () => { await rm(dir, { recursive: true, force: true }); });

const invoice = (rowId: string, data: any) => ({ requestId: rowId, tool: "create_invoice" as const, data: {
  type: "receivedInvoice", taxMode: "taxable", classificationVAT: "PD", text: "Materiál", sourcePdfPath: pdf, ...data
} });
const SUPPLIER = { partnerIco: "25596641", partnerName: "Dodavatel s.r.o." };
const amounts = (base: number) => ({ priceHigh: base.toFixed(2), priceHighVAT: (base * 0.21).toFixed(2), total: (base * 1.21).toFixed(2) });

async function setActions(workbookPath: string, actions: Record<string, string>) {
  const wb = new ExcelJS.Workbook(); await wb.xlsx.readFile(workbookPath);
  const sheet = wb.getWorksheet("Doklady")!;
  const actionColumn = REVIEW_COLUMNS.findIndex((c) => c.key === "action") + 1;
  for (const [rowId, action] of Object.entries(actions)) {
    let found = false;
    for (let r = 3; r <= sheet.rowCount; r++) if (sheet.getCell(r, 1).value === rowId) { sheet.getCell(r, actionColumn).value = action; found = true; }
    if (!found) throw new Error(`row ${rowId} not in workbook`);
  }
  await wb.xlsx.writeFile(workbookPath);
}
const approve = async (reviewId: string) => {
  const inspected = await service.inspect({ reviewId });
  return { inspected, imported: await service.importReviewed({ reviewId, expectedWorkbookSha256: inspected.workbookSha256, approved: true, target: TARGET, databaseId: DB }) };
};
const IMPORT = REVIEW_ACTION_LABELS.import;
const docWrites = () => pohoda.writes.flat().filter((op) => op.tool === "create_invoice");

describe("reviewed exceptions: full XLSX -> importer", () => {
  it("imports unlinked suppliers and a distinct same-number document only after Importovat, in workbook order, and re-checks POHODA on every rerun", async () => {
    // Existing FP26077 (entered by hand): same supplier and number, different total and date.
    const fp26077 = pohoda.seed({ number: { numberRequested: "FP26077" }, originalDocument: "2026040015", date: "2026-03-10", dateTax: "2026-03-10", partnerIdentity: { id: 7, address: pohoda.contacts[0].addressbookHeader.identity.address }, intNote: "zadáno ručně" },
      { priceHigh: "4578.51", priceHighVAT: "961.49", priceHighSum: "5540.00" });
    const prepared = await service.prepare({ databaseId: DB, vatPeriod: "2026-04", target: TARGET, documents: [
      invoice("A", { ...SUPPLIER, sourcePages: [1], sourceDocumentNumber: "FA-1", sourceIssueDate: "2026-04-05", sourceTaxDate: "2026-04-05", ...amounts(1000) }),
      invoice("B", { sourcePages: [2], sourceDocumentNumber: "B-77", sourceIssueDate: "2026-04-06", sourceTaxDate: "2026-04-06", ...amounts(100) }),
      invoice("C", { partnerName: "Trafika Novák", partnerStreet: "Hlavní 1", partnerCity: "Brno", partnerZip: "60200", sourcePages: [3], sourceDocumentNumber: "C-5", sourceIssueDate: "2026-04-07", sourceTaxDate: "2026-04-07", ...amounts(200) }),
      invoice("D", { ...SUPPLIER, sourcePages: [4], sourceDocumentNumber: "2026040015", sourceIssueDate: "2026-04-02", sourceTaxDate: "2026-04-02", priceHigh: "14000.00", priceHighVAT: "2940.00", total: "16940.00" })
    ] });
    expect(prepared.requiresReview).toEqual(["B", "C", "D"]);
    const rows = Object.fromEntries(prepared.rows.map((r: any) => [r.rowId, r]));
    expect(rows.B.issues.map((i: any) => i.code)).toContain("SUPPLIER_IDENTIFIER_REQUIRED");
    expect(rows.C.issues.map((i: any) => i.code)).toContain("SUPPLIER_IDENTIFIER_REQUIRED");
    expect(rows.D.duplicateCheck.matches).toEqual([expect.objectContaining({ location: "pohoda", reason: "reference", id: String(fp26077), differs: expect.arrayContaining(["total", "date"]) })]);
    expect(rows.D.duplicateCheck.message).toMatch(/Liší se: částka/);

    // Prověřit rows are not approved; nothing is written.
    await expect(service.importReviewed({ reviewId: prepared.reviewId, approved: true, target: TARGET, databaseId: DB })).rejects.toThrow(/Rows still marked review: B, C, D/);
    expect(pohoda.writes).toHaveLength(0);

    await setActions(prepared.workbookPath, { B: IMPORT, C: IMPORT, D: IMPORT });
    const { inspected, imported } = await approve(prepared.reviewId);
    expect(inspected).toMatchObject({ status: "readyForReview", invalid: [], importRowIds: ["A", "B", "C", "D"] });
    const report = Object.fromEntries(inspected.rows.map((r: any) => [r.rowId, r]));
    expect(report.B.preview.warningCodes).toContain("SUPPLIER_OMITTED_REVIEWED");
    expect(report.C.preview.warningCodes).toContain("SUPPLIER_INLINE_REVIEWED");

    expect(imported).toMatchObject({ ok: true, status: "imported" });
    expect(imported.result.results.map((r: any) => [r.requestId, r.created, r.verified])).toEqual([["A", true, true], ["B", true, true], ["C", true, true], ["D", true, true]]);
    expect(docWrites().map((op) => op.requestId)).toEqual(["A", "B", "C", "D"]);
    expect(pohoda.writes.flat().some((op) => op.tool === "manage_address")).toBe(false);
    // XML: no supplier at all -> no partnerIdentity; name-only -> inline address without an ID.
    expect(pohoda.xmlItemOf("B-77")).not.toMatch(/partnerIdentity/);
    const inline = pohoda.xmlItemOf("C-5");
    expect(inline).toMatch(/<typ:company>Trafika Novák<\/typ:company>/);
    expect(inline).toMatch(/<typ:street>Hlavní 1<\/typ:street>/);
    expect(inline).not.toMatch(/<typ:id>/);
    expect(pohoda.xmlItemOf("FA-1")).toMatch(/<inv:partnerIdentity><typ:id>7<\/typ:id>/);
    // D is its own document; FP26077 is untouched.
    const d = imported.result.results.find((r: any) => r.requestId === "D");
    expect(d.id).not.toBe(fp26077);
    expect(d.distinctFromSameReference).toEqual([expect.objectContaining({ existingId: String(fp26077), reasons: expect.arrayContaining(["total", "date"]) })]);
    expect(pohoda.invoices.find((x) => x.invoiceHeader.id === fp26077).invoiceSummary.homeCurrency.priceHighSum).toBe("5540.00");
    expect(pohoda.invoices).toHaveLength(5);

    // Same approved workbook again: a fresh scan finds every record by its MCP-ID; nothing is created.
    const scansBefore = pohoda.scans.length;
    const rerun = await service.importReviewed({ reviewId: prepared.reviewId, expectedWorkbookSha256: inspected.workbookSha256, approved: true, target: TARGET, databaseId: DB });
    expect(pohoda.scans.length).toBeGreaterThan(scansBefore);
    expect(rerun).toMatchObject({ ok: true, repeated: true });
    expect(rerun.result.results.map((r: any) => [r.requestId, r.state, r.verified])).toEqual([["A", "already_exists", true], ["B", "already_exists", true], ["C", "already_exists", true], ["D", "already_exists", true]]);
    expect(pohoda.invoices).toHaveLength(5);

    // The user deletes B in POHODA: the recorded success is not trusted; B alone is created again.
    const bId = imported.result.results.find((r: any) => r.requestId === "B").id;
    pohoda.invoices = pohoda.invoices.filter((x) => x.invoiceHeader.id !== bId);
    const afterDeleteInspect = await service.inspect({ reviewId: prepared.reviewId });
    expect(afterDeleteInspect.status).toBe("readyForReview");
    expect(afterDeleteInspect.previousImports.length).toBeGreaterThan(0);
    const writesBefore = docWrites().length;
    const afterDeletion = await service.importReviewed({ reviewId: prepared.reviewId, expectedWorkbookSha256: inspected.workbookSha256, approved: true, target: TARGET, databaseId: DB });
    expect(afterDeletion.result.results.map((r: any) => [r.requestId, r.state === "already_exists" ? "existing" : r.created])).toEqual([["A", "existing"], ["B", true], ["C", "existing"], ["D", "existing"]]);
    expect(docWrites().slice(writesBefore).map((op) => op.requestId)).toEqual(["B"]);
    expect(pohoda.invoices).toHaveLength(5);
    // Every read and write stayed on the review's own unit.
    expect(pohoda.scans.every((s) => s.target.databaseOverride === DB && s.target.dataPackIco === "12345678")).toBe(true);
  });

  it("rejects before writing a same-number record the reviewer has not seen, then creates it after a refreshed review", async () => {
    const prepared = await service.prepare({ databaseId: DB, vatPeriod: "2026-04", target: TARGET, documents: [
      invoice("D", { ...SUPPLIER, sourcePages: [4], sourceDocumentNumber: "2026040015", sourceIssueDate: "2026-04-02", sourceTaxDate: "2026-04-02", priceHigh: "14000.00", priceHighVAT: "2940.00", total: "16940.00" })
    ] });
    expect(prepared.requiresReview).toEqual([]);
    // Entered in POHODA after the preview was prepared.
    const existing = pohoda.seed({ number: { numberRequested: "FP26077" }, originalDocument: "2026040015", date: "2026-03-10", partnerIdentity: { id: 7, address: {} } }, { priceHigh: "4578.51", priceHighVAT: "961.49", priceHighSum: "5540.00" });
    const { imported } = await approve(prepared.reviewId);
    expect(imported).toMatchObject({ ok: false, state: "rejected_before_write", writeAttempted: false, referenceIssues: [expect.objectContaining({ rowId: "D", existingId: String(existing) })] });
    expect(pohoda.writes).toHaveLength(0);

    // Preparing the same review again refreshes the duplicate check and returns the row to Prověřit.
    const refreshed = await service.prepare({ databaseId: DB, vatPeriod: "2026-04", target: TARGET, documents: [
      invoice("D", { ...SUPPLIER, sourcePages: [4], sourceDocumentNumber: "2026040015", sourceIssueDate: "2026-04-02", sourceTaxDate: "2026-04-02", priceHigh: "14000.00", priceHighVAT: "2940.00", total: "16940.00" })
    ] });
    expect(refreshed).toMatchObject({ reused: true, unresolved: ["D"] });
    await setActions(prepared.workbookPath, { D: IMPORT });
    const second = await approve(prepared.reviewId);
    expect(second.imported).toMatchObject({ ok: true });
    expect(second.imported.result.results[0]).toMatchObject({ created: true, distinctFromSameReference: [expect.objectContaining({ existingId: String(existing) })] });
  });

  it("never creates the same PDF pages twice, even when the reviewer chooses Importovat", async () => {
    const first = await service.prepare({ databaseId: DB, vatPeriod: "2026-04", target: TARGET, documents: [
      invoice("X", { ...SUPPLIER, sourcePages: [5], sourceDocumentNumber: "X-1", sourceIssueDate: "2026-04-03", sourceTaxDate: "2026-04-03", ...amounts(500) })
    ] });
    expect((await approve(first.reviewId)).imported).toMatchObject({ ok: true });
    expect(pohoda.invoices).toHaveLength(1);

    // A later extraction of the same pages with another number and amount.
    const second = await service.prepare({ databaseId: DB, vatPeriod: "2026-04", target: TARGET, documents: [
      invoice("Y", { ...SUPPLIER, sourcePages: [5], sourceDocumentNumber: "Y-2", sourceIssueDate: "2026-04-03", sourceTaxDate: "2026-04-03", ...amounts(800) })
    ] });
    expect(second.rows[0].duplicateCheck.matches).toEqual([expect.objectContaining({ reason: "identity", location: "pohoda" })]);
    await setActions(second.workbookPath, { Y: IMPORT });
    const { imported } = await approve(second.reviewId);
    expect(imported.result.results[0]).toMatchObject({ state: "already_exists", created: false, matchedBy: "retryMarker", verified: false });
    expect(pohoda.invoices).toHaveLength(1);
  });

  it("creates two approved manual documents with the same supplier and number but different amount and date in one batch", async () => {
    const manual = (rowId: string, date: string, base: number) => ({ requestId: rowId, tool: "create_invoice" as const, data: {
      type: "receivedInvoice", sourceType: "manual", taxMode: "taxable", classificationVAT: "PD", text: "Služby", ...SUPPLIER,
      sourceDocumentNumber: "2026040015", sourceIssueDate: date, sourceTaxDate: date, ...amounts(base) } });
    const prepared = await service.prepare({ databaseId: DB, vatPeriod: "2026-04", target: TARGET, documents: [manual("M1", "2026-04-02", 14000), manual("M2", "2026-04-09", 4578.51)] });
    expect(prepared.requiresReview).toEqual(["M1", "M2"]);
    expect(prepared.rows[0].duplicateCheck.matches).toEqual([expect.objectContaining({ location: "batch", rowId: "M2", reason: "reference" })]);
    await setActions(prepared.workbookPath, { M1: IMPORT, M2: IMPORT });
    const { imported } = await approve(prepared.reviewId);
    expect(imported.result.results.map((r: any) => [r.requestId, r.created, r.verified])).toEqual([["M1", true, true], ["M2", true, true]]);
    expect(new Set(imported.result.results.map((r: any) => r.retryMarker)).size).toBe(2);

    // The same approved workbook again: each manual document is recognised by its own identity.
    const rerun = await service.importReviewed({ reviewId: prepared.reviewId, expectedWorkbookSha256: (await service.inspect({ reviewId: prepared.reviewId })).workbookSha256, approved: true, target: TARGET, databaseId: DB });
    expect(rerun.result.results.map((r: any) => r.state)).toEqual(["already_exists", "already_exists"]);
    expect(pohoda.invoices).toHaveLength(2);

    // Editing an imported manual row changes its amount-derived marker. Its prior
    // record still wins: report the difference, never create a second invoice.
    const wb = new ExcelJS.Workbook(); await wb.xlsx.readFile(prepared.workbookPath);
    const sheet = wb.getWorksheet("Doklady")!;
    for (const [key, value] of [["targetPriceHigh", 15000], ["targetPriceHighVAT", 3150], ["targetTotal", 18150]] as const) {
      sheet.getCell(3, REVIEW_COLUMNS.findIndex((column) => column.key === key) + 1).value = value;
    }
    await wb.xlsx.writeFile(prepared.workbookPath);
    const edited = await approve(prepared.reviewId);
    expect(edited.imported.ok).toBe(false);
    expect(edited.imported.result.results[0]).toMatchObject({ state: "already_exists", matchedBy: "reviewHistory", created: false, verified: false });
    expect(pohoda.invoices).toHaveLength(2);
  });

  it("keeps different named inline suppliers distinct for otherwise identical manual documents", async () => {
    const documents = ["Trafika Novák", "Trafika Svoboda"].map((partnerName, index) => ({
      requestId: `N${index}`, tool: "create_invoice" as const, data: {
        type: "receivedInvoice", sourceType: "manual", taxMode: "taxable", classificationVAT: "PD", text: "Materiál",
        partnerName, sourceDocumentNumber: "001", sourceIssueDate: "2026-04-02", sourceTaxDate: "2026-04-02", ...amounts(100)
      }
    }));
    const prepared = await service.prepare({ databaseId: DB, vatPeriod: "2026-04", target: TARGET, documents });
    await setActions(prepared.workbookPath, { N0: IMPORT, N1: IMPORT });
    const { imported } = await approve(prepared.reviewId);
    expect(imported.ok).toBe(true);
    expect(imported.result.results.map((row: any) => row.created)).toEqual([true, true]);
    expect(new Set(imported.result.results.map((row: any) => row.retryMarker)).size).toBe(2);
  });

  it("rejects an identical manual pair in one batch before writing, even when both are approved", async () => {
    const manual = (rowId: string) => ({ requestId: rowId, tool: "create_invoice" as const, data: {
      type: "receivedInvoice", sourceType: "manual", taxMode: "taxable", classificationVAT: "PD", text: "Služby", ...SUPPLIER,
      sourceDocumentNumber: "2026040015", sourceIssueDate: "2026-04-02", sourceTaxDate: "2026-04-02", ...amounts(1000) } });
    const prepared = await service.prepare({ databaseId: DB, vatPeriod: "2026-04", target: TARGET, documents: [manual("M1"), manual("M2")] });
    expect(prepared.rows[0].duplicateCheck.matches).toEqual([expect.objectContaining({ location: "batch", reason: "identity" })]);
    await setActions(prepared.workbookPath, { M1: IMPORT, M2: IMPORT });
    const { imported } = await approve(prepared.reviewId);
    expect(imported).toMatchObject({ ok: false, state: "rejected_before_write", writeAttempted: false });
    expect(imported.error).toMatch(/Duplicate source document in the same batch/);
    expect(pohoda.writes).toHaveLength(0);
  });

  it("keeps blocking a wrong claimed address-book ID and inline address facts without a name", async () => {
    const prepared = await service.prepare({ databaseId: DB, vatPeriod: "2026-04", target: TARGET, documents: [
      invoice("W", { partnerId: 7, partnerName: "Úplně jiná firma", sourcePages: [1], sourceDocumentNumber: "W-1", sourceIssueDate: "2026-04-05", sourceTaxDate: "2026-04-05", ...amounts(100) }),
      invoice("S", { partnerStreet: "Hlavní 1", partnerCity: "Brno", sourcePages: [2], sourceDocumentNumber: "S-1", sourceIssueDate: "2026-04-05", sourceTaxDate: "2026-04-05", ...amounts(100) }),
      // Unlinked supplier approved, but the printed total does not match the buckets.
      invoice("T", { sourcePages: [3], sourceDocumentNumber: "T-1", sourceIssueDate: "2026-04-05", sourceTaxDate: "2026-04-05", priceHigh: "100.00", priceHighVAT: "21.00", total: "130.00" })
    ] });
    expect(prepared.rows.find((r: any) => r.rowId === "W").issues.map((i: any) => i.code)).toContain("SUPPLIER_ID_CONFLICT");
    await setActions(prepared.workbookPath, { W: IMPORT, S: IMPORT, T: IMPORT });
    const inspected = await service.inspect({ reviewId: prepared.reviewId });
    // Importovat never turns a rejected claimed ID into an unlinked import or drops address facts.
    expect(inspected.invalid).toEqual([expect.objectContaining({ rowId: "W", errorCode: "SUPPLIER_CLAIM_REJECTED" }), expect.objectContaining({ rowId: "S", errorCode: "SUPPLIER_NAME_REQUIRED" }), expect.objectContaining({ rowId: "T" })]);
    expect(inspected.invalid.find((r: any) => r.rowId === "T").errorCode).not.toMatch(/^SUPPLIER/);
    await expect(service.importReviewed({ reviewId: prepared.reviewId, expectedWorkbookSha256: inspected.workbookSha256, approved: true, target: TARGET, databaseId: DB })).rejects.toThrow(/W: .*S: /);
    expect(pohoda.writes).toHaveLength(0);
  });
});
