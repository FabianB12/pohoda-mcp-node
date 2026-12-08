import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { McpServer, ResourceTemplate } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { XMLParser } from "fast-xml-parser";
import {
  defaultListLimit,
  documentAgendas,
  exportAgendas,
  exportAgendasWithLastChanges,
  exportAgendasWithoutFilters,
  exportAgendasWithoutServerLimit,
  activityActions,
  invoiceTypes,
  printAgendas,
  sphereTypes,
  vatRates,
  voucherTypes
} from "../pohoda/constants.js";
import type { PohodaClient } from "../pohoda/client.js";
import type { XmlDatabase, XmlDatabaseRegistry } from "../pohoda/database-registry.js";
import type { PohodaResponse } from "../pohoda/response.js";
import { ExportStore, type CurrencyTotal, type ExportRecord, type ExportSnapshot, summarizeRecords } from "./export-store.js";
import { preparePdfPages } from "./pdf-pages.js";
import { extractPdfText, renderPdfText } from "./pdf-text.js";
import type { PdfArchive } from "../pohoda/pdf-archive.js";
import { BankStatementService } from "./bank-statement.js";
import { BANK_TEXT_MAX_LENGTH, BANK_SYMBOL_MAX_LENGTH } from "../pohoda/bank-settlement.js";
import { ExpenseReviewService } from "./expense-review.js";
import { ExpenseImporter, lookupSupplierRegistry } from "./expense-import.js";
import { CzechRegistryClient } from "../registry/czech-registry.js";
import { sumHomeCurrency } from "../pohoda/money.js";
import { POHODA_GUIDE_URI, POHODA_USAGE_GUIDE } from "./guide.js";

export type PohodaServerContext = {
  client: PohodaClient;
  databaseRegistry?: XmlDatabaseRegistry | undefined;
  exportStore?: ExportStore | undefined;
  registryClient?: CzechRegistryClient | null;
  pdfArchive?: Pick<PdfArchive, "archive">;
  reviewDirectory?: string;
};

type DatabaseTarget = {
  database: string;
  ico: string;
};

const itemSchema = z.object({
  text: z.string(),
  quantity: z.number().default(1),
  unit: z.string().default("ks"),
  unitPrice: z.number(),
  vatRate: z.enum(vatRates).default("high"),
  stockCode: z.string().default(""),
  coefficient: z.number().optional(),
  payVAT: z.boolean().optional(),
  percentVAT: z.number().optional(),
  discountPercentage: z.number().optional(),
  price: z.number().optional(),
  priceVAT: z.number().optional(),
  priceSum: z.number().optional(),
  note: z.string().default(""),
  code: z.string().default(""),
  symPar: z.string().default(""),
  accounting: z.string().default(""),
  classificationVAT: z.string().default(""),
  classificationKVDPH: z.string().default(""),
  centre: z.string().default(""),
  activity: z.string().default(""),
  contract: z.string().default(""),
  linkToStock: z.string().default(""),
  PDP: z.boolean().optional(),
  CodePDP: z.string().default("")
});

const dateTaxSchema = z.string().default("").describe(
  "YYYY-MM-DD. POHODA VAT date. On received taxable documents this is the deduction/delivery date and determines the VAT/control-statement reporting period. It is not a substitute for the supplier's original DUZP when that date differs."
);
const dateKHDPHSchema = z.string().default("").describe(
  "YYYY-MM-DD. KH VAT date. For expense imports the shared VAT-period policy resolves this from sourceTaxDate and vatPeriod; late documents use period day one. PN/nonTax leaves it absent. Other document types retain their source-date rules."
);
const dateApplicationVATSchema = z.string().default("").describe(
  "YYYY-MM-DD. Date VAT is applied, primarily for corrective tax documents; this controls VAT-return treatment and is distinct from dateKHDPH/DPPD."
);

const moneySchema = z.union([z.number().finite(), z.string().regex(/^-?\d+(?:\.\d{1,2})?$/)]);
const expenseHeaderShape = {
  sourceType: z.enum(["pdf", "manual"]).default("pdf").describe("PDF imports must supply sourcePdfPath; manual is only for sources not imported from a PDF."),
  sourcePdfPath: z.string().default("").describe("Original PDF accessible to this MCP process. It is archived unchanged; the document links a PDF containing only its sourcePages."),
  sourcePages: z.array(z.number().int().positive()).default([]).describe("All original PDF pages belonging to this document, including continuation pages. Only these pages are attached."),
  vatPeriod: z.string().default("").describe("Required for expense imports: selected VAT month YYYY-MM. Older source dates move to its first day; originals are preserved."),
  taxMode: z.enum(["auto", "taxable", "nonTax"]).default("auto").describe("Explicit VAT treatment. Auto PN requires confirmed Czech non-payer evidence; foreign suppliers require a decision."),
  partnerDic: z.string().default(""),
  partnerCountry: z.string().default(""),
  partnerVatStatus: z.enum(["", "payer", "non-payer", "identified-person", "unknown"]).default(""),
  vatStatusEvidence: z.string().default(""),
  sourceChargesVat: z.boolean().optional().describe("Whether the source explicitly charges VAT; absence is unknown, not proof of non-payer status."),
  partnerExtId: z.string().default(""),
  partnerExtSystemName: z.string().default(""),
  sourceIssueDate: z.string().default(""),
  sourceTaxDate: z.string().default(""),
  sourceDocumentNumber: z.string().default(""),
  sourceSymVar: z.string().default(""),
  sourcePaymentDate: z.string().default(""),
  sourceDueDate: z.string().default(""),
  cardPayment: z.boolean().default(false).describe("Card purchase in Ostatni zavazky. The unit's card number series (e.g. PK26 or 26PK) determines K/variable symbol for amounts <=10000 CZK."),
  numberSeries: z.string().default("").describe("Number series prefix. For a card commitment: explicit card series of this unit, validated for Ostatni zavazky and the VAT-period year."),
  numberSeriesId: z.number().int().positive().optional().describe("POHODA number series ID; for a card commitment it selects the unit's card series, validated for Ostatni zavazky and the VAT-period year."),
  total: moneySchema.optional().describe("Exact final payable amount AFTER rounding; required for summary-only expenses."),
  roundingAmount: moneySchema.optional(),
  homePayableCZK: moneySchema.optional().describe("Verified CZK payable for foreign currency threshold decisions; never guess a conversion rate."),
  currencyAmount: z.number().int().min(0).optional(),
  currencyPriceSum: moneySchema.optional(),
  roundingDocument: z.string().default(""),
  roundingVAT: z.string().default(""),
  calculateVAT: z.boolean().optional(),
  priceNone: moneySchema.optional(),
  priceLow: moneySchema.optional(), priceLowVAT: moneySchema.optional(), priceLowSum: moneySchema.optional(),
  priceHigh: moneySchema.optional(), priceHighVAT: moneySchema.optional(), priceHighSum: moneySchema.optional(),
  price3: moneySchema.optional(), price3VAT: moneySchema.optional(), price3Sum: moneySchema.optional()
};

const invoiceCreateSchema = z.object({
  ...expenseHeaderShape,
  type: z.enum(invoiceTypes).describe("POHODA invoice type. dateKHDPH applies especially to received taxable types, commitment, and issued/received corrective tax documents; it is not normally used for issuedInvoice."),
  items: z.array(itemSchema).default([]).describe("Must be empty for received invoices and commitments. Supply exact header summary totals."),
  extId: z.string().default(""),
  extSystemName: z.string().default(""),
  sphereType: z.enum(["", ...sphereTypes]).default(""),
  number: z.string().default(""),
  originalDocument: z.string().default(""),
  originalDocumentNumber: z.string().default(""),
  partnerName: z.string().default(""),
  date: z.string().default(""),
  partnerIco: z.string().default(""),
  partnerStreet: z.string().default(""),
  partnerCity: z.string().default(""),
  partnerZip: z.string().default(""),
  partnerId: z.number().int().default(0),
  text: z.string().default(""),
  symVar: z.string().default(""),
  symPar: z.string().default(""),
  symConst: z.string().default(""),
  symSpec: z.string().default(""),
  dateDue: z.string().default(""),
  dateTax: dateTaxSchema,
  dateAccounting: z.string().default(""),
  dateApplicationVAT: dateApplicationVATSchema,
  dateKHDPH: dateKHDPHSchema,
  dateDelivery: z.string().default(""),
  paymentType: z.string().default(""),
  accountIds: z.string().default(""),
  accounting: z.string().default(""),
  classificationVAT: z.string().default(""),
  classificationKVDPH: z.string().default(""),
  numberKHDPH: z.string().default(""),
  numberKVDPH: z.string().default(""),
  paymentAccountNumber: z.string().default(""),
  paymentBankCode: z.string().default(""),
  messageForRecipient: z.string().default(""),
  paymentTerminal: z.boolean().optional(),
  centre: z.string().default(""),
  activity: z.string().default(""),
  contract: z.string().default(""),
  currency: z.string().default(""),
  currencyRate: z.number().default(0),
  note: z.string().default(""),
  intNote: z.string().default("")
});

const otherLiabilityCreateSchema = invoiceCreateSchema.omit({ type: true }).extend({
  sphereType: z.enum(["", ...sphereTypes]).default("business")
});

const cashVoucherCreateSchema = z.object({
  ...expenseHeaderShape,
  type: z.enum(voucherTypes),
  cashAccount: z.string(),
  items: z.array(itemSchema.extend({ vatRate: z.enum(vatRates).default("none") })).default([]).describe("Must be empty for cash expenses. Supply exact header summary totals."),
  extId: z.string().default(""),
  extSystemName: z.string().default(""),
  number: z.string().default(""),
  originalDocument: z.string().default(""),
  date: z.string(),
  datePayment: z.string().default(""),
  dateTax: dateTaxSchema,
  dateKHDPH: dateKHDPHSchema,
  accounting: z.string().default(""),
  classificationVAT: z.string().default(""),
  classificationKVDPH: z.string().default(""),
  text: z.string(),
  partnerName: z.string().default(""),
  partnerIco: z.string().default(""),
  partnerStreet: z.string().default(""),
  partnerCity: z.string().default(""),
  partnerZip: z.string().default(""),
  partnerId: z.number().int().default(0),
  symPar: z.string().default(""),
  priceLevel: z.string().default(""),
  centre: z.string().default(""),
  activity: z.string().default(""),
  contract: z.string().default(""),
  currency: z.string().default(""),
  currencyRate: z.number().default(0),
  typeCalculateVATInclusivePrice: z.string().default(""),
  note: z.string().default(""),
  intNote: z.string().default(""),
  markRecord: z.boolean().optional()
});

const activityManageSchema = z.object({
  action: z.enum(activityActions),
  id: z.number().int().default(0),
  extId: z.string().default(""),
  extSystemName: z.string().default(""),
  code: z.string().default(""),
  name: z.string().default(""),
  taxType: z.string().default(""),
  note: z.string().default(""),
  markRecord: z.boolean().optional(),
  matchId: z.number().int().default(0)
});

const emptyAddressInput = {
  name: "", division: "", country: "", extId: "", extSystemName: "", VATPayerType: "" as const, intNote: "",
  company: "",
  ico: "",
  dic: "",
  street: "",
  city: "",
  zip: "",
  phone: "",
  email: ""
};

const addressCreateSchema = z.object({
  name: z.string().default(""), division: z.string().default(""), country: z.string().default(""),
  p1: z.boolean().optional(), p2: z.boolean().optional(),
  extId: z.string().default(""), extSystemName: z.string().default(""),
  VATPayerType: z.enum(["", "payer", "non-payer", "identified-person"]).default(""),
  intNote: z.string().default(""),
  company: z.string().default(""),
  ico: z.string().default(""),
  dic: z.string().default(""),
  street: z.string().default(""),
  city: z.string().default(""),
  zip: z.string().default(""),
  phone: z.string().default(""),
  email: z.string().default("")
});

const batchInvoiceCreateSchema = z.object({
  requestId: z.string().default(""),
  createAddress: z.boolean().default(true),
  address: addressCreateSchema.default(emptyAddressInput),
  invoice: invoiceCreateSchema
});

const stockCreateSchema = z.object({
  code: z.string(),
  name: z.string(),
  sellingPrice: z.number(),
  unit: z.string().default("ks"),
  storage: z.string().default(""),
  typePrice: z.string().default(""),
  priceGroup: z.string().default(""),
  vatRate: z.enum(vatRates).default("high"),
  purchasingPrice: z.number().default(0),
  EAN: z.string().default(""),
  PLU: z.number().int().default(0),
  isSales: z.boolean().default(true),
  isInternet: z.boolean().default(false),
  description: z.string().default(""),
  description2: z.string().default(""),
  limitMin: z.number().default(0),
  limitMax: z.number().default(0),
  mass: z.number().default(0),
  supplierId: z.number().int().default(0),
  guarantee: z.number().int().default(0),
  guaranteeType: z.string().default("year"),
  shortName: z.string().default(""),
  nameComplement: z.string().default(""),
  note: z.string().default("")
});

const orderCreateSchema = z.object({
  type: z.enum(["receivedOrder", "issuedOrder"]),
  partnerName: z.string(),
  date: z.string(),
  items: z.array(itemSchema).min(1),
  partnerIco: z.string().default("")
});

const xmlObjectSchema = z.record(z.string(), z.any()).default({});

const documentItemSchema = itemSchema.extend({
  stockId: z.number().int().default(0),
  stockIds: z.string().default(""),
  store: z.string().default(""),
  sourceStore: z.string().default(""),
  destinationStore: z.string().default(""),
  transferred: z.number().optional(),
  guarantee: z.number().int().optional(),
  guaranteeType: z.string().default(""),
  acc: z.string().default(""),
  extraItem: xmlObjectSchema
});

const documentHeaderSchema = z.object({
  type: z.string().default(""),
  id: z.number().int().default(0),
  extId: z.string().default(""),
  extSystemName: z.string().default(""),
  number: z.string().default(""),
  statementNumber: z.string().default(""),
  statementPeriod: z.string().regex(/^\d{4}-(0[1-9]|1[0-2])$/).optional(),
  numberMovement: z.string().max(6).optional(),
  originalDocument: z.string().default(""),
  originalDocumentNumber: z.string().default(""),
  date: z.string().default(""),
  datePayment: z.string().default(""),
  dateStatement: z.string().default(""),
  dateTax: dateTaxSchema,
  dateAccounting: z.string().default(""),
  dateDelivery: z.string().default(""),
  dateOrder: z.string().default(""),
  dateOfReceipt: z.string().default(""),
  validTill: z.string().default(""),
  dateKHDPH: dateKHDPHSchema,
  dateKVDPH: z.string().default(""),
  numberOrder: z.string().default(""),
  text: z.string().default(""),
  partnerName: z.string().default(""),
  partnerIco: z.string().default(""),
  partnerStreet: z.string().default(""),
  partnerCity: z.string().default(""),
  partnerZip: z.string().default(""),
  partnerId: z.number().int().default(0),
  account: z.string().default(""),
  bankAccount: z.string().default(""),
  cashAccount: z.string().default(""),
  kasa: z.string().default(""),
  symVar: z.string().default(""),
  symPar: z.string().default(""),
  symConst: z.string().default(""),
  symSpec: z.string().default(""),
  accounting: z.string().default(""),
  classificationVAT: z.string().default(""),
  classificationKVDPH: z.string().default(""),
  paymentType: z.string().default(""),
  paymentAccountNumber: z.string().default(""),
  paymentBankCode: z.string().default(""),
  priceLevel: z.string().default(""),
  isExecuted: z.boolean().optional(),
  isDelivered: z.boolean().optional(),
  regVATinEU: z.string().default(""),
  MOSS: xmlObjectSchema,
  evidentiaryResourcesMOSS: xmlObjectSchema,
  accountingPeriodMOSS: z.string().default(""),
  permanentDocument: z.boolean().optional(),
  centre: z.string().default(""),
  activity: z.string().default(""),
  contract: z.string().default(""),
  carrier: z.string().default(""),
  details: z.string().default(""),
  currency: z.string().default(""),
  currencyRate: z.number().default(0),
  currencyAmount: z.number().default(0),
  currencyPriceSum: z.number().optional(),
  note: z.string().default(""),
  intNote: z.string().default(""),
  histRate: z.boolean().optional(),
  lock1: z.boolean().optional(),
  lock2: z.boolean().optional(),
  markRecord: z.boolean().optional(),
  parameters: z.union([z.record(z.string(), z.any()), z.array(z.record(z.string(), z.any()))]).default({}),
  labels: z.union([z.string(), z.array(z.string())]).default(""),
  extraHeader: xmlObjectSchema,
  extraData: xmlObjectSchema
});

