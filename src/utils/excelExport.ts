// ============================================================================
// JM MAKER SPORTSWEAR — GENUINE OPENXML (.XLSX) EXCEL WORKBOOK EXPORTER
// Produces valid, editable Microsoft Excel (.xlsx) workbooks (ECMA-376 OOXML)
// with multiple worksheets, Philippine Peso currency formatting (₱#,##0.00),
// column widths, category breakdowns (Finished Goods vs Custom Orders), and
// live Excel =SUM(...) formulas — zero third-party dependency vulnerabilities.
// ============================================================================

import type { SalesLogbookEntry } from "../types/system.types";
import {
  computeSalesRevenueBreakdown,
  inferSalesCategory,
  roundCurrency,
} from "./calculations";

type CellValue = string | number;

interface ExcelCell {
  v: CellValue;
  /** Style index matching xl/styles.xml */
  s?: number;
  /** Optional Excel formula string (without leading '=') */
  f?: string;
}

interface ExcelSheetSpec {
  name: string;
  colWidths: number[];
  rows: ExcelCell[][];
}

// Style indices defined in STYLES_XML
const ST_DEFAULT = 0;
const ST_TITLE = 1;
const ST_SECTION = 2;
const ST_HEADER = 3;
const ST_CURRENCY = 4;
const ST_INT = 5;
const ST_TOTAL_LABEL = 6;
const ST_TOTAL_CURRENCY = 7;
const ST_TOTAL_INT = 8;
const ST_BOLD = 9;

// ---------------- Minimal Standard ZIP Builder (STORE, CRC-32) ----------------

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i += 1) {
    let c = i;
    for (let k = 0; k < 8; k += 1) {
      c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table[i] = c >>> 0;
  }
  return table;
})();

