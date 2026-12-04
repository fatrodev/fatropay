const $ = selector => document.querySelector(selector);
const token = location.pathname.split('/').filter(Boolean)[1];
let payment = null, offset = 0, loading = false;
const descriptions = {
  pending:['clock','Awaiting payment','Send the exact amount using the network shown below before the timer ends.'],
  partial:['clock','Partial payment received','The amount received is below the requested total. Send only the remaining amount before the deadline.'],
  confirming:['clock','Awaiting payment','Keep this page open while we verify your transfer. Do not send another payment.'],
  paid:['check','Payment confirmed','Your payment has been confirmed. You can close this page.'],
  expired:['clock','Payment window expired','Do not send a new payment to this address. Contact the merchant for a new payment link if you still need to pay.'],
  late_confirming:['clock','Payment window expired','If you already sent funds, contact the merchant. Do not send another payment.'],
  late_payment:['alert','Payment received after expiry','Your transfer is confirmed, but it was detected after the payment deadline. Contact the merchant to resolve this payment.'],
};
function state(status) {
  const [icon,title,description] = descriptions[status] || descriptions.pending;
  $('#state-icon').replaceChildren(FatropayIcon(icon)); $('#status-title').textContent = title; $('#status-description').textContent = description;
}
function countdown() {
  if (!payment) return;
  const remaining = Math.max(0, Math.ceil((Date.parse(payment.expires_at) - (Date.now() + offset)) / 1000));
  $('#timer-caption').textContent = ['paid','late_payment'].includes(payment.status) ? 'Payment' : 'Time remaining';
  $('#timer').textContent = ['paid','late_payment'].includes(payment.status) ? 'Confirmed' : Math.floor(remaining / 60).toString().padStart(2,'0') + ':' + (remaining % 60).toString().padStart(2,'0');
  const payable = remaining > 0 && payment.can_pay;
  $('#instructions').hidden = !payable;
  if (!payable && $('#qr-dialog').open) $('#qr-dialog').close();
  $('#copy-address').disabled = !payable;
  $('#copy-amount').disabled = !payable;
  if (remaining === 0 && ['pending','partial'].includes(payment.status)) state('expired');
}
function render(body) {
  payment = body; offset = Date.parse(body.server_time) - Date.now();
  $('#checkout-environment').textContent = body.testnet ? body.network_name.toUpperCase() + ' · TEST ' + body.currency + ' ONLY' : 'MAINNET';
  document.title = FatropayAmount.label(body.amount,{symbol:body.currency}) + ' ' + body.currency + ' · Fatropay';
  $('#merchant').textContent = body.merchant;
  $('#reference').textContent = body.reference ? 'Order ' + body.reference : '';
  $('#amount').textContent = FatropayAmount.label(body.amount,{symbol:body.currency}) + ' ' + body.currency;
  $('#exact-amount').textContent=body.amount+' '+body.currency;
  $('#amount').title=body.amount+' '+body.currency;
  $('#logo').src = body.logo; $('#logo').hidden = false;
  $('#network').textContent = body.asset_name + ' · ' + body.network_name;
  $('#address').value = body.address;
  $('#copy-amount').textContent = body.status === 'partial' ? 'Copy remaining amount (' + FatropayAmount.label(body.amount_due,{symbol:body.currency}) + ' ' + body.currency + ')' : 'Copy amount';
  $('#network-warning').textContent = 'Send only ' + body.currency + ' on ' + body.network_name + '. Transfers on a different network will not pay this request.';
  $('#token-contract-wrap').hidden = !body.token_contract;
  $('#token-contract').textContent = body.token_contract || '';
  $('#open-wallet').hidden = !body.payment_uri;
  if(body.payment_uri)$('#open-wallet').href = body.payment_uri;
  $('#received').textContent = body.received_amount === null ? 'Checking…' : FatropayAmount.label(body.received_amount,{symbol:body.currency}) + ' ' + body.currency;
  $('#confirmed').textContent = body.confirmed_received_amount === null ? 'Checking…' : FatropayAmount.label(body.confirmed_received_amount,{symbol:body.currency}) + ' ' + body.currency;
  $('#deadline').textContent = new Date(body.expires_at).toLocaleString();
  $('#verification').hidden = body.verification_available || ['paid','late_payment'].includes(body.status);
  $('#verification').textContent = 'Payment verification is temporarily unavailable. We will keep checking. This page cannot confirm receipt until verification resumes.';
  const qrKey = body.payment_uri || body.address;
  if (body.can_pay && $('#payment-qr').dataset.payload !== qrKey) {
    const qrUrl = '/api/checkout/' + encodeURIComponent(token) + '/qr.svg?amount=' + encodeURIComponent(body.amount_due);
    $('#payment-qr').src = qrUrl;
    $('#payment-qr-large').src = qrUrl;
    $('#payment-qr').dataset.payload = qrKey;
  }
  state(body.status); countdown();
  if (body.status === 'paid' && body.success_url) location.replace(body.success_url);
}
let checkedAt = 0;
async function refresh() {
  if (loading || payment?.monitoring_active === false || ['paid','late_payment'].includes(payment?.status)) return;
  if (payment && Date.now() + offset >= Date.parse(payment.expires_at) && Date.now() - checkedAt < 30_000) return;
  loading = true;
  checkedAt = Date.now();
  try {
    const response = await fetch('/api/checkout/' + encodeURIComponent(token), {credentials:'same-origin',cache:'no-store'});
    const body = await response.json();
    if (!response.ok) {
      if (response.status === 404) { payment = null; $('#merchant').textContent = 'Payment not found'; $('#instructions').hidden = true; $('#copy-amount').disabled = true; $('#status-title').textContent = 'This link is unavailable'; $('#status-description').textContent = 'Check the payment link with the merchant.'; return; }
      throw Error('Payment status unavailable');
    }
    render(body);
  } catch {
    $('#verification').hidden = false; $('#verification').textContent = 'Unable to update payment status. Check your connection; we will retry automatically.';
  } finally { loading = false; }
}
async function copy(value) {
  try { await navigator.clipboard.writeText(value); $('#copy-message').textContent = 'Copied to clipboard.'; }
  catch { $('#copy-message').textContent = 'Select the text and copy it using your device.'; }
}
$('#copy-address').onclick = () => { if (payment?.can_pay && Date.now() + offset < Date.parse(payment.expires_at)) copy(payment.address); };
$('#copy-amount').onclick = () => { if (payment?.can_pay && Date.now() + offset < Date.parse(payment.expires_at)) copy(payment.amount_due); };
$('#open-wallet').onclick = event => { if (!payment?.can_pay || Date.now() + offset >= Date.parse(payment.expires_at)) event.preventDefault(); };
$('#qr-expand').onclick = () => { if (payment?.can_pay && Date.now() + offset < Date.parse(payment.expires_at)) $('#qr-dialog').showModal(); };
refresh(); setInterval(countdown,1000); setInterval(() => { if (!document.hidden) refresh(); },3000);
document.addEventListener('visibilitychange', () => { if (!document.hidden) refresh(); });