const genericDocumentCreateSchema = documentHeaderSchema.extend({
  items: z.array(documentItemSchema).default([])
});

const salesReceiptCreateSchema = genericDocumentCreateSchema.extend({
  payments: z.array(z.object({
    type: z.string().default(""),
    paymentType: z.string().default(""),
    text: z.string().default(""),
    received: z.number().optional(),
    price: z.number().optional(),
    currency: z.string().default(""),
    currencyRate: z.number().default(0),
    currencyAmount: z.number().default(0),
    currencyPriceSum: z.number().optional(),
    rate: z.number().optional(),
    amount: z.number().optional(),
    paymentTerminal: z.boolean().optional(),
    symVar: z.string().default(""),
    account: z.string().default(""),
    note: z.string().default(""),
    extraPayment: xmlObjectSchema
  })).default([])
});

const manageActionSchema = z.enum(["add", "update", "delete"]);
const simpleMatchSchema = z.object({
  id: z.number().int().default(0),
  extId: z.string().default(""),
  extSystemName: z.string().default(""),
  code: z.string().default(""),
  name: z.string().default(""),
  ico: z.string().default(""), dic: z.string().default("")
}).default({ id: 0, extId: "", extSystemName: "", code: "", name: "", ico: "", dic: "" });

const addressManageSchema = addressCreateSchema.extend({
  action: manageActionSchema,
  id: z.number().int().default(0),
  extId: z.string().default(""),
  extSystemName: z.string().default(""),
  match: simpleMatchSchema,
  extraHeader: xmlObjectSchema
});

const stockManageSchema = stockCreateSchema.partial({ code: true, name: true, sellingPrice: true }).extend({
  action: manageActionSchema,
  id: z.number().int().default(0),
  extId: z.string().default(""),
  extSystemName: z.string().default(""),
  match: simpleMatchSchema,
  extraHeader: xmlObjectSchema
});

const contractManageSchema = documentHeaderSchema.extend({
  responsiblePerson: z.string().default(""),
  status: z.string().default(""),
  ost1: z.string().default(""),
  ost2: z.string().default(""),
  planItems: z.array(z.record(z.string(), z.any())).default([])
});

const centreManageSchema = z.object({
  action: manageActionSchema,
  id: z.number().int().default(0),
  extId: z.string().default(""),
  extSystemName: z.string().default(""),
  code: z.string().default(""),
  name: z.string().default(""),
  establishment: z.string().default(""),
  note: z.string().default(""),
  markRecord: z.boolean().optional(),
  match: simpleMatchSchema,
  extraHeader: xmlObjectSchema
});

const storeManageSchema = z.object({
  id: z.number().int().default(0),
  name: z.string(),
  text: z.string(),
  allowNegInvBalance: z.boolean().optional(),
  storekeeper: z.string().default(""),
  PLU: z.number().int().optional(),
  note: z.string().default(""),
  markRecord: z.boolean().optional(),
  sourceStore: z.boolean().optional(),
  destinationStore: z.boolean().optional(),
  createInventoryCard: z.boolean().optional(),
  unitPZD: z.string().default(""),
  usePLU: z.boolean().optional(),
  lowerLimit: z.number().optional(),
  upperLimit: z.number().optional(),
  parameters: z.union([z.record(z.string(), z.any()), z.array(z.record(z.string(), z.any()))]).default({}),
  extraData: xmlObjectSchema
});

const storageManageSchema = z.object({
  storages: z.array(z.record(z.string(), z.any())).default([]),
  code: z.string().default(""),
  idStore: z.number().int().default(0),
  name: z.string().default(""),
  note: z.string().default(""),
  offerTo: z.string().default(""),
  subStorages: z.array(z.record(z.string(), z.any())).default([]),
  extraItem: xmlObjectSchema
});

const bankAccountManageSchema = z.object({
  action: z.literal("add"),
  ids: z.string(),
  numberAccount: z.string(),
  codeBank: z.string(),
  nameBank: z.string().default(""),
  id: z.number().int().default(0),
  extId: z.string().default(""),
  extSystemName: z.string().default(""),
  symSpec: z.string().default(""),
  IBAN: z.string().default(""),
  SWIFT: z.string().default(""),
  analyticAccount: z.string().default(""),
  currency: z.string().default(""),
  currencyRate: z.number().default(0),
  rateType: z.enum(["daily", "fixed"]).default("daily"),
  cancelled: z.string().default(""),
  homebanking: z.string().default(""),
  payTerminal: z.string().default(""),
  note: z.string().default(""),
  match: simpleMatchSchema,
  extraHeader: xmlObjectSchema
});

const groupStockManageSchema = z.object({
  action: manageActionSchema,
  id: z.number().int().default(0),
  code: z.string().default(""),
  name: z.string().default(""),
  description: z.string().default(""),
  internet: z.boolean().optional(),
  picture: z.string().default(""),
  note: z.string().default(""),
  markRecord: z.boolean().optional(),
  variants: z.array(z.record(z.string(), z.any())).default([]),
  match: simpleMatchSchema,
  extraHeader: xmlObjectSchema
});

const parameterDefinitionManageSchema = z.object({
  idsAgenda: z.string(),
  userAgendaDef: xmlObjectSchema,
  formParameters: z.array(z.record(z.string(), z.any())).default([]),
  itemParameters: z.array(z.record(z.string(), z.any())).default([]),
  item2Parameters: z.array(z.record(z.string(), z.any())).default([]),
  userForm: xmlObjectSchema,
  userCode: z.string().default(""),
  userCodePart: xmlObjectSchema,
  extraData: xmlObjectSchema
});

const balanceListSchema = z.object({
  dateTo: z.string().default(""),
  adjustTo: z.number().optional(),
  groupByDoc: z.boolean().optional(),
  removeBalancedRec: z.boolean().optional(),
  pairing: z.enum(["PairingSymbol", "PairingSymbolIC"]).default("PairingSymbol"),
  userFilterName: z.string().default(""),
  idFrom: z.number().int().default(0),
  count: z.number().int().default(0),
  limit: z.number().int().min(1).max(10_000).default(defaultListLimit)
});

const printSchema = z.object({
  agenda: z.enum(printAgendas),
  reportId: z.number().int(),
  recordId: z.number().int().default(0),
  pdfPath: z.string().default(""),
  pdfBase64: z.boolean().default(false),
  printer: z.string().default(""),
  copies: z.number().int().default(1),
  datePrint: z.string().default(""),
  queryFilter: z.string().default(""),
  userFilterName: z.string().default(""),
  usrAgenda: z.string().default(""),
  emailTo: z.string().default(""),
  emailCc: z.string().default(""),
  emailBcc: z.string().default(""),
  emailSubject: z.string().default(""),
  emailBody: z.string().default(""),
  emailTemplate: z.string().default(""),
  emailAttachments: z.string().default(""),
  emailPriority: z.enum(["", "normal", "low", "high"]).default(""),
  emailReturnReceipt: z.boolean().default(false),
  emailReadReceipt: z.boolean().default(false),
  removeFile: z.boolean().default(false),
  includeIsdoc: z.boolean().default(false),
  isdocGraphicNote: z.enum(["", "topRight", "topLeft", "bottomRight", "bottomLeft"]).default(""),
  parameters: z.record(z.string(), z.any()).default({})
});

const batchWriteOperationSchema = z.discriminatedUnion("tool", [
  z.object({ requestId: z.string().default(""), tool: z.literal("create_address"), data: addressCreateSchema.extend({ company: z.string() }) }),
  z.object({ requestId: z.string().default(""), tool: z.literal("manage_address"), data: addressManageSchema }),
  z.object({ requestId: z.string().default(""), tool: z.literal("create_invoice"), data: invoiceCreateSchema }),
  z.object({ requestId: z.string().default(""), tool: z.literal("create_other_liability"), data: otherLiabilityCreateSchema }),
  z.object({ requestId: z.string().default(""), tool: z.literal("create_other_receivable"), data: otherLiabilityCreateSchema }),
  z.object({ requestId: z.string().default(""), tool: z.literal("create_cash_voucher"), data: cashVoucherCreateSchema }),
  z.object({ requestId: z.string().default(""), tool: z.literal("create_stock"), data: stockCreateSchema }),
  z.object({ requestId: z.string().default(""), tool: z.literal("manage_stock"), data: stockManageSchema }),
  z.object({ requestId: z.string().default(""), tool: z.literal("create_order"), data: orderCreateSchema }),
  z.object({ requestId: z.string().default(""), tool: z.literal("create_bank_document"), data: genericDocumentCreateSchema }),
  z.object({ requestId: z.string().default(""), tool: z.literal("create_internal_document"), data: genericDocumentCreateSchema }),
  z.object({ requestId: z.string().default(""), tool: z.literal("create_stock_receipt"), data: genericDocumentCreateSchema }),
  z.object({ requestId: z.string().default(""), tool: z.literal("create_stock_issue"), data: genericDocumentCreateSchema }),
  z.object({ requestId: z.string().default(""), tool: z.literal("create_stock_transfer"), data: genericDocumentCreateSchema }),
  z.object({ requestId: z.string().default(""), tool: z.literal("create_production_document"), data: genericDocumentCreateSchema }),
  z.object({ requestId: z.string().default(""), tool: z.literal("create_sales_receipt"), data: salesReceiptCreateSchema }),
  z.object({ requestId: z.string().default(""), tool: z.literal("create_offer"), data: genericDocumentCreateSchema }),
  z.object({ requestId: z.string().default(""), tool: z.literal("create_enquiry"), data: genericDocumentCreateSchema }),
  z.object({ requestId: z.string().default(""), tool: z.literal("manage_contract"), data: contractManageSchema }),
  z.object({ requestId: z.string().default(""), tool: z.literal("manage_centre"), data: centreManageSchema }),
  z.object({ requestId: z.string().default(""), tool: z.literal("manage_activity"), data: activityManageSchema }),
  z.object({ requestId: z.string().default(""), tool: z.literal("manage_store"), data: storeManageSchema }),
  z.object({ requestId: z.string().default(""), tool: z.literal("manage_storage"), data: storageManageSchema }),
  z.object({ requestId: z.string().default(""), tool: z.literal("manage_bank_account"), data: bankAccountManageSchema }),
  z.object({ requestId: z.string().default(""), tool: z.literal("manage_group_stock"), data: groupStockManageSchema }),
  z.object({ requestId: z.string().default(""), tool: z.literal("manage_parameter_definition"), data: parameterDefinitionManageSchema }),
  z.object({ requestId: z.string().default(""), tool: z.literal("print"), data: printSchema })
]);

const batchListOperationSchema = z.object({
  requestId: z.string().default(""),
  tool: z.enum(["list_documents", "list_stock", "list_contacts", "list_export_agenda"]),
  agenda: z.string().default("invoice"),
  invoiceType: z.enum(["", ...invoiceTypes]).default(""),
  documentType: z.enum(["", "receivedOrder", "issuedOrder", "receivedOffer", "issuedOffer", "receivedEnquiry", "issuedEnquiry"]).default(""),
  id: z.number().int().default(0),
  extId: z.string().default(""),
  extSystemName: z.string().default(""),
  dateFrom: z.string().default(""),
  dateTill: z.string().default(""),
  company: z.string().default(""),
  ico: z.string().default(""),
  number: z.string().default(""),
  code: z.string().default(""),
  name: z.string().default(""),
  city: z.string().default(""),
  street: z.string().default(""),
  zip: z.string().default(""),
  dic: z.string().default(""),
  EAN: z.string().default(""),
  PLU: z.number().int().default(0),
  storage: z.string().default(""),
  store: z.string().default(""),
  internet: z.boolean().optional(),
  lastChanges: z.string().default(""),
  userFilterName: z.string().default(""),
  queryFilter: z.string().default(""),
  idFrom: z.number().int().default(0),
  count: z.number().int().default(0),
  limit: z.number().int().min(1).max(10_000).default(defaultListLimit),
  includeDocuments: z.boolean().optional(),
  includeAttachments: z.boolean().optional(),
  includeParameters: z.boolean().optional(),
  includeLiquidations: z.boolean().optional(),
  includeRelatedFiles: z.boolean().optional(),
  includeRelatedLinks: z.boolean().optional(),
  includePictures: z.boolean().optional(),
  includeCategories: z.boolean().optional(),
  includeRelatedStocks: z.boolean().optional(),
  includeAlternativeStocks: z.boolean().optional(),
  includeIntParameters: z.boolean().optional(),
  includeStockItem: z.boolean().optional(),
  includeStockAttach: z.boolean().optional(),
  includeStockSerialNumber: z.boolean().optional(),
  includeStockPriceItem: z.boolean().optional(),
  includeStockParameters: z.boolean().optional()
});

const dataExportSpecSchema = z.object({
  requestId: z.string().default(""),
  kind: z.enum(["documents", "stock", "contacts", "export_agenda"]).default("documents"),
  agenda: z.string().default("invoice"),
  invoiceType: z.enum(["", ...invoiceTypes]).default(""),
  documentType: z.enum(["", "receivedOrder", "issuedOrder", "receivedOffer", "issuedOffer", "receivedEnquiry", "issuedEnquiry"]).default(""),
  id: z.number().int().default(0),
  dateFrom: z.string().default(""),
  dateTill: z.string().default(""),
  company: z.string().default(""),
  ico: z.string().default(""),
  number: z.string().default(""),
  lastChanges: z.string().default(""),
  queryFilter: z.string().default(""),
  userFilterName: z.string().default(""),
  pageSize: z.number().int().min(1).max(1_000).default(100),
  maxRecords: z.number().int().min(1).max(100_000).default(1_000),
  previewLimit: z.number().int().min(0).max(100).default(10)
});

const databaseIdSchema = z.string().default("").describe(
  "Registry id or exact POHODA database name. Prefer passing this explicitly on every accounting-unit-specific call. The MCP must also know the unit ICO for the dataPack wrapper, from registry/live discovery or an 8-digit ICO in the database filename."
);

const prepareScannedPdfSchema = z.object({
  pdfPath: z.string().min(1).describe("Absolute path, or path relative to the MCP working directory, of the source PDF accessible to this MCP server."),
  pages: z.array(z.number().int().positive()).max(200).optional().describe("Only these pages are rendered, in original order. Overrides firstPage/lastPage; use visualInspectionPages from extract_pdf_text."),
  outputDirectory: z.string().default("").describe("Optional output root. A content-specific subdirectory is created inside it. Defaults to POHODA_DOCUMENT_IMAGE_DIR or var/document-pages."),
  format: z.enum(["jpeg", "png"]).default("jpeg"),
  dpi: z.number().int().min(96).max(300).default(180),
  jpegQuality: z.number().int().min(50).max(100).default(82),
  firstPage: z.number().int().min(1).default(1),
  lastPage: z.number().int().min(0).default(0).describe("Inclusive last page; 0 means the final PDF page."),
  maxPages: z.number().int().min(1).max(200).default(50),
  maxFileMb: z.number().int().min(1).max(1_000).default(250),
  concurrency: z.number().int().min(1).max(8).default(4),
  password: z.string().default(""),
  inlineImages: z.boolean().default(true).describe("Return rendered pages as MCP image content so the model can inspect them immediately."),
  maxInlinePages: z.number().int().min(1).max(100).default(24)
});

