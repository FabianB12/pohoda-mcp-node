import { describe, expect, it } from 'vitest';
import { DATE_MATCH_WINDOW_DAYS, documentMatchingDate, matchStatementPayments, settlementDocument, type StatementPayment, type UnknownDocument } from '../src/mcp/bank-statement.js';
import { recordsIn } from '../src/mcp/expense-import.js';
import { PohodaResponse } from '../src/pohoda/response.js';

type Fields = Record<string, any>;
const invoice = (id: number, amount: number, extras: Fields = {}): Fields => ({
  invoiceHeader: { id, invoiceType: 'receivedInvoice', number: { numberRequested: `FP${id}` }, date: '2026-01-05', symVar: '', text: 'Služby', liquidation: { amountHome: amount }, ...extras },
  invoiceSummary: { homeCurrency: { priceNone: amount } }
});
/** Bank-transfer invoice: matched by its due date. */
const transfer = (id: number, dateDue: string, amount = 500, extras: Fields = {}) => settlementDocument(invoice(id, amount, { paymentType: { ids: 'Příkazem', paymentType: 'draft' }, dateDue, ...extras }));
const MARKER = (id: number) => `MCP-ID:pohoda-mcp-expenses|row-${id}`;
/** Card commitment imported by this server; extras may add the source line or shift dates. */
const card = (id: number, date: string, amount = 500, extras: Fields = {}) => settlementDocument(invoice(id, amount, { invoiceType: 'commitment', paymentType: { ids: 'Kartou', paymentType: 'creditcard' }, date, dateDue: date, intNote: MARKER(id), ...extras }));
const pay = (movement: number, date: string, amount = 500, extras: Partial<StatementPayment> = {}): StatementPayment => ({ movement, date, amount, direction: 'expense', variableSymbol: '', mark: { page: 1, x: 0.03, y: 0.1 + movement / 2000 }, ...extras });
const plan = (rows: ReturnType<typeof matchStatementPayments>) => rows.map(r => [r.payment.movement, r.status, r.document?.id ?? null, r.dateMatch ?? null]);

