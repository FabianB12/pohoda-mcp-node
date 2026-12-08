import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { describe, expect, it } from "vitest";
import { POHODA_GUIDE_URI, POHODA_SERVER_INSTRUCTIONS, POHODA_USAGE_GUIDE } from "../src/mcp/guide.js";

describe("Canonical MCP operator guide", () => {
  it("delivers concise startup instructions and identical resource/tool guides over the real stdio entry point", async () => {
    const root = dirname(dirname(fileURLToPath(import.meta.url)));
    const dir = await mkdtemp(join(tmpdir(), "pohoda-guide-"));
    const client = new Client({ name: "guide-protocol-test", version: "1.0.0" }, { capabilities: {} });
    const transport = new StdioClientTransport({
      command: process.execPath,
      args: ["--import", "tsx", join(root, "src/index.ts")],
      cwd: root,
      env: {
        ...(process.env.PATH ? { PATH: process.env.PATH } : {}),
        POHODA_EXE_PATH: join(dir, "no-pohoda-executable"),
        POHODA_REGISTRY_LOOKUP: "off",
        POHODA_XML_WORK_DIR: dir
      },
      stderr: "pipe"
    });
    try {
      await client.connect(transport);
      // initialize delivers instructions without a separate resource read.
      expect(client.getInstructions()).toBe(POHODA_SERVER_INSTRUCTIONS);
      expect(client.getInstructions()).toContain("Before processing documents, read pohoda://guide");
      expect(client.getInstructions()).toContain("do not request mouse, keyboard or desktop-control access");
      expect(POHODA_SERVER_INSTRUCTIONS.split(/\s+/).length).toBeLessThan(260);

      const resources = await client.listResources();
      expect(resources.resources.find((r) => r.uri === POHODA_GUIDE_URI)?.description).toContain("Canonical");
      const resource = await client.readResource({ uri: POHODA_GUIDE_URI });
      const resourceText = resource.contents.find((c) => "text" in c);
      expect(resourceText && "text" in resourceText).toBe(true);
      const guide = JSON.parse((resourceText as { text: string }).text);
      expect(guide).toEqual(POHODA_USAGE_GUIDE);

      const tools = await client.listTools();
      expect(tools.tools.find((tool) => tool.name === "get_usage_guide")?.annotations?.readOnlyHint).toBe(true);
      const fallback = await client.callTool({ name: "get_usage_guide", arguments: {} });
      expect(fallback.isError).not.toBe(true);
      expect(fallback.structuredContent).toEqual(guide);
      const fallbackText = (fallback.content as Array<{ type: string; text?: string }>).find((c) => c.type === "text")!.text!;
      expect(JSON.parse(fallbackText)).toEqual(guide);

      // Guidance is available without credentials, a database, ARES or POHODA itself.
      expect(guide.defaultExpenseWorkflow.import).toContain("expectedWorkbookSha256");
      expect(guide.sourceExtraction.uncertainty).toContain("Never invent");
      expect(guide.expensePolicy.verification).toContain("MCP-ID:");
      expect(guide.desktopAccess.routine).toContain("Rendering a PDF file for visual reading does not require desktop access");
      expect(guide.desktopAccess.refusal).toContain("Do not ask again for desktop control");
      expect(guide.desktopAccess.refusal).toContain("never permits bypassing a denied accounting write");
      expect(guide.desktopAccess.unavailable).toContain("minimal manual step");
      expect(guide.clientContext.recovery).toContain("original workbook's exact databaseId");
      expect(guide.xmlTransport.disconnected).toContain("proves neither creation nor rejection");
      expect(client.getInstructions()).toContain("even if every document is already in POHODA");
      expect(guide.defaultExpenseWorkflow.completion).toContain("chat summary");
      expect(guide.defaultExpenseWorkflow.completion).toContain("Include every extracted source document");
      expect(guide.defaultExpenseWorkflow.stopping).toContain("flag the affected row and continue creating the workbook");
      expect(guide.defaultExpenseWorkflow.stopping).toContain("explicit user stop");
      // Target-only review sheet and the payment method contract.
      expect(guide.defaultExpenseWorkflow.presentation).toContain("only values the import writes to POHODA");
      expect(guide.defaultExpenseWorkflow.presentation).toContain("never silently replaced");
      expect(guide.expensePolicy.numbering).toContain("paymentType");
      expect(guide.expensePolicy.sourcePdfs).toContain("only its sourcePages");
      expect(guide.defaultExpenseWorkflow.descriptions).toContain("PHM benzín + olej");
      expect(guide.expensePolicy.dates).toContain("original issue date when no due date is printed");
      expect(guide.defaultExpenseWorkflow.presentation).toContain("blank for cash vouchers");
      expect(tools.tools.find((tool) => tool.name === "prepare_expense_review")?.description).toContain("even if all documents already exist");

      // Bank statements: preview-first, no expense workbook, no approval bypass, data errors are not "wait for POHODA".
      expect(client.getInstructions()).toContain("never the expense XLSX workflow");
      expect(client.getInstructions()).toContain("execute=false first");
      expect(client.getInstructions()).toContain("Never bypass a rejected or unapproved write");
      expect(guide.defaultExpenseWorkflow.retry).toContain("not a permanent import ban");
      expect(guide.defaultExpenseWorkflow.approvedRows).toContain("including an empty supplier");
      expect(guide.defaultExpenseWorkflow.approvedRows).toContain("different dates or amounts");
      expect(guide.defaultExpenseWorkflow.approvedRows).toContain("must never be recreated");
      expect(guide.defaultExpenseWorkflow.retry).toContain("fresh explicit import instruction");
      expect(guide.defaultExpenseWorkflow.retry).toContain("uncertain write must be reconciled");
      expect(guide.bankStatements.workflow).toContain("extract_pdf_text");
      expect(guide.bankStatements.matching).toContain("+/-5 calendar days inclusive");
      expect(guide.bankStatements.matching).toContain("Never choose the nearest");
      expect(guide.bankStatements.matching).toContain("smaller payments partially settle");
      expect(guide.bankStatements.completion).toContain("never call the invoice fully paid when a balance remains");
      expect(guide.bankStatements.matchingDates).toContain("undatedDocuments");
      expect(guide.scannedDocuments.textExtraction).toContain("pdftotext installation is not required");
      expect(tools.tools.find(tool => tool.name === "extract_pdf_text")?.annotations?.readOnlyHint).toBe(true);
      expect(guide.bankStatements.workflow).toContain("Always call process_bank_statement with execute=false first");
      expect(guide.bankStatements.workflow).toContain("never use or promise the expense XLSX");
      expect(guide.bankStatements.approval).toContain("never route around it with raw_xml_batch");
      expect(guide.bankStatements.dataDiagnostics).toContain("still returns its plan");
      expect(guide.bankStatements.errors).toContain("never tell the user to wait until POHODA starts exporting");
      expect(guide.bankStatements.writeResults).toContain("write.causes");
      expect(guide.bankStatements.writeResults).toContain("still outstanding debt");
      expect(guide.bankStatements.accountingUnit).toContain("execute=true is refused before any write");
      expect(guide.bankStatements.numbering).toContain("movement-number field in POHODA stays blank");
      expect(guide.bankStatements.documentFields).toContain("Copy partnerIdentity from the matched document");
      expect(guide.bankStatements.completion).toContain("far right");
      expect(guide.xmlTransport.batching).toContain("never bypasses expense review, bank-statement preview or a rejected/unapproved write");
      const bank = tools.tools.find((tool) => tool.name === "process_bank_statement")!;
      expect(bank.description).toContain("Always call execute=false first");
      expect(bank.description).toContain("not the expense XLSX workflow");
      expect(bank.description).toContain("+/-5 calendar days");
      expect(bank.description).toContain("never bypass it with raw XML");
      expect((bank.inputSchema.properties as Record<string, { description?: string; default?: unknown }>).execute).toMatchObject({ default: false, description: expect.stringContaining("call this first") });
      expect(tools.tools.find((tool) => tool.name === "raw_xml_batch")?.description).toContain("never a way around a rejected or unapproved write");
    } finally {
      await client.close();
      await rm(dir, { recursive: true, force: true });
    }
  }, 20_000);
});