export function registerPohodaTools(server: McpServer, context: PohodaServerContext): void {
  const { client, databaseRegistry } = context;
  const registryClient = context.registryClient === undefined
    ? (/^(0|false|off)$/i.test(process.env.POHODA_REGISTRY_LOOKUP ?? "") ? null : new CzechRegistryClient())
    : context.registryClient;
  const expenseImporter = new ExpenseImporter(client, registryClient, context.pdfArchive);
  const reviewService = new ExpenseReviewService({ client, importer: expenseImporter, lookupSupplier: (input) => lookupSupplierRegistry(registryClient, input), ...(context.reviewDirectory ? { directory: context.reviewDirectory } : {}) });
  const structuredResult = (data: Record<string, any>) => ({ ...jsonResult(data), structuredContent: data, isError: data.ok === false });

  server.registerTool("get_usage_guide", {
    title: "Read the POHODA operator guide",
    description: "Read before processing POHODA documents. Returns the canonical pohoda://guide, including preview-first workflow, accounting rules and limitations. Use this when the client cannot read MCP resources.",
    inputSchema: {},
    annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: false }
  }, async () => structuredResult(POHODA_USAGE_GUIDE));

  server.registerTool("process_bank_statement", {
    title: "Match and settle a bank statement",
    description: "For bank-statement PDFs (not the expense XLSX workflow): read the statement account/IBAN, currency, period and all transactions first. Always call execute=false first: it returns the read-only plan (matched, unmatched, needs_review with blockedBy, diagnostics for POHODA documents whose liquidation state cannot be proven) without accounting writes. execute=true then creates real liquidation links for matched rows only, verifies payment links and remaining balances and returns a checked copy of the PDF. Automatic execution currently supports CZK; foreign currency is blocked before writing until a verified bank rate is available. Matching VS takes priority (oldest document first); double-entry units allow smaller partial payments and verify the remaining balance. Overpayments are not split. Without a matching VS, require an exact outstanding amount: either globally unique or mutually unique within +/-5 calendar days (card purchase date or transfer due date). DE partial payments require verified VAT allocation and currently remain for review. Unmatched, ambiguous and needs_review payments are never written. If execute=true is rejected, return the plan; never bypass it with raw XML or other write tools.",
    inputSchema: {
      databaseId: databaseIdSchema,
      sourcePdfPath: z.string().min(1),
      statementPeriod: z.string().regex(/^\d{4}-(0[1-9]|1[0-2])$/).describe("YYYY-MM from the bank statement; generates statement number 001–012."),
      dateStatement: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
      accountNumber: z.string().optional(), bankCode: z.string().optional(), iban: z.string().optional(),
      currency: z.string().regex(/^[A-Z]{3}$/),
      execute: z.boolean().default(false).describe("False: read-only plan (call this first). True only after presenting that plan, within the user's request to process/settle and any host approval."),
      payments: z.array(z.object({
        movement: z.number().int().min(1).max(999999).describe("Stable movement number from the statement, including unmatched rows; never renumber only matched rows."),
        date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/), amount: z.union([z.number().positive(),z.string().min(1)]),
        direction: z.enum(["expense","receipt"]), variableSymbol: z.string().max(BANK_SYMBOL_MAX_LENGTH).optional(), text: z.string().max(BANK_TEXT_MAX_LENGTH).optional().describe("Informational statement description only; the stored bank text is built from the matched document."),
        mark: z.object({page:z.number().int().min(1),x:z.number().min(0).max(.97),y:z.number().min(.03).max(.97)}).describe("Position of this transaction: y is its vertical centre as a fraction of the displayed page from top-left. The check is drawn at the far right; x is retained for compatibility but ignored.")
      })).min(1).max(1000)
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true }
  }, async ({databaseId,...input}) => {
    const target=await databaseTarget(databaseId);
    return structuredResult(await new BankStatementService(client).process({...input,databaseId:target.database},targetOptions(target)));
  });

  server.registerTool("lookup_supplier_registry", {
    title: "Look up a supplier in Czech public registries",
    description: "Read-only ARES identity/address lookup with current VAT-status evidence. Search by IČO or company name plus address; ambiguous results require a decision. Foreign suppliers bypass ARES. Current status does not prove historical VAT status.",
    inputSchema: {
      ico: z.string().default(""), dic: z.string().default(""), name: z.string().default(""),
      street: z.string().default(""), city: z.string().default(""), zip: z.string().default(""), country: z.string().default(""),
      maxAgeSeconds: z.number().min(0).optional()
    },
    annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: true }
  }, async (input) => structuredResult(await lookupSupplierRegistry(registryClient, input)));
  server.registerTool("prepare_expense_review", {
    title: "Prepare an Excel expense preview for user review",
    description: "Required next step after extracting invoice/receipt PDFs, even if all documents already exist in POHODA. Bank statement PDFs use process_bank_statement instead. Deliver the returned workbookPath as a file link; a summary of findings alone is not completion. Checks POHODA and this batch for duplicates, reuses the batched results for similar-document examples, then creates an editable XLSX preview with coloured duplicate rows and short review notes; NEVER creates or changes POHODA records. Use short Czech descriptions (e.g. Materiál), and put uncertainty in reviewNotes. Wait for the user to review/edit and explicitly request import.",
    inputSchema: {
      databaseId: databaseIdSchema,
      vatPeriod: z.string().regex(/^\d{4}-(0[1-9]|1[0-2])$/),
      documents: z.array(z.object({ requestId: z.string().default(""), tool: z.enum(["create_invoice", "create_other_liability", "create_cash_voucher"]), data: z.record(z.string(), z.any()), reviewNotes: z.string().default("") })).min(1).max(500)
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true }
  }, async ({ databaseId, ...input }) => {
    const target = await databaseTarget(databaseId);
    return structuredResult(await reviewService.prepare({ ...input, databaseId: target.database, target: targetOptions(target) }));
  });
  server.registerTool("inspect_expense_review", {
    title: "Read an edited expense review workbook without importing",
    description: "Rereads the actual edited XLSX and reports importable, skipped and unresolved rows. Review notes never become POHODA notes. Does not write accounting records.",
    inputSchema: { reviewId: z.string().min(1), workbookPath: z.string().default("") },
    annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: false }
  }, async ({ reviewId, workbookPath }) => structuredResult(await reviewService.inspect({ reviewId, ...(workbookPath ? { workbookPath } : {}) })));
  server.registerTool("import_expense_review", {
    title: "Import the user-reviewed Excel expense workbook",
    description: "Only call after the user explicitly requests import of the reviewed spreadsheet. Requires expectedWorkbookSha256 from inspect_expense_review; rereads that exact version, validates all selected rows, then imports using exact amounts, supplier linking, PDF attachments and read-back verification. approved must explicitly be true; never infer approval from a request to process PDFs.",
    inputSchema: { reviewId: z.string().min(1), workbookPath: z.string().default(""), expectedWorkbookSha256: z.string().regex(/^[a-f0-9]{64}$/).describe("Exact workbookSha256 returned by inspect_expense_review for the reviewed version."), approved: z.literal(true), databaseId: databaseIdSchema },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true }
  }, async ({ reviewId, workbookPath, expectedWorkbookSha256, approved, databaseId }) => {
    const target = await databaseTarget(databaseId);
    return structuredResult(await reviewService.importReviewed({ reviewId, ...(workbookPath ? { workbookPath } : {}), expectedWorkbookSha256, approved, databaseId: target.database, target: targetOptions(target) }));
  });
  const exportStore = context.exportStore ?? new ExportStore(process.env.POHODA_XML_EXPORT_DIR ?? join(process.cwd(), "var", "exports"));

  server.registerTool("prepare_scanned_pdf", {
    title: "Render a scanned PDF into page images",
    description: "Renders PDF pages into separate compact JPEG or lossless PNG files with bounded parallelism and cache reuse. By default all selected pages are also returned as MCP image content, allowing the model to inspect a scanned invoice/receipt bundle immediately. Render once and extract all source documents. Invoice/receipt PDFs then use prepare_expense_review and return the XLSX; bank statement PDFs use process_bank_statement and return the checked PDF after verified liquidation.",
    inputSchema: prepareScannedPdfSchema.shape,
    outputSchema: {
      pdfPath: z.string(),
      outputDirectory: z.string(),
      manifestPath: z.string(),
      pageCount: z.number(),
      selectedPageCount: z.number(),
      firstPage: z.number(),
      lastPage: z.number(),
      format: z.enum(["jpeg", "png"]),
      dpi: z.number(),
      cached: z.boolean(),
      durationMs: z.number(),
      inlineImageCount: z.number(),
      pages: z.array(z.object({
        page: z.number(),
        path: z.string(),
        mimeType: z.enum(["image/jpeg", "image/png"]),
        width: z.number(),
        height: z.number(),
        bytes: z.number()
      }))
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false }
  }, async ({ outputDirectory, password, inlineImages, maxInlinePages, ...options }) => {
    const prepared = await preparePdfPages({
      ...options,
      outputDirectory: outputDirectory || undefined,
      password: password || undefined
    });
    const inlinePages = inlineImages ? prepared.pages.slice(0, maxInlinePages) : [];
    const inlineContent = (await Promise.all(inlinePages.map(async (page) => ([{
      type: "text" as const,
      text: `PDF page ${page.page} (${page.width}x${page.height}, ${page.path})`
    }, {
      type: "image" as const,
      data: (await readFile(page.path)).toString("base64"),
      mimeType: page.mimeType
    }])))).flat();
    const structuredContent = {
      ...prepared,
      inlineImageCount: inlinePages.length
    };
    const omitted = prepared.selectedPageCount - inlinePages.length;
    const note = omitted > 0 && inlineImages
      ? ` Rendered every page, but only inlined ${inlinePages.length}; use the returned page paths or call a smaller firstPage/lastPage range to inline the remaining ${omitted}.`
      : "";
    return {
      content: [{
        type: "text" as const,
        text: `Rendered ${prepared.selectedPageCount}/${prepared.pageCount} PDF pages to ${prepared.outputDirectory} in ${prepared.durationMs} ms${prepared.cached ? " (cache hit)" : ""}.${note} Next: extract all source documents. For invoice/receipt PDFs call prepare_expense_review and deliver the XLSX, including duplicates and discrepancies. For bank statement PDFs call process_bank_statement; return its checked PDF after verified settlement.`
      }, ...inlineContent],
      structuredContent
    };
  });

  server.registerTool("extract_pdf_text", {
    title: "Read a PDF's text layer (read-only, no OCR)",
    description: "Fast read-only extraction of the existing PDF text layer with bundled pdf.js; no external tools, no OCR, no files written, original untouched. Returns per-page lines in reading order with y (vertical centre as a fraction of the displayed page from the top, usable as process_bank_statement mark.y), page count and quality flags. Use it first for digital PDFs such as bank statements. Pages with needsVisualInspection=true (no, sparse or unreliable text, or a page-sized scan image) must be rendered with prepare_scanned_pdf and read visually; missing text never means a blank page. Bank statement PDFs then use process_bank_statement, never the expense XLSX workflow.",
    inputSchema: {
      pdfPath: z.string().min(1).describe("Absolute path, or path relative to the MCP working directory, of the source PDF accessible to this MCP server."),
      pages: z.array(z.number().int().min(1)).max(500).default([]).describe("Specific 1-based pages, returned in page order. Overrides firstPage/lastPage."),
      firstPage: z.number().int().min(1).default(1),
      lastPage: z.number().int().min(0).default(0).describe("Inclusive last page; 0 means the final PDF page."),
      maxPages: z.number().int().min(1).max(500).default(100),
      maxCharsPerPage: z.number().int().min(1_000).max(200_000).default(20_000),
      maxTotalChars: z.number().int().min(1_000).max(1_000_000).default(150_000).describe("Response text budget. Later pages keep their flags but omit text; continue from continueFromPage."),
      maxFileMb: z.number().int().min(1).max(1_000).default(250),
      password: z.string().default("")
    },
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false }
  }, async ({ pages, password, ...options }) => {
    const extracted = await extractPdfText({ ...options, pages: pages.length ? pages : undefined, password: password || undefined });
    return { content: [{ type: "text" as const, text: renderPdfText(extracted) }], structuredContent: extracted };
  });

  server.registerTool("status", {
    title: "Check Pohoda XML transport status",
    description: "Check local Pohoda /XML transport configuration.",
    inputSchema: { companyDetail: z.boolean().default(false) },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true }
  }, async ({ companyDetail }) => jsonResult(client.getStatus(companyDetail)));

  server.registerTool("list_xml_databases", {
    title: "List known Pohoda XML databases",
    description: "Lists configured registry entries and filesystem database guesses. This is refreshed on every call; use includeLive=true to also ask POHODA for the official current accounting-unit list.",
    inputSchema: {
      includeLive: z.boolean().default(false),
      liveLimit: z.number().int().min(1).max(10_000).default(defaultListLimit)
    },
    annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: false }
  }, async ({ includeLive, liveLimit }) => {
    if (!databaseRegistry && !includeLive) {
      throw new Error("XML database registry is not configured. Set POHODA_XML_DATABASES_FILE or POHODA_DATA_DIR.");
    }
    const databases = databaseRegistry ? await databaseRegistry.all() : [];
    const live = includeLive ? extractAccountingUnits(assertOk(await client.listAccountingUnits()), liveLimit) : [];
    return jsonResult({ databases: dedupeDatabases([...databases, ...live]) });
  });

  server.registerTool("current_database", {
    title: "Show configured default Pohoda XML database",
    description: "Diagnostic helper for the configured fallback database and ICO. Normal work should pass databaseId directly on each tool call.",
    inputSchema: { includeStatus: z.boolean().default(true) },
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true }
  }, async ({ includeStatus }) => jsonResult({
    database: client.getDatabase(),
    ico: client.getIco(),
    ...(includeStatus ? { status: client.getStatusNoStart(true) } : {})
  }));

  server.registerTool("list_accounting_units", {
    title: "List Pohoda accounting units",
    description: "Discover accounting units/clients visible to the configured POHODA user. Returns compact paginated rows by default, with fuzzy search over name, person name, ICO, DIČ, database, city, address, and id fields.",
    inputSchema: {
      query: z.string().default(""),
      ico: z.string().default(""),
      dic: z.string().default(""),
      year: z.number().int().default(0),
      database: z.string().default(""),
      city: z.string().default(""),
      cursor: z.string().default(""),
      limit: z.number().int().min(1).max(500).default(50),
      includeRaw: z.boolean().default(false)
    },
    outputSchema: {
      total: z.number(),
      returned: z.number(),
      nextCursor: z.string(),
      query: z.string(),
      filters: z.record(z.string(), z.any()),
      units: z.array(z.record(z.string(), z.any()))
    },
    annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: true }
  }, async (args) => {
    const data = assertOk(await client.listAccountingUnits());
    const units = extractAccountingUnits(data, 10_000, args.includeRaw);
    const page = accountingUnitPage(units, args);
    return {
      content: [{ type: "text" as const, text: stringify(page) }],
      structuredContent: page
    };
  });

  server.registerTool("list_documents", {
    title: "List Pohoda documents",
    inputSchema: {
      agenda: z.enum(documentAgendas),
      invoiceType: z.enum(["", ...invoiceTypes]).default(""),
      documentType: z.enum(["", "receivedOrder", "issuedOrder", "receivedOffer", "issuedOffer", "receivedEnquiry", "issuedEnquiry"]).default(""),
      id: z.number().int().default(0),
      extId: z.string().default(""),
      extSystemName: z.string().default(""),
      dateFrom: z.string().default(""),
      dateTill: z.string().default(""),
      company: z.string().default(""),
      ico: z.string().default(""),
      number: z.string().default(""),
      lastChanges: z.string().default(""),
      userFilterName: z.string().default(""),
      queryFilter: z.string().default(""),
      idFrom: z.number().int().default(0),
      count: z.number().int().default(0),
      includeDocuments: z.boolean().optional(),
      includeAttachments: z.boolean().optional(),
      includeParameters: z.boolean().optional(),
      includeLiquidations: z.boolean().optional(),
      limit: z.number().int().min(1).max(10_000).default(defaultListLimit),
      databaseId: databaseIdSchema
    },
    annotations: { readOnlyHint: true, openWorldHint: true }
  }, async (args) => {
    if (args.agenda === "invoice" && args.invoiceType === "") {
      throw new Error("invoiceType is required for invoice exports.");
    }
    if (args.agenda === "order" && args.documentType === "") {
      throw new Error("documentType is required for order exports (receivedOrder or issuedOrder).");
    }
    assertExtId(args.extId, args.extSystemName);
    const target = await databaseTarget(args.databaseId);
    const filter = clean({
      id: args.id || undefined,
      extId: args.extId ? { ids: args.extId, exSystemName: args.extSystemName } : undefined,
      dateFrom: args.dateFrom,
      dateTill: args.dateTill,
      company: args.company,
      ico: args.ico,
      number: args.number,
      lastChanges: args.lastChanges,
      userFilterName: args.userFilterName,
      queryFilter: args.queryFilter
    });
    const subtype = args.agenda === "invoice" ? args.invoiceType : args.documentType;
    return jsonText(jsonList(assertOk(await client.listRecords(args.agenda, filter, subtype, {
      idFrom: args.idFrom,
      count: args.count || args.limit,
      restrictions: documentRestrictions(args.agenda, args),
      ...targetOptions(target)
    })), args.limit));
  });

  server.registerTool("list_stock", {
    title: "List Pohoda stock items",
    inputSchema: {
      id: z.number().int().default(0), extId: z.string().default(""), extSystemName: z.string().default(""),
      code: z.string().default(""), name: z.string().default(""), EAN: z.string().default(""), PLU: z.number().int().default(0),
      storage: z.string().default(""), store: z.string().default(""), internet: z.boolean().optional(),
      lastChanges: z.string().default(""), userFilterName: z.string().default(""), queryFilter: z.string().default(""),
      idFrom: z.number().int().default(0), count: z.number().int().default(0),
      includeRelatedFiles: z.boolean().optional(), includeRelatedLinks: z.boolean().optional(), includePictures: z.boolean().optional(),
      includeCategories: z.boolean().optional(), includeRelatedStocks: z.boolean().optional(), includeAlternativeStocks: z.boolean().optional(),
      includeIntParameters: z.boolean().optional(), includeStockItem: z.boolean().optional(), includeStockAttach: z.boolean().optional(),
      includeStockSerialNumber: z.boolean().optional(), includeStockPriceItem: z.boolean().optional(), includeStockParameters: z.boolean().optional(),
      includeAttachments: z.boolean().optional(), limit: z.number().int().min(1).default(defaultListLimit), databaseId: databaseIdSchema
    },
    annotations: { readOnlyHint: true, openWorldHint: true }
  }, async (args) => {
    const target = await databaseTarget(args.databaseId);
    assertExtId(args.extId, args.extSystemName);
    return jsonText(jsonList(assertOk(await client.listRecords("stock", clean({
      id: args.id || undefined,
      extId: args.extId ? { ids: args.extId, exSystemName: args.extSystemName } : undefined,
      code: args.code, name: args.name, EAN: args.EAN, PLU: args.PLU || undefined,
      storage: args.storage, store: args.store, internet: args.internet,
      lastChanges: args.lastChanges, userFilterName: args.userFilterName, queryFilter: args.queryFilter
    }), "", {
      idFrom: args.idFrom,
      count: args.count || args.limit,
      restrictions: clean({
        "lStk:relatedFiles": args.includeRelatedFiles, "lStk:relatedLinks": args.includeRelatedLinks, "lStk:pictures": args.includePictures,
        "lStk:categories": args.includeCategories, "lStk:relatedStocks": args.includeRelatedStocks, "lStk:alternativeStocks": args.includeAlternativeStocks,
        "lStk:intParameters": args.includeIntParameters, "lStk:stockItem": args.includeStockItem, "lStk:stockAttach": args.includeStockAttach,
        "lStk:stockSerialNumber": args.includeStockSerialNumber, "lStk:stockPriceItem": args.includeStockPriceItem, "lStk:stockParameters": args.includeStockParameters,
        "lStk:attachments": args.includeAttachments
      }),
      ...targetOptions(target)
    })), args.limit));
  });

  server.registerTool("list_contacts", {
    title: "List Pohoda contacts",
    inputSchema: {
      id: z.number().int().default(0), extId: z.string().default(""), extSystemName: z.string().default(""),
      company: z.string().default(""), ico: z.string().default(""), name: z.string().default(""), city: z.string().default(""),
      street: z.string().default(""), zip: z.string().default(""), dic: z.string().default(""), number: z.string().default(""),
      lastChanges: z.string().default(""), userFilterName: z.string().default(""), queryFilter: z.string().default(""),
      idFrom: z.number().int().default(0), count: z.number().int().default(0), includeAttachments: z.boolean().optional(),
      limit: z.number().int().min(1).default(defaultListLimit), databaseId: databaseIdSchema
    },
    annotations: { readOnlyHint: true, openWorldHint: true }
  }, async (args) => {
    const target = await databaseTarget(args.databaseId);
    assertExtId(args.extId, args.extSystemName);
    return jsonText(jsonList(assertOk(await client.listRecords("addressbook", clean({
      id: args.id || undefined,
      extId: args.extId ? { ids: args.extId, exSystemName: args.extSystemName } : undefined,
      company: args.company, ico: args.ico, name: args.name, city: args.city, street: args.street, zip: args.zip, dic: args.dic,
      addressNumber: args.number, lastChanges: args.lastChanges, userFilterName: args.userFilterName, queryFilter: args.queryFilter
    }), "", {
      idFrom: args.idFrom, count: args.count || args.limit,
      restrictions: clean({ "lAdb:attachments": args.includeAttachments }),
      ...targetOptions(target)
    })), args.limit));
  });

  server.registerTool("list_export_agenda", {
    title: "List Pohoda export agenda",
    inputSchema: {
      agenda: z.enum(exportAgendas), id: z.number().int().default(0), lastChanges: z.string().default(""),
      userFilterName: z.string().default(""), queryFilter: z.string().default(""), idFrom: z.number().int().default(0),
      count: z.number().int().default(0), limit: z.number().int().min(1).default(defaultListLimit), databaseId: databaseIdSchema
    },
    annotations: { readOnlyHint: true, openWorldHint: true }
  }, async (args) => {
    const target = await databaseTarget(args.databaseId);
    assertExportAgendaFilters(args.agenda, args);
    return jsonText(jsonList(assertOk(await client.listRecords(args.agenda, clean({
      id: args.id || undefined, lastChanges: args.lastChanges, userFilterName: args.userFilterName, queryFilter: args.queryFilter
    }), "", {
      idFrom: args.idFrom,
      count: exportAgendasWithoutServerLimit.includes(args.agenda as any) ? args.count : (args.count || args.limit),
      ...targetOptions(target)
    })), args.limit));
  });

  server.registerTool("batch_list_records", {
    title: "Batch multiple Pohoda read/list requests",
    description: "Runs multiple compatible read/list requests for the same accounting unit in one POHODA /XML process by packing them into a single dataPack. Use this when an agent knows it needs several lists or summaries at once.",
    inputSchema: {
      operations: z.array(batchListOperationSchema).min(1).max(25),
      databaseId: databaseIdSchema,
      dataPackId: z.string().default("")
    },
    outputSchema: {
      ok: z.boolean(),
      state: z.string(),
      database: z.string(),
      operationCount: z.number(),
      transport: z.record(z.string(), z.any()),
      results: z.array(z.record(z.string(), z.any()))
    },
    annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: true }
  }, async ({ operations, databaseId, dataPackId }) => {
    const plans = operations.map((operation, index) => batchListOperationPlan(operation, index));
    const target = await databaseTarget(databaseId);
    const response = await client.listRecordsBatch(plans.map((plan) => ({
      agenda: plan.agenda,
      filter: plan.filter,
      subType: plan.subtype,
      options: plan.options,
      note: `${plan.requestId}:${plan.tool}`
    })), dataPackId, targetOptions(target));
    const data = response.toArray();
    const results = plans.map((plan, index) => compactBatchListResult(plan, data.items[index]));
    const structuredContent = {
      ok: data.state === "ok" && results.every((result) => result.ok),
      state: data.state,
      database: activeDatabase(target),
      operationCount: plans.length,
      transport: data.transport,
      results
    };
    return {
      content: [{ type: "text" as const, text: stringify(structuredContent) }],
      structuredContent
    };
  });

  server.registerTool("list_balance", {
    title: "List Pohoda balance / saldo",
    description: "Exports POHODA saldo (balance) through lst:listBalanceRequest. Use for open receivables/payables by date; this is read-only and not part of batch_write.",
    inputSchema: {
      ...balanceListSchema.shape,
      databaseId: databaseIdSchema
    },
    annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: true }
  }, async ({ databaseId, ...options }) => {
    const target = await databaseTarget(databaseId);
    return jsonText(jsonList(assertOk(await client.listBalance(options, "", targetOptions(target))), options.limit));
  });

  server.registerTool("create_invoice", {
    title: "Create Pohoda invoice",
    description: "Creates a POHODA invoice. receivedInvoice/commitment must use prepare_expense_review and import_expense_review instead of direct creation. Supplier resolution, late-period dates, PN treatment and read-back verification are automatic. Preserve original document facts in source* fields.",
    inputSchema: {
      ...invoiceCreateSchema.shape,
      dataPackId: z.string().default(""), databaseId: databaseIdSchema
    },
    annotations: { destructiveHint: false, idempotentHint: false, openWorldHint: true }
  }, async ({ items, dataPackId, databaseId, ...header }) => {
    const target = targetOptions(await databaseTarget(databaseId));
    if (["receivedInvoice", "commitment"].includes(header.type)) requireReviewedExpenseImport();
    requireItemMode(header.type, items);
    return jsonResult(assertOk(await client.createInvoice(header, items, dataPackId, target)));
  });

  server.registerTool("create_other_liability", {
    title: "Create Pohoda other liability",
    description: "Use prepare_expense_review then import_expense_review for Ostatni zavazky; direct expense creation is disabled. cardPayment=true applies the K/variable-symbol policy with the unit's live card number series. Supplier linking and stored-field verification are automatic.",
    inputSchema: {
      ...otherLiabilityCreateSchema.shape,
      dataPackId: z.string().default(""), databaseId: databaseIdSchema
    },
    annotations: { destructiveHint: false, idempotentHint: false, openWorldHint: true }
  }, async () => requireReviewedExpenseImport());

  server.registerTool("create_other_receivable", {
    title: "Create Pohoda other receivable",
    description: "Creates one Ostatni pohledavka using inv:invoice with invoiceType=receivable. Use this for other receivables instead of raw XML.",
    inputSchema: {
      ...otherLiabilityCreateSchema.shape,
      dataPackId: z.string().default(""), databaseId: databaseIdSchema
    },
    annotations: { destructiveHint: false, idempotentHint: false, openWorldHint: true }
  }, async ({ items, dataPackId, databaseId, ...header }) => {
    requireItemMode("receivable", items);
    return jsonResult(assertOk(await client.createOtherReceivable(header, items, dataPackId, targetOptions(await databaseTarget(databaseId)))));
  });

  server.registerTool("create_address", {
    title: "Create Pohoda contact",
    inputSchema: {
      ...addressCreateSchema.shape, company: z.string().min(1), dataPackId: z.string().default(""), databaseId: databaseIdSchema
    },
    annotations: { destructiveHint: false, idempotentHint: false, openWorldHint: true }
  }, async ({ dataPackId, databaseId, ...data }) =>
    jsonResult(assertOk(await client.createAddress(data, dataPackId, targetOptions(await databaseTarget(databaseId))))));

  server.registerTool("create_cash_voucher", {
    title: "Create Pohoda cash voucher",
    description: "Creates Pokladna receipts or expenses. Cash expenses must use prepare_expense_review and import_expense_review; preserve actual datePayment. Doklad is only filled above CZK 10000 final payable. PN cash expenses have no KH date. Receipts retain their ordinary item workflow.",
    inputSchema: {
      ...cashVoucherCreateSchema.shape,
      dataPackId: z.string().default(""), databaseId: databaseIdSchema
    },
    annotations: { destructiveHint: false, idempotentHint: false, openWorldHint: true }
  }, async ({ items, dataPackId, databaseId, ...header }) => {
    const target = targetOptions(await databaseTarget(databaseId));
    if (header.type === "expense") requireReviewedExpenseImport();
    requireItemMode(header.type, items);
    return jsonResult(assertOk(await client.createCashVoucher(header, items, dataPackId, target)));
  });

  server.registerTool("manage_activity", {
    title: "Manage Pohoda activity",
    description: "Adds, updates, or deletes a Cinnost/Activity record. POHODA update/delete filters for activities support numeric id, so use list_export_agenda(agenda=activity) first when you only know the code/name.",
    inputSchema: {
      ...activityManageSchema.shape,
      dataPackId: z.string().default(""), databaseId: databaseIdSchema
    },
    annotations: { destructiveHint: true, idempotentHint: false, openWorldHint: true }
  }, async ({ action, matchId, dataPackId, databaseId, ...data }) =>
    jsonResult(assertOk(await client.manageActivity(action, data, { id: matchId || data.id }, dataPackId, targetOptions(await databaseTarget(databaseId))))));

  server.registerTool("batch_create_invoices", {
    title: "Batch create Pohoda invoices with optional contacts",
    description: "Creates up to 50 invoices for one accounting unit in a single POHODA /XML run. Use this instead of repeated create_address/create_invoice calls when creating multiple invoices, especially when each invoice needs a new addressbook contact. Received invoices/commitments require the reviewed Excel workflow; this direct batch tool is for other invoice types.",
    inputSchema: {
      invoices: z.array(batchInvoiceCreateSchema).min(1).max(50),
      dataPackId: z.string().default(""),
      databaseId: databaseIdSchema
    },
    annotations: { destructiveHint: false, idempotentHint: false, openWorldHint: true }
  }, async ({ invoices, dataPackId, databaseId }) => {
    const plans = invoices.map((entry, index) => batchInvoiceCreatePlan(entry, index));
    const target = await databaseTarget(databaseId);
    if (plans.some((plan) => ["receivedInvoice", "commitment"].includes(plan.header.type))) requireReviewedExpenseImport();
    const response = await client.createInvoiceBatch(plans.map((plan) => ({
      requestId: plan.requestId,
      ...(plan.address ? { address: plan.address } : {}),
      header: plan.header,
      items: plan.items
    })), dataPackId, targetOptions(target));
    const data = response.toArray();
    const results = compactBatchCreateInvoiceResults(plans, data.items);
    const structuredContent = {
      ok: data.state === "ok" && results.every((result) => result.ok),
      state: data.state,
      database: activeDatabase(target),
      invoiceCount: plans.length,
      dataPackItemCount: data.items.length,
      transport: data.transport,
      results
    };
    return {
      content: [{ type: "text" as const, text: stringify(structuredContent) }],
      structuredContent
    };
  });

  server.registerTool("batch_write", {
    title: "Batch multiple Pohoda write/output operations",
    description: "Runs multiple typed write/output operations for one accounting unit in a single POHODA /XML process by packing them into one dataPack. Use this for non-expense mixed writes instead of repeated single calls. Received invoices, other liabilities and cash expenses require prepare_expense_review and import_expense_review; this batch cannot bypass the review.",
    inputSchema: {
      operations: z.array(batchWriteOperationSchema).min(1).max(100),
      dataPackId: z.string().default(""),
      databaseId: databaseIdSchema
    },
    annotations: { destructiveHint: false, idempotentHint: false, openWorldHint: true }
  }, async ({ operations, dataPackId, databaseId }) => {
    const plans = operations.map((operation, index) => batchWriteOperationPlan(operation, index));
    const target = await databaseTarget(databaseId);
    const operationsToWrite = plans.map((plan) => plan.operation);
    if (operationsToWrite.some((op) => op.tool === "create_other_liability" || (op.tool === "create_invoice" && ["receivedInvoice", "commitment"].includes(op.header.type)) || (op.tool === "create_cash_voucher" && op.header.type === "expense"))) {
      requireReviewedExpenseImport();
    }
    const response = await client.writeBatch(operationsToWrite, dataPackId, targetOptions(target));
    const data = response.toArray();
    const results = plans.map((plan, index) => compactBatchWriteResult(plan, data.items[index]));
    const structuredContent = {
      ok: data.state === "ok" && results.every((result) => result.ok),
      state: data.state,
      database: activeDatabase(target),
      operationCount: plans.length,
      transport: data.transport,
      results
    };
    return {
      content: [{ type: "text" as const, text: stringify(structuredContent) }],
      structuredContent
    };
  });

  server.registerTool("create_stock", {
    title: "Create Pohoda stock item",
    inputSchema: {
      code: z.string(), name: z.string(), sellingPrice: z.number(), unit: z.string().default("ks"), storage: z.string().default(""),
      vatRate: z.enum(vatRates).default("high"), purchasingPrice: z.number().default(0), EAN: z.string().default(""), PLU: z.number().int().default(0),
      isSales: z.boolean().default(true), isInternet: z.boolean().default(false), description: z.string().default(""), description2: z.string().default(""),
      limitMin: z.number().default(0), limitMax: z.number().default(0), mass: z.number().default(0), supplierId: z.number().int().default(0),
      guarantee: z.number().int().default(0), guaranteeType: z.string().default("year"), shortName: z.string().default(""), nameComplement: z.string().default(""),
      note: z.string().default(""), dataPackId: z.string().default(""), databaseId: databaseIdSchema
    },
    annotations: { destructiveHint: false, idempotentHint: false, openWorldHint: true }
  }, async ({ dataPackId, databaseId, ...data }) =>
    jsonResult(assertOk(await client.createStock(data, dataPackId, targetOptions(await databaseTarget(databaseId))))));

  server.registerTool("create_order", {
    title: "Create Pohoda order",
    inputSchema: {
      type: z.enum(["receivedOrder", "issuedOrder"]), partnerName: z.string(), date: z.string(),
      items: z.array(itemSchema).min(1), partnerIco: z.string().default(""), dataPackId: z.string().default(""), databaseId: databaseIdSchema
    },
    annotations: { destructiveHint: false, idempotentHint: false, openWorldHint: true }
  }, async ({ items, dataPackId, databaseId, ...header }) =>
    jsonResult(assertOk(await client.createOrder(header, items, dataPackId, targetOptions(await databaseTarget(databaseId))))));

  server.registerTool("manage_address", {
    title: "Manage Pohoda contact",
    description: "Adds, updates, or deletes an addressbook contact. Use create_address for simple adds; use this when updating/deleting by id, extId, ICO, company, or code-like filters.",
    inputSchema: {
      ...addressManageSchema.shape,
      dataPackId: z.string().default(""), databaseId: databaseIdSchema
    },
    annotations: { destructiveHint: true, idempotentHint: false, openWorldHint: true }
  }, async ({ action, match, dataPackId, databaseId, ...data }) =>
    jsonResult(assertOk(await client.manageAddress(action, data, match, dataPackId, targetOptions(await databaseTarget(databaseId))))));

  server.registerTool("manage_stock", {
    title: "Manage Pohoda stock item",
    description: "Adds, updates, or deletes one stock card. Use action=update/delete with match.id, match.extId+extSystemName, or match.code after listing stock.",
    inputSchema: {
      ...stockManageSchema.shape,
      dataPackId: z.string().default(""), databaseId: databaseIdSchema
    },
    annotations: { destructiveHint: true, idempotentHint: false, openWorldHint: true }
  }, async ({ action, match, dataPackId, databaseId, ...data }) =>
    jsonResult(assertOk(await client.manageStock(action, data, match, dataPackId, targetOptions(await databaseTarget(databaseId))))));

  server.registerTool("create_bank_document", {
    title: "Create Pohoda bank document",
    description: "Creates a plain Banka record; this alone does not settle an invoice. For statement PDFs and actual liquidation use process_bank_statement. statementPeriod derives the statement number 001–012; supply the correct account explicitly.",
    inputSchema: { ...genericDocumentCreateSchema.shape, dataPackId: z.string().default(""), databaseId: databaseIdSchema },
    annotations: { destructiveHint: false, idempotentHint: false, openWorldHint: true }
  }, async ({ items, dataPackId, databaseId, ...header }) =>
    jsonResult(assertOk(await client.createBankDocument(header, items, dataPackId, targetOptions(await databaseTarget(databaseId))))));

  server.registerTool("create_internal_document", {
    title: "Create Pohoda internal document",
    description: "Creates one Interni doklad (int:intDoc) with accounting, VAT, activity/centre/contract, partner, summary, and optional parameters.",
    inputSchema: { ...genericDocumentCreateSchema.shape, dataPackId: z.string().default(""), databaseId: databaseIdSchema },
    annotations: { destructiveHint: false, idempotentHint: false, openWorldHint: true }
  }, async ({ items, dataPackId, databaseId, ...header }) =>
    jsonResult(assertOk(await client.createInternalDocument(header, items, dataPackId, targetOptions(await databaseTarget(databaseId))))));

  server.registerTool("create_stock_receipt", {
    title: "Create Pohoda stock receipt",
    description: "Creates one Prijemka (pri:prijemka) stock receipt. Use stockCode/stockId on items and batch it with address/stock setup when needed.",
    inputSchema: { ...genericDocumentCreateSchema.shape, dataPackId: z.string().default(""), databaseId: databaseIdSchema },
    annotations: { destructiveHint: false, idempotentHint: false, openWorldHint: true }
  }, async ({ items, dataPackId, databaseId, ...header }) =>
    jsonResult(assertOk(await client.createStockReceipt(header, items, dataPackId, targetOptions(await databaseTarget(databaseId))))));

  server.registerTool("create_stock_issue", {
    title: "Create Pohoda stock issue",
    description: "Creates one Vydejka (vyd:vydejka) stock issue. Use stockCode/stockId on items; stock availability is validated by POHODA.",
    inputSchema: { ...genericDocumentCreateSchema.shape, dataPackId: z.string().default(""), databaseId: databaseIdSchema },
    annotations: { destructiveHint: false, idempotentHint: false, openWorldHint: true }
  }, async ({ items, dataPackId, databaseId, ...header }) =>
    jsonResult(assertOk(await client.createStockIssue(header, items, dataPackId, targetOptions(await databaseTarget(databaseId))))));

  server.registerTool("create_stock_transfer", {
    title: "Create Pohoda stock transfer",
    description: "Creates one Prevodka (pre:prevodka) transfer between stores/storage. Use sourceStore/destinationStore or extraHeader/extraItem for agenda-specific fields.",
    inputSchema: { ...genericDocumentCreateSchema.shape, dataPackId: z.string().default(""), databaseId: databaseIdSchema },
    annotations: { destructiveHint: false, idempotentHint: false, openWorldHint: true }
  }, async ({ items, dataPackId, databaseId, ...header }) =>
    jsonResult(assertOk(await client.createStockTransfer(header, items, dataPackId, targetOptions(await databaseTarget(databaseId))))));

  server.registerTool("create_production_document", {
    title: "Create Pohoda production document",
    description: "Creates one Vyroba (vyr:vyroba) production document. Use stockCode/stockId items and extraItem for production-list details when needed.",
    inputSchema: { ...genericDocumentCreateSchema.shape, dataPackId: z.string().default(""), databaseId: databaseIdSchema },
    annotations: { destructiveHint: false, idempotentHint: false, openWorldHint: true }
  }, async ({ items, dataPackId, databaseId, ...header }) =>
    jsonResult(assertOk(await client.createProductionDocument(header, items, dataPackId, targetOptions(await databaseTarget(databaseId))))));

  server.registerTool("create_sales_receipt", {
    title: "Create Pohoda sales receipt",
    description: "Creates one Prodejka (pro:prodejka) POS/sales receipt, including receipt items and optional payment items.",
    inputSchema: { ...salesReceiptCreateSchema.shape, dataPackId: z.string().default(""), databaseId: databaseIdSchema },
    annotations: { destructiveHint: false, idempotentHint: false, openWorldHint: true }
  }, async ({ items, payments, dataPackId, databaseId, ...header }) =>
    jsonResult(assertOk(await client.createSalesReceipt(header, items, payments, dataPackId, targetOptions(await databaseTarget(databaseId))))));

  server.registerTool("create_offer", {
    title: "Create Pohoda offer",
    description: "Creates one Nabidka (ofr:offer). Set type to issuedOffer/receivedOffer when needed; supports items, partner, validity, summary, activity/centre/contract.",
    inputSchema: { ...genericDocumentCreateSchema.shape, dataPackId: z.string().default(""), databaseId: databaseIdSchema },
    annotations: { destructiveHint: false, idempotentHint: false, openWorldHint: true }
  }, async ({ items, dataPackId, databaseId, ...header }) =>
    jsonResult(assertOk(await client.createOffer(header, items, dataPackId, targetOptions(await databaseTarget(databaseId))))));

  server.registerTool("create_enquiry", {
    title: "Create Pohoda enquiry",
    description: "Creates one Poptavka (enq:enquiry). Set type to issuedEnquiry/receivedEnquiry when needed; supports items, partner, validity, activity/centre/contract.",
    inputSchema: { ...genericDocumentCreateSchema.shape, dataPackId: z.string().default(""), databaseId: databaseIdSchema },
    annotations: { destructiveHint: false, idempotentHint: false, openWorldHint: true }
  }, async ({ items, dataPackId, databaseId, ...header }) =>
    jsonResult(assertOk(await client.createEnquiry(header, items, dataPackId, targetOptions(await databaseTarget(databaseId))))));

  server.registerTool("manage_contract", {
    title: "Manage Pohoda contract",
    description: "Creates one Zakazka/contract (con:contract) with contractDesc and optional contractPlan items. Use before documents that reference a contract.",
    inputSchema: { ...contractManageSchema.shape, dataPackId: z.string().default(""), databaseId: databaseIdSchema },
    annotations: { destructiveHint: false, idempotentHint: false, openWorldHint: true }
  }, async ({ planItems, dataPackId, databaseId, ...data }) =>
    jsonResult(assertOk(await client.manageContract(data, planItems, dataPackId, targetOptions(await databaseTarget(databaseId))))));

  server.registerTool("manage_centre", {
    title: "Manage Pohoda centre",
    description: "Adds, updates, or deletes one Stredisko/Centre codebook record. Update/delete should use match.id when possible.",
    inputSchema: { ...centreManageSchema.shape, dataPackId: z.string().default(""), databaseId: databaseIdSchema },
    annotations: { destructiveHint: true, idempotentHint: false, openWorldHint: true }
  }, async ({ action, match, dataPackId, databaseId, ...data }) =>
    jsonResult(assertOk(await client.manageCentre(action, data, match, dataPackId, targetOptions(await databaseTarget(databaseId))))));

  server.registerTool("manage_store", {
    title: "Manage Pohoda store",
    description: "Creates/imports one POHODA store/warehouse setup record (sto:store). This is an administrative setup tool and can be batched with other setup writes.",
    inputSchema: { ...storeManageSchema.shape, dataPackId: z.string().default(""), databaseId: databaseIdSchema },
    annotations: { destructiveHint: false, idempotentHint: false, openWorldHint: true }
  }, async ({ dataPackId, databaseId, ...data }) =>
    jsonResult(assertOk(await client.manageStore(data, dataPackId, targetOptions(await databaseTarget(databaseId))))));

  server.registerTool("manage_storage", {
    title: "Manage Pohoda storage tree",
    description: "Imports POHODA storage classification/tree entries (str:storage). Pass storages for multiple roots or code/name/subStorages for one root.",
    inputSchema: { ...storageManageSchema.shape, dataPackId: z.string().default(""), databaseId: databaseIdSchema },
    annotations: { destructiveHint: false, idempotentHint: false, openWorldHint: true }
  }, async ({ dataPackId, databaseId, ...data }) =>
    jsonResult(assertOk(await client.manageStorage(data, dataPackId, targetOptions(await databaseTarget(databaseId))))));

  server.registerTool("manage_bank_account", {
    title: "Manage Pohoda bank account",
    description: "Adds a POHODA bank account (bka:bankAccount). The current official schema exposes add; ids, numberAccount, and codeBank are required.",
    inputSchema: { ...bankAccountManageSchema.shape, dataPackId: z.string().default(""), databaseId: databaseIdSchema },
    annotations: { destructiveHint: true, idempotentHint: false, openWorldHint: true }
  }, async ({ action, match, dataPackId, databaseId, ...data }) =>
    jsonResult(assertOk(await client.manageBankAccount(action, data, match, dataPackId, targetOptions(await databaseTarget(databaseId))))));

  server.registerTool("manage_group_stock", {
    title: "Manage Pohoda stock group",
    description: "Adds, updates, or deletes a stock group (grs:groupStocks), optionally with stock variants. Batch after creating referenced stock cards.",
    inputSchema: { ...groupStockManageSchema.shape, dataPackId: z.string().default(""), databaseId: databaseIdSchema },
    annotations: { destructiveHint: true, idempotentHint: false, openWorldHint: true }
  }, async ({ action, variants, match, dataPackId, databaseId, ...data }) =>
    jsonResult(assertOk(await client.manageGroupStock(action, data, variants, match, dataPackId, targetOptions(await databaseTarget(databaseId))))));

  server.registerTool("manage_parameter_definition", {
    title: "Manage Pohoda optional parameter definition",
    description: "Imports optional parameter definitions (prm:parameter) for a POHODA agenda. This is advanced setup; prefer typed fields unless defining custom agenda parameters.",
    inputSchema: { ...parameterDefinitionManageSchema.shape, dataPackId: z.string().default(""), databaseId: databaseIdSchema },
    annotations: { destructiveHint: true, idempotentHint: false, openWorldHint: true }
  }, async ({ dataPackId, databaseId, ...data }) =>
    jsonResult(assertOk(await client.manageParameterDefinition(data, dataPackId, targetOptions(await databaseTarget(databaseId))))));

  server.registerTool("print", {
    title: "Print Pohoda record",
    inputSchema: {
      agenda: z.enum(printAgendas), reportId: z.number().int(), recordId: z.number().int().default(0), pdfPath: z.string().default(""),
      pdfBase64: z.boolean().default(false), printer: z.string().default(""), copies: z.number().int().default(1), datePrint: z.string().default(""),
      queryFilter: z.string().default(""), userFilterName: z.string().default(""), usrAgenda: z.string().default(""),
      emailTo: z.string().default(""), emailCc: z.string().default(""), emailBcc: z.string().default(""), emailSubject: z.string().default(""),
      emailBody: z.string().default(""), emailTemplate: z.string().default(""), emailAttachments: z.string().default(""),
      emailPriority: z.enum(["", "normal", "low", "high"]).default(""), emailReturnReceipt: z.boolean().default(false),
      emailReadReceipt: z.boolean().default(false), removeFile: z.boolean().default(false), includeIsdoc: z.boolean().default(false),
      isdocGraphicNote: z.enum(["", "topRight", "topLeft", "bottomRight", "bottomLeft"]).default(""),
      parameters: z.record(z.string(), z.any()).default({}), databaseId: databaseIdSchema
    },
    annotations: { destructiveHint: false, idempotentHint: false, openWorldHint: true }
  }, async ({ databaseId, ...options }) =>
    jsonResult(assertOk(await client.printRecord({ ...options, ...targetOptions(await databaseTarget(databaseId)) }))));

  server.registerTool("raw_xml", {
    title: "Send raw Pohoda XML",
    inputSchema: { xml: z.string().min(1), note: z.string().default(""), dataPackId: z.string().default(""), databaseId: databaseIdSchema },
    annotations: { destructiveHint: true, idempotentHint: false, openWorldHint: true }
  }, async ({ xml, note, dataPackId, databaseId }) => {
    assertNoRawExpense(xml);
    return jsonResult(assertOk(await client.sendRawXml(xml, note, dataPackId, targetOptions(await databaseTarget(databaseId)))));
  });

  server.registerTool("raw_xml_batch", {
    title: "Send raw Pohoda XML batch",
    description: "Advanced XML for workflows without a typed tool. Not for expense documents or bank-statement settlement (use process_bank_statement), and never a way around a rejected or unapproved write.",
    inputSchema: { items: z.array(z.string().min(1)).min(1), note: z.string().default(""), dataPackId: z.string().default(""), databaseId: databaseIdSchema },
    annotations: { destructiveHint: true, idempotentHint: false, openWorldHint: true }
  }, async ({ items, note, dataPackId, databaseId }) => {
    items.forEach(assertNoRawExpense);
    return jsonResult(assertOk(await client.sendRawXmlBatch(items, note, dataPackId, targetOptions(await databaseTarget(databaseId)))));
  });

  server.registerTool("create_data_export", {
    title: "Create compact persisted Pohoda data export",
    description: "Exports larger POHODA datasets into a persisted snapshot and returns compact preview, cursor, summary, and resource links instead of dumping all records into model context.",
    inputSchema: {
      kind: z.enum(["documents", "stock", "contacts", "export_agenda"]).default("documents"),
      agenda: z.string().default("invoice"),
      invoiceType: z.enum(["", ...invoiceTypes]).default(""),
      documentType: z.enum(["", "receivedOrder", "issuedOrder", "receivedOffer", "issuedOffer", "receivedEnquiry", "issuedEnquiry"]).default(""),
      id: z.number().int().default(0),
      dateFrom: z.string().default(""),
      dateTill: z.string().default(""),
      company: z.string().default(""),
      ico: z.string().default(""),
      number: z.string().default(""),
      lastChanges: z.string().default(""),
      queryFilter: z.string().default(""),
      userFilterName: z.string().default(""),
      pageSize: z.number().int().min(1).max(1_000).default(100),
      maxRecords: z.number().int().min(1).max(100_000).default(1_000),
      previewLimit: z.number().int().min(0).max(100).default(10),
      databaseId: databaseIdSchema
    },
    outputSchema: exportOutputSchema(),
    annotations: { readOnlyHint: true, idempotentHint: false, openWorldHint: true }
  }, async (args) => {
    const target = await databaseTarget(args.databaseId);
    const snapshot = await createExportSnapshot(args, target);
    const page = await exportStore.page(snapshot.exportId, "", args.previewLimit || 1);
    const structuredContent = exportResponse(snapshot, page.records.slice(0, args.previewLimit), page.nextCursor);
    return exportToolResult(structuredContent, "Created POHODA export snapshot.");
  });

  server.registerTool("create_data_export_bundle", {
    title: "Create multiple compact POHODA data exports efficiently",
    description: "Creates several persisted export snapshots for the same accounting unit. Page rounds are batched into shared POHODA /XML runs, so agents can fetch related datasets without paying startup cost per dataset.",
    inputSchema: {
      exports: z.array(dataExportSpecSchema).min(1).max(10),
      databaseId: databaseIdSchema,
      dataPackId: z.string().default("")
    },
    outputSchema: {
      ok: z.boolean(),
      database: z.string(),
      exportCount: z.number(),
      exports: z.array(z.record(z.string(), z.any()))
    },
    annotations: { readOnlyHint: true, idempotentHint: false, openWorldHint: true }
  }, async ({ exports, databaseId, dataPackId }) => {
    const target = await databaseTarget(databaseId);
    const snapshots = await createExportBundleSnapshots(exports, target, dataPackId);
    const exportResults = await Promise.all(snapshots.map(async ({ requestId, snapshot, previewLimit }) => {
      const page = await exportStore.page(snapshot.exportId, "", previewLimit || 1);
      return {
        requestId,
        ...exportResponse(snapshot, page.records.slice(0, previewLimit), page.nextCursor)
      };
    }));
    const structuredContent = {
      ok: true,
      database: activeDatabase(target),
      exportCount: exportResults.length,
      exports: exportResults
    };
    return exportToolResult(structuredContent, "Created POHODA export bundle.");
  });

  server.registerTool("read_export_page", {
    title: "Read a compact page from a POHODA export",
    description: "Reads a bounded page from a persisted export snapshot using an opaque cursor returned by create_data_export or a previous page call.",
    inputSchema: {
      exportId: z.string().min(1),
      cursor: z.string().default(""),
      limit: z.number().int().min(1).max(1_000).default(50)
    },
    outputSchema: pageOutputSchema(),
    annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: false }
  }, async ({ exportId, cursor, limit }) => {
    const page = await exportStore.page(exportId, cursor, limit);
    const structuredContent = {
      exportId: page.exportId,
      offset: page.offset,
      limit: page.limit,
      returned: page.returned,
      total: page.total,
      nextCursor: page.nextCursor,
      summary: page.summary,
      records: page.records.map(compactRecord),
      resources: page.resources
    };
    return exportToolResult(structuredContent, "Read POHODA export page.");
  });

  server.registerTool("summarize_export", {
    title: "Summarize a persisted POHODA export",
    description: "Returns compact server-side totals for a persisted export without returning the full record payload.",
    inputSchema: { exportId: z.string().min(1) },
    outputSchema: summaryOutputSchema(),
    annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: false }
  }, async ({ exportId }) => {
    const snapshot = await exportStore.get(exportId);
    const structuredContent = {
      exportId,
      kind: snapshot.kind,
      agenda: snapshot.agenda,
      database: snapshot.database,
      count: snapshot.records.length,
      summary: snapshot.summary,
      resources: snapshot.resources
    };
    return exportToolResult(structuredContent, "Summarized POHODA export.");
  });

  server.registerTool("cleanup_export", {
    title: "Delete a persisted POHODA export",
    inputSchema: { exportId: z.string().min(1) },
    outputSchema: { exportId: z.string(), deleted: z.boolean() },
    annotations: { destructiveHint: false, idempotentHint: true, openWorldHint: false }
  }, async ({ exportId }) => {
    await exportStore.delete(exportId);
    const structuredContent = { exportId, deleted: true };
    return {
      content: [{ type: "text" as const, text: stringify(structuredContent) }],
      structuredContent
    };
  });

  registerResources(server, { ...context, exportStore });

  async function databaseTarget(databaseId = ""): Promise<DatabaseTarget> {
    const trimmed = databaseId.trim();
    if (trimmed === "") {
      if (client.getDatabase().trim() !== "") {
        return { database: "", ico: "" };
      }
      throw new Error("databaseId is required for this tool because no default POHODA database is configured. Use list_accounting_units or list_xml_databases, then pass the registry id or exact database name as databaseId.");
    }
    if (!databaseRegistry) {
      return directDatabaseTarget(trimmed);
    }
    try {
      return await targetFromDatabase(await databaseRegistry.get(trimmed));
    } catch {
      return directDatabaseTarget(trimmed);
    }
  }

  function targetOptions(target: DatabaseTarget): Record<string, string> {
    return clean({
      databaseOverride: target.database,
      dataPackIco: target.ico
    }) as Record<string, string>;
  }

  function activeDatabase(target: DatabaseTarget): string {
    return target.database || client.getDatabase();
  }

  function activeIco(target: DatabaseTarget): string {
    return target.ico || client.getIco();
  }

  async function targetFromDatabase(item: XmlDatabase): Promise<DatabaseTarget> {
    const ico = item.ico ?? inferIco(item.database);
    if (ico !== "") {
      return { database: item.database, ico };
    }
    return directDatabaseTarget(item.database);
  }

  async function directDatabaseTarget(database: string): Promise<DatabaseTarget> {
    const inferred = inferIco(database);
    if (inferred !== "") {
      return { database, ico: inferred };
    }
    const live = await liveDatabaseTarget(database);
    if (live) {
      return live;
    }
    if (database === client.getDatabase() && client.getIco() !== "") {
      return { database, ico: client.getIco() };
    }
    throw new Error(`ICO is unknown for POHODA database '${database}'. Add this database with its ico to POHODA_XML_DATABASES_FILE, use a database filename containing the 8-digit ICO, or choose it from list_accounting_units so the MCP can build a dataPack for the correct accounting unit.`);
  }

  async function liveDatabaseTarget(idOrDatabase: string): Promise<DatabaseTarget | undefined> {
    try {
      const units = extractAccountingUnits(assertOk(await client.listAccountingUnits()), 10_000);
      const item = units.find((unit) => unit.id === idOrDatabase || unit.database === idOrDatabase || unit.path === idOrDatabase);
      if (item && item.ico) {
        return { database: item.database, ico: item.ico };
      }
    } catch {
      // Live lookup is best-effort; callers report the unresolved ICO clearly.
    }
    return undefined;
  }

  /*
   * Current database mutation was intentionally removed from the MCP tool surface.
   * Tools should target accounting units with explicit databaseId values; the client
   * default is now only a configured fallback for simple single-company setups.
   */
  async function createExportSnapshot(args: Omit<z.infer<typeof dataExportSpecSchema>, "requestId" | "previewLimit"> & Partial<Pick<z.infer<typeof dataExportSpecSchema>, "requestId" | "previewLimit">>, target: DatabaseTarget): Promise<ExportSnapshot> {
    const plan = exportPlan(args);
    if (args.kind === "export_agenda") {
      assertExportAgendaFilters(args.agenda, {
        id: args.id,
        lastChanges: args.lastChanges,
        userFilterName: args.userFilterName,
        queryFilter: args.queryFilter,
        idFrom: 0,
        count: args.pageSize
      });
    }
    const filters = clean({
      id: args.id || undefined,
      dateFrom: args.dateFrom,
      dateTill: args.dateTill,
      company: args.company,
      ico: args.ico,
      number: args.number,
      lastChanges: args.lastChanges,
      queryFilter: args.queryFilter,
      userFilterName: args.userFilterName
    });
    const records: ExportRecord[] = [];
    let idFrom = 0;
    let fetchedPages = 0;
    let complete = false;
    while (records.length < args.maxRecords) {
      const count = Math.min(args.pageSize, args.maxRecords - records.length);
      const options = plan.useServerLimit ? { idFrom, count, ...targetOptions(target) } : targetOptions(target);
      const response = assertOk(await client.listRecords(plan.agenda, filters, plan.subtype, options));
      fetchedPages += 1;
      const pageRecords = extractRecords(response).map((record, pageIndex) => normalizeExportRecord(record, records.length + pageIndex));
      records.push(...pageRecords);
      const maxId = maxNumericId(pageRecords);
      if (!plan.useServerLimit || pageRecords.length < count || maxId <= idFrom) {
        complete = true;
        break;
      }
      idFrom = maxId + 1;
    }
    const capped = records.slice(0, args.maxRecords);
    return exportStore.save({
      kind: args.kind,
      agenda: plan.agenda,
      subtype: plan.subtype,
      database: activeDatabase(target),
      ico: activeIco(target),
      filters,
      paging: {
        requestedPageSize: args.pageSize,
        maxRecords: args.maxRecords,
        fetchedPages,
        complete
      },
      summary: summarizeRecords(capped),
      records: capped
    });
  }

  async function createExportBundleSnapshots(specs: Array<z.infer<typeof dataExportSpecSchema>>, target: DatabaseTarget, dataPackId: string): Promise<Array<{
    requestId: string;
    previewLimit: number;
    snapshot: ExportSnapshot;
  }>> {
    const states = specs.map((spec, index) => {
      const plan = exportPlan(spec);
      if (spec.kind === "export_agenda") {
        assertExportAgendaFilters(spec.agenda, {
          id: spec.id,
          lastChanges: spec.lastChanges,
          userFilterName: spec.userFilterName,
          queryFilter: spec.queryFilter,
          idFrom: 0,
          count: spec.pageSize
        });
      }
      return {
        requestId: spec.requestId.trim() || `export-${index + 1}`,
        spec,
        plan,
        filters: clean({
          id: spec.id || undefined,
          dateFrom: spec.dateFrom,
          dateTill: spec.dateTill,
          company: spec.company,
          ico: spec.ico,
          number: spec.number,
          lastChanges: spec.lastChanges,
          queryFilter: spec.queryFilter,
          userFilterName: spec.userFilterName
        }),
        records: [] as ExportRecord[],
        idFrom: 0,
        fetchedPages: 0,
        complete: false
      };
    });

    let round = 0;
    while (states.some((state) => !state.complete && state.records.length < state.spec.maxRecords)) {
      const active = states.filter((state) => !state.complete && state.records.length < state.spec.maxRecords);
      const requests = active.map((state) => {
        const count = Math.min(state.spec.pageSize, state.spec.maxRecords - state.records.length);
        return {
          agenda: state.plan.agenda,
          filter: state.filters,
          subType: state.plan.subtype,
          options: state.plan.useServerLimit ? { idFrom: state.idFrom, count } : {},
          note: `${state.requestId}:page-${state.fetchedPages + 1}`
        };
      });
      const roundId = dataPackId === "" ? "" : suffixedDataPackId(dataPackId, `-r${round + 1}`);
      const response = assertOk(await client.listRecordsBatch(requests, roundId, targetOptions(target)));
      active.forEach((state, index) => {
        const item = response.items?.[index];
        state.fetchedPages += 1;
        const count = Math.min(state.spec.pageSize, state.spec.maxRecords - state.records.length);
        const pageRecords = extractRecordsFromItemData(item?.data ?? {})
          .map((record, pageIndex) => normalizeExportRecord(record, state.records.length + pageIndex));
        state.records.push(...pageRecords);
        const maxId = maxNumericId(pageRecords);
        if (!state.plan.useServerLimit || pageRecords.length < count || maxId <= state.idFrom) {
          state.complete = true;
        } else {
          state.idFrom = maxId + 1;
        }
      });
      round += 1;
    }

    return Promise.all(states.map(async (state) => ({
      requestId: state.requestId,
      previewLimit: state.spec.previewLimit,
      snapshot: await exportStore.save({
        kind: state.spec.kind,
        agenda: state.plan.agenda,
        subtype: state.plan.subtype,
        database: activeDatabase(target),
        ico: activeIco(target),
        filters: state.filters,
        paging: {
          requestedPageSize: state.spec.pageSize,
          maxRecords: state.spec.maxRecords,
          fetchedPages: state.fetchedPages,
          complete: state.complete
        },
        summary: summarizeRecords(state.records.slice(0, state.spec.maxRecords)),
        records: state.records.slice(0, state.spec.maxRecords)
      })
    })));
  }
}