describe('Matching date source priority', () => {
  it('uses the transfer due date and never the issue or accounting date', () => {
    expect(documentMatchingDate(invoice(1, 1, { paymentType: { paymentType: 'draft' }, dateDue: '2026-02-14', dateAccounting: '2026-03-01' }))).toEqual({ method: 'draft', basis: 'transferDue', date: '2026-02-14' });
    for (const dateDue of [undefined, '', '2026-02-30', '14.2.2026']) expect(documentMatchingDate(invoice(1, 1, { paymentType: { paymentType: 'draft' }, dateDue }))).toHaveProperty('problem');
  });
  it('takes the card purchase date from the import source line: payment date, then issue date', () => {
    const shifted = { invoiceType: 'commitment', paymentType: { paymentType: 'creditcard' }, date: '2026-10-01', dateAccounting: '2026-10-01', dateTax: '2026-10-01', dateDue: '2026-09-30' };
    expect(documentMatchingDate(invoice(1, 1, { ...shifted, intNote: `${MARKER(1)}\nZdroj: doklad 77/2026; vystaveno 2026-09-27; DUZP 2026-09-27; uhrazeno 2026-09-28` })))
      .toEqual({ method: 'creditcard', basis: 'cardSourcePayment', date: '2026-09-28' });
    expect(documentMatchingDate(invoice(1, 1, { ...shifted, intNote: `Ruční poznámka\r\nZdroj: vystaveno 2026-09-27; DUZP 2026-09-27\r\n${MARKER(1)}` })))
      .toEqual({ method: 'creditcard', basis: 'cardSourceIssue', date: '2026-09-27' });
    // POHODA may keep the line break as a numeric reference.
    expect(documentMatchingDate(invoice(1, 1, { ...shifted, intNote: `${MARKER(1)}&#xA;Zdroj: doklad A; vystaveno 2026-09-26` }))).toMatchObject({ basis: 'cardSourceIssue', date: '2026-09-26' });
  });
  it('uses inv:date of a card document only when the importer marker proves it was not shifted', () => {
    const base = { invoiceType: 'commitment', paymentType: { paymentType: 'creditcard' }, date: '2026-10-07', dateDue: '2026-10-21' };
    expect(documentMatchingDate(invoice(1, 1, { ...base, intNote: MARKER(1) }))).toEqual({ method: 'creditcard', basis: 'cardImportedIssue', date: '2026-10-07' });
    // A manual card document: its date may have been moved to the VAT period; the due date is not a purchase date.
    for (const intNote of [undefined, '', 'Zadáno ručně', 'MCP-ID:another-importer|row-1']) expect(documentMatchingDate(invoice(1, 1, { ...base, intNote }))).toHaveProperty('problem');
  });
  it('refuses unreadable, conflicting or incomplete source lines and other methods', () => {
    const cardDoc = (intNote: string) => documentMatchingDate(invoice(1, 1, { paymentType: { paymentType: 'creditcard' }, date: '2026-10-07', intNote }));
    for (const intNote of [`${MARKER(1)}\nZdroj: doklad X`, `${MARKER(1)}\nZdroj: vystaveno 2026-13-01`, `${MARKER(1)}\nZdroj: vystaveno 2026-10-01; vystaveno 2026-10-02`, `Zdroj: vystaveno 2026-10-01\nZdroj: vystaveno 2026-10-02`])
      expect(cardDoc(intNote)).toHaveProperty('problem');
    for (const paymentType of [undefined, '', 'creditcard', { ids: 'Kartou' }, { paymentType: 'cash' }, { paymentType: 'delivery' }])
      expect(documentMatchingDate(invoice(1, 1, { paymentType, dateDue: '2026-10-10', intNote: MARKER(1) }))).toHaveProperty('problem');
  });
  it('reads method, due date and multi-line provenance from parsed POHODA XML', () => {
    const doc = (id: number, payment: string, extra: string) => `<lst:invoice version="2.0"><inv:invoiceHeader><inv:id>${id}</inv:id><inv:invoiceType>commitment</inv:invoiceType><inv:number><typ:numberRequested>26PK00${id}</typ:numberRequested></inv:number><inv:symVar>${id}</inv:symVar><inv:date>2026-10-01</inv:date><inv:dateAccounting>2026-10-01</inv:dateAccounting><inv:dateDue>2026-09-29</inv:dateDue><inv:paymentType><typ:id>4</typ:id><typ:ids>${payment === 'draft' ? 'Příkazem' : 'Kartou'}</typ:ids><typ:paymentType>${payment}</typ:paymentType></inv:paymentType>${extra}<inv:liquidation><typ:amountHome>500</typ:amountHome></inv:liquidation></inv:invoiceHeader><inv:invoiceSummary><inv:homeCurrency><typ:priceNone>500</typ:priceNone></inv:homeCurrency></inv:invoiceSummary></lst:invoice>`;
    const xml = `<?xml version="1.0" encoding="Windows-1250"?><rsp:responsePack version="2.0" id="r" state="ok" xmlns:rsp="http://www.stormware.cz/schema/version_2/response.xsd" xmlns:lst="http://www.stormware.cz/schema/version_2/list.xsd" xmlns:inv="http://www.stormware.cz/schema/version_2/invoice.xsd" xmlns:typ="http://www.stormware.cz/schema/version_2/type.xsd"><rsp:responsePackItem version="2.0" id="i1" state="ok"><lst:listInvoice version="2.0" state="ok">`
      + doc(1, 'creditcard', `<inv:intNote>${MARKER(1)}&#xA;Zdroj: doklad 0042; vystaveno 2026-09-24; DUZP 2026-09-24</inv:intNote>`)
      + doc(2, 'creditcard', `<inv:intNote>${MARKER(2)}</inv:intNote>`)
      + doc(3, 'draft', '')
      + doc(4, 'creditcard', '<inv:intNote>Ručně</inv:intNote>')
      + '</lst:listInvoice></rsp:responsePackItem></rsp:responsePack>';
    const records = recordsIn(new PohodaResponse(xml).items[0]!.data);
    expect(records.map(raw => documentMatchingDate(raw))).toEqual([
      { method: 'creditcard', basis: 'cardSourceIssue', date: '2026-09-24' },
      { method: 'creditcard', basis: 'cardImportedIssue', date: '2026-10-01' },
      { method: 'draft', basis: 'transferDue', date: '2026-09-29' },
      expect.objectContaining({ method: 'creditcard', problem: expect.any(String) })
    ]);
  });
});

