// ============================================================================
// JM MAKER SPORTSWEAR — GENUINE MULTI-PAGE VECTOR PDF 1.4 EXPORTER
// Zero-dependency standards-compliant PDF 1.4 generator producing crisp,
// landscape A4 multi-page tabular ledgers with automatic word wrapping,
// repeating column headers, page numbering, and mobile-safe viewer + download
// fallback (works across Chrome, Safari, Firefox, Edge, Android, iOS, and
// Messenger in-app WebView where window.print() fails).
// ============================================================================

export interface LedgerPdfRow {
  logNo: string;
  orNumber: string;
  isoDate: string;
  categoryLabel: string;
  particulars: string;
  orderRef: string;
  clientName: string;
  qty: number;
  unitPrice: number;
  amountPaid: number;
  paymentType: string;
  paymentMethod: string;
  referenceNumber: string;
  statusLabel: string;
}

export interface SalesLedgerPdfParams {
  title?: string;
  generatedAt: string;
  filterSummary: string;
  rows: LedgerPdfRow[];
  totalTransactions: number;
  totalUnitsSold: number;
  totalRevenue: number;
  customOrdersRevenue: number;
  finishedGoodsRevenue: number;
}

// A4 Landscape in PDF points (72 pt = 1 inch)
const PAGE_W = 841.89;
const PAGE_H = 595.28;
const MARGIN_X = 28;
const MARGIN_TOP = 28;
const MARGIN_BOTTOM = 30;
const CONTENT_W = PAGE_W - MARGIN_X * 2; // 785.89 pt

interface PdfColumn {
  header: string;
  width: number;
  align: "left" | "right";
}

const COLUMNS: PdfColumn[] = [
  { header: "Txn ID / OR", width: 78, align: "left" },
  { header: "Date", width: 58, align: "left" },
  { header: "Category", width: 66, align: "left" },
  { header: "Order / Item", width: 148, align: "left" },
  { header: "Customer", width: 92, align: "left" },
  { header: "Qty", width: 34, align: "right" },
  { header: "Unit Price", width: 64, align: "right" },
  { header: "Amount Paid", width: 72, align: "right" },
  { header: "Payment / Ref", width: 98, align: "left" },
  { header: "Status", width: 75.89, align: "left" },
];

/** Formats currency using clean WinAnsi-safe PHP notation for universal PDF fonts. */
function formatPdfPeso(amount: number): string {
  const safe = Number.isFinite(amount) ? amount : 0;
  return `PHP ${safe.toLocaleString("en-US", {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  })}`;
}