function registerResources(server: McpServer, context: PohodaServerContext): void {
  const exportStore = context.exportStore;
  server.registerResource("agendas", "pohoda://enums/agendas", { mimeType: "application/json" }, async (uri) => ({
    contents: [{ uri: uri.href, mimeType: "application/json", text: stringify({
      documents: { tool: "list_documents", agendas: documentAgendas },
      stock: { tool: "list_stock", agendas: ["stock"] },
      contacts: { tool: "list_contacts", agendas: ["addressbook"] },
      export_agendas: { tool: "list_export_agenda", agendas: exportAgendas }
    }) }]
  }));
  server.registerResource("xml-databases", "pohoda://xml-databases", { mimeType: "application/json" }, async (uri) => ({
    contents: [{ uri: uri.href, mimeType: "application/json", text: stringify({ databases: context.databaseRegistry ? await context.databaseRegistry.all() : [] }) }]
  }));
  server.registerResource("vat-rates", "pohoda://enums/vat-rates", { mimeType: "application/json" }, async (uri) => ({
    contents: [{ uri: uri.href, mimeType: "application/json", text: stringify({ none: "No VAT (exempt)", low: "Reduced VAT rate", high: "Standard VAT rate" }) }]
  }));
  server.registerResource("payment-types", "pohoda://enums/payment-types", { mimeType: "application/json" }, async (uri) => ({
    contents: [{ uri: uri.href, mimeType: "application/json", text: stringify({ draft: "Bank transfer / draft", cash: "Cash", card: "Card payment", compensation: "Compensation/offset" }) }]
  }));
  server.registerResource("print-agendas", "pohoda://enums/print-agendas", { mimeType: "application/json" }, async (uri) => ({
    contents: [{ uri: uri.href, mimeType: "application/json", text: stringify(Object.fromEntries(printAgendas.map((agenda) => [agenda, "Pohoda print agenda"]))) }]
  }));
  server.registerResource("guide", POHODA_GUIDE_URI, {
    title: "POHODA operator guide",
    description: "Canonical document-processing workflow, accounting policies, tool usage and limitations. Read before processing client documents.",
    mimeType: "application/json"
  }, async (uri) => ({
    contents: [{ uri: uri.href, mimeType: "application/json", text: stringify(POHODA_USAGE_GUIDE) }]
  }));
  if (exportStore) {
    server.registerResource("export-file", new ResourceTemplate("pohoda://exports/{exportId}/{file}", { list: undefined }), {
      title: "POHODA persisted export file",
      mimeType: "application/json",
      description: "Reads persisted export metadata, records.json, records.ndjson, or summary.json by exportId."
    }, async (uri, variables) => {
      const exportId = String(variables.exportId ?? "");
      const file = String(variables.file ?? "");
      const result = await exportStore.readResource(exportId, file);
      return { contents: [{ uri: uri.href, mimeType: result.mimeType, text: result.text }] };
    });
  }
}

