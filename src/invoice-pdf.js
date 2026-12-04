import PDFDocument from 'pdfkit';
import { applyCheckoutDesign } from '../public/checkout-design.js';
import { invoiceDraft, invoiceTotals, usd } from '../public/invoice-data.js';

const dateLabel = value => new Intl.DateTimeFormat('en-US', { dateStyle:'medium', timeZone:'UTC' }).format(new Date(value));
const fontFaces = {
    sans:['Helvetica', 'Helvetica-Bold'],
    serif:['Times-Roman', 'Times-Bold'],
    mono:['Courier', 'Courier-Bold']
};

export function invoicePdf(data, invoiceUrl) {
    const draft = invoiceDraft(data);
    const totals = invoiceTotals(draft);
    const styles = new Map();
    applyCheckoutDesign({ dataset:{}, style:{
        setProperty:(name, value) => styles.set(name, value),
        removeProperty:name => styles.delete(name)
    } }, draft);
    const light = draft.theme === 'light';
    const surface = styles.get('--brand-surface') || (light ? '#ffffff' : '#162017');
    const ink = styles.get('--brand-text') || (light ? '#152218' : '#ecf3e8');
    const accent = styles.get('--brand-accent') || (light ? '#385528' : '#c9f47b');
    const [regular, bold] = fontFaces[draft.appearance.font || 'sans'];
    const doc = new PDFDocument({ size:'A4', margin:45, autoFirstPage:false, info:{Title:data.number + ' · ' + draft.company} });
    const left = 45;
    let width, bottom, y;

    function page() {
        doc.addPage();
        width = doc.page.width - 2 * left;
        bottom = doc.page.height - 54;
        doc.rect(0, 0, doc.page.width, doc.page.height).fill(surface);
        y = left;
    }

    function style(size, face) {
        doc.font(face).fontSize(size).fillColor(ink);
    }

    function line(text, size = 11, face = regular, options = {}) {
        style(size, face);
        const layout = {width, ...options};
        const height = doc.heightOfString(text, layout);
        if (y + height > bottom) {
            page();
            style(size, face);
        }
        doc.text(text, left, y, layout);
        y += height + 4;
    }

    function rule() {
        doc.save().strokeColor(ink).strokeOpacity(.28).moveTo(left, y).lineTo(left + width, y).stroke().restore();
        y += 10;
    }

    page();
    const alignment = draft.appearance.alignment || 'left';
    line('INVOICE', 30, bold, {align:alignment});
    line(data.number + '  ·  ' + usd(totals.total_cents) + ' USD', 15, bold, {align:alignment});
    if (data.testnet) line('Testnet · Test payments only', 10, bold);
    y += 6;
    rule();

    const parties = [
        ['From', draft.company, draft.company_address, draft.company_email],
        ['Bill to', draft.customer, draft.customer_address, draft.customer_email],
        ['Invoice details', 'Issued ' + dateLabel(data.issued_at),
            draft.due_date && 'Due ' + dateLabel(draft.due_date), draft.reference && 'Reference ' + draft.reference]
    ];
    const columnWidth = (width - 28) / 3;
    y = Math.max(...parties.map(([label, ...values], index) => {
        const x = left + index * (columnWidth + 14);
        style(10, bold);
        doc.text(label, x, y, {width:columnWidth});
        style(10, regular);
        const valueY = doc.y + 4;
        const value = values.filter(Boolean).map(text => text.replace(/\s+/g, ' ')).join('\n');
        doc.text(value, x, valueY, {width:columnWidth});
        return doc.y;
    })) + 18;

    const widths = [width - 231, 51, 85, 95];
    function row(values, face = regular, repeat = false) {
        style(10, face);
        const height = Math.max(...values.map((value, i) => doc.heightOfString(value, {width:widths[i] - 10})));
        if (y + height + 12 > bottom) {
            page();
            line(data.number, 12, bold);
            if (repeat) row(['Item', 'Qty', 'Unit price', 'Amount'], bold);
        }
        style(10, face);
        let x = left;
        values.forEach((value, i) => {
            doc.text(value, x, y, {width:widths[i] - 10, align:i ? 'right' : 'left'});
            x += widths[i];
        });
        y += height + 5;
        rule();
    }

    row(['Item', 'Qty', 'Unit price', 'Amount'], bold);
    for (const item of draft.items)
        row([item.name, String(item.quantity), usd(item.unit_cents), usd(item.quantity * item.unit_cents)], regular, true);

    if (y + 100 > bottom) page();
    line('Subtotal   ' + usd(totals.subtotal_cents), 11, regular, {align:'right'});
    if (draft.discount_cents) line('Discount   ' + usd(-draft.discount_cents), 11, regular, {align:'right'});
    if (draft.tax_bps) line('Tax (' + draft.tax_bps / 100 + '%)   ' + usd(totals.tax_cents), 11, regular, {align:'right'});
    line('Total (USD)   ' + usd(totals.total_cents), 14, bold, {align:'right'});
    if (draft.notes) {
        if (y + 32 > bottom) page();
        line('Notes', 11, bold);
        for (const paragraph of draft.notes.split(/\r?\n/).filter(Boolean)) line(paragraph, 10);
    }
    y += 12;
    if (y + 42 > bottom) page();
    const linkLabel = 'Open invoice and view payment options';
    line(linkLabel, 11, bold, {link:invoiceUrl, underline:true});
    doc.rect(left, y + 4, 17, 2).fill(accent);
    y += 13;
    line('Powered by Fatropay', 10);
    return doc;
}
