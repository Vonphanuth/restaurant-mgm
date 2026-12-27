import PDFDocument from 'pdfkit';
import type { Row } from './db.js';

const usd = (n: number) => `$${Number(n).toFixed(2)}`;
const khr = (n: number) => `${Math.round(n).toLocaleString('en-US')} KHR`;
export const stamp = (d: Date | string) => new Date(d).toLocaleString('en-GB', { timeZone: 'Asia/Phnom_Penh', dateStyle: 'medium', timeStyle: 'short' });

function render(options: PDFKit.PDFDocumentOptions, draw: (doc: PDFKit.PDFDocument) => void): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const doc = new PDFDocument(options);
    const chunks: Buffer[] = [];
    doc.on('data', (c: Buffer) => chunks.push(c));
    doc.on('end', () => resolve(Buffer.concat(chunks)));
    doc.on('error', reject);
    draw(doc);
    doc.end();
  });
}

/** Thermal receipt, 58 mm or 80 mm wide. */
export async function receiptPdf(inv: Row, widthMm: 58 | 80): Promise<Buffer> {
  const width = (widthMm / 25.4) * 72;
  const m = 10;
  const inner = width - 2 * m;
  let end = 0;
  const draw = (doc: PDFKit.PDFDocument) => {
    const fs = widthMm === 58 ? 7 : 8.5;
    const center = (t: string, size = fs, bold = false) => doc.font(bold ? 'Helvetica-Bold' : 'Helvetica').fontSize(size).text(t, m, doc.y, { width: inner, align: 'center' });
    const pair = (a: string, b: string, bold = false) => {
      doc.font(bold ? 'Helvetica-Bold' : 'Helvetica').fontSize(fs);
      const y = doc.y;
      const right = doc.widthOfString(b) + 2;
      doc.text(b, m, y, { width: inner, align: 'right' });
      doc.text(a, m, y, { width: inner - right - 4 });
      doc.y += 1;
    };
    const rule = () => {
      doc.y += 3;
      doc.moveTo(m, doc.y).lineTo(width - m, doc.y).dash(2, { space: 2 }).stroke().undash();
      doc.y += 4;
    };
    center(inv.restaurant_name, fs + 4, true);
    center(inv.address);
    center(`Tel ${inv.phone}`);
    center(`VAT TIN ${inv.vat_tin}`);
    rule();
    center(inv.status === 'Open' ? 'BILL (NOT PAID)' : inv.status === 'Paid' ? 'RECEIPT' : `INVOICE - ${String(inv.status).toUpperCase()}`, fs + 1, true);
    doc.y += 3;
    pair('Invoice', inv.invoice_no);
    pair('Order', inv.order_no);
    pair(inv.table_no ? `Table ${inv.table_no}` : inv.order_type, inv.label);
    pair('Date', stamp(inv.paid_at ?? inv.created_at));
    if (inv.staff_name) pair('Waiter', inv.staff_name);
    if (inv.cashier) pair('Cashier', inv.cashier);
    rule();
    for (const l of inv.lines) pair(`${Number(l.qty)} x ${l.item_name}${l.options ? ` (${l.options})` : ''}`, usd(l.amount));
    rule();
    pair('Subtotal', usd(inv.subtotal));
    for (const d of inv.discounts) pair(d.description, `-${usd(d.amount)}`);
    if (inv.service_charge > 0) pair(`Service charge ${inv.service_rate}%`, usd(inv.service_charge));
    if (inv.room_charge > 0) pair('Room charge / minimum spend', usd(inv.room_charge));
    if (inv.delivery_fee > 0) pair('Delivery fee', usd(inv.delivery_fee));
    if (inv.vat_rate > 0) pair(`VAT ${inv.vat_rate}%`, usd(inv.vat));
    rule();
    pair('TOTAL USD', usd(inv.total), true);
    pair('TOTAL KHR', khr(inv.total_khr), true);
    pair('Exchange rate', `1 USD = ${khr(inv.khr_per_usd)}`);
    const shown = (inv.payments as Row[]).filter((p) => ['Successful', 'Refunded'].includes(p.status));
    if (shown.length) rule();
    for (const p of shown) {
      pair(p.payment_type === 'Refund' ? `Refund - ${p.method_name}` : p.method_name, p.currency === 'USD' ? usd(p.tendered) : khr(p.tendered));
      if (p.tip_usd > 0) pair('  Tip', usd(p.tip_usd));
      if (p.change_usd > 0 || p.change_khr > 0) pair('  Change', [p.change_usd > 0 && usd(p.change_usd), p.change_khr > 0 && khr(p.change_khr)].filter(Boolean).join(' + '));
      if (p.transaction_ref) pair('  Ref', p.transaction_ref);
    }
    rule();
    center('Thank you. Please come again!');
    end = doc.y;
  };
  // Draw once on a very long page to measure it, then on a page of that length, so no paper is wasted.
  await render({ size: [width, 14000], margin: m }, draw);
  return render({ size: [width, end + 2 * m], margin: m }, draw);
}