function crc32(bytes: Uint8Array): number {
  let crc = 0xffffffff;
  for (let i = 0; i < bytes.length; i += 1) {
    crc = CRC_TABLE[(crc ^ bytes[i]) & 0xff] ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function encodeUtf8(str: string): Uint8Array {
  return new TextEncoder().encode(str);
}

function writeU16(view: DataView, offset: number, val: number): void {
  view.setUint16(offset, val & 0xffff, true);
}

function writeU32(view: DataView, offset: number, val: number): void {
  view.setUint32(offset, val >>> 0, true);
}

function buildZipArchive(
  files: Array<{ path: string; content: string }>
): Uint8Array {
  const localChunks: Uint8Array[] = [];
  const centralChunks: Uint8Array[] = [];
  let offset = 0;

  const now = new Date();
  const dosTime =
    ((now.getHours() & 0x1f) << 11) |
    ((now.getMinutes() & 0x3f) << 5) |
    ((now.getSeconds() >> 1) & 0x1f);
  const dosDate =
    (((Math.max(1980, now.getFullYear()) - 1980) & 0x7f) << 9) |
    (((now.getMonth() + 1) & 0x0f) << 5) |
    (now.getDate() & 0x1f);

  for (const file of files) {
    const nameBytes = encodeUtf8(file.path);
    const dataBytes = encodeUtf8(file.content);
    const checksum = crc32(dataBytes);
    const size = dataBytes.length;

    // Local file header (30 bytes + name)
    const localHeader = new Uint8Array(30 + nameBytes.length);
    const lhView = new DataView(localHeader.buffer);
    writeU32(lhView, 0, 0x04034b50); // signature
    writeU16(lhView, 4, 20); // version needed
    writeU16(lhView, 6, 0x0800); // UTF-8 flag
    writeU16(lhView, 8, 0); // STORE compression
    writeU16(lhView, 10, dosTime);
    writeU16(lhView, 12, dosDate);
    writeU32(lhView, 14, checksum);
    writeU32(lhView, 18, size);
    writeU32(lhView, 22, size);
    writeU16(lhView, 26, nameBytes.length);
    writeU16(lhView, 28, 0);
    localHeader.set(nameBytes, 30);

    localChunks.push(localHeader, dataBytes);

    // Central directory header (46 bytes + name)
    const centralHeader = new Uint8Array(46 + nameBytes.length);
    const chView = new DataView(centralHeader.buffer);
    writeU32(chView, 0, 0x02014b50);
    writeU16(chView, 4, 20);
    writeU16(chView, 6, 20);
    writeU16(chView, 8, 0x0800);
    writeU16(chView, 10, 0);
    writeU16(chView, 12, dosTime);
    writeU16(chView, 14, dosDate);
    writeU32(chView, 16, checksum);
    writeU32(chView, 20, size);
    writeU32(chView, 24, size);
    writeU16(chView, 28, nameBytes.length);
    writeU16(chView, 30, 0);
    writeU16(chView, 32, 0);
    writeU16(chView, 34, 0);
    writeU16(chView, 36, 0);
    writeU32(chView, 38, 0);
    writeU32(chView, 42, offset);
    centralHeader.set(nameBytes, 46);

    centralChunks.push(centralHeader);
    offset += localHeader.length + dataBytes.length;
  }

  const centralSize = centralChunks.reduce((sum, c) => sum + c.length, 0);

  // End of Central Directory (22 bytes)
  const eocd = new Uint8Array(22);
  const eView = new DataView(eocd.buffer);
  writeU32(eView, 0, 0x06054b50);
  writeU16(eView, 4, 0);
  writeU16(eView, 6, 0);
  writeU16(eView, 8, files.length);
  writeU16(eView, 10, files.length);
  writeU32(eView, 12, centralSize);
  writeU32(eView, 16, offset);
  writeU16(eView, 20, 0);

  const totalLen = offset + centralSize + eocd.length;
  const output = new Uint8Array(totalLen);
  let pos = 0;
  for (const chunk of [...localChunks, ...centralChunks, eocd]) {
    output.set(chunk, pos);
    pos += chunk.length;
  }
  return output;
}

// ---------------- SpreadsheetML XML Serializers ----------------

function escapeXml(raw: string): string {
  return String(raw ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;")
    // Strip illegal XML 1.0 control characters
    .replace(/[\x00-\x08\x0B\x0C\x0E-\x1F]/g, "");
}

function sanitizeExcelText(raw: string): string {
  const s = String(raw ?? "");
  // Prevent formula injection on untrusted text values
  if (/^[=@\t\r]/.test(s)) return `'${s}`;
  return s;
}

function colIndexToLetter(index: number): string {
  let n = index + 1;
  let letters = "";
  while (n > 0) {
    const rem = (n - 1) % 26;
    letters = String.fromCharCode(65 + rem) + letters;
    n = Math.floor((n - 1) / 26);
  }
  return letters;
}

function buildWorksheetXml(sheet: ExcelSheetSpec): string {
  const colsXml = sheet.colWidths
    .map(
      (w, idx) =>
        `<col min="${idx + 1}" max="${idx + 1}" width="${w}" customWidth="1"/>`
    )
    .join("");

  const rowsXml = sheet.rows
    .map((cells, rIdx) => {
      const rowNum = rIdx + 1;
      const cellsXml = cells
        .map((cell, cIdx) => {
          const ref = `${colIndexToLetter(cIdx)}${rowNum}`;
          const styleAttr = cell.s !== undefined ? ` s="${cell.s}"` : "";
          if (cell.f) {
            const cachedVal =
              typeof cell.v === "number" && Number.isFinite(cell.v)
                ? `<v>${cell.v}</v>`
                : "";
            return `<c r="${ref}"${styleAttr}><f>${escapeXml(
              cell.f
            )}</f>${cachedVal}</c>`;
          }
          if (typeof cell.v === "number" && Number.isFinite(cell.v)) {
            return `<c r="${ref}"${styleAttr}><v>${cell.v}</v></c>`;
          }
          const safeStr = escapeXml(sanitizeExcelText(String(cell.v ?? "")));
          return `<c r="${ref}" t="inlineStr"${styleAttr}><is><t xml:space="preserve">${safeStr}</t></is></c>`;
        })
        .join("");
      return `<row r="${rowNum}">${cellsXml}</row>`;
    })
    .join("");

  return `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">
  <sheetViews><sheetView workbookViewId="0"/></sheetViews>
  <sheetFormatPr defaultRowHeight="20"/>
  <cols>${colsXml}</cols>
  <sheetData>${rowsXml}</sheetData>
</worksheet>`;
}

const STYLES_XML = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">
  <numFmts count="2">
    <numFmt numFmtId="164" formatCode="&quot;₱&quot;#,##0.00"/>
    <numFmt numFmtId="165" formatCode="#,##0"/>
  </numFmts>
  <fonts count="5">
    <font><sz val="10"/><color rgb="FF111827"/><name val="Calibri"/></font>
    <font><b/><sz val="14"/><color rgb="FF111827"/><name val="Calibri"/></font>
    <font><b/><sz val="11"/><color rgb="FFB71C1C"/><name val="Calibri"/></font>
    <font><b/><sz val="10"/><color rgb="FFFFFFFF"/><name val="Calibri"/></font>
    <font><b/><sz val="10"/><color rgb="FF111827"/><name val="Calibri"/></font>
  </fonts>
  <fills count="4">
    <fill><patternFill patternType="none"/></fill>
    <fill><patternFill patternType="gray125"/></fill>
    <fill><patternFill patternType="solid"><fgColor rgb="FFB71C1C"/><bgColor indexed="64"/></patternFill></fill>
    <fill><patternFill patternType="solid"><fgColor rgb="FFF3F4F6"/><bgColor indexed="64"/></patternFill></fill>
  </fills>
  <borders count="3">
    <border><left/><right/><top/><bottom/><diagonal/></border>
    <border>
      <left style="thin"><color rgb="FFE5E7EB"/></left>
      <right style="thin"><color rgb="FFE5E7EB"/></right>
      <top style="thin"><color rgb="FFE5E7EB"/></top>
      <bottom style="thin"><color rgb="FFE5E7EB"/></bottom>
    </border>
    <border>
      <top style="thin"><color rgb="FF111827"/></top>
      <bottom style="double"><color rgb="FF111827"/></bottom>
    </border>
  </borders>
  <cellStyleXfs count="1">
    <xf numFmtId="0" fontId="0" fillId="0" borderId="0"/>
  </cellStyleXfs>
  <cellXfs count="10">
    <xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0"/>
    <xf numFmtId="0" fontId="1" fillId="0" borderId="0" xfId="0"/>
    <xf numFmtId="0" fontId="2" fillId="0" borderId="0" xfId="0"/>
    <xf numFmtId="0" fontId="3" fillId="2" borderId="1" xfId="0" applyFont="1" applyFill="1" applyBorder="1"/>
    <xf numFmtId="164" fontId="0" fillId="0" borderId="1" xfId="0" applyNumberFormat="1" applyBorder="1"/>
    <xf numFmtId="165" fontId="0" fillId="0" borderId="1" xfId="0" applyNumberFormat="1" applyBorder="1"/>
    <xf numFmtId="0" fontId="4" fillId="3" borderId="2" xfId="0" applyFont="1" applyFill="1" applyBorder="1"/>
    <xf numFmtId="164" fontId="4" fillId="3" borderId="2" xfId="0" applyNumberFormat="1" applyFont="1" applyFill="1" applyBorder="1"/>
    <xf numFmtId="165" fontId="4" fillId="3" borderId="2" xfId="0" applyNumberFormat="1" applyFont="1" applyFill="1" applyBorder="1"/>
    <xf numFmtId="0" fontId="4" fillId="0" borderId="1" xfId="0" applyFont="1" applyBorder="1"/>
  </cellXfs>
</styleSheet>`;

function buildTransactionSheet(
  name: string,
  title: string,
  periodLabel: string,
  entries: SalesLogbookEntry[]
): ExcelSheetSpec {
  const verified = entries.filter((e) => e.isVerified !== false);
  const rows: ExcelCell[][] = [
    [{ v: title, s: ST_TITLE }],
    [{ v: `Reporting Period: ${periodLabel} | Verified Transactions Only`, s: ST_DEFAULT }],
    [],
    [
      { v: "Date", s: ST_HEADER },
      { v: "Log No", s: ST_HEADER },
      { v: "OR Number", s: ST_HEADER },
      { v: "Sales Category", s: ST_HEADER },
      { v: "Order Ref", s: ST_HEADER },
      { v: "Customer / Team", s: ST_HEADER },
      { v: "Particulars", s: ST_HEADER },
      { v: "Quantity (pcs)", s: ST_HEADER },
      { v: "Unit Price (PHP)", s: ST_HEADER },
      { v: "Payment Type", s: ST_HEADER },
      { v: "Payment Method", s: ST_HEADER },
      { v: "Reference No", s: ST_HEADER },
      { v: "Verified Payment (PHP)", s: ST_HEADER },
      { v: "Remarks", s: ST_HEADER },
    ],
  ];

  const dataStartRow = 5;
  let totalAmount = 0;

  if (verified.length === 0) {
    rows.push([
      {
        v: "No verified transactions recorded in this category for the selected period.",
        s: ST_DEFAULT,
      },
    ]);
  } else {
    for (const e of verified) {
      const cat = inferSalesCategory(e);
      const catLabel = cat === "finished_goods" ? "Finished Goods" : "Custom Orders";
      const amt = roundCurrency(e.amountPaid);
      const unitP = roundCurrency(e.unitPrice ?? 0);
      totalAmount = roundCurrency(totalAmount + amt);
      rows.push([
        { v: e.isoDate || "", s: ST_DEFAULT },
        { v: e.logNo || "", s: ST_BOLD },
        { v: e.orNumber || "", s: ST_DEFAULT },
        { v: catLabel, s: ST_BOLD },
        { v: e.orderId || "", s: ST_DEFAULT },
        { v: e.clientName || "", s: ST_DEFAULT },
        { v: e.particulars || "", s: ST_DEFAULT },
        { v: Math.max(0, Number(e.qty) || 0), s: ST_INT },
        { v: unitP, s: ST_CURRENCY },
        { v: e.paymentType || "", s: ST_DEFAULT },
        { v: e.paymentMethod || "Cash", s: ST_DEFAULT },
        { v: e.referenceNumber || "", s: ST_DEFAULT },
        { v: amt, s: ST_CURRENCY },
        { v: e.remarks || "", s: ST_DEFAULT },
      ]);
    }

    const dataEndRow = dataStartRow + verified.length - 1;
    const breakdown = computeSalesRevenueBreakdown(verified);
    rows.push([
      { v: "TOTAL", s: ST_TOTAL_LABEL },
      { v: `${verified.length} txn(s)`, s: ST_TOTAL_LABEL },
      { v: "", s: ST_TOTAL_LABEL },
      { v: "", s: ST_TOTAL_LABEL },
      { v: "", s: ST_TOTAL_LABEL },
      { v: "", s: ST_TOTAL_LABEL },
      { v: "Confirmed Revenue Total", s: ST_TOTAL_LABEL },
      { v: breakdown.totalUnitsSold, s: ST_TOTAL_INT },
      { v: "", s: ST_TOTAL_LABEL },
      { v: "", s: ST_TOTAL_LABEL },
      { v: "", s: ST_TOTAL_LABEL },
      { v: "", s: ST_TOTAL_LABEL },
      {
        v: totalAmount,
        f: `SUM(M${dataStartRow}:M${dataEndRow})`,
        s: ST_TOTAL_CURRENCY,
      },
      { v: "", s: ST_TOTAL_LABEL },
    ]);
  }

  return {
    name,
    colWidths: [13, 15, 16, 16, 12, 22, 34, 14, 16, 18, 15, 18, 20, 30],
    rows,
  };
}

/**
 * Generates a genuine, editable `.xlsx` OpenXML Excel workbook byte array for
 * JM Maker Sportswear Sales Reports with 4 sheets:
 *   1. Summary (KPIs, Custom Orders vs Finished Goods breakdown, Payment Split)
 *   2. Verified Transactions
 *   3. Custom Orders
 *   4. Finished Goods
 */
export function buildSalesReportXlsxBytes(params: {
  periodLabel: string;
  categoryFilterLabel: string;
  entries: SalesLogbookEntry[];
}): Uint8Array {
  const verifiedAll = (params.entries || []).filter(
    (e) => e.isVerified !== false
  );
  const customEntries = verifiedAll.filter(
    (e) => inferSalesCategory(e) === "custom_orders"
  );
  const fgEntries = verifiedAll.filter(
    (e) => inferSalesCategory(e) === "finished_goods"
  );
  const rev = computeSalesRevenueBreakdown(verifiedAll);

  const summarySheet: ExcelSheetSpec = {
    name: "Summary",
    colWidths: [28, 18, 18, 22, 28],
    rows: [
      [{ v: "JM MAKER SPORTSWEAR — VERIFIED SALES REPORT", s: ST_TITLE }],
      [{ v: `Reporting Period: ${params.periodLabel}`, s: ST_BOLD }],
      [{ v: `Category Filter: ${params.categoryFilterLabel}`, s: ST_DEFAULT }],
      [
        {
          v: `Generated: ${new Date().toLocaleString()} (Excludes all unverified/rejected proofs)`,
          s: ST_DEFAULT,
        },
      ],
      [],
      [{ v: "1. SALES CATEGORY BREAKDOWN", s: ST_SECTION }],
      [
        { v: "Sales Category", s: ST_HEADER },
        { v: "Verified Transactions", s: ST_HEADER },
        { v: "Units Sold (pcs)", s: ST_HEADER },
        { v: "Verified Revenue (PHP)", s: ST_HEADER },
        { v: "Notes", s: ST_HEADER },
      ],
      [
        { v: "Custom Orders", s: ST_BOLD },
        { v: rev.customOrdersTxns, s: ST_INT },
        { v: rev.customOrdersUnits, s: ST_INT },
        { v: rev.customOrdersRevenue, s: ST_CURRENCY },
        { v: "Deduplicated unique custom order units", s: ST_DEFAULT },
      ],
      [
        { v: "Finished Goods", s: ST_BOLD },
        { v: rev.stockSalesTxns, s: ST_INT },
        { v: rev.stockSalesUnits, s: ST_INT },
        { v: rev.stockSalesRevenue, s: ST_CURRENCY },
        { v: "Ready-to-sell finished stock deductions", s: ST_DEFAULT },
      ],
      [
        { v: "GRAND TOTAL", s: ST_TOTAL_LABEL },
        { v: rev.totalTransactions, f: "SUM(B8:B9)", s: ST_TOTAL_INT },
        { v: rev.totalUnitsSold, f: "SUM(C8:C9)", s: ST_TOTAL_INT },
        { v: rev.totalRevenue, f: "SUM(D8:D9)", s: ST_TOTAL_CURRENCY },
        { v: "Confirmed Revenue Only", s: ST_TOTAL_LABEL },
      ],
      [],
      [{ v: "2. VERIFIED PAYMENT METHOD BREAKDOWN", s: ST_SECTION }],
      [
        { v: "Payment Method", s: ST_HEADER },
        { v: "Verified Revenue (PHP)", s: ST_HEADER },
      ],
      [
        { v: "Cash", s: ST_BOLD },
        { v: rev.cashTotal, s: ST_CURRENCY },
      ],
      [
        { v: "GCash", s: ST_BOLD },
        { v: rev.gcashTotal, s: ST_CURRENCY },
      ],
      [
        { v: "Bank Transfer", s: ST_BOLD },
        { v: rev.bankTotal, s: ST_CURRENCY },
      ],
      [
        { v: "Maya", s: ST_BOLD },
        { v: rev.mayaTotal, s: ST_CURRENCY },
      ],
      [
        { v: "TOTAL COLLECTED", s: ST_TOTAL_LABEL },
        { v: rev.totalRevenue, f: "SUM(B14:B17)", s: ST_TOTAL_CURRENCY },
      ],
    ],
  };

  const sheets: ExcelSheetSpec[] = [
    summarySheet,
    buildTransactionSheet(
      "Verified Transactions",
      "JM MAKER SPORTSWEAR — ALL VERIFIED TRANSACTIONS",
      params.periodLabel,
      verifiedAll
    ),
    buildTransactionSheet(
      "Custom Orders",
      "JM MAKER SPORTSWEAR — CUSTOM ORDERS SALES",
      params.periodLabel,
      customEntries
    ),
    buildTransactionSheet(
      "Finished Goods",
      "JM MAKER SPORTSWEAR — FINISHED GOODS SALES",
      params.periodLabel,
      fgEntries
    ),
  ];

  const contentTypesXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
  <Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>
  <Default Extension="xml" ContentType="application/xml"/>
  <Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/>
  <Override PartName="/xl/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml"/>
  ${sheets
    .map(
      (_, i) =>
        `<Override PartName="/xl/worksheets/sheet${i + 1}.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>`
    )
    .join("\n  ")}
</Types>`;

  const rootRelsXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/>
</Relationships>`;

  const workbookXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">
  <sheets>
    ${sheets
      .map(
        (sh, i) =>
          `<sheet name="${escapeXml(sh.name)}" sheetId="${i + 1}" r:id="rId${i + 1}"/>`
      )
      .join("\n    ")}
  </sheets>
</workbook>`;

  const workbookRelsXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  ${sheets
    .map(
      (_, i) =>
        `<Relationship Id="rId${i + 1}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet${i + 1}.xml"/>`
    )
    .join("\n  ")}
  <Relationship Id="rId${sheets.length + 1}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/>
</Relationships>`;

  const files: Array<{ path: string; content: string }> = [
    { path: "[Content_Types].xml", content: contentTypesXml },
    { path: "_rels/.rels", content: rootRelsXml },
    { path: "xl/workbook.xml", content: workbookXml },
    { path: "xl/_rels/workbook.xml.rels", content: workbookRelsXml },
    { path: "xl/styles.xml", content: STYLES_XML },
    ...sheets.map((sh, i) => ({
      path: `xl/worksheets/sheet${i + 1}.xml`,
      content: buildWorksheetXml(sh),
    })),
  ];

  return buildZipArchive(files);
}

