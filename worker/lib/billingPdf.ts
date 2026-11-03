import { PDFDocument, StandardFonts, degrees, rgb, type PDFFont, type PDFImage, type PDFPage } from "pdf-lib";
import { BILLING_DOCUMENT } from "./billingDocument";
import { UPD_LOGO_ASPECT, updLogoBytes } from "./billingLogo";
import { formatUsDate, GENERAL_LOCATION, type InvoiceLine } from "./billing";

/**
 * Renders a weekly invoice as an A4 PDF laid out like the Odoo invoices the
 * owner already sends to Smart: UPD Urns logo and company block top-left, the
 * billing/shipping address, "Invoice <number>" in the brand red, invoice date /
 * due date / location, a Description | Quantity | Unit Price | Taxes | Amount
 * table with light row separators, the total, the payment note, and the same
 * footer. Colors and proportions were measured off a real Odoo invoice
 * (2026-10-20). DRAFT and VOID invoices carry a large diagonal watermark so one
 * can never be mistaken for an issued original.
 */
export interface InvoicePdfInput {
  invoiceNumber: string | null;
  status: "DRAFT" | "ISSUED" | "VOID";
  customerName: string;
  locationCode: string;
  invoiceDate: string;
  dueDate: string;
  orderCount: number;
  total: number;
  notes: string | null;
  lines: InvoiceLine[];
}

// A4 in points. All vertical positions below are measured from the TOP edge and
// converted with `y()`, because that is how the Odoo layout was measured.
const PAGE_W = 595.28;
const PAGE_H = 841.89;
const LEFT = 30;
const RIGHT = 565;
const y = (fromTop: number) => PAGE_H - fromTop;

const FONT_SIZE = 9;
const LINE_H = 11.5;
const ROW_PAD = 10; // total vertical padding of one table row
const DESC_W = 262;
const COL_DESC_X = 32;
const COL_QTY_RIGHT = 354;
const COL_PRICE_RIGHT = 435;
const COL_TAX_X = 444;
const COL_AMOUNT_RIGHT = 562;

const ACCENT = rgb(149 / 255, 67 / 255, 45 / 255); // invoice title + "Total"
const MUTED = rgb(175 / 255, 156 / 255, 150 / 255); // field labels, table header
const COMPANY = rgb(79 / 255, 85 / 255, 99 / 255);
const SEPARATOR = rgb(222 / 255, 226 / 255, 230 / 255);
const PAGE_TEXT = rgb(108 / 255, 117 / 255, 125 / 255);
const BLACK = rgb(0, 0, 0);

const FIRST_TABLE_HEADER_TOP = 324; // baseline of the table header on page 1
const NEXT_TABLE_HEADER_TOP = 84; // on the following pages (below the logo + rule)
const BODY_BOTTOM_TOP = 738; // rows must end above this (the footer rule is at 751)

/** The standard PDF fonts only cover Latin-1; anything else would throw while drawing. */
function safe(text: string): string {
  return text.replace(/\r/g, "").replace(/[^\n\x20-\x7E\xA0-\xFF]/g, "?");
}

export function formatMoney(n: number): string {
  const abs = Math.abs(n).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  return `$ ${n < 0 ? "-" : ""}${abs}`;
}

function wrap(text: string, font: PDFFont, size: number, maxWidth: number): string[] {
  const out: string[] = [];
  for (const paragraph of safe(text).split("\n")) {
    let current = "";
    for (const word of paragraph.split(/\s+/).filter(Boolean)) {
      const candidate = current ? `${current} ${word}` : word;
      if (font.widthOfTextAtSize(candidate, size) <= maxWidth) {
        current = candidate;
      } else {
        if (current) out.push(current);
        // A single token wider than the column is hard-cut so it can't overflow into the next column.
        let rest = word;
        while (font.widthOfTextAtSize(rest, size) > maxWidth && rest.length > 1) {
          let cut = rest.length - 1;
          while (cut > 1 && font.widthOfTextAtSize(rest.slice(0, cut), size) > maxWidth) cut -= 1;
          out.push(rest.slice(0, cut));
          rest = rest.slice(cut);
        }
        current = rest;
      }
    }
    out.push(current);
  }
  return out.length ? out : [""];
}

function drawRight(page: PDFPage, text: string, rightX: number, top: number, font: PDFFont, size: number, color = BLACK) {
  page.drawText(text, { x: rightX - font.widthOfTextAtSize(text, size), y: y(top), size, font, color });
}

function drawHeader(page: PDFPage, logo: PDFImage) {
  const logoH = 30;
  page.drawImage(logo, { x: LEFT, y: y(12 + logoH), width: logoH * UPD_LOGO_ASPECT, height: logoH });
  page.drawLine({ start: { x: LEFT, y: y(46) }, end: { x: RIGHT, y: y(46) }, thickness: 0.7, color: BLACK });
}