/** Sanitizes strings to clean printable WinAnsi ASCII for PDF Type1 Helvetica. */
function toPdfSafeText(raw: string): string {
  return String(raw ?? "")
    .replace(/₱/g, "PHP ")
    .replace(/[\u2013\u2014]/g, "-")
    .replace(/[\u2018\u2019]/g, "'")
    .replace(/[\u201C\u201D]/g, '"')
    .replace(/\u2022/g, "|")
    .replace(/\u2192/g, "->")
    .replace(/[^\x20-\x7E]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function escapePdfLiteral(raw: string): string {
  return toPdfSafeText(raw)
    .replace(/\\/g, "\\\\")
    .replace(/\(/g, "\\(")
    .replace(/\)/g, "\\)");
}

/** Estimates rendered Helvetica text width in points conservatively. */
function estimateTextWidth(text: string, fontSize: number, bold = false): number {
  const factor = bold ? 0.56 : 0.52;
  let units = 0;
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    if ("ilI1.,:;|!' ".includes(ch)) units += 0.52;
    else if ("mwMW@#%&".includes(ch)) units += 1.38;
    else if (ch >= "A" && ch <= "Z") units += 1.12;
    else units += 0.96;
  }
  return units * fontSize * factor;
}

/** Word-wraps a string into lines that fit comfortably within `maxWidthPt`. */
function wrapText(
  raw: string,
  maxWidthPt: number,
  fontSize: number,
  bold = false,
  maxLines = 3
): string[] {
  const clean = toPdfSafeText(raw);
  if (!clean) return ["-"];

  const words = clean.split(" ");
  const lines: string[] = [];
  let current = "";

  const pushWrappedToken = (token: string): void => {
    let chunk = "";
    for (let i = 0; i < token.length; i += 1) {
      const candidate = chunk + token[i];
      if (estimateTextWidth(candidate, fontSize, bold) > maxWidthPt && chunk) {
        lines.push(chunk);
        chunk = token[i];
        if (lines.length >= maxLines) return;
      } else {
        chunk = candidate;
      }
    }
    if (chunk && lines.length < maxLines) {
      current = chunk;
    }
  };

  for (const word of words) {
    if (lines.length >= maxLines) break;
    const candidate = current ? `${current} ${word}` : word;
    if (estimateTextWidth(candidate, fontSize, bold) <= maxWidthPt) {
      current = candidate;
    } else {
      if (current) {
        lines.push(current);
        current = "";
        if (lines.length >= maxLines) break;
      }
      if (estimateTextWidth(word, fontSize, bold) <= maxWidthPt) {
        current = word;
      } else {
        pushWrappedToken(word);
      }
    }
  }
  if (current && lines.length < maxLines) {
    lines.push(current);
  }
  if (lines.length === 0) return ["-"];

  // If truncated on the final line, trim neatly with "..."
  const joined = lines.join(" ");
  if (joined.length < clean.length && lines.length === maxLines) {
    let last = lines[maxLines - 1];
    while (
      last.length > 3 &&
      estimateTextWidth(`${last}...`, fontSize, bold) > maxWidthPt
    ) {
      last = last.slice(0, -1);
    }
    lines[maxLines - 1] = `${last.trimEnd()}...`;
  }
  return lines;
}

function fmt(n: number): string {
  return n.toFixed(2);
}

class PdfPageCanvas {
  private ops: string[] = [];

  rectFill(x: number, topY: number, w: number, h: number, rgb: [number, number, number]): void {
    const pdfY = PAGE_H - topY - h;
    this.ops.push(
      `q ${rgb[0]} ${rgb[1]} ${rgb[2]} rg ${fmt(x)} ${fmt(pdfY)} ${fmt(w)} ${fmt(h)} re f Q`
    );
  }

  rectStroke(
    x: number,
    topY: number,
    w: number,
    h: number,
    rgb: [number, number, number],
    lineWidth = 0.5
  ): void {
    const pdfY = PAGE_H - topY - h;
    this.ops.push(
      `q ${fmt(lineWidth)} w ${rgb[0]} ${rgb[1]} ${rgb[2]} RG ${fmt(x)} ${fmt(
        pdfY
      )} ${fmt(w)} ${fmt(h)} re S Q`
    );
  }

  line(
    x1: number,
    topY1: number,
    x2: number,
    topY2: number,
    rgb: [number, number, number],
    lineWidth = 0.5
  ): void {
    this.ops.push(
      `q ${fmt(lineWidth)} w ${rgb[0]} ${rgb[1]} ${rgb[2]} RG ${fmt(x1)} ${fmt(
        PAGE_H - topY1
      )} m ${fmt(x2)} ${fmt(PAGE_H - topY2)} l S Q`
    );
  }

  text(
    str: string,
    x: number,
    baselineTopY: number,
    fontSize: number,
    options?: {
      bold?: boolean;
      rgb?: [number, number, number];
      align?: "left" | "right";
      maxWidth?: number;
    }
  ): void {
    const bold = Boolean(options?.bold);
    const rgb = options?.rgb || [0.09, 0.11, 0.15];
    const clean = toPdfSafeText(str);
    const fontKey = bold ? "F2" : "F1";
    let drawX = x;
    if (options?.align === "right" && options.maxWidth !== undefined) {
      const w = estimateTextWidth(clean, fontSize, bold);
      drawX = Math.max(x, x + options.maxWidth - w);
    }
    const pdfY = PAGE_H - baselineTopY;
    this.ops.push(
      `BT /${fontKey} ${fmt(fontSize)} Tf ${rgb[0]} ${rgb[1]} ${
        rgb[2]
      } rg 1 0 0 1 ${fmt(drawX)} ${fmt(pdfY)} Tm (${escapePdfLiteral(clean)}) Tj ET`
    );
  }

  buildStream(): string {
    return this.ops.join("\n");
  }
}

/**
 * Generates a real multi-page vector PDF 1.4 byte array for the Sales History Ledger.
 */
export function buildSalesLedgerPdfBytes(
  params: SalesLedgerPdfParams
): Uint8Array {
  const pages: PdfPageCanvas[] = [];
  let page = new PdfPageCanvas();
  pages.push(page);
  let y = MARGIN_TOP;

  const RED: [number, number, number] = [0.72, 0.11, 0.11];
  const DARK: [number, number, number] = [0.09, 0.11, 0.15];
  const MUTED: [number, number, number] = [0.38, 0.42, 0.49];
  const BORDER: [number, number, number] = [0.86, 0.88, 0.91];
  const SOFT_BG: [number, number, number] = [0.97, 0.98, 0.99];
  const ZEBRA_BG: [number, number, number] = [0.985, 0.988, 0.992];
  const GREEN: [number, number, number] = [0.09, 0.49, 0.25];
  const WHITE: [number, number, number] = [1, 1, 1];

  const drawFirstPageHeader = (): void => {
    // Crimson left accent bar + header banner
    page.rectFill(MARGIN_X, y, 5, 44, RED);
    page.text(
      params.title || "JM MAKER SPORTSWEAR - SALES HISTORY LEDGER",
      MARGIN_X + 13,
      y + 16,
      15,
      { bold: true, rgb: DARK }
    );
    page.text(
      `Filters: ${params.filterSummary}`,
      MARGIN_X + 13,
      y + 29,
      8.2,
      { rgb: MUTED }
    );
    page.text(
      `Generated: ${params.generatedAt}  |  Verified Transactions Only`,
      MARGIN_X + 13,
      y + 40,
      7.8,
      { rgb: MUTED }
    );
    y += 52;

    // 4-box KPI summary strip
    const gap = 8;
    const boxW = (CONTENT_W - gap * 3) / 4;
    const boxH = 38;
    const kpis: Array<{ label: string; value: string; sub: string; valRgb?: [number, number, number] }> = [
      {
        label: "VERIFIED TRANSACTIONS",
        value: String(params.totalTransactions),
        sub: "Filtered ledger count",
      },
      {
        label: "TOTAL UNITS SOLD",
        value: `${params.totalUnitsSold} pcs`,
        sub: "Deduplicated verified units",
      },
      {
        label: "CATEGORY BREAKDOWN",
        value: `CO: ${formatPdfPeso(params.customOrdersRevenue)}`,
        sub: `FG: ${formatPdfPeso(params.finishedGoodsRevenue)}`,
      },
      {
        label: "TOTAL VERIFIED REVENUE",
        value: formatPdfPeso(params.totalRevenue),
        sub: "Confirmed collected payments",
        valRgb: GREEN,
      },
    ];

    kpis.forEach((k, idx) => {
      const bx = MARGIN_X + idx * (boxW + gap);
      page.rectFill(bx, y, boxW, boxH, SOFT_BG);
      page.rectStroke(bx, y, boxW, boxH, BORDER, 0.6);
      page.text(k.label, bx + 8, y + 11, 6.8, { bold: true, rgb: MUTED });
      page.text(k.value, bx + 8, y + 24, 10.2, {
        bold: true,
        rgb: k.valRgb || DARK,
      });
      page.text(k.sub, bx + 8, y + 34, 6.8, { rgb: MUTED });
    });
    y += boxH + 12;
  };

  const drawContinuationHeader = (): void => {
    page.rectFill(MARGIN_X, y, 4, 20, RED);
    page.text(
      "JM MAKER SPORTSWEAR - SALES HISTORY LEDGER (CONTINUED)",
      MARGIN_X + 10,
      y + 13,
      10.5,
      { bold: true, rgb: DARK }
    );
    page.text(params.generatedAt, MARGIN_X, y + 13, 7.6, {
      rgb: MUTED,
      align: "right",
      maxWidth: CONTENT_W,
    });
    y += 28;
  };

  const drawTableHeader = (): void => {
    const headerH = 22;
    page.rectFill(MARGIN_X, y, CONTENT_W, headerH, RED);
    let colX = MARGIN_X;
    for (const col of COLUMNS) {
      page.text(col.header, colX + 4, y + 14.2, 7.6, {
        bold: true,
        rgb: WHITE,
        align: col.align,
        maxWidth: col.width - 8,
      });
      colX += col.width;
    }
    y += headerH;
  };

  const ensureSpace = (neededH: number): void => {
    if (y + neededH <= PAGE_H - MARGIN_BOTTOM - 16) return;
    page = new PdfPageCanvas();
    pages.push(page);
    y = MARGIN_TOP;
    drawContinuationHeader();
    drawTableHeader();
  };

  drawFirstPageHeader();
  drawTableHeader();

  if (params.rows.length === 0) {
    const emptyH = 34;
    page.rectFill(MARGIN_X, y, CONTENT_W, emptyH, SOFT_BG);
    page.rectStroke(MARGIN_X, y, CONTENT_W, emptyH, BORDER, 0.5);
    page.text(
      "No verified sales transactions match the selected filters.",
      MARGIN_X + 12,
      y + 20,
      9,
      { rgb: MUTED }
    );
    y += emptyH;
  } else {
    const cellFont = 7.4;
    const lineHeight = 9.5;
    const padY = 5;

    params.rows.forEach((row, idx) => {
      const cells: Array<{
        lines: string[];
        boldFirst?: boolean;
        rgb?: [number, number, number];
      }> = [
        {
          lines: [
            ...wrapText(row.logNo, COLUMNS[0].width - 8, cellFont, true, 1),
            ...wrapText(row.orNumber, COLUMNS[0].width - 8, 6.6, false, 1),
          ],
          boldFirst: true,
        },
        {
          lines: wrapText(row.isoDate, COLUMNS[1].width - 8, cellFont, true, 2),
          boldFirst: true,
        },
        {
          lines: wrapText(
            row.categoryLabel,
            COLUMNS[2].width - 8,
            cellFont,
            false,
            2
          ),
        },
        {
          lines: wrapText(
            row.orderRef
              ? `${row.particulars} (${row.orderRef})`
              : row.particulars,
            COLUMNS[3].width - 8,
            cellFont,
            false,
            3
          ),
        },
        {
          lines: wrapText(row.clientName, COLUMNS[4].width - 8, cellFont, true, 2),
          boldFirst: true,
        },
        {
          lines: [`${row.qty} pcs`],
          boldFirst: true,
        },
        {
          lines: [formatPdfPeso(row.unitPrice)],
        },
        {
          lines: [formatPdfPeso(row.amountPaid)],
          boldFirst: true,
          rgb: GREEN,
        },
        {
          lines: [
            ...wrapText(
              `${row.paymentMethod} | ${row.paymentType}`,
              COLUMNS[8].width - 8,
              cellFont,
              false,
              2
            ),
            ...(row.referenceNumber
              ? wrapText(
                  `Ref: ${row.referenceNumber}`,
                  COLUMNS[8].width - 8,
                  6.6,
                  false,
                  1
                )
              : []),
          ],
        },
        {
          lines: wrapText(row.statusLabel, COLUMNS[9].width - 8, cellFont, true, 2),
          boldFirst: true,
          rgb: row.statusLabel.startsWith("PAID") ? GREEN : RED,
        },
      ];

      const maxLineCount = Math.max(1, ...cells.map((c) => c.lines.length));
      const rowH = Math.max(20, padY * 2 + maxLineCount * lineHeight);
      ensureSpace(rowH);

      if (idx % 2 === 1) {
        page.rectFill(MARGIN_X, y, CONTENT_W, rowH, ZEBRA_BG);
      }
      page.line(MARGIN_X, y + rowH, MARGIN_X + CONTENT_W, y + rowH, BORDER, 0.45);

      let colX = MARGIN_X;
      cells.forEach((cell, cIdx) => {
        const col = COLUMNS[cIdx];
        cell.lines.forEach((ln, lIdx) => {
          const isSubLine = (cIdx === 0 && lIdx > 0) || (cIdx === 8 && ln.startsWith("Ref:"));
          page.text(ln, colX + 4, y + padY + 7.5 + lIdx * lineHeight, isSubLine ? 6.6 : cellFont, {
            bold: Boolean(cell.boldFirst && lIdx === 0),
            rgb: isSubLine ? MUTED : cell.rgb || DARK,
            align: col.align,
            maxWidth: col.width - 8,
          });
        });
        colX += col.width;
      });

      y += rowH;
    });

    // Grand Total Row
    const totalH = 24;
    ensureSpace(totalH + 6);
    page.rectFill(MARGIN_X, y, CONTENT_W, totalH, SOFT_BG);
    page.rectStroke(MARGIN_X, y, CONTENT_W, totalH, DARK, 0.7);
    page.text(
      `GRAND TOTAL (${params.totalTransactions} VERIFIED TRANSACTION${
        params.totalTransactions === 1 ? "" : "S"
      })`,
      MARGIN_X + 6,
      y + 15.2,
      8.2,
      { bold: true, rgb: DARK }
    );

    const qtyColX =
      MARGIN_X +
      COLUMNS.slice(0, 5).reduce((sum, c) => sum + c.width, 0);
    page.text(`${params.totalUnitsSold} pcs`, qtyColX + 4, y + 15.2, 8.2, {
      bold: true,
      rgb: DARK,
      align: "right",
      maxWidth: COLUMNS[5].width - 8,
    });

    const paidColX =
      MARGIN_X +
      COLUMNS.slice(0, 7).reduce((sum, c) => sum + c.width, 0);
    page.text(formatPdfPeso(params.totalRevenue), paidColX + 4, y + 15.2, 8.4, {
      bold: true,
      rgb: GREEN,
      align: "right",
      maxWidth: COLUMNS[7].width - 8,
    });
  }

  // Stamp footer & Page X of Y on every page
  const totalPages = pages.length;
  pages.forEach((p, idx) => {
    const footY = PAGE_H - 16;
    p.line(MARGIN_X, footY - 9, MARGIN_X + CONTENT_W, footY - 9, BORDER, 0.45);
    p.text(
      "JM Maker Sportswear POS - Official Sales History Ledger Export",
      MARGIN_X,
      footY,
      7.2,
      { rgb: MUTED }
    );
    p.text(`Page ${idx + 1} of ${totalPages}`, MARGIN_X, footY, 7.2, {
      bold: true,
      rgb: MUTED,
      align: "right",
      maxWidth: CONTENT_W,
    });
  });

  return assemblePdfDocument(pages.map((p) => p.buildStream()));
}

/** Assembles valid PDF 1.4 binary bytes with accurate xref offsets. */
function assemblePdfDocument(pageStreams: string[]): Uint8Array {
  const encoder = new TextEncoder();
  const objects: string[] = [];

  // 1: Catalog, 2: Pages, 3: Font Helvetica, 4: Font Helvetica-Bold
  const pageObjIds: number[] = [];
  const baseObjId = 5;
  for (let i = 0; i < pageStreams.length; i += 1) {
    pageObjIds.push(baseObjId + i * 2);
  }

  objects.push(`1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n`);
  objects.push(
    `2 0 obj\n<< /Type /Pages /Count ${pageObjIds.length} /Kids [${pageObjIds
      .map((id) => `${id} 0 R`)
      .join(" ")}] >>\nendobj\n`
  );
  objects.push(
    `3 0 obj\n<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>\nendobj\n`
  );
  objects.push(
    `4 0 obj\n<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica-Bold /Encoding /WinAnsiEncoding >>\nendobj\n`
  );

  pageStreams.forEach((stream, idx) => {
    const pageId = baseObjId + idx * 2;
    const contentId = pageId + 1;
    const streamBytes = encoder.encode(stream);
    objects.push(
      `${pageId} 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${fmt(
        PAGE_W
      )} ${fmt(
        PAGE_H
      )}] /Resources << /Font << /F1 3 0 R /F2 4 0 R >> >> /Contents ${contentId} 0 R >>\nendobj\n`
    );
    objects.push(
      `${contentId} 0 obj\n<< /Length ${streamBytes.length} >>\nstream\n${stream}\nendstream\nendobj\n`
    );
  });

  const chunks: Uint8Array[] = [];
  const offsets: number[] = [0];
  let byteOffset = 0;

  const pushStr = (str: string): void => {
    const bytes = encoder.encode(str);
    chunks.push(bytes);
    byteOffset += bytes.length;
  };

  pushStr("%PDF-1.4\n%\xE2\xE3\xCF\xD3\n");
  for (const obj of objects) {
    offsets.push(byteOffset);
    pushStr(obj);
  }

  const xrefOffset = byteOffset;
  let xref = `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
  for (let i = 1; i <= objects.length; i += 1) {
    xref += `${String(offsets[i]).padStart(10, "0")} 00000 n \n`;
  }
  xref += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xrefOffset}\n%%EOF\n`;
  pushStr(xref);

  const out = new Uint8Array(byteOffset);
  let cursor = 0;
  for (const chunk of chunks) {
    out.set(chunk, cursor);
    cursor += chunk.length;
  }
  return out;
}

export function isLikelyMobileOrWebView(): boolean {
  if (typeof navigator === "undefined") return false;
  const ua = navigator.userAgent || "";
  return /Android|iPhone|iPad|iPod|Mobile|FBAN|FBAV|Messenger|Instagram|Line/i.test(
    ua
  );
}

/**
 * Opens generated PDF bytes in a new tab / mobile PDF viewer AND triggers a
 * reliable direct Blob download fallback if popups are blocked or on mobile WebViews.
 */
export function openOrDownloadPdfBlob(
  pdfBytes: Uint8Array,
  filename: string
): {
  blobUrl: string;
  openedInTab: boolean;
  triggeredDownload: boolean;
} {
  const safeBytes = new Uint8Array(pdfBytes);
  const blob = new Blob([safeBytes], { type: "application/pdf" });
  const blobUrl = URL.createObjectURL(blob);
  const isMobile = isLikelyMobileOrWebView();

  let openedInTab = false;
  let triggeredDownload = false;

  try {
    const win = window.open(blobUrl, "_blank", "noopener,noreferrer");
    if (win) {
      openedInTab = true;
    }
  } catch {
    openedInTab = false;
  }

  // Always provide a download trigger on mobile or when popups are blocked
  if (!openedInTab || isMobile) {
    try {
      const a = document.createElement("a");
      a.href = blobUrl;
      a.download = filename;
      a.rel = "noopener noreferrer";
      a.style.display = "none";
      document.body.appendChild(a);
      a.click();
      document.body.removeChild(a);
      triggeredDownload = true;
    } catch {
      triggeredDownload = false;
    }
  }

  return { blobUrl, openedInTab, triggeredDownload };
}
