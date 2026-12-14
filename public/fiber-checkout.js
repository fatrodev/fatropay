const $ = id => document.getElementById(id);
const token = location.pathname.split('/').pop();
const endpoint = '/api/fiber-pay/'+encodeURIComponent(token);
const status = $('fiber-status'), retry = $('fiber-retry');
let timer, invoice, checking = false;

async function check() {
    if (checking) return;
    checking = retry.disabled = true;
    clearTimeout(timer);
    try {
        const response = await fetch(endpoint,{cache:'no-store',signal:AbortSignal.timeout(8000)});
        if (!response.ok) {
            if (response.status===404) {
                status.textContent = 'This payment link could not be found.';
                $('fiber-payment-instructions').hidden = retry.hidden = true;
                return;
            }
            throw Error();
        }
        const row = await response.json();
        $('fiber-merchant').textContent = row.merchant || '';
        $('fiber-reference').textContent = row.reference;
        $('fiber-total').textContent = row.amount+' test CKB';
        $('fiber-heading').textContent = row.status === 'paid' ? 'Payment confirmed' : 'Pay with Fiber';
        $('fiber-paid-icon').hidden = row.status !== 'paid';
        $('fiber-payment-instructions').hidden = row.status !== 'open';
        if (row.status === 'open' && invoice !== row.invoice) {
            invoice = row.invoice;
            $('fiber-qr').src = endpoint+'/qr.svg';
        }
        status.textContent = {
            paid:'This payment has settled on Fiber Testnet.',
            expired:'This invoice has expired. Ask the merchant for a new link.',
            cancelled:'This invoice was canceled.',
            received:'Payment received. Waiting for Fiber settlement…',
            open:'Waiting for payment on Fiber Testnet…'
        }[row.status] || 'Checking payment status…';
        retry.hidden = true;
        if (['open','received'].includes(row.status)) timer = setTimeout(check,4000);
    } catch {
        status.textContent = 'Could not check this payment. Retrying shortly…';
        retry.hidden = false;
        timer = setTimeout(check,6000);
    } finally {checking = retry.disabled = false;}
}

$('fiber-copy').onclick = async () => {
    try {
        await navigator.clipboard.writeText(invoice);
        $('fiber-copy-status').textContent = 'Fiber invoice copied.';
    } catch { $('fiber-copy-status').textContent = 'Could not copy the invoice. Scan the QR code instead.'; }
};
retry.onclick = check;
void check();
