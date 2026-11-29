import { normalizeAppearance } from './checkout-design.js';

const text = (value, max) => typeof value === 'string' ? value.replaceAll('\0', '').trim().slice(0, max) : '';
const integer = (value, min, max) => Number.isSafeInteger(value) && value >= min && value <= max ? value : null;
export function invoiceDraft(input = {}) {
    input ||= {};
    const due = text(input.due_date, 10);
    return {
        company:text(input.company, 120), company_email:text(input.company_email, 160), company_address:text(input.company_address, 300),
        customer:text(input.customer, 120), customer_email:text(input.customer_email, 160), customer_address:text(input.customer_address, 300),
        reference:text(input.reference, 120), notes:text(input.notes, 1000),
        due_date:/^\d{4}-\d{2}-\d{2}$/.test(due) && Number.isFinite(Date.parse(due)) &&
            new Date(due).toISOString().slice(0, 10) === due ? due : '',
        tax_bps:integer(input.tax_bps, 0, 10000) ?? 0,
        discount_cents:integer(input.discount_cents, 0, 100000000) ?? 0,
        items:Array.isArray(input.items) ? input.items.slice(0, 25).map(item => ({
            name:text(item?.name, 160),
            quantity:integer(item?.quantity, 1, 100000),
            unit_cents:integer(item?.unit_cents, 0, 100000000)
        })) : [],
        theme:input.theme === 'light' ? 'light' : 'dark',
        appearance:normalizeAppearance(input.appearance)
    };
}

export function invoiceTotals(draft) {
    const subtotal_cents = draft.items.reduce((sum, item) => sum + (item.quantity ?? 0) * (item.unit_cents ?? 0), 0);
    const taxable_cents = Math.max(0, subtotal_cents - draft.discount_cents);
    const tax_cents = Number((BigInt(taxable_cents) * BigInt(draft.tax_bps) + 5000n) / 10000n);
    return { subtotal_cents, tax_cents, total_cents:taxable_cents + tax_cents };
}

export function invoiceIssues(draft) {
    const issues = [];
    if (!draft.company) issues.push('the issuing company name');
    if (!draft.customer) issues.push('the billing name');
    if (!draft.items.length) issues.push('at least one line item with a name, quantity, and USD unit price');
    draft.items.forEach((item, index) => {
        const fields = [];
        if (!item.name) fields.push('name');
        if (item.quantity === null) fields.push('quantity');
        if (item.unit_cents === null) fields.push('USD unit price');
        if (fields.length) issues.push((item.name || 'item ' + (index + 1)) + ': ' + fields.join(', '));
    });
    return issues;
}

export const usd = cents => new Intl.NumberFormat('en-US', { style:'currency', currency:'USD' }).format(cents / 100);