export async function renderInvoicePdf(input: InvoicePdfInput): Promise<Uint8Array> {
  const pdf = await PDFDocument.create();
  const font = await pdf.embedFont(StandardFonts.Helvetica);
  const bold = await pdf.embedFont(StandardFonts.HelveticaBold);
  const logo = await pdf.embedPng(updLogoBytes());
  const doc = BILLING_DOCUMENT;

  // ---- pass 1: lay the rows out onto pages so the footer can say "Page x / n" ----
  const rows = input.lines.map((l) => {
    const descLines = wrap(l.description, font, FONT_SIZE, DESC_W);
    return { line: l, descLines, height: descLines.length * LINE_H + ROW_PAD };
  });
  const totalsHeight = 96 + (input.notes ? 40 : 0);
  type Placement = { rows: typeof rows; headerTop: number };
  const pages: Placement[] = [{ rows: [], headerTop: FIRST_TABLE_HEADER_TOP }];
  let cursor = FIRST_TABLE_HEADER_TOP + 9; // top of the first row (just under the header rule)
  for (const row of rows) {
    if (cursor + row.height > BODY_BOTTOM_TOP) {
      pages.push({ rows: [], headerTop: NEXT_TABLE_HEADER_TOP });
      cursor = NEXT_TABLE_HEADER_TOP + 9;
    }
    pages[pages.length - 1]!.rows.push(row);
    cursor += row.height;
  }
  if (cursor + totalsHeight > BODY_BOTTOM_TOP) {
    pages.push({ rows: [], headerTop: NEXT_TABLE_HEADER_TOP });
  }

  const numberLabel = input.invoiceNumber ?? "DRAFT";
  const watermark = input.status === "ISSUED" ? null : input.status === "VOID" ? "VOID" : "DRAFT";

  // ---- pass 2: draw ----
  for (const [pageIndex, placement] of pages.entries()) {
    const page = pdf.addPage([PAGE_W, PAGE_H]);

    if (watermark) {
      page.drawText(watermark, { x: 120, y: 280, size: 130, font: bold, color: rgb(0.92, 0.92, 0.92), rotate: degrees(32) });
    }
    drawHeader(page, logo);

    if (pageIndex === 0) {
      // company block (small, gray)
      for (const [i, text] of [doc.seller.name, ...doc.seller.lines].entries()) {
        page.drawText(text, { x: LEFT, y: y(60 + i * 13.5), size: 7.5, font, color: COMPANY });
      }

      // billing + shipping address
      const shipX = 353;
      page.drawText("Billing Address:", { x: LEFT, y: y(153), size: FONT_SIZE, font: bold });
      page.drawText("Shipping Address:", { x: shipX, y: y(153), size: FONT_SIZE, font: bold });
      for (const [i, text] of [input.customerName, ...doc.customerAddressLines].entries()) {
        page.drawText(safe(text), { x: LEFT, y: y(168.5 + i * 15.3), size: FONT_SIZE, font });
        page.drawText(safe(text), { x: shipX, y: y(168.5 + i * 15.3), size: FONT_SIZE, font });
      }

      // title + invoice facts
      const title = input.invoiceNumber ? `Invoice ${input.invoiceNumber}` : "Draft Invoice (not yet issued)";
      page.drawText(safe(title), { x: LEFT, y: y(240), size: 17, font, color: ACCENT });
      const location = input.locationCode === GENERAL_LOCATION ? "General" : input.locationCode;
      const facts: Array<[string, string, number]> = [
        ["Invoice Date:", formatUsDate(input.invoiceDate), LEFT],
        ["Due Date:", formatUsDate(input.dueDate), 168],
        ["Orders:", String(input.orderCount), 307],
        ["Location Number:", location, 446],
      ];
      for (const [label, value, x] of facts) {
        page.drawText(label, { x, y: y(270), size: 8.5, font: bold, color: MUTED });
        page.drawText(safe(value), { x, y: y(285), size: FONT_SIZE, font });
      }
    } else {
      page.drawText(safe(`${numberLabel} - ${input.customerName}`), { x: LEFT, y: y(64), size: 8.5, font, color: PAGE_TEXT });
    }

    // table header
    const headerTop = placement.headerTop;
    page.drawLine({ start: { x: LEFT, y: y(headerTop - 12) }, end: { x: RIGHT, y: y(headerTop - 12) }, thickness: 0.6, color: SEPARATOR });
    page.drawText("Description", { x: COL_DESC_X, y: y(headerTop), size: 8.5, font: bold, color: MUTED });
    drawRight(page, "Quantity", COL_QTY_RIGHT, headerTop, bold, 8.5, MUTED);
    drawRight(page, "Unit Price", COL_PRICE_RIGHT, headerTop, bold, 8.5, MUTED);
    page.drawText("Taxes", { x: COL_TAX_X, y: y(headerTop), size: 8.5, font: bold, color: MUTED });
    drawRight(page, "Amount", COL_AMOUNT_RIGHT, headerTop, bold, 8.5, MUTED);
    page.drawLine({ start: { x: LEFT, y: y(headerTop + 9) }, end: { x: RIGHT, y: y(headerTop + 9) }, thickness: 0.6, color: SEPARATOR });

    // rows
    let rowTop = headerTop + 9;
    for (const row of placement.rows) {
      const first = rowTop + 5 + FONT_SIZE; // baseline of the first text line
      for (const [i, text] of row.descLines.entries()) {
        page.drawText(text, { x: COL_DESC_X, y: y(first + i * LINE_H), size: FONT_SIZE, font });
      }
      drawRight(page, `${row.line.quantity.toFixed(2)} Unit`, COL_QTY_RIGHT, first, font, FONT_SIZE);
      drawRight(page, row.line.unitPrice.toFixed(2), COL_PRICE_RIGHT, first, font, FONT_SIZE);
      drawRight(page, formatMoney(row.line.amount), COL_AMOUNT_RIGHT, first, font, FONT_SIZE);
      rowTop += row.height;
      page.drawLine({ start: { x: LEFT, y: y(rowTop) }, end: { x: RIGHT, y: y(rowTop) }, thickness: 0.5, color: SEPARATOR });
    }

    // total + payment note on the last page
    if (pageIndex === pages.length - 1) {
      const lineTop = rowTop + 14;
      page.drawLine({ start: { x: 305, y: y(lineTop) }, end: { x: RIGHT, y: y(lineTop) }, thickness: 0.8, color: BLACK });
      page.drawText("Total", { x: 310, y: y(lineTop + 14), size: FONT_SIZE, font: bold, color: ACCENT });
      drawRight(page, formatMoney(input.total), COL_AMOUNT_RIGHT, lineTop + 14, bold, FONT_SIZE);

      let noteTop = lineTop + 40;
      const lead = "Please use the following communication for your payment : ";
      page.drawText(lead, { x: LEFT, y: y(noteTop), size: FONT_SIZE, font });
      page.drawText(safe(numberLabel), { x: LEFT + font.widthOfTextAtSize(lead, FONT_SIZE), y: y(noteTop), size: FONT_SIZE, font: bold });
      const account = "on this account: ";
      page.drawText(account, { x: LEFT, y: y(noteTop + 15), size: FONT_SIZE, font });
      page.drawText(doc.paymentAccount, { x: LEFT + font.widthOfTextAtSize(account, FONT_SIZE), y: y(noteTop + 15), size: FONT_SIZE, font: bold });
      page.drawText(`Payment terms: ${doc.paymentTerms}`, { x: LEFT, y: y(noteTop + 36), size: FONT_SIZE, font });
      if (input.notes) {
        noteTop += 62;
        for (const [i, text] of wrap(input.notes, font, FONT_SIZE, RIGHT - LEFT).slice(0, 3).entries()) {
          page.drawText(text, { x: LEFT, y: y(noteTop + i * LINE_H), size: FONT_SIZE, font });
        }
      }
    }

    // footer
    page.drawLine({ start: { x: LEFT, y: y(751) }, end: { x: RIGHT, y: y(751) }, thickness: 0.7, color: BLACK });
    const footerWidth = font.widthOfTextAtSize(doc.footer, FONT_SIZE);
    page.drawText(doc.footer, { x: (PAGE_W - footerWidth) / 2, y: y(765), size: FONT_SIZE, font });
    const pageText = `Page: ${pageIndex + 1} / ${pages.length}`;
    page.drawText(pageText, { x: (PAGE_W - font.widthOfTextAtSize(pageText, 8.5)) / 2, y: y(790), size: 8.5, font, color: PAGE_TEXT });
  }

  return await pdf.save();
}

/** A file name like the owner's: "INV-SC_2026_00001_Smart Cremation 8371_$280.1.pdf". */
export function invoicePdfFileName(input: Pick<InvoicePdfInput, "invoiceNumber" | "customerName" | "total" | "status">): string {
  const number = (input.invoiceNumber ?? "DRAFT").replace(/[\/\\]/g, "_");
  const prefix = input.status === "VOID" ? "VOID_" : "";
  return `${prefix}${number}_${input.customerName}_$${input.total}.pdf`.replace(/[\u0000-\u001f"*:<>?|]/g, "");
}