describe('Date disambiguation of repeated exact amounts', () => {
  it('separates the same amount repeated in distant months by the transfer due date', () => {
    const docs = [transfer(1, '2026-01-20'), transfer(2, '2026-05-20'), transfer(3, '2026-10-14')];
    const rows = matchStatementPayments([pay(1, '2026-10-15'), pay(2, '2026-05-18')], 'CZK', docs);
    expect(plan(rows)).toEqual([
      [1, 'matched', 3, { basis: 'transferDue', date: '2026-10-14', days: 1 }],
      [2, 'matched', 2, { basis: 'transferDue', date: '2026-05-20', days: -2 }]
    ]);
    expect(rows.map(r => r.reason)).toEqual(['amountDate', 'amountDate']);
  });
  it('uses the source purchase date of a late card document, not its shifted document date', () => {
    // Bought 27.9., imported late into October: inv:date/dateAccounting 1.10. The shifted date
    // would make movement 2 ambiguous and pair movement 1 by a date it never had.
    const late = card(1, '2026-10-01', 500, { dateAccounting: '2026-10-01', intNote: `${MARKER(1)}\nZdroj: doklad 0042; vystaveno 2026-09-27; DUZP 2026-09-27` });
    const current = card(2, '2026-10-03');
    const rows = matchStatementPayments([pay(1, '2026-09-27'), pay(2, '2026-10-03')], 'CZK', [late, current]);
    expect(plan(rows)).toEqual([
      [1, 'matched', 1, { basis: 'cardSourceIssue', date: '2026-09-27', days: 0 }],
      [2, 'matched', 2, { basis: 'cardImportedIssue', date: '2026-10-03', days: 0 }]
    ]);
  });
  it('mixes card and transfer documents of the same amount, each by its own date', () => {
    const rows = matchStatementPayments([pay(1, '2026-03-03'), pay(2, '2026-03-30')], 'CZK', [card(1, '2026-03-02'), transfer(2, '2026-03-28', 500, { date: '2026-03-02' })]);
    expect(plan(rows)).toEqual([
      [1, 'matched', 1, { basis: 'cardImportedIssue', date: '2026-03-02', days: 1 }],
      [2, 'matched', 2, { basis: 'transferDue', date: '2026-03-28', days: 2 }]
    ]);
  });
  it.each([
    ['2026-10-15', 1, 5], ['2026-10-05', 1, -5], ['2026-10-16', null, null], ['2026-10-04', null, null]
  ])('applies an inclusive +/-5 calendar-day window (payment %s)', (date, id, days) => {
    expect(DATE_MATCH_WINDOW_DAYS).toBe(5);
    const [row] = matchStatementPayments([pay(1, date)], 'CZK', [transfer(1, '2026-10-10'), transfer(2, '2026-12-31')]);
    expect([row!.status, row!.document?.id ?? null, row!.dateMatch?.days ?? null]).toEqual([id ? 'matched' : 'unmatched', id, days]);
    if (!id) expect(row!.reason).toMatch(/žádný doklad.*±5 dní/);
  });
  it.each([
    ['month end', '2026-01-29', '2026-02-03', 5], ['month end', '2026-01-29', '2026-02-04', 6],
    ['year end', '2026-12-29', '2027-01-03', 5], ['year end', '2026-12-29', '2027-01-04', 6],
    ['non-leap February', '2027-02-25', '2027-03-02', 5], ['leap February', '2028-02-25', '2028-03-02', 6],
    ['leap day', '2028-02-29', '2028-03-05', 5], ['leap day', '2028-02-24', '2028-02-29', 5]
  ])('counts calendar days across a %s (%s -> %s)', (_label, due, date, days) => {
    const [row] = matchStatementPayments([pay(1, date)], 'CZK', [transfer(1, due), transfer(2, '2030-06-30')]);
    expect(row!.status).toBe(days <= 5 ? 'matched' : 'unmatched');
    if (days <= 5) expect(row!.dateMatch).toEqual({ basis: 'transferDue', date: due, days });
  });
  it('never picks the nearest or one of tied documents within the window', () => {
    for (const dues of [['2026-10-10', '2026-10-20'], ['2026-10-14', '2026-10-19'], ['2026-10-15', '2026-10-15']]) {
      const [row] = matchStatementPayments([pay(1, '2026-10-15')], 'CZK', dues.map((due, i) => transfer(i + 1, due)));
      expect([row!.status, row!.document]).toEqual(['unmatched', undefined]);
      expect(row!.reason).toMatch(/počet dokladů v rozmezí ±5 dní od platby: 2/);
    }
  });
  it('leaves two movements near one document unmatched instead of choosing one of them', () => {
    const rows = matchStatementPayments([pay(1, '2026-10-08'), pay(2, '2026-10-12')], 'CZK', [transfer(1, '2026-10-10'), transfer(2, '2026-12-31')]);
    expect(plan(rows)).toEqual([[1, 'unmatched', null, null], [2, 'unmatched', null, null]]);
    expect(rows[0]!.reason).toMatch(/FP1 je v rozmezí ±5 dní od více pohybů/);
    // Two movements, one document: the date picks the only one within the window.
    const single = matchStatementPayments([pay(1, '2026-10-08'), pay(2, '2026-11-20')], 'CZK', [transfer(1, '2026-10-10')]);
    expect(plan(single)).toEqual([[1, 'matched', 1, { basis: 'transferDue', date: '2026-10-10', days: -2 }], [2, 'unmatched', null, null]]);
  });
  it('lets a document without a provable date block the whole repeated-amount group', () => {
    const undatedCases: Fields[] = [
      transfer(9, ''), transfer(9, '2026-02-30'),
      settlementDocument(invoice(9, 500, { paymentType: { paymentType: 'cash' }, dateDue: '2026-10-10' })),
      settlementDocument(invoice(9, 500, { dateDue: '2026-10-10' })),
      card(9, '2026-10-10', 500, { intNote: 'Ručně zadáno' })
    ];
    for (const undated of undatedCases) {
      const rows = matchStatementPayments([pay(1, '2026-03-15'), pay(2, '2026-10-15')], 'CZK', [transfer(1, '2026-03-14'), undated]);
      expect(rows.map(r => r.status)).toEqual(['unmatched', 'unmatched']);
      expect(rows[0]!.reason).toMatch(/nelze prokázat datum/);
      expect(rows[0]!.undatedDocuments).toEqual([{ agenda: undated.agenda, id: 9, number: 'FP9' }]);
    }
  });
  it('keeps unknown liquidation balances as blockers even when dates would decide', () => {
    const unknown: UnknownDocument = { agenda: 'receivedInvoice', id: 50, number: 'FP50', date: '2026-01-01', symbol: '', currency: 'CZK', issue: { agenda: 'receivedInvoice', id: 50, number: 'FP50', field: 'invoiceHeader.liquidation', problem: 'x' } };
    const docs = [transfer(1, '2026-03-14'), transfer(2, '2026-10-14')];
    const rows = matchStatementPayments([pay(1, '2026-03-15'), pay(2, '2026-10-15')], 'CZK', docs, [unknown]);
    expect(rows.map(r => [r.status, r.blockedBy])).toEqual([['needs_review', [{ agenda: 'receivedInvoice', id: 50, number: 'FP50' }]], ['needs_review', [{ agenda: 'receivedInvoice', id: 50, number: 'FP50' }]]]);
    expect(matchStatementPayments([pay(1, '2026-03-15'), pay(2, '2026-10-15')], 'CZK', docs, [{ ...unknown, remaining: 999 }]).map(r => r.status)).toEqual(['matched', 'matched']);
  });
  it('keeps documents referenced by another movement\'s VS as competitors that are never taken', () => {
    const docs = [transfer(1, '2026-10-10', 500, { symVar: '777' }), transfer(2, '2026-12-31')];
    // The VS movement has another amount (smaller: partial, larger: review): FP1 is never free for the amount/date match.
    const rows = matchStatementPayments([pay(1, '2026-10-11'), pay(2, '2026-10-12', 499, { variableSymbol: '777' })], 'CZK', docs);
    expect(plan(rows)).toEqual([[1, 'unmatched', null, null], [2, 'matched', 1, null]]);
    expect(rows[1]!.settlement).toEqual({ kind: 'partial', amount: 49900, before: 50000, after: 100 });
    expect(rows[0]!.reason).toMatch(/VS jiného pohybu/);
    const over = matchStatementPayments([pay(1, '2026-10-11'), pay(2, '2026-10-12', 501, { variableSymbol: '777' })], 'CZK', docs);
    expect(plan(over)).toEqual([[1, 'unmatched', null, null], [2, 'unmatched', null, null]]);
    expect(over[0]!.reason).toMatch(/VS jiného pohybu/);expect(over[1]!.reason).toMatch(/převyšuje/);
    // It still competes: a movement near both FP1 and FP3 is ambiguous, not given to FP3.
    const competing = matchStatementPayments([pay(1, '2026-10-12'), pay(2, '2026-12-30'), pay(3, '2026-10-20', 499, { variableSymbol: '777' })], 'CZK', [...docs, transfer(3, '2026-10-14')]);
    expect(plan(competing)).toEqual([[1, 'unmatched', null, null], [2, 'matched', 2, { basis: 'transferDue', date: '2026-12-31', days: -1 }], [3, 'matched', 1, null]]);
    expect(competing[0]!.reason).toMatch(/počet dokladů.*: 2/);
  });
  it('does not change a globally unique amount or VS oldest-first matching', () => {
    // Unique pair: no method or date is needed, even years apart.
    const [unique] = matchStatementPayments([pay(1, '2026-10-15')], 'CZK', [settlementDocument(invoice(1, 500, { date: '2020-01-01' }))]);
    expect([unique!.status, unique!.reason, unique!.dateMatch]).toEqual(['matched', 'amount', undefined]);
    // VS matching ignores dates and keeps oldest-first; the newer same-VS document is not taken by date.
    const vsDocs = [transfer(1, '2026-01-10', 500, { symVar: '42', date: '2026-01-01' }), transfer(2, '2026-10-15', 500, { symVar: '42', date: '2026-10-01' })];
    const vs = matchStatementPayments([pay(1, '2026-10-15', 500, { variableSymbol: '42' })], 'CZK', vsDocs);
    expect(plan(vs)).toEqual([[1, 'matched', 1, null]]);
    expect(vs[0]!.reason).toBe('variableSymbol');
    // A smaller VS payment partially settles the oldest document; it never falls back to a date match.
    const partial = matchStatementPayments([pay(1, '2026-10-15', 250, { variableSymbol: '42' })], 'CZK', vsDocs);
    expect(plan(partial)).toEqual([[1, 'matched', 1, null]]);
    expect(partial[0]!.settlement).toEqual({ kind: 'partial', amount: 25000, before: 50000, after: 25000 });
    // A larger one is not split and not matched by date either.
    expect(plan(matchStatementPayments([pay(1, '2026-10-15', 600, { variableSymbol: '42' })], 'CZK', vsDocs))).toEqual([[1, 'unmatched', null, null]]);
  });
  it('requires the same direction and currency for the date pass', () => {
    const docs = [transfer(1, '2026-10-14'), transfer(2, '2026-10-14', 500, { invoiceType: 'issuedInvoice' }), transfer(3, '2026-03-01')];
    expect(plan(matchStatementPayments([pay(1, '2026-10-15')], 'CZK', docs))).toEqual([[1, 'matched', 1, { basis: 'transferDue', date: '2026-10-14', days: 1 }]]);
    expect(plan(matchStatementPayments([pay(1, '2026-10-15', 500, { direction: 'receipt' })], 'CZK', [...docs, transfer(4, '2026-01-01', 500, { invoiceType: 'issuedInvoice' })])))
      .toEqual([[1, 'matched', 2, { basis: 'transferDue', date: '2026-10-14', days: 1 }]]);
  });
  it('pairs 1000 repeated amounts by date with indexed lookups', () => {
    const day = (n: number) => new Date(Date.UTC(2020, 0, 1) + n * 86_400_000).toISOString().slice(0, 10);
    const docs = Array.from({ length: 1000 }, (_, i) => transfer(i + 1, day(i * 11)));
    const payments = Array.from({ length: 1000 }, (_, i) => pay(i + 1, day(i * 11 + (i % 11) - 5)));
    const started = performance.now(), rows = matchStatementPayments(payments, 'CZK', docs), ms = performance.now() - started;
    expect(rows.every((r, i) => r.status === 'matched' && r.document?.id === i + 1)).toBe(true);
    expect(ms).toBeLessThan(1000);
  });
});