export function assertOk(response: PohodaResponse): Record<string, any> {
  const data = response.toArray();
  if (!response.isOk()) {
    throw new Error(`Pohoda XML returned error: ${stringify(data)}`);
  }
  return data;
}

function exportPlan(args: {
  kind: "documents" | "stock" | "contacts" | "export_agenda";
  agenda: string;
  invoiceType: string;
  documentType: string;
}): { agenda: string; subtype: string; useServerLimit: boolean } {
  if (args.kind === "stock") {
    return { agenda: "stock", subtype: "", useServerLimit: true };
  }
  if (args.kind === "contacts") {
    return { agenda: "addressbook", subtype: "", useServerLimit: true };
  }
  if (args.kind === "export_agenda") {
    if (!exportAgendas.includes(args.agenda as any)) {
      throw new Error(`Unsupported export agenda '${args.agenda}'.`);
    }
    const useServerLimit = !exportAgendasWithoutServerLimit.includes(args.agenda as any);
    return { agenda: args.agenda, subtype: "", useServerLimit };
  }
  if (!documentAgendas.includes(args.agenda as any)) {
    throw new Error(`Unsupported document agenda '${args.agenda}'.`);
  }
  if (args.agenda === "invoice" && args.invoiceType === "") {
    throw new Error("invoiceType is required for invoice exports.");
  }
  if (args.agenda === "order" && args.documentType === "") {
    throw new Error("documentType is required for order exports.");
  }
  return { agenda: args.agenda, subtype: args.agenda === "invoice" ? args.invoiceType : args.documentType, useServerLimit: true };
}