export interface Column {
  key: string;
  label: string;
  kind?: 'usd' | 'khr' | 'num' | 'pct';
}
export const formatCell = (v: unknown, kind?: Column['kind']): string => {
  if (v === null || v === undefined) return '';
  if (kind === 'usd') return usd(Number(v));
  if (kind === 'khr') return khr(Number(v));
  if (kind === 'pct') return `${Number(v)}%`;
  return v instanceof Date ? stamp(v) : String(v);
};

export function tablePdf(title: string, subtitle: string, columns: Column[], data: Row[]): Promise<Buffer> {
  return render({ size: 'A4', layout: columns.length > 6 ? 'landscape' : 'portrait', margin: 36, bufferPages: true }, (doc) => {
    const width = doc.page.width - 72;
    const w = width / columns.length;
    doc.font('Helvetica-Bold').fontSize(16).text(title);
    doc.font('Helvetica').fontSize(9).fillColor('#555').text(subtitle).fillColor('#000');
    doc.moveDown();
    const line = (cells: string[], bold: boolean) => {
      doc.font(bold ? 'Helvetica-Bold' : 'Helvetica').fontSize(8.5);
      const h = Math.max(...cells.map((c) => doc.heightOfString(c || ' ', { width: w - 6 }))) + 7;
      if (doc.y + h > doc.page.height - 50) {
        doc.addPage();
        if (!bold) line(columns.map((c) => c.label), true);
      }
      const y = doc.y;
      if (bold) doc.rect(36, y, width, h).fill('#eef2f1').fillColor('#000');
      cells.forEach((c, i) => doc.text(c, 36 + i * w + 3, y + 4, { width: w - 6, align: columns[i]!.kind ? 'right' : 'left' }));
      doc.moveTo(36, y + h).lineTo(36 + width, y + h).strokeColor('#ddd').stroke();
      doc.y = y + h;
      doc.x = 36;
    };
    line(columns.map((c) => c.label), true);
    for (const r of data) line(columns.map((c) => formatCell(r[c.key], c.kind)), false);
    if (!data.length) doc.moveDown().fontSize(10).text('No data for this period.');
  });
}

/** CSV with BOM so Excel opens it as UTF-8. Text that Excel could run as a formula is neutralised. */
export function toCsv(columns: Column[], data: Row[]): string {
  const cell = (v: unknown) => {
    if (v === null || v === undefined) return '';
    if (typeof v === 'number') return String(v);
    let s = v instanceof Date ? stamp(v) : String(v);
    if (/^[=+\-@\t\r]/.test(s)) s = `'${s}`;
    return /[",\r\n]/.test(s) ? `"${s.replaceAll('"', '""')}"` : s;
  };
  return '\ufeff' + [columns.map((c) => cell(c.label)), ...data.map((r) => columns.map((c) => cell(r[c.key])))].map((r) => r.join(',')).join('\r\n') + '\r\n';
}

export function payslipPdf(p: Row): Promise<Buffer> {
  return render({ size: 'A5', margin: 36 }, (doc) => {
    const pair = (a: string, b: string, bold = false) => {
      doc.font(bold ? 'Helvetica-Bold' : 'Helvetica').fontSize(10);
      const y = doc.y;
      doc.text(b, 36, y, { width: doc.page.width - 72, align: 'right' });
      doc.text(a, 36, y);
      doc.y += 4;
    };
    doc.font('Helvetica-Bold').fontSize(15).text(p.restaurant_name).fontSize(12).text(`Payslip - ${String(p.payroll_month).slice(0, 7)}${p.status === 'Draft' ? ' (DRAFT)' : ''}`).moveDown();
    pair('Employee', `${p.staff_name} (${p.staff_code})`);
    pair('Position', p.positions);
    if (p.nssf_number) pair('NSSF number', p.nssf_number);
    doc.moveDown(0.5);
    pair('Base salary', usd(p.base_salary));
    pair(`Overtime (${p.overtime_hours} h)`, usd(p.overtime_pay));
    pair('Bonus', usd(p.bonus));
    pair('Tip share', usd(p.tip));
    pair('Late deduction', `-${usd(p.late_deduction)}`);
    pair('Absence deduction', `-${usd(p.absence_deduction)}`);
    pair('NSSF employee contribution', `-${usd(p.nssf_employee)}`);
    pair('Other deduction', `-${usd(p.other_deduction)}`);
    doc.moveDown(0.5);
    pair('NET SALARY', usd(p.net_salary), true);
    pair('NET SALARY (KHR)', khr(p.net_salary * p.khr_per_usd), true);
    doc.moveDown(0.5);
    pair('NSSF employer contribution (information)', usd(p.nssf_employer));
  });
}
