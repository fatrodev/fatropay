import { applyCheckoutDesign } from './checkout-design.js';
import { invoiceDraft, invoiceTotals, usd } from './invoice-data.js';

const $ = id => document.getElementById('invoice-' + id);
const node = (tag, text, className) => {
    const element = document.createElement(tag);
    element.textContent = text;
    if (className) element.className = className;
    return element;
};
const dateLabel = date => date ? new Intl.DateTimeFormat('en-US', { dateStyle:'medium', timeZone:'UTC' }).format(new Date(date)) : '';
const preview = location.pathname === '/invoice-preview';
const token = location.pathname.split('/').at(-1);

function detail(id, label, values) {
    $(id).replaceChildren(node('h2', label), ...values.filter(Boolean).map(value => node('p', value)));
}

function render(data) {
    const draft = invoiceDraft(data);
    const totals = invoiceTotals(draft);
    applyCheckoutDesign(document.querySelector('.invoice'), draft);
    $('testnet').hidden = data.testnet !== true;
    $('number').textContent = data.number || 'Assigned on publication';
    if (data.number) document.title = data.number + ' · ' + draft.company;
    $('company-heading').textContent = draft.company;
    $('hero-total').textContent = usd(totals.total_cents);
    detail('from', 'From', [draft.company, draft.company_address, draft.company_email]);
    detail('to', 'Bill to', [draft.customer, draft.customer_address, draft.customer_email]);
    detail('dates', 'Invoice details', [data.issued_at && 'Issued ' + dateLabel(data.issued_at),
        draft.due_date && 'Due ' + dateLabel(draft.due_date), draft.reference && 'Reference ' + draft.reference]);
    $('items').replaceChildren(...draft.items.map(item => {
        const row = document.createElement('tr');
        row.append(...[item.name || 'Item name needed', item.quantity ?? '—',
            item.unit_cents === null ? '—' : usd(item.unit_cents),
            item.quantity === null || item.unit_cents === null ? '—' : usd(item.unit_cents * item.quantity)].map(value => node('td', value)));
        return row;
    }));
    if (draft.notes) detail('notes', 'Notes', [draft.notes]);
    $('totals').replaceChildren(...[
        ['Subtotal', totals.subtotal_cents], ...(draft.discount_cents ? [['Discount', -draft.discount_cents]] : []),
        ...(draft.tax_bps ? [['Tax (' + draft.tax_bps / 100 + '%)', totals.tax_cents]] : []),
        ['Total (USD)', totals.total_cents]
    ].flatMap(([label, value]) => ['dt','dd'].map(tag => node(tag, tag === 'dt' ? label : usd(value), label === 'Total (USD)' ? 'total-row' : ''))));
    $('loading').hidden = true;
    $('document').hidden = false;
    $('preview-notice').hidden = !preview;
    $('actions').hidden = preview;
    if (!preview) $('pdf').href = '/api' + data.invoice_url + '/pdf';
    const statuses = { paid:'Paid', late_payment:'Paid after checkout expired', confirming:'Payment confirming',
        late_confirming:'Late payment confirming', partial:'Partial payment received', pending:'Awaiting payment',
        expired:'Checkout expired. Contact the merchant before sending funds.' };
    $('status').textContent = statuses[data.status] || 'Unpaid';
    if (!preview && ['paid','late_payment','confirming','late_confirming','partial','expired'].includes(data.status))
        $('pay').textContent = 'View payment details';
}

async function load() {
    if (preview) {
        const raw = new URLSearchParams(location.hash.slice(1)).get('draft');
        if (!raw || raw.length > 30000) throw Error('Open a draft from the invoice editor.');
        return render(JSON.parse(raw));
    }
    const response = await fetch('/api/invoice/' + encodeURIComponent(token));
    const data = await response.json();
    if (!response.ok) throw Error(data.error || 'Invoice unavailable');
    render(data);
}
$('pay').onclick = async event => {
    const button = event.currentTarget;
    button.disabled = true;
    try {
        const response = await fetch('/api/invoice/' + encodeURIComponent(token) + '/checkout', {method:'POST'});
        const data = await response.json();
        if (!response.ok) throw Error(data.error || 'Checkout unavailable');
        location.assign(data.checkout_url);
    } catch (error) {
        $('status').textContent = error.message;
        button.disabled = false;
    }
};
load().catch(error => { $('loading').textContent = error.message; });