function exportResponse(snapshot: ExportSnapshot, preview: ExportRecord[], nextCursor: string): Record<string, unknown> {
  return {
    exportId: snapshot.exportId,
    kind: snapshot.kind,
    agenda: snapshot.agenda,
    subtype: snapshot.subtype,
    database: snapshot.database,
    createdAt: snapshot.createdAt,
    expiresAt: snapshot.expiresAt,
    count: snapshot.records.length,
    complete: snapshot.paging.complete,
    nextCursor,
    summary: snapshot.summary,
    preview: preview.map(compactRecord),
    resources: snapshot.resources
  };
}

function exportToolResult(structuredContent: Record<string, unknown>, text: string) {
  const resources = (structuredContent.resources ?? {}) as Record<string, string>;
  const resourceLinks = Object.entries(resources).map(([name, uri]) => ({
    type: "resource_link" as const,
    uri,
    name,
    mimeType: uri.endsWith(".ndjson") ? "application/x-ndjson" : "application/json",
    description: `POHODA export ${name}`
  }));
  return {
    content: [
      { type: "text" as const, text: `${text}\n${stringify(structuredContent)}` },
      ...resourceLinks
    ],
    structuredContent
  };
}

function extractRecords(data: Record<string, any>): Record<string, any>[] {
  const item = data.items?.[0]?.data ?? {};
  return extractRecordsFromItemData(item);
}

