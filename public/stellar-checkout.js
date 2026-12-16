const $ = id => document.getElementById(id);
const path = '/api/stellar-pay/'+encodeURIComponent(location.pathname.split('/').pop());
let invoice;

async function check() {
    const status = $('stellar-status');
    try {
        const res = await fetch(path,{cache:'no-store',signal:AbortSignal.timeout(20000)});
        if (res.status===404) {
            status.textContent = 'Payment link unavailable.';
            return;
        }
        if (!res.ok) throw Error();
        const row = await res.json();
        $('stellar-merchant').textContent = row.merchant || '';
        $('stellar-reference').textContent = row.reference;
        $('stellar-amount').textContent = row.amount+' test '+row.currency;
        $('stellar-payment').hidden = row.status!=='open';
        if (row.status==='open') {
            $('stellar-address').textContent = row.address;
            $('stellar-memo').textContent = row.memo;
            $('stellar-issuer-label').hidden = $('stellar-issuer').hidden = !row.asset_issuer;
            $('stellar-issuer').textContent = row.asset_issuer || '';
            if (invoice!==row.invoice) $('fiber-qr').src = path+'/qr.svg';
        }
        invoice = row.invoice;
        if (row.status==='paid') {
            $('stellar-heading').textContent = 'Payment confirmed';
            $('stellar-proof').href = 'https://stellar.expert/explorer/testnet/tx/'+row.payment_hash;
            $('stellar-proof').hidden = false;
            status.textContent = 'This payment settled on Stellar Testnet.';
        } else if (row.status==='expired') {
            status.textContent = 'This checkout has expired. Ask the merchant for a new link.';
        } else {
            status.textContent = 'Waiting for payment on Stellar Testnet…';
            setTimeout(check,5000);
        }
    } catch {
        status.textContent = 'Could not check payment status. Retrying shortly…';
        setTimeout(check,6000);
    }
}
$('stellar-copy').onclick = async () => {
    try {
        await navigator.clipboard.writeText(invoice);
        $('stellar-copy-status').textContent = 'Payment request copied.';
    } catch { $('stellar-copy-status').textContent = 'Could not copy. Use the QR code or payment details above.'; }
};
void check();
