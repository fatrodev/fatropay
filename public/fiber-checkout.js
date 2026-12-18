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
        $('fiber-download').hidden = !(row.status === 'paid' && row.kind === 'download');
        $('fiber-credits').hidden = row.kind !== 'credits';
        if (row.kind === 'credits') $('fiber-credits').textContent = row.quantity+' usage credits';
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
            received:row.kind === 'hold' ? 'Payment held. The merchant will settle it when your order is ready.' : 'Payment received. Waiting for Fiber settlement…',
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
const hexBytes = hex => Uint8Array.from(hex.match(/.{2}/g),byte => parseInt(byte,16));
$('fiber-download').onsubmit = async event => {
    event.preventDefault();
    const button = event.submitter, message = $('fiber-download-status');
    const input = $('fiber-preimage');
    button.disabled = true;
    try {
        const preimage = input.value.trim().replace(/^0x/,'');
        if (!/^[a-f0-9]{64}$/i.test(preimage)) throw Error();
        const response = await fetch(endpoint+'/encrypted-file');
        if (!response.ok) throw Error();
        const file = await response.json();
        const key = await crypto.subtle.importKey('raw',hexBytes(preimage),'AES-GCM',false,['decrypt']);
        const data = Uint8Array.from(atob(file.ciphertext),character => character.charCodeAt(0));
        const tag = hexBytes(file.tag), combined = new Uint8Array(data.length+tag.length);
        combined.set(data);
        combined.set(tag,data.length);
        const plaintext = await crypto.subtle.decrypt({name:'AES-GCM',iv:hexBytes(file.nonce)},key,combined);
        const link = document.createElement('a');
        link.href = URL.createObjectURL(new Blob([plaintext],{type:'application/octet-stream'}));
        link.download = file.filename;
        link.click();
        setTimeout(() => URL.revokeObjectURL(link.href),1000);
        input.value = '';
        message.textContent = 'File unlocked.';
    } catch { message.textContent = 'Could not unlock the file. Check the payment preimage in your Fiber wallet.'; }
    finally { button.disabled = false; }
};
retry.onclick = check;
void check();