function extractRecordsFromItemData(item: Record<string, any>): Record<string, any>[] {
  const candidates = ["invoice", "stock", "addressbook", "order", "voucher", "bank", "contract", "intDoc", "offer", "enquiry", "vydejka", "prijemka", "prodejka", "prevodka", "vyroba", "accountancy", "movement"];
  for (const key of candidates) {
    if (Array.isArray(item[key])) {
      return item[key] as Record<string, any>[];
    }
    if (item[key] && typeof item[key] === "object") {
      return [item[key] as Record<string, any>];
    }
  }
  for (const value of Object.values(item)) {
    if (Array.isArray(value)) {
      return value.filter((entry) => entry && typeof entry === "object") as Record<string, any>[];
    }
  }
  return [];
}

function normalizeExportRecord(raw: Record<string, any>, index: number): ExportRecord {
  const header = firstRecord(raw.invoiceHeader, raw.stockHeader, raw.addressbookHeader, raw.orderHeader, raw.voucherHeader, raw.bankHeader, raw);
  const identity = firstRecord(header.partnerIdentity, header.identity, header.accountingUnitIdentity, {});
  const address = firstRecord(identity.address, header.address, {});
  const summary = firstRecord(raw.invoiceSummary, raw.voucherSummary, raw.orderSummary, raw.summary, {});
  const amounts = extractCurrencyAmounts(summary, raw, header);
  return clean({
    index,
    id: numberOrString(header.id ?? raw.id ?? ""),
    number: asText(firstRecord(header.number, raw.number, {}).numberRequested ?? header.code ?? header.number ?? raw.number),
    date: asText(header.date ?? header.dateAccounting ?? raw.date ?? ""),
    partner: asText(address.company ?? header.company ?? header.name ?? raw.name ?? ""),
    ico: asText(address.ico ?? header.ico ?? raw.ico ?? ""),
    text: asText(header.text ?? raw.text ?? ""),
    total: amounts.homeCurrency.total,
    currency: amounts.homeCurrency.currency,
    homeCurrency: amounts.homeCurrency,
    foreignCurrency: amounts.foreignCurrency,
    raw
  }) as ExportRecord;
}

function compactRecord(record: ExportRecord): Record<string, unknown> {
  return clean({
    index: record.index,
    id: record.id,
    number: record.number,
    date: record.date,
    partner: record.partner,
    ico: record.ico,
    text: record.text,
    total: record.total,
    currency: record.currency,
    homeCurrency: record.homeCurrency,
    foreignCurrency: record.foreignCurrency
  });
}

function maxNumericId(records: ExportRecord[]): number {
  return Math.max(0, ...records.map((record) => typeof record.id === "number" ? record.id : Number(record.id)).filter((id) => Number.isFinite(id)));
}

function extractTotal(summary: Record<string, any>, raw: Record<string, any>, header: Record<string, any> = {}): number {
  const total = sumHomeCurrency(summary.homeCurrency ?? {});
  if (total !== undefined) return total;
  return firstNumber(summary.homeCurrency?.priceSum, findDeepNumber(raw, "amountHome"), header.sellingPrice, header.price, header.weightedPurchasePrice, raw.total, raw.price);
}

function extractCurrencyAmounts(summary: Record<string, any>, raw: Record<string, any>, header: Record<string, any>): { homeCurrency: CurrencyTotal; foreignCurrency?: CurrencyTotal } {
  const home = firstRecord(summary.homeCurrency, {});
  const foreign = firstRecord(summary.foreignCurrency, {});
  const homeCurrency = asText(home.currency?.ids ?? home.currency?.id ?? "CZK") || "CZK";
  const homeTotal = sumHomeCurrency(home) ?? firstNumber(home.priceSum, findDeepNumber(raw, "amountHome"), extractTotal(summary, raw, header));
  const foreignCurrency = asText(foreign.currency?.ids ?? foreign.currency?.id ?? "");
  const foreignTotal = foreign.priceSum !== undefined ? Number(foreign.priceSum) : firstNumber(findDeepNumber(raw, "amountForeign"));
  return clean({
    homeCurrency: { currency: homeCurrency, total: homeTotal },
    foreignCurrency: foreignCurrency !== "" ? clean({ currency: foreignCurrency, total: round2(foreignTotal), rate: foreign.rate !== undefined ? Number(foreign.rate) : undefined, amount: foreign.amount !== undefined ? Number(foreign.amount) : undefined }) : undefined
  }) as { homeCurrency: CurrencyTotal; foreignCurrency?: CurrencyTotal };
}

function firstNumber(...values: unknown[]): number {
  for (const value of values) {
    const number = Number(String(value ?? "").replace(",", "."));
    if (Number.isFinite(number) && number !== 0) {
      return round2(number);
    }
  }
  return 0;
}

function findDeepNumber(value: unknown, key: string): unknown {
  if (!value || typeof value !== "object") {
    return undefined;
  }
  if (Array.isArray(value)) {
    for (const item of value) {
      const found = findDeepNumber(item, key);
      if (found !== undefined) {
        return found;
      }
    }
    return undefined;
  }
  const record = value as Record<string, unknown>;
  if (record[key] !== undefined) {
    return record[key];
  }
  for (const child of Object.values(record)) {
    const found = findDeepNumber(child, key);
    if (found !== undefined) {
      return found;
    }
  }
  return undefined;
}

function round2(value: number): number {
  return Math.round(value * 100) / 100;
}

function firstRecord(...values: unknown[]): Record<string, any> {
  for (const value of values) {
    if (Array.isArray(value) && value[0] && typeof value[0] === "object") {
      return value[0] as Record<string, any>;
    }
    if (value && typeof value === "object" && !Array.isArray(value)) {
      return value as Record<string, any>;
    }
  }
  return {};
}

function numberOrString(value: unknown): number | string {
  const numeric = Number(value);
  return Number.isInteger(numeric) && String(value).trim() !== "" ? numeric : asText(value);
}

function asText(value: unknown): string {
  return value === undefined || value === null ? "" : String(value);
}

function exportOutputSchema() {
  return {
    exportId: z.string(),
    kind: z.string(),
    agenda: z.string(),
    subtype: z.string(),
    database: z.string(),
    createdAt: z.string(),
    expiresAt: z.string(),
    count: z.number(),
    complete: z.boolean(),
    nextCursor: z.string(),
    summary: z.record(z.string(), z.any()),
    preview: z.array(z.record(z.string(), z.any())),
    resources: z.record(z.string(), z.string())
  };
}

function pageOutputSchema() {
  return {
    exportId: z.string(),
    offset: z.number(),
    limit: z.number(),
    returned: z.number(),
    total: z.number(),
    nextCursor: z.string(),
    summary: z.record(z.string(), z.any()),
    records: z.array(z.record(z.string(), z.any())),
    resources: z.record(z.string(), z.string())
  };
}

function summaryOutputSchema() {
  return {
    exportId: z.string(),
    kind: z.string(),
    agenda: z.string(),
    database: z.string(),
    count: z.number(),
    summary: z.record(z.string(), z.any()),
    resources: z.record(z.string(), z.string())
  };
}

function batchListOperationPlan(args: z.infer<typeof batchListOperationSchema>, index: number): {
  requestId: string;
  tool: string;
  agenda: string;
  subtype: string;
  filter: Record<string, any>;
  options: Record<string, any>;
  limit: number;
} {
  const requestId = args.requestId.trim() || `op-${index + 1}`;
  if (args.tool === "list_documents") {
    if (!documentAgendas.includes(args.agenda as any)) {
      throw new Error(`Operation ${requestId}: unsupported document agenda '${args.agenda}'.`);
    }
    if (args.agenda === "invoice" && args.invoiceType === "") {
      throw new Error(`Operation ${requestId}: invoiceType is required for invoice exports.`);
    }
    if (args.agenda === "order" && args.documentType === "") {
      throw new Error(`Operation ${requestId}: documentType is required for order exports.`);
    }
    assertExtId(args.extId, args.extSystemName);
    return {
      requestId,
      tool: args.tool,
      agenda: args.agenda,
      subtype: args.agenda === "invoice" ? args.invoiceType : args.documentType,
      filter: clean({
        id: args.id || undefined,
        extId: args.extId ? { ids: args.extId, exSystemName: args.extSystemName } : undefined,
        dateFrom: args.dateFrom,
        dateTill: args.dateTill,
        company: args.company,
        ico: args.ico,
        number: args.number,
        lastChanges: args.lastChanges,
        userFilterName: args.userFilterName,
        queryFilter: args.queryFilter
      }),
      options: {
        idFrom: args.idFrom,
        count: args.count || args.limit,
        restrictions: documentRestrictions(args.agenda, args)
      },
      limit: args.limit
    };
  }
  if (args.tool === "list_stock") {
    assertExtId(args.extId, args.extSystemName);
    return {
      requestId,
      tool: args.tool,
      agenda: "stock",
      subtype: "",
      filter: clean({
        id: args.id || undefined,
        extId: args.extId ? { ids: args.extId, exSystemName: args.extSystemName } : undefined,
        code: args.code,
        name: args.name,
        EAN: args.EAN,
        PLU: args.PLU || undefined,
        storage: args.storage,
        store: args.store,
        internet: args.internet,
        lastChanges: args.lastChanges,
        userFilterName: args.userFilterName,
        queryFilter: args.queryFilter
      }),
      options: {
        idFrom: args.idFrom,
        count: args.count || args.limit,
        restrictions: clean({
          "lStk:relatedFiles": args.includeRelatedFiles,
          "lStk:relatedLinks": args.includeRelatedLinks,
          "lStk:pictures": args.includePictures,
          "lStk:categories": args.includeCategories,
          "lStk:relatedStocks": args.includeRelatedStocks,
          "lStk:alternativeStocks": args.includeAlternativeStocks,
          "lStk:intParameters": args.includeIntParameters,
          "lStk:stockItem": args.includeStockItem,
          "lStk:stockAttach": args.includeStockAttach,
          "lStk:stockSerialNumber": args.includeStockSerialNumber,
          "lStk:stockPriceItem": args.includeStockPriceItem,
          "lStk:stockParameters": args.includeStockParameters,
          "lStk:attachments": args.includeAttachments
        })
      },
      limit: args.limit
    };
  }
  if (args.tool === "list_contacts") {
    assertExtId(args.extId, args.extSystemName);
    return {
      requestId,
      tool: args.tool,
      agenda: "addressbook",
      subtype: "",
      filter: clean({
        id: args.id || undefined,
        extId: args.extId ? { ids: args.extId, exSystemName: args.extSystemName } : undefined,
        company: args.company,
        ico: args.ico,
        name: args.name,
        city: args.city,
        street: args.street,
        zip: args.zip,
        dic: args.dic,
        addressNumber: args.number,
        lastChanges: args.lastChanges,
        userFilterName: args.userFilterName,
        queryFilter: args.queryFilter
      }),
      options: {
        idFrom: args.idFrom,
        count: args.count || args.limit,
        restrictions: clean({ "lAdb:attachments": args.includeAttachments })
      },
      limit: args.limit
    };
  }
  if (!exportAgendas.includes(args.agenda as any)) {
    throw new Error(`Operation ${requestId}: unsupported export agenda '${args.agenda}'.`);
  }
  assertExportAgendaFilters(args.agenda, {
    id: args.id,
    lastChanges: args.lastChanges,
    userFilterName: args.userFilterName,
    queryFilter: args.queryFilter,
    idFrom: args.idFrom,
    count: args.count
  });
  return {
    requestId,
    tool: args.tool,
    agenda: args.agenda,
    subtype: "",
    filter: clean({
      id: args.id || undefined,
      lastChanges: args.lastChanges,
      userFilterName: args.userFilterName,
      queryFilter: args.queryFilter
    }),
    options: {
      idFrom: args.idFrom,
      count: exportAgendasWithoutServerLimit.includes(args.agenda as any) ? args.count : (args.count || args.limit)
    },
    limit: args.limit
  };
}

function compactBatchListResult(plan: ReturnType<typeof batchListOperationPlan>, item: Record<string, any> | undefined): Record<string, unknown> {
  const data = cloneJson(item?.data ?? {});
  const truncated = truncateFirstArray(data, plan.limit);
  return clean({
    requestId: plan.requestId,
    tool: plan.tool,
    agenda: plan.agenda,
    subtype: plan.subtype,
    ok: item?.state === "ok",
    state: item?.state ?? "missing",
    itemId: item?.id ?? "",
    attributes: item?.attributes ?? {},
    limit: plan.limit,
    truncated,
    data
  });
}

function batchInvoiceCreatePlan(args: z.infer<typeof batchInvoiceCreateSchema>, index: number): {
  requestId: string;
  createAddress: boolean;
  address?: Record<string, any>;
  header: Record<string, any>;
  items: Record<string, any>[];
} {
  const requestId = args.requestId !== "" ? args.requestId : `invoice-${index + 1}`;
  const { items, ...header } = args.invoice;
  requireItemMode(header.type, items);
  const address = clean({
    company: args.address.company || args.invoice.partnerName,
    ico: args.address.ico || args.invoice.partnerIco,
    dic: args.address.dic,
    street: args.address.street || args.invoice.partnerStreet,
    city: args.address.city || args.invoice.partnerCity,
    zip: args.address.zip || args.invoice.partnerZip,
    phone: args.address.phone,
    email: args.address.email
  });
  const expense = ["receivedInvoice", "commitment"].includes(args.invoice.type);
  if (!expense && args.createAddress && String(address.company ?? "") === "") {
    throw new Error(`Invoice batch entry ${requestId}: address.company or invoice.partnerName is required when createAddress is true.`);
  }
  if (!expense && !args.createAddress && Number(args.invoice.partnerId ?? 0) <= 0 && args.invoice.partnerName === "") {
    throw new Error(`Invoice batch entry ${requestId}: invoice.partnerName or invoice.partnerId is required.`);
  }
  return clean({
    requestId,
    createAddress: args.createAddress,
    address: args.createAddress ? address : undefined,
    header,
    items
  }) as {
    requestId: string;
    createAddress: boolean;
    address?: Record<string, any>;
    header: Record<string, any>;
    items: Record<string, any>[];
  };
}

function compactBatchCreateInvoiceResults(plans: ReturnType<typeof batchInvoiceCreatePlan>[], items: Record<string, any>[]): Array<Record<string, any>> {
  let offset = 0;
  return plans.map((plan) => {
    const addressItem = plan.createAddress ? items[offset++] : undefined;
    const invoiceItem = items[offset++];
    return clean({
      requestId: plan.requestId,
      ok: (!plan.createAddress || addressItem?.state === "ok") && invoiceItem?.state === "ok",
      address: plan.createAddress ? compactCreateStep("address", addressItem) : undefined,
      invoice: compactCreateStep("invoice", invoiceItem)
    });
  });
}

