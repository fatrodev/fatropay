import { invoiceDraft, invoiceTotals, usd } from './invoice-data.js';

const $ = id => document.getElementById('invoice-editor-' + id);
const modal = document.getElementById('invoices-modal');
const fields = $('form').elements;
let design, key, published = [], loading = false, publishing = false, revision = 0;
const node = (tag, text, className) => {
    const el = document.createElement(tag);
    if (text) el.textContent = text;
    if (className) el.className = className;
    return el;
};
const cents = value => /^(\d+)(\.\d{1,2})?$/.test(value) ? Math.round(Number(value) * 100) : null;
export const invoicePreviewUrl = draft => '/invoice-preview#' + new URLSearchParams({draft:JSON.stringify(draft)});

const draftFromForm = () => {
    const data = Object.fromEntries(new FormData($('form')));
    const items = [...$('items').children].map(row => {
        const [name, quantity, price] = row.querySelectorAll('input');
        return { name:name.value, quantity:quantity.value ? Number(quantity.value) : null, unit_cents:cents(price.value) };
    });
    return invoiceDraft({ ...design, ...data, items, discount_cents:cents(data.discount_cents), tax_bps:cents(data.tax_bps) });
};

function updateTotals() {
    const draft = draftFromForm(), totals = invoiceTotals(draft);
    $('preview').href = invoicePreviewUrl(draft);
    $('totals').replaceChildren(...[
        ['Subtotal', totals.subtotal_cents], ['Discount', -draft.discount_cents],
        ['Tax', totals.tax_cents], ['Total due (USD)', totals.total_cents]
    ].flatMap(([label,value]) => [node('dt', label), node('dd', usd(value))]));
}

function addItem(item = {}) {
    const row = node('div', '', 'invoice-editor-row');
    for (const [label, name, value, settings] of [
        ['Item name','item_name',item.name,{ maxLength:160 }],
        ['Quantity','quantity',item.quantity,{ type:'number', min:1, max:100000, step:1 }],
        ['Unit price (USD)','unit_price',item.unit_cents == null ? '' : (item.unit_cents / 100).toFixed(2),
            { type:'number', min:0, max:1000000, step:0.01 }]
    ]) {
        const wrapper = node('label', label), control = node('input');
        Object.assign(control, settings, { name, value:value ?? '', required:true });
        wrapper.append(control);
        row.append(wrapper);
    }
    const remove = node('button', 'Remove', 'secondary');
    remove.type = 'button';
    remove.onclick = () => {
        if ($('items').children.length > 1) row.remove();
        else row.querySelectorAll('input').forEach(input => { input.value = ''; });
        $('add-item').disabled = $('items').children.length >= 25;
        updateTotals();
    };
    row.append(remove);
    $('items').append(row);
    $('add-item').disabled = $('items').children.length >= 25;
}
function edit(input = {}) {
    revision++;
    const draft = invoiceDraft(input);
    design = { appearance:draft.appearance, theme:draft.theme };
    key = crypto.randomUUID();
    $('form').reset();
    for (const name of ['company','company_email','company_address','customer','customer_email','customer_address','reference','notes','due_date'])
        fields[name].value = draft[name];
    fields.discount_cents.value = draft.discount_cents ? (draft.discount_cents / 100).toFixed(2) : '';
    fields.tax_bps.value = draft.tax_bps ? draft.tax_bps / 100 : '';
    $('items').replaceChildren();
    for (const item of draft.items.length ? draft.items : [{ quantity:1 }]) addItem(item);
    $('overview').hidden = true;
    $('form').hidden = false;
    $('status').textContent = '';
    updateTotals();
}

function listInvoices() {
    $('list').replaceChildren(...(published.length ? published.map(invoice => {
        const li = node('li'), actions = node('div', '', 'invoice-editor-actions');
        const link = node('a', 'Open invoice', 'wallet-docs-link');
        Object.assign(link, {href:invoice.invoice_url, target:'_blank', rel:'noopener noreferrer'});
        const copy = node('button', 'Copy link', 'secondary');
        copy.type = 'button';
        copy.onclick = async () => {
            try { await navigator.clipboard.writeText(link.href); $('status').textContent = 'Invoice link copied.'; }
            catch { $('status').textContent = link.href; }
        };
        const pdf = node('a', 'Download PDF', 'wallet-docs-link');
        pdf.href = '/api' + invoice.invoice_url + '/pdf';
        pdf.download = invoice.number + '.pdf';
        actions.append(link, copy, pdf);
        if (invoice.can_delete) {
            const remove = node('button', 'Delete invoice', 'secondary invoice-delete');
            remove.type = 'button';
            remove.onclick = async () => {
                if (!confirm('Delete ' + invoice.number + '? Its public link will stop working.')) return;
                remove.disabled = true;
                try {
                    await api('/invoices/' + invoice.invoice_url.split('/').at(-1), {method:'DELETE'});
                    published = published.filter(entry => entry.invoice_url !== invoice.invoice_url);
                    listInvoices();
                    $('status').textContent = invoice.number + ' deleted.';
                } catch (error) {
                    $('status').textContent = error.message;
                    remove.disabled = false;
                }
            };
            actions.append(remove);
        }
        li.append(node('strong', invoice.number + ' · ' + usd(invoice.total_cents)), node('p', invoice.customer + (invoice.can_delete ? ' · Unpaid' : '')), actions);
        return li;
    }) : [node('li', 'No invoices yet.')]));
}

async function overview() {
    const request = ++revision;
    $('form').hidden = true;
    $('overview').hidden = false;
    $('status').textContent = '';
    loading = true;
    try {
        const result = await api('/invoices');
        if (request !== revision) return;
        published = result.data;
        listInvoices();
    } catch (error) {
        if (request === revision) $('status').textContent = error.message;
    } finally { loading = false; }
}

export function openInvoiceEditor(draft) {
    openWalletModal(modal.id);
    if (modal.open) edit(draft);
}

$('new').onclick = () => edit();
$('back').onclick = () => { if (!publishing) void overview(); };
$('add-item').onclick = () => { addItem({ quantity:1 }); updateTotals(); };
$('form').oninput = updateTotals;
$('form').onsubmit = async event => {
    event.preventDefault();
    if (publishing) return;
    const submit = event.submitter, request = revision;
    publishing = submit.disabled = $('back').disabled = true;
    try {
        const invoice = await api('/invoices', {method:'POST', body:JSON.stringify({ ...draftFromForm(), client_id:key })});
        if (request !== revision || !modal.open) return;
        published = [invoice, ...published.filter(entry => entry.number !== invoice.number)];
        listInvoices();
        await overview();
        if (modal.open && !$('overview').hidden) $('status').textContent = invoice.number + ' published. Share the invoice link with your customer.';
    } catch (error) { if (request === revision && modal.open) $('status').textContent = error.message; }
    finally { publishing = submit.disabled = $('back').disabled = false; }
};
modal.addEventListener('close', () => { if (!modal.open) revision++; });
document.querySelector('[data-open-modal="invoices-modal"]').addEventListener('click', () => {
    if (modal.open && !loading) void overview();
});