export interface SalesLedgerExcelRow {
  logNo: string;
  orNumber: string;
  isoDate: string;
  dateTime: string;
  categoryLabel: string;
  orderRef: string;
  particulars: string;
  clientName: string;
  qty: number;
  unitPrice: number;
  paymentType: string;
  paymentMethod: string;
  referenceNumber: string;
  amountPaid: number;
  liveBalance: number;
  statusLabel: string;
  remarks: string;
}

/**
 * Generates a genuine, formatted `.xlsx` workbook for the Sales History Ledger
 * using the exact filtered ledger rows & totals shown on screen.
 */
export function buildSalesLedgerXlsxBytes(params: {
  filterSummary: string;
  generatedAt: string;
  rows: SalesLedgerExcelRow[];
  rawFilteredEntries: SalesLogbookEntry[];
}): Uint8Array {
  const rev = computeSalesRevenueBreakdown(params.rawFilteredEntries);
  const ledgerRows: ExcelCell[][] = [
    [{ v: "JM MAKER SPORTSWEAR — SALES HISTORY LEDGER", s: ST_TITLE }],
    [{ v: `Active Filters: ${params.filterSummary}`, s: ST_BOLD }],
    [
      {
        v: `Generated: ${params.generatedAt} | Verified Transactions Only`,
        s: ST_DEFAULT,
      },
    ],
    [],
    [
      { v: "Transaction Date", s: ST_HEADER },
      { v: "Transaction ID", s: ST_HEADER },
      { v: "OR Number", s: ST_HEADER },
      { v: "Category", s: ST_HEADER },
      { v: "Order Ref", s: ST_HEADER },
      { v: "Order Details / Item", s: ST_HEADER },
      { v: "Customer", s: ST_HEADER },
      { v: "Quantity (pcs)", s: ST_HEADER },
      { v: "Unit Price (PHP)", s: ST_HEADER },
      { v: "Payment Type", s: ST_HEADER },
      { v: "Payment Method", s: ST_HEADER },
      { v: "Reference Number", s: ST_HEADER },
      { v: "Amount Paid (PHP)", s: ST_HEADER },
      { v: "Remaining Balance (PHP)", s: ST_HEADER },
      { v: "Payment Status", s: ST_HEADER },
      { v: "Remarks", s: ST_HEADER },
    ],
  ];

  const dataStartRow = 6;
  let totalAmount = 0;

  if (params.rows.length === 0) {
    ledgerRows.push([
      {
        v: "No verified sales transactions match the selected filters.",
        s: ST_DEFAULT,
      },
    ]);
  } else {
    for (const r of params.rows) {
      const amt = roundCurrency(r.amountPaid);
      totalAmount = roundCurrency(totalAmount + amt);
      ledgerRows.push([
        { v: r.isoDate || "", s: ST_DEFAULT },
        { v: r.logNo || "", s: ST_BOLD },
        { v: r.orNumber || "", s: ST_DEFAULT },
        { v: r.categoryLabel, s: ST_BOLD },
        { v: r.orderRef || "", s: ST_DEFAULT },
        { v: r.particulars || "", s: ST_DEFAULT },
        { v: r.clientName || "", s: ST_BOLD },
        { v: Math.max(0, Number(r.qty) || 0), s: ST_INT },
        { v: roundCurrency(r.unitPrice), s: ST_CURRENCY },
        { v: r.paymentType || "", s: ST_DEFAULT },
        { v: r.paymentMethod || "Cash", s: ST_DEFAULT },
        { v: r.referenceNumber || "", s: ST_DEFAULT },
        { v: amt, s: ST_CURRENCY },
        { v: roundCurrency(r.liveBalance), s: ST_CURRENCY },
        { v: r.statusLabel, s: ST_BOLD },
        { v: r.remarks || "", s: ST_DEFAULT },
      ]);
    }

    const dataEndRow = dataStartRow + params.rows.length - 1;
    ledgerRows.push([
      { v: "GRAND TOTAL", s: ST_TOTAL_LABEL },
      { v: `${params.rows.length} txn(s)`, s: ST_TOTAL_LABEL },
      { v: "", s: ST_TOTAL_LABEL },
      { v: "", s: ST_TOTAL_LABEL },
      { v: "", s: ST_TOTAL_LABEL },
      { v: "Filtered Verified Sales Ledger Total", s: ST_TOTAL_LABEL },
      { v: "", s: ST_TOTAL_LABEL },
      { v: rev.totalUnitsSold, s: ST_TOTAL_INT },
      { v: "", s: ST_TOTAL_LABEL },
      { v: "", s: ST_TOTAL_LABEL },
      { v: "", s: ST_TOTAL_LABEL },
      { v: "", s: ST_TOTAL_LABEL },
      {
        v: totalAmount,
        f: `SUM(M${dataStartRow}:M${dataEndRow})`,
        s: ST_TOTAL_CURRENCY,
      },
      { v: "", s: ST_TOTAL_LABEL },
      { v: "VERIFIED", s: ST_TOTAL_LABEL },
      { v: "", s: ST_TOTAL_LABEL },
    ]);
  }

  const ledgerSheet: ExcelSheetSpec = {
    name: "Sales Ledger",
    colWidths: [16, 15, 16, 16, 12, 34, 22, 14, 16, 18, 15, 20, 18, 20, 18, 30],
    rows: ledgerRows,
  };

  const summarySheet: ExcelSheetSpec = {
    name: "Summary",
    colWidths: [28, 18, 18, 22],
    rows: [
      [{ v: "JM MAKER SPORTSWEAR — LEDGER EXPORT SUMMARY", s: ST_TITLE }],
      [{ v: `Filters Applied: ${params.filterSummary}`, s: ST_BOLD }],
      [{ v: `Generated: ${params.generatedAt}`, s: ST_DEFAULT }],
      [],
      [{ v: "CATEGORY TOTALS", s: ST_SECTION }],
      [
        { v: "Sales Category", s: ST_HEADER },
        { v: "Transactions", s: ST_HEADER },
        { v: "Units Sold (pcs)", s: ST_HEADER },
        { v: "Verified Revenue (PHP)", s: ST_HEADER },
      ],
      [
        { v: "Custom Orders", s: ST_BOLD },
        { v: rev.customOrdersTxns, s: ST_INT },
        { v: rev.customOrdersUnits, s: ST_INT },
        { v: rev.customOrdersRevenue, s: ST_CURRENCY },
      ],
      [
        { v: "Finished Goods", s: ST_BOLD },
        { v: rev.stockSalesTxns, s: ST_INT },
        { v: rev.stockSalesUnits, s: ST_INT },
        { v: rev.stockSalesRevenue, s: ST_CURRENCY },
      ],
      [
        { v: "GRAND TOTAL", s: ST_TOTAL_LABEL },
        { v: rev.totalTransactions, f: "SUM(B7:B8)", s: ST_TOTAL_INT },
        { v: rev.totalUnitsSold, f: "SUM(C7:C8)", s: ST_TOTAL_INT },
        { v: rev.totalRevenue, f: "SUM(D7:D8)", s: ST_TOTAL_CURRENCY },
      ],
      [],
      [{ v: "PAYMENT METHOD TOTALS", s: ST_SECTION }],
      [
        { v: "Payment Method", s: ST_HEADER },
        { v: "Verified Amount (PHP)", s: ST_HEADER },
      ],
      [
        { v: "Cash", s: ST_BOLD },
        { v: rev.cashTotal, s: ST_CURRENCY },
      ],
      [
        { v: "GCash", s: ST_BOLD },
        { v: rev.gcashTotal, s: ST_CURRENCY },
      ],
      [
        { v: "Bank Transfer", s: ST_BOLD },
        { v: rev.bankTotal, s: ST_CURRENCY },
      ],
      [
        { v: "Maya", s: ST_BOLD },
        { v: rev.mayaTotal, s: ST_CURRENCY },
      ],
      [
        { v: "TOTAL COLLECTED", s: ST_TOTAL_LABEL },
        { v: rev.totalRevenue, f: "SUM(B13:B16)", s: ST_TOTAL_CURRENCY },
      ],
    ],
  };

  const sheets: ExcelSheetSpec[] = [ledgerSheet, summarySheet];

  const contentTypesXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
  <Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>
  <Default Extension="xml" ContentType="application/xml"/>
  <Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/>
  <Override PartName="/xl/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml"/>
  ${sheets
    .map(
      (_, i) =>
        `<Override PartName="/xl/worksheets/sheet${i + 1}.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>`
    )
    .join("\n  ")}
</Types>`;

  const rootRelsXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/>
</Relationships>`;

  const workbookXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">
  <sheets>
    ${sheets
      .map(
        (sh, i) =>
          `<sheet name="${escapeXml(sh.name)}" sheetId="${i + 1}" r:id="rId${i + 1}"/>`
      )
      .join("\n    ")}
  </sheets>
</workbook>`;

  const workbookRelsXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  ${sheets
    .map(
      (_, i) =>
        `<Relationship Id="rId${i + 1}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet${i + 1}.xml"/>`
    )
    .join("\n  ")}
  <Relationship Id="rId${sheets.length + 1}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/>
</Relationships>`;

  const files: Array<{ path: string; content: string }> = [
    { path: "[Content_Types].xml", content: contentTypesXml },
    { path: "_rels/.rels", content: rootRelsXml },
    { path: "xl/workbook.xml", content: workbookXml },
    { path: "xl/_rels/workbook.xml.rels", content: workbookRelsXml },
    { path: "xl/styles.xml", content: STYLES_XML },
    ...sheets.map((sh, i) => ({
      path: `xl/worksheets/sheet${i + 1}.xml`,
      content: buildWorksheetXml(sh),
    })),
  ];

  return buildZipArchive(files);
}

/** Triggers a reliable browser/mobile download for a generated `.xlsx` workbook. */
export function downloadXlsxBlob(xlsxBytes: Uint8Array, filename: string): string {
  const safeBytes = new Uint8Array(xlsxBytes);
  const blob = new Blob([safeBytes], {
    type: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  });
  const blobUrl = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = blobUrl;
  a.download = filename;
  a.rel = "noopener noreferrer";
  a.style.display = "none";
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  return blobUrl;
}