function batchWriteOperationPlan(args: z.infer<typeof batchWriteOperationSchema>, index: number): {
  requestId: string;
  tool: z.infer<typeof batchWriteOperationSchema>["tool"];
  operation: Parameters<PohodaClient["writeBatch"]>[0][number];
} {
  const requestId = args.requestId !== "" ? args.requestId : `${args.tool}-${index + 1}`;
  if (args.tool === "create_address" || args.tool === "create_stock") {
    return { requestId, tool: args.tool, operation: { requestId, tool: args.tool, data: args.data } };
  }
  if (args.tool === "create_invoice" || args.tool === "create_cash_voucher" || args.tool === "create_other_liability" || args.tool === "create_other_receivable") {
    const { items, ...header } = args.data;
    requireItemMode(args.tool === "create_other_receivable" ? "receivable" : args.tool === "create_other_liability" ? "commitment" : (header as any).type, items);
    return { requestId, tool: args.tool, operation: { requestId, tool: args.tool, header, items } };
  }
  if (args.tool === "create_order") {
    const { items, ...header } = args.data;
    return { requestId, tool: args.tool, operation: { requestId, tool: args.tool, header, items } };
  }
  if ([
    "create_bank_document",
    "create_internal_document",
    "create_stock_receipt",
    "create_stock_issue",
    "create_stock_transfer",
    "create_production_document",
    "create_offer",
    "create_enquiry"
  ].includes(args.tool)) {
    const { items, ...header } = args.data as z.infer<typeof genericDocumentCreateSchema>;
    return { requestId, tool: args.tool, operation: { requestId, tool: args.tool as any, header, items } };
  }
  if (args.tool === "create_sales_receipt") {
    const { items, payments, ...header } = args.data;
    return { requestId, tool: args.tool, operation: { requestId, tool: args.tool, header, items, payments } };
  }
  if (args.tool === "manage_address") {
    const { action, match, ...data } = args.data;
    return { requestId, tool: args.tool, operation: { requestId, tool: args.tool, action, data, match } };
  }
  if (args.tool === "manage_stock") {
    const { action, match, ...data } = args.data;
    return { requestId, tool: args.tool, operation: { requestId, tool: args.tool, action, data, match } };
  }
  if (args.tool === "manage_contract") {
    const { planItems, ...data } = args.data;
    return { requestId, tool: args.tool, operation: { requestId, tool: args.tool, data, planItems } };
  }
  if (args.tool === "manage_centre") {
    const { action, match, ...data } = args.data;
    return { requestId, tool: args.tool, operation: { requestId, tool: args.tool, action, data, match } };
  }
  if (args.tool === "print") {
    return { requestId, tool: args.tool, operation: { requestId, tool: args.tool, options: args.data } };
  }
  if (args.tool === "manage_activity") {
    const { action, matchId, ...data } = args.data;
    return { requestId, tool: args.tool, operation: { requestId, tool: args.tool, action, data, match: { id: matchId || data.id } } };
  }
  if (args.tool === "manage_bank_account") {
    const { action, match, ...data } = args.data;
    return { requestId, tool: args.tool, operation: { requestId, tool: args.tool, action, data, match } };
  }
  if (args.tool === "manage_group_stock") {
    const { action, variants, match, ...data } = args.data;
    return { requestId, tool: args.tool, operation: { requestId, tool: args.tool, action, data, variants, match } };
  }
  if (args.tool === "manage_store" || args.tool === "manage_storage" || args.tool === "manage_parameter_definition") {
    return { requestId, tool: args.tool, operation: { requestId, tool: args.tool, data: args.data } };
  }
  throw new Error(`Unsupported batch_write operation: ${args.tool}`);
}

function compactBatchWriteResult(plan: ReturnType<typeof batchWriteOperationPlan>, item: Record<string, any> | undefined): Record<string, any> {
  return clean({
    requestId: plan.requestId,
    tool: plan.tool,
    ...compactCreateStep(plan.tool, item)
  });
}

function compactCreateStep(kind: string, item: Record<string, any> | undefined): Record<string, any> {
  return clean({
    kind,
    ok: item?.state === "ok",
    state: item?.state ?? "missing",
    itemId: item?.id ?? "",
    attributes: item?.attributes ?? {},
    importDetails: item?.data?.importDetails,
    producedDetails: item?.data?.producedDetails,
    data: item?.data ?? {}
  });
}

function truncateFirstArray(data: Record<string, any>, limit: number): string {
  for (const [key, value] of Object.entries(data)) {
    if (Array.isArray(value) && value.length > limit) {
      const total = value.length;
      data[key] = value.slice(0, limit);
      return `Showing first ${limit} of ${total} records for '${key}'. Refine filters or lower count to narrow.`;
    }
  }
  return "";
}

function cloneJson<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

function suffixedDataPackId(dataPackId: string, suffix: string): string {
  if (dataPackId.length + suffix.length <= 64) {
    return `${dataPackId}${suffix}`;
  }
  return `${dataPackId.slice(0, Math.max(1, 64 - suffix.length))}${suffix}`;
}

function requireReviewedExpenseImport(): never {
  throw new Error("Expense documents require the reviewed spreadsheet workflow: prepare_expense_review, user review, then import_expense_review with explicit approval. Processing PDFs is not approval to import.");
}

function requireItemMode(type: string, items: unknown[]): void {
  if (!["receivedInvoice", "commitment", "expense"].includes(type) && items.length === 0) throw new Error("Non-expense documents require at least one item.");
}

function assertNoRawExpense(xml: string): void {
  let parsed: unknown;
  const decode = (value: string) => value.replace(/&#(x[\da-f]+|\d+);/gi, (_, code: string) => String.fromCodePoint(code[0]!.toLowerCase() === "x" ? parseInt(code.slice(1), 16) : Number(code)));
  if (/<!DOCTYPE|<!ENTITY/i.test(xml)) throw new Error("Raw XML declarations with custom entities are not supported.");
  try { parsed = new XMLParser({ removeNSPrefix: true, ignoreAttributes: false, tagValueProcessor: (_tag, value) => decode(value) }).parse(xml); }
  catch { throw new Error("Malformed raw XML."); }
  const valueText = (value: any): string => typeof value === "object" && value !== null ? valueText(value["#text"]) : decode(String(value ?? "")).trim();
  const inspect = (node: any): void => {
    if (!node || typeof node !== "object") return;
    for (const [key, value] of Object.entries(node)) {
      for (const entry of (Array.isArray(value) ? value : [value])) {
        if (key === "invoice" && ["receivedInvoice", "commitment"].includes(valueText((entry as any)?.invoiceHeader?.invoiceType))) requireReviewedExpenseImport();
        if (key === "voucher" && valueText((entry as any)?.voucherHeader?.voucherType) === "expense") requireReviewedExpenseImport();
        inspect(entry);
      }
    }
  };
  inspect(parsed);
}

function jsonResult(data: unknown) {
  return jsonText(stringify(data));
}

function jsonText(text: string) {
  return { content: [{ type: "text" as const, text }] };
}

function stringify(data: unknown): string {
  return JSON.stringify(data, null, 2);
}

function clean<T extends Record<string, any>>(data: T): Record<string, any> {
  return Object.fromEntries(Object.entries(data).filter(([, value]) => value !== "" && value !== null && value !== undefined));
}

function assertExtId(extId: string, extSystemName: string): void {
  if (extId !== "" && extSystemName === "") {
    throw new Error("extSystemName is required when extId is used.");
  }
  if (extId === "" && extSystemName !== "") {
    throw new Error("extId is required when extSystemName is used.");
  }
}

function assertExportAgendaFilters(agenda: string, args: { id: number; lastChanges: string; userFilterName: string; queryFilter: string; idFrom: number; count: number }): void {
  if (exportAgendasWithoutServerLimit.includes(agenda as any) && (args.idFrom > 0 || args.count > 0)) {
    throw new Error(`${agenda} export does not support server-side idFrom/count paging.`);
  }
  if (exportAgendasWithoutFilters.includes(agenda as any) && (args.id > 0 || args.lastChanges !== "" || args.userFilterName !== "" || args.queryFilter !== "")) {
    throw new Error(`${agenda} export does not support filters; call it without id, lastChanges, userFilterName, or queryFilter.`);
  }
  if (args.lastChanges !== "" && !exportAgendasWithLastChanges.includes(agenda as any)) {
    throw new Error(`${agenda} export does not support lastChanges. Use id, userFilterName, queryFilter, or raw_xml if the schema has an agenda-specific filter.`);
  }
}

function documentRestrictions(agenda: string, args: Record<string, any>): Record<string, boolean> {
  if (agenda === "movement") {
    if (args.includeDocuments !== undefined || args.includeAttachments !== undefined || args.includeParameters !== undefined || args.includeLiquidations !== undefined) {
      throw new Error("movement export does not support restrictionData flags.");
    }
    return {};
  }
  if (agenda === "contract") {
    if (args.includeDocuments !== undefined || args.includeLiquidations !== undefined) {
      throw new Error("contract export supports only includeAttachments and includeParameters restriction flags.");
    }
    return clean({ "lCon:attachments": args.includeAttachments, "lCon:parameters": args.includeParameters }) as Record<string, boolean>;
  }
  return clean({
    "lst:documents": args.includeDocuments,
    "lst:attachments": args.includeAttachments,
    "lst:parameters": args.includeParameters,
    "lst:liquidations": args.includeLiquidations
  }) as Record<string, boolean>;
}

function accountingUnitPage(units: XmlDatabase[], args: {
  query: string;
  ico: string;
  dic: string;
  year: number;
  database: string;
  city: string;
  cursor: string;
  limit: number;
  includeRaw: boolean;
}): Record<string, unknown> {
  const filters = clean({
    ico: args.ico,
    dic: args.dic,
    year: args.year || undefined,
    database: args.database,
    city: args.city
  });
  const scored = units
    .map((unit) => ({ unit, score: accountingUnitScore(unit, args.query) }))
    .filter(({ unit, score }) =>
      score > 0
      && fieldMatches(unit.ico, args.ico)
      && fieldMatches(unit.dic, args.dic)
      && (args.year <= 0 || unit.year === args.year)
      && fieldMatches(unit.database, args.database)
      && fieldMatches(unit.city, args.city)
    )
    .sort((a, b) => b.score - a.score || String(a.unit.name).localeCompare(String(b.unit.name), "cs"));
  const offset = args.cursor === "" ? 0 : decodeAccountingCursor(args.cursor);
  const limit = Math.max(1, Math.min(500, args.limit));
  const page = scored.slice(offset, offset + limit);
  const nextOffset = offset + page.length;
  return {
    total: scored.length,
    returned: page.length,
    nextCursor: nextOffset < scored.length ? encodeAccountingCursor(nextOffset) : "",
    query: args.query,
    filters,
    units: page.map(({ unit, score }) => compactAccountingUnit(unit, score, args.includeRaw))
  };
}

export function extractAccountingUnits(data: Record<string, any>, limit: number, includeRaw = false): XmlDatabase[] {
  let items = data.items?.[0]?.data?.itemAccountingUnit ?? [];
  if (!Array.isArray(items)) {
    items = [items];
  }
  return items.slice(0, Math.max(1, limit)).map((item: any, index: number) => {
    const dataFile = String(item.dataFile ?? "");
    const database = dataFile !== "" ? databaseNameFromPath(dataFile) : `accounting-unit-${index + 1}`;
    const address = item.accountingUnitIdentity?.address ?? {};
    return clean({
      id: safeId(database),
      name: address.company || database,
      database,
      source: "official-xml",
      path: dataFile || undefined,
      ico: address.ico,
      dic: address.dic,
      city: address.city,
      personName: address.name,
      street: address.street,
      zip: address.zip,
      dateFrom: item.dateFrom,
      dateTo: item.dateTo,
      unitType: item.unitType,
      stateType: item.stateType,
      ...(includeRaw ? { raw: item } : {}),
      year: item.year ? Number(item.year) : undefined
    }) as XmlDatabase;
  });
}

function compactAccountingUnit(unit: XmlDatabase, score: number, includeRaw: boolean): Record<string, unknown> {
  return clean({
    id: unit.id,
    name: unit.name,
    database: unit.database,
    ico: unit.ico,
    dic: unit.dic,
    city: unit.city,
    personName: unit.personName,
    street: unit.street,
    zip: unit.zip,
    year: unit.year,
    dateFrom: unit.dateFrom,
    dateTo: unit.dateTo,
    unitType: unit.unitType,
    stateType: unit.stateType,
    score,
    source: unit.source,
    path: unit.path,
    ...(includeRaw && (unit as any).raw ? { raw: (unit as any).raw } : {})
  });
}

function accountingUnitScore(unit: XmlDatabase, query: string): number {
  const trimmed = query.trim();
  if (trimmed === "") {
    return 1;
  }
  const fields = [
    unit.name,
    unit.personName,
    unit.ico,
    unit.dic,
    unit.database,
    unit.city,
    unit.street,
    unit.zip,
    unit.id,
    unit.path
  ].map((field) => String(field ?? "")).filter(Boolean);
  let best = 0;
  for (const field of fields) {
    best = Math.max(best, fuzzyScore(trimmed, field));
  }
  return best;
}

function fuzzyScore(query: string, value: string): number {
  const q = normalizeSearch(query);
  const v = normalizeSearch(value);
  if (q === "" || v === "") {
    return 0;
  }
  if (v === q) {
    return 100;
  }
  if (v.includes(q)) {
    return 90 - Math.min(20, v.length - q.length);
  }
  if (q.includes(v)) {
    return 70 - Math.min(20, q.length - v.length);
  }
  const distance = levenshtein(q, v);
  const ratio = 1 - distance / Math.max(q.length, v.length);
  return ratio >= 0.55 ? Math.round(ratio * 70) : 0;
}

function fieldMatches(value: unknown, filter: string): boolean {
  const trimmed = filter.trim();
  return trimmed === "" || fuzzyScore(trimmed, String(value ?? "")) > 0;
}

function normalizeSearch(value: string): string {
  return value
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "");
}

function levenshtein(a: string, b: string): number {
  if (a === b) {
    return 0;
  }
  if (a.length === 0) {
    return b.length;
  }
  if (b.length === 0) {
    return a.length;
  }
  let prev = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i++) {
    const current = [i];
    for (let j = 1; j <= b.length; j++) {
      current[j] = Math.min(
        (current[j - 1] ?? 0) + 1,
        (prev[j] ?? 0) + 1,
        (prev[j - 1] ?? 0) + (a[i - 1] === b[j - 1] ? 0 : 1)
      );
    }
    prev = current;
  }
  return prev[b.length] ?? Math.max(a.length, b.length);
}

function encodeAccountingCursor(offset: number): string {
  return Buffer.from(JSON.stringify({ offset }), "utf8").toString("base64url");
}

function decodeAccountingCursor(cursor: string): number {
  let parsed: any;
  try {
    parsed = JSON.parse(Buffer.from(cursor, "base64url").toString("utf8"));
  } catch {
    throw new Error("Invalid accounting-unit cursor.");
  }
  if (!Number.isInteger(parsed?.offset) || parsed.offset < 0) {
    throw new Error("Invalid accounting-unit cursor.");
  }
  return parsed.offset;
}

function databaseNameFromPath(path: string): string {
  return path.split(/[\\/]/).pop() || path;
}

function inferIco(value: string): string {
  return value.match(/(?:^|[^0-9])([0-9]{8})(?:[^0-9]|$)/)?.[1] ?? "";
}

function safeId(value: string): string {
  const id = value.replace(/[^A-Za-z0-9._-]+/g, "-").replace(/^-+|-+$/g, "");
  return id || value;
}

function dedupeDatabases(databases: XmlDatabase[]): XmlDatabase[] {
  const byDatabase = new Map<string, XmlDatabase>();
  for (const database of databases) {
    if (!byDatabase.has(database.database)) {
      byDatabase.set(database.database, database);
    }
  }
  return [...byDatabase.values()];
}

function jsonList(data: Record<string, any>, limit: number): string {
  const first = data.items?.[0];
  if (first?.data && typeof first.data === "object") {
    for (const [key, value] of Object.entries(first.data)) {
      if (Array.isArray(value) && value.length > limit) {
        const total = value.length;
        first.data[key] = value.slice(0, limit);
        first.truncated = `Showing first ${limit} of ${total} records. Refine filters to narrow.`;
        break;
      }
    }
  }
  return stringify(data);
}
