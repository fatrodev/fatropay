const $ = selector => document.querySelector(selector);
let csrf = '', pending = null, walletAddress = '', loading = null, receiveAssetId = '', receiveSymbol = null, lastWallet = null, paymentAssets = [], assetsExpanded = false;
let sessionRequest, pinEnabled = false, idleDeadline = 0, idleTimer, lastActivity = 0, activityRequest;
const message = text => { $('#message').textContent = text; $('#payment-message').textContent = text; const local=document.querySelector('dialog[open] [data-operation-message]');if(local)local.textContent=text; };
const usd = FatropayAssets.usd;
const lockDialog = $('#session-lock');
function lockDashboard() {
  clearTimeout(idleTimer);
  if (pinPrompt.open) pinPrompt.close();
  if (!lockDialog.open) { lockDialog.showModal(); unlockPin.focus(); }
}
function updateSession(body) {
  csrf = body.csrf_token;
  pinEnabled = body.transaction_pin_enabled;
  clearTimeout(idleTimer);
  idleDeadline = pinEnabled ? Date.now() + body.idle_remaining_ms : 0;
  if (pinEnabled) idleTimer = setTimeout(lockDashboard, body.idle_remaining_ms);
}
function checkLocked(response) {
  if (response.status === 423) {
    lockDashboard();
    throw Error('Unlock your wallet with your transaction PIN');
  }
}
async function api(path, options={}) {
  if (lockDialog.open) throw Error('Unlock your wallet with your transaction PIN');
  if (options.method && !['GET','HEAD'].includes(options.method) && !await dashboardSession()) throw Error('Session expired');
  const response = await fetch('/api/v1' + path, {...options, headers:{'Content-Type':'application/json', 'X-CSRF-Token':csrf, ...options.headers}});
  checkLocked(response);
  const body = await response.json();
  if (response.status === 401) { location.assign('/login'); throw Error('Session expired'); }
  if (!response.ok) throw Error(body.error || 'Request failed');
  return body;
}
async function dashboardSession(refresh = false) {
  if (csrf && !refresh) return csrf;
  return sessionRequest ||= fetch('/api/auth/me', { signal:AbortSignal.timeout(10000) }).then(async response => {
    if (response.status === 423) { lockDashboard(); return ''; }
    if (!response.ok) { location.assign('/login'); return ''; }
    updateSession(await response.json());
    return csrf;
  }).finally(() => { sessionRequest = undefined; });
}
const authPost = (action, data) => fetch('/api/auth/' + action, {
  method:'POST', headers:{'Content-Type':'application/json','X-Fatropay-Client':'dashboard','X-CSRF-Token':csrf},
  body:JSON.stringify(data), signal:AbortSignal.timeout(10000)
});
const unlockForm = $('#session-unlock-form');
const unlockPin = pinDigits(unlockForm);
lockDialog.addEventListener('cancel', event => event.preventDefault());
unlockForm.onsubmit = async event => {
  event.preventDefault();
  const button = event.submitter, pin = unlockPin.value(), status = $('#session-unlock-status');
  if (!/^[0-9]{6}$/.test(pin)) { status.textContent = 'Enter all six digits.'; return; }
  unlockPin.clear();
  button.disabled = true;
  try {
    const response = await authPost('unlock', {pin});
    if (response.status === 401) return location.assign('/login');
    if (!response.ok) throw Error((await response.json()).error);
    location.reload();
  } catch (error) { status.textContent = error.message; unlockPin.focus(); }
  finally { button.disabled = false; }
};

const pinPrompt = $('#transaction-pin-prompt');
const promptForm = $('#transaction-pin-prompt-form');
const promptPin = pinDigits(promptForm);
const promptClose = pinPrompt.querySelector('.pin-dialog-close');
let pinAction;
const promptPassword = $('#credential-prompt-password');
const promptDigits = promptForm.querySelector('.pin-digits');
$('#credential-password-toggle').onclick = () => {
  const show = promptPassword.type === 'password';
  promptPassword.type = show ? 'text' : 'password';
  $('#credential-password-toggle').textContent = show ? 'Hide' : 'Show';
};
function withTransactionPin(description, action, confirmNewPin = false) {
  return withCredential('pin',description,action,confirmNewPin);
}
function withCredential(method, description, action, confirmNewPin = false) {
  if (pinPrompt.open || lockDialog.open) return Promise.resolve(undefined);
  return new Promise(resolve => {
    pinAction = { action, resolve, confirmNewPin, description, method };
    const password = method === 'password';
    $('#transaction-pin-prompt-title').textContent = {pin:'Transaction PIN',totp:'Authenticator code',password:'Account password'}[method];
    $('#credential-password-field').hidden = promptPassword.disabled = !password;
    promptPassword.value = '';
    promptPassword.type = 'password';
    $('#credential-password-toggle').textContent = 'Show';
    promptDigits.hidden = password;
    promptDigits.setAttribute('aria-label',method === 'totp' ? 'Six-digit authenticator code' : 'Six-digit transaction PIN');
    promptPin.method(method);
    $('#transaction-pin-action').textContent = description;
    $('#transaction-pin-prompt-status').textContent = '';
    promptPin.clear();
    pinPrompt.showModal();
    if (password) promptPassword.focus();
    else promptPin.focus();
  });
}
promptClose.onclick = () => pinPrompt.close();
pinPrompt.addEventListener('cancel', event => { if (promptClose.disabled) event.preventDefault(); });
pinPrompt.addEventListener('close', () => {
  if (pinPrompt.open) return;
  promptPin.clear();
  promptPassword.value = '';
  pinAction?.resolve(undefined);
  pinAction = undefined;
});
promptForm.onsubmit = async event => {
  event.preventDefault();
  const current = pinAction, button = event.submitter, status = $('#transaction-pin-prompt-status');
  if (!current || button.disabled) return;
  const password = current.method === 'password', pin = password ? promptPassword.value : promptPin.value();
  if (password ? !pin : !/^[0-9]{6}$/.test(pin)) {
    status.textContent = password ? 'Enter your account password.' : 'Enter all six digits.';
    return;
  }
  promptPin.clear();
  promptPassword.value = '';
  const description = $('#transaction-pin-action');
  if (current.confirmNewPin && !current.firstPin) {
    current.firstPin = pin;
    description.textContent = 'Re-enter your new PIN';
    status.textContent = '';
    promptPin.focus();
    return;
  }
  if (current.confirmNewPin && current.firstPin !== pin) {
    current.firstPin = undefined;
    description.textContent = current.description;
    status.textContent = 'The PINs did not match. Choose your PIN again.';
    promptPin.focus();
    return;
  }
  current.firstPin = undefined;
  status.textContent = 'Authorizing…';
  promptClose.disabled = button.disabled = true;
  try {
    const result = await current.action(pin);
    if (pinAction !== current) return;
    pinAction = undefined;
    pinPrompt.close();
    current.resolve(result);
  } catch (error) {
    if (pinAction !== current) return;
    if (lockDialog.open) pinPrompt.close();
    else { description.textContent = current.description; status.textContent = error.message; if (password) promptPassword.focus(); else promptPin.focus(); }
  } finally { promptClose.disabled = button.disabled = false; }
};
function noteDashboardActivity(event) {
  if (!event.isTrusted || !pinEnabled || lockDialog.open || activityRequest) return;
  if (Date.now() >= idleDeadline) return lockDashboard();
  if (Date.now() - lastActivity < 30000) return;
  lastActivity = Date.now();
  activityRequest = authPost('activity', {}).then(async response => {
    checkLocked(response);
    if (response.ok && !lockDialog.open) updateSession(await response.json());
  }).catch(() => {}).finally(() => { activityRequest = undefined; });
}
for (const event of ['pointerdown','keydown','scroll']) document.addEventListener(event, noteDashboardActivity, {capture:true,passive:true});
document.addEventListener('visibilitychange', () => {
  if (!document.hidden && pinEnabled && Date.now() >= idleDeadline) lockDashboard();
});
globalThis.addEventListener?.('pageshow', event => {
  if (event.persisted && pinEnabled && Date.now() >= idleDeadline) lockDashboard();
});
function element(tag, text, className) {
  const node = document.createElement(tag);
  if (text != null) node.textContent = text;
  if (className) node.className = className;
  return node;
}
function cell(row, text, className) { const node = element('td', text, className); row.append(node); return node; }
function renderWallet(wallet) {
  lastWallet = wallet;
  const environmentBadge = $('#wallet-environment');
  environmentBadge.hidden = !wallet.testnet;
  environmentBadge.textContent = wallet.testnet ? wallet.network : '';
  if (wallet.testnet) {
    document.querySelector('.balance-currency').textContent = 'Sample USD value · Test assets only';
    document.title = wallet.network + ' wallet · Fatropay';
  }
  renderReceive(wallet);
  updateWithdrawalAssets(wallet);
  withdrawalEstimate();
  FatropayAssets.renderBalances(wallet, assetsExpanded, FatropayToken);
  FatropayToken.update(wallet);
}
$('#assets-more').onclick=()=>{assetsExpanded=!assetsExpanded;if(lastWallet)renderWallet(lastWallet);};
function updateWithdrawalAssets(wallet) {
  const select=$('#withdrawal-asset'),prior=select.value;
  select.replaceChildren(...wallet.assets.map(asset=>{const option=element('option',asset.symbol+' · '+asset.network_name+' · '+(asset.confirmed_balance===null?'Unavailable':(FatropayToken.hidden ? '••••' : tokenLabel(asset.confirmed_balance,asset.symbol,asset.id))+' confirmed'));option.value=asset.id;option.disabled=!asset.address||asset.confirmed_balance===null;return option;}));
  if([...select.options].some(o=>o.value===prior))select.value=prior;
  if(select.selectedOptions[0]?.disabled&&!$('#withdraw-modal').open){const first=[...select.options].find(o=>!o.disabled);if(first)select.value=first.value;}
  renderWithdrawalBalance();
}
function renderReceive(wallet) {
  const selector = $('#wallet-network');
  const choices = wallet.assets.filter(asset => asset.configured && asset.address && (!receiveSymbol || asset.symbol === receiveSymbol));
  selector.replaceChildren(...choices.map(asset => {
    const option = element('option', asset.symbol + ' · ' + asset.network_name);
    option.value = asset.id;
    return option;
  }));
  const selected = choices.find(asset => asset.id === receiveAssetId) || choices[0];
  receiveAssetId = selected?.id || '';
  selector.value = receiveAssetId;
  selector.disabled = choices.length < 2;
  $('#receive-modal-title').textContent = receiveSymbol ? 'Receive ' + receiveSymbol : 'Receive crypto';
  const network = wallet.wallets.find(n => n.id === selected?.network);
  walletAddress = selected?.address || '';
  $('#wallet-address').textContent = walletAddress || 'Receiving address unavailable.';
  const qr = $('#receive-qr'), qrPanel = $('#receive-qr-panel');
  qrPanel.hidden = !walletAddress;
  if (walletAddress && $('#receive-modal').open) {
    const label = selected.symbol + ' on ' + network.name;
    const source = '/api/v1/wallet/receive/' + encodeURIComponent(network.id) + '/qr.svg';
    if (qr.getAttribute('src') !== source) {
      qr.hidden = true;
      qr.onload = () => { qr.hidden = false; };
      qr.src = source;
    }
    qr.alt = 'QR code for your ' + label + ' receiving address';
    $('#receive-qr-label').textContent = 'Scan to receive · ' + label;
  }
  $('#copy-address').disabled = !walletAddress;
  $('#wallet-explorer').hidden = !walletAddress;
  if (walletAddress) $('#wallet-explorer').href = network.explorer + walletAddress;
  $('#gas-note').textContent = !network ? '' : ['bitcoin','bitcoincash'].includes(network.id) ? 'Sweep fees are deducted from the payment in ' + network.native_symbol + '. Use only ' + network.name + ' for this address.' :
    network.id === 'solana' ? 'Keep SOL here for SPL token transaction fees and associated token account rent.' : 'Keep ' + network.native_symbol + ' on ' + network.name + ' here for token settlement gas. Gas top-ups are sent automatically from this wallet.';
}
$('#wallet-network').onchange = event => { receiveAssetId = event.target.value; if (lastWallet) renderReceive(lastWallet); };
function tokenLabel(amount, symbol, assetId) {
  const price = lastWallet?.assets.find(asset => asset.id === assetId)?.price_usd;
  return FatropayAmount.label(amount,{symbol,price})+' '+symbol;
}
function renderPayments(payments) {
  $('#payment-count').textContent = payments.length + (payments.length === 1 ? ' payment' : ' payments');
  $('#rows').replaceChildren();
  for (const payment of payments) {
    const row = element('tr'), reference = cell(row, payment.reference || payment.id, 'activity-identity');
    reference.append(element('small', payment.network_name), element('small', payment.address, 'activity-address'));
    cell(row, tokenLabel(payment.amount,payment.currency,payment.asset_id), 'token-amount activity-amount').title=payment.amount+' '+payment.currency;
    const status = cell(row, null, 'activity-status'); status.append(element('span', (payment.checkout_status === 'expired' ? 'expired' : payment.status).replaceAll('_', ' '), 'status-pill status-' + payment.status));
    if (payment.settlement_error) status.append(element('small', payment.settlement_error, 'settlement-note'));
    const actions = element('div', null, 'activity-controls');
    cell(row, null, 'activity-actions').append(actions);
    const checkout = element('a','Open payment page','activity-primary'); checkout.href = payment.checkout_url; actions.append(checkout);
    for (const [label, suffix, method] of [['Check', '', 'GET'], ['Fees', '/fees', 'GET'], ['Settle', '/sweep', 'POST']]) {
      const button = element('button', label);
      button.type = 'button';
      button.disabled = label === 'Settle' && ['swept','sweep_failed'].includes(payment.status);
      button.addEventListener('click', () => run(async () => {
        button.disabled = true;
        try {
          const result = await api('/payments/' + payment.id + suffix, {method, ...(method === 'POST' ? {body:'{}'} : {})});
          showDetails(label, result, payment);
        } finally { button.disabled = false; await load(); }
      }));
      actions.append(button);
    }
    if(payment.network==='bitcoin'){const verify=element('button','Verify BTC transfer');verify.type='button';verify.onclick=()=>openBitcoinCheck(payment);actions.append(verify);}
    $('#rows').append(row);
  }
  if (!payments.length) { const row = element('tr'); cell(row, 'No payments yet. Use Create payment to get started.').colSpan = 4; $('#rows').append(row); }
}
function showDetails(action, result, payment) {
  const detail = $('#detail'); detail.hidden = false; detail.replaceChildren(element('h3', action === 'Fees' ? 'Settlement estimate' : action === 'Settle' ? 'Settlement update' : 'Payment status'));
  const fields = action === 'Fees' ? [
    ['Amount to your wallet',FatropayAmount.label(result.recipient_amount) + ' ' + result.currency],
    ['Platform fee',FatropayAmount.label(result.platform_fee) + ' ' + result.currency],
    ['Network fee',FatropayAmount.label(result.network_fee) + ' ' + result.network_fee_currency],
    ['Gas top-up',FatropayAmount.label(result.gas_topup) + ' ' + result.gas_topup_currency],
    ['Destination',result.destination],
  ] : action === 'Settle' ? [
    ['Status',result.status],['Amount',result.amount + ' ' + result.currency],['Transaction',result.tx_hash],['Destination',result.destination],
  ] : [
    ['Requested',result.amount + ' ' + result.currency],['Status',result.status.replaceAll('_',' ')],
    ['Received',result.balance + ' ' + result.currency],['Confirmed',result.confirmed_balance + ' ' + result.currency],
  ];
  const list = element('dl');
  for (const [label,value] of fields) { list.append(element('dt',label),element('dd',value)); }
  detail.append(list);
  if(action==='Fees'){const exact=element('details'),summary=element('summary','Exact fee amounts');exact.append(summary);for(const [label,value]of [['Platform fee',result.platform_fee+' '+result.currency],['Network fee',result.network_fee+' '+result.network_fee_currency],['Gas top-up',result.gas_topup+' '+result.gas_topup_currency]])exact.append(element('p',label+': '+value));detail.append(exact);}
  const link = element('a','Open payment page','checkout-link'); link.href = payment.checkout_url; detail.append(link);
}
function load() {
  if (loading) return loading;
  loading = Promise.all([api('/wallet'), api('/payments')]).then(([wallet, payments]) => { renderWallet(wallet); renderPayments(payments.data); }).finally(() => { loading = null; });
  return loading;
}
async function run(fn) {
  try { message('Working…'); await fn(); message(''); }
  catch (error) { message(error.message); }
}
$('#copy-address').onclick = () => run(async () => { await navigator.clipboard.writeText(walletAddress); $('#copy-address').textContent = 'Copied'; setTimeout(() => { $('#copy-address').textContent = 'Copy address'; }, 2000); });
$('#logout').onclick = () => run(async () => {
  const response = await fetch('/api/auth/logout', {method:'POST', headers:{'Content-Type':'application/json', 'X-Fatropay-Client':'dashboard', 'X-CSRF-Token':csrf}, body:'{}'});
  if (!response.ok) throw Error('Could not sign out'); location.assign('/login');
});
$('#generate-key').onclick = () => run(async () => {
  if (!await ensureTransactionPin()) return;
  if (!confirm('Replace your API key? Existing integrations using the old key will stop working.')) return;
  const rotate = async pin => {
    const response = await fetch('/api/account/api-key', {method:'POST', headers:{'Content-Type':'application/json', 'X-CSRF-Token':csrf}, body:JSON.stringify({pin})});
    checkLocked(response);
    const body = await response.json();
    if (!response.ok) throw Error(body.error);
    return body;
  };
  const body = await withTransactionPin('Authorize API key rotation', rotate);
  if (!body) return;
  $('#api-key').hidden = false; $('#api-key').textContent = body.api_key;
});
let webhookLoading=false;
async function loadWebhooks(){
  if(webhookLoading)return;webhookLoading=true;
  try{
    const [settings,deliveries]=await Promise.all([api('/webhooks'),api('/webhooks/deliveries')]);
    if(document.activeElement!==$('#webhook-url'))$('#webhook-url').value=settings.url||'';
    $('#webhook-enabled').checked=settings.url?settings.enabled:true;
    $('#webhook-test').disabled=!settings.enabled;$('#webhook-rotate').disabled=!settings.url;
    $('#webhook-deliveries').replaceChildren();
    for(const delivery of deliveries.data){
      const row=element('tr'),event=cell(row,delivery.type);event.append(element('small',delivery.event_id));
      const state=cell(row,delivery.status);if(delivery.status==='retrying')state.append(element('small','Next attempt '+new Date(delivery.next_attempt_at).toLocaleString()));
      const result=cell(row,String(delivery.attempts)+' attempts'+(delivery.last_status?' · HTTP '+delivery.last_status:''));if(delivery.last_error)result.append(element('small',delivery.last_error));
      const actions=cell(row),inspect=element('button','View attempts');inspect.onclick=()=>webhookRun(async()=>{
        const detail=await api('/webhooks/events/'+delivery.event_id),panel=$('#webhook-attempts');panel.hidden=false;panel.replaceChildren(element('h3','Delivery attempts'));
        const list=element('dl');for(const attempt of detail.attempts){list.append(element('dt','Attempt '+attempt.attempt),element('dd',new Date(attempt.started_at).toLocaleString()+' · '+attempt.outcome+(attempt.http_status?' · HTTP '+attempt.http_status:'')+(attempt.error?' · '+attempt.error:'')));}
        if(!detail.attempts.length)panel.append(element('p','No attempts yet.'));else panel.append(list);
      });actions.append(inspect);
      if(['failed','delivered','cancelled'].includes(delivery.status)){
        const replay=element('button','Replay');replay.onclick=()=>webhookRun(async()=>{await api('/webhooks/events/'+delivery.event_id+'/replay',{method:'POST',body:'{}'});await loadWebhooks();},'Replay queued. The event ID stays the same.');actions.append(replay);
      }
      $('#webhook-deliveries').append(row);
    }
    if(!deliveries.data.length){const row=element('tr');cell(row,'No deliveries yet. Save an endpoint and send a test event.').colSpan=4;$('#webhook-deliveries').append(row);}
  }finally{webhookLoading=false;}
}
async function webhookRun(fn,success='Up to date.'){
  try{$('#webhook-message').textContent='Working…';await fn();$('#webhook-message').textContent=success;}
  catch(error){$('#webhook-message').textContent=error.message;}
}
function showWebhookSecret(settings){if(settings.signing_secret){$('#webhook-secret-panel').hidden=false;$('#webhook-secret').textContent=settings.signing_secret;}}
$('#webhook-form').onsubmit=event=>{
  event.preventDefault();if($('#webhook-save').disabled)return;
  webhookRun(async()=>{$('#webhook-save').disabled=true;try{const settings=await api('/webhooks',{method:'PUT',body:JSON.stringify({url:$('#webhook-url').value,enabled:$('#webhook-enabled').checked})});showWebhookSecret(settings);await loadWebhooks();}finally{$('#webhook-save').disabled=false;}},'Webhook settings saved.');
};
$('#webhook-test').onclick=()=>webhookRun(async()=>{await api('/webhooks/test',{method:'POST',body:'{}'});await loadWebhooks();},'Test event queued. Refresh the delivery log to see its result.');
$('#webhook-rotate').onclick=()=>{if(!confirm('Rotate the signing secret? Update your receiver afterward. Outstanding deliveries will be cancelled; replay them once your receiver is ready.'))return;webhookRun(async()=>{showWebhookSecret(await api('/webhooks/rotate-secret',{method:'POST',body:'{}'}));await loadWebhooks();},'Signing secret rotated. Update your receiver before replaying events.');};
$('#webhook-refresh').onclick=()=>webhookRun(loadWebhooks);
$('#refresh').onclick = () => run(load);
$('#create').onsubmit = async event => {
  event.preventDefault();
  if ($('#create-button').disabled) return;
  return run(async () => {
    $('#create-button').disabled = true;
    try {
      const raw=$('#amount').value.trim();
      if(!/^[0-9]+(?:\.[0-9]{1,2})?$/.test(raw))throw Error('Enter a USD amount with up to two decimal places.');
      const [whole,fraction='']=raw.split('.'),cents=BigInt(whole)*100n+BigInt(fraction.padEnd(2,'0'));
      if(cents<100n||cents>100000000n)throw Error('Enter a USD amount between $1 and $1,000,000.');
      const signature=JSON.stringify({usd_cents:Number(cents),reference:$('#reference').value,allowed_asset_ids:paymentAssets});
      if (!pending || pending.signature !== signature) pending = {signature, id:crypto.randomUUID()};
      const payment = await api('/checkout-sessions', {method:'POST', headers:{'Idempotency-Key':pending.id}, body:signature});
      pending=null;
      const output=$('#payment-result');output.replaceChildren(element('span','Payment link created. '));
      const url=new URL(payment.checkout_url,location.origin).href,link=element('a','Open checkout');link.href=payment.checkout_url;link.target='_blank';link.rel='noopener';link.append(FatropayIcon('arrow-up-right'));
      const copy=element('button','Copy payment link');copy.type='button';copy.onclick=async()=>{try{await navigator.clipboard.writeText(url);copy.textContent='Link copied';}catch{copy.textContent='Copy the link above';}};
      const address=element('input');address.value=url;address.readOnly=true;address.setAttribute('aria-label','Payment link');output.append(link,address,copy);
    } finally { $('#create-button').disabled = false; }
  });
};
run(async () => {
  if (!await dashboardSession()) return;
  const [merchant, registry] = await Promise.all([api('/merchant'), api('/assets')]);
  $('#wallet-title').textContent = merchant.name;
  $('#payment-window').textContent = 'Each payment page has a ' + registry.checkout_duration_minutes + '-minute payment window.';
  paymentAssets=registry.data.map(asset=>asset.id);
  await Promise.all([load(),loadWebhooks()]);
  async function refreshActivity() {
    if (document.hidden) return;
    try {
      await Promise.all([loading || api('/payments').then(({data}) => renderPayments(data)), $('#panel-transfers').hidden ? null : loadWithdrawals()]);
    } catch (error) { message(error.message); }
  }
  setInterval(refreshActivity, 12000);
  setInterval(() => { if (!document.hidden) load().catch(error => message(error.message)); }, 30000);
  document.addEventListener('visibilitychange', refreshActivity);
});

const pinModal = $('#transaction-pin-modal');
const pinForm = $('#transaction-pin-form');
const pinStatus = $('#transaction-pin-status');
async function ensureTransactionPin() {
  if (!await dashboardSession(!pinEnabled)) throw Error('Session expired');
  if (pinEnabled) return true;
  await openTransactionPinSetup();
  return false;
}
async function openTransactionPinSetup() {
  openWalletModal(pinModal.id);
  pinForm.hidden = true;
  pinStatus.textContent = 'Loading…';
  try {
    const {enabled} = await api('/account/transaction-pin');
    if (!pinModal.open) return;
    pinStatus.textContent = enabled ? 'Transaction PIN is enabled. Use this form to change it.' : 'Set up your transaction PIN.';
    pinForm.hidden = false;
  } catch (error) { pinStatus.textContent = error.message; }
}
$('#open-transaction-pin').onclick = openTransactionPinSetup;
pinModal.addEventListener('close', () => { pinForm.reset(); });
pinForm.onsubmit = async event => {
  event.preventDefault();
  const data = Object.fromEntries(new FormData(pinForm)), button = event.submitter;
  pinForm.reset();
  button.disabled = true;
  try {
    const current_pin = pinEnabled
      ? await withTransactionPin('Enter your current transaction PIN', pin => pin) : undefined;
    if ((pinEnabled && !current_pin) || !pinModal.open) return;
    const saved = await withTransactionPin('Choose a new six-digit PIN', pin =>
      api('/account/transaction-pin',{method:'POST',body:JSON.stringify({...data,pin,current_pin})}), true);
    if (!saved) return;
    updateSession(saved);
    if (!pinModal.open) return;
    pinStatus.textContent = 'Transaction PIN saved.';
  } catch (error) { pinStatus.textContent = error.message; }
  finally { button.disabled = false; }
};
let withdrawalQuote=null,withdrawalSubmitting=false, swapFunding;
const withdrawalMessage=text=>{$('#withdrawal-message').textContent=text;};
function clearWithdrawalReview(){withdrawalQuote=null;$('#withdrawal-quote').hidden=true;}
function withdrawalEstimate(){
 const amount = $('#withdrawal-amount'), inUsd = $('#withdrawal-unit').value === 'usd';
 const asset = lastWallet?.assets.find(value => value.id === $('#withdrawal-asset').value);
 const price = asset?.price_usd, value = Number(amount.value);
 $('#withdrawal-amount-label').textContent = inUsd ? 'Amount in USD' : 'Amount the recipient receives';
 if (inUsd) amount.pattern = '[0-9]{1,10}([.][0-9]{1,2})?';
 else amount.removeAttribute('pattern');
 const estimate = value > 0 && price > 0 ? (inUsd ? value / price : value * price) : NaN;
 const hint = Number.isFinite(estimate) ? (inUsd ? '≈ ' + FatropayAmount.label(String(estimate),{symbol:asset.symbol,price}) + ' ' + asset.symbol : '≈ ' + usd(estimate))
   : inUsd && !(price > 0) ? 'USD estimate unavailable. A current price is required to review.'
   : 'Max uses your confirmed spendable balance after network fees.';
 $('#withdrawal-value').textContent = hint;
}
for(const id of ['withdrawal-asset','withdrawal-destination','withdrawal-amount','withdrawal-unit'])$('#'+id).addEventListener('input',()=>{
 if(!withdrawalSubmitting)clearWithdrawalReview();
 if(id==='withdrawal-unit') $('#withdrawal-amount').value='';
 if(swapFunding) { swapFunding = undefined; $('#withdrawal-swap-order').hidden = true; }
 withdrawalEstimate();
});
$('#withdraw-modal').addEventListener('close',()=>{clearWithdrawalReview();swapFunding=undefined;$('#withdrawal-swap-order').hidden=true;});
$('#withdrawal-cancel').onclick=()=>{if(!withdrawalSubmitting)clearWithdrawalReview();};
async function reviewWithdrawal(sendAll=false){
 if(withdrawalSubmitting||$('#withdrawal-review').disabled)return;
 if(sendAll&&(!$('#withdrawal-asset').reportValidity()||!$('#withdrawal-destination').reportValidity()))return;
 clearWithdrawalReview();$('#withdrawal-review').disabled=true;$('#withdrawal-send-all').disabled=true;withdrawalMessage('Checking your balance and network fees…');
 try{
  if (!await ensureTransactionPin()) return;
  const asset_id=$('#withdrawal-asset').value,amount=$('#withdrawal-amount').value,destination=$('#withdrawal-destination').value,unit=$('#withdrawal-unit').value;
  const value=sendAll?{send_all:true}:unit==='usd'?{usd_amount:amount}:{amount};
  const quote=await api('/withdrawals/quote',{method:'POST',body:JSON.stringify({asset_id,destination,...value,funding_ticket:swapFunding?.funding_ticket})});
  if(asset_id!==$('#withdrawal-asset').value||amount!==$('#withdrawal-amount').value||destination!==$('#withdrawal-destination').value||unit!==$('#withdrawal-unit').value){withdrawalMessage('Details changed. Review the updated withdrawal.');return;}
  if(sendAll){$('#withdrawal-unit').value='token';$('#withdrawal-amount').value=quote.amount;withdrawalEstimate();}
  withdrawalQuote=quote;const list=$('#withdrawal-summary');list.replaceChildren();
  for(const [label,value]of [['Recipient receives',quote.amount+' '+quote.currency],...(quote.usd_amount?[['Quoted USD value',usd(Number(quote.usd_amount))]]:[]),['Network',quote.network_name],['From your assigned wallet',quote.source],['To external wallet',quote.destination],['Maximum network fee',quote.maximum_network_fee+' '+quote.fee_currency],['Recipient account rent',quote.account_rent+' '+quote.fee_currency],['Maximum native-coin debit',quote.maximum_native_debit+' '+quote.fee_currency],['Quote expires',new Date(quote.expires_at).toLocaleTimeString()],...(quote.payout_contract?[['QIE payout contract',quote.payout_contract]]:[])])list.append(element('dt',label),element('dd',value));
  $('#withdrawal-quote').hidden=false;withdrawalMessage('Review the address, amount and network fee.');
  $('#withdrawal-confirm').focus();
 }catch(error){withdrawalMessage(error.message);}finally{$('#withdrawal-review').disabled=false;$('#withdrawal-send-all').disabled=false;}
}
$('#withdrawal-form').onsubmit=event=>{event.preventDefault();return reviewWithdrawal();};
$('#withdrawal-send-all').onclick=()=>reviewWithdrawal(true);
$('#withdrawal-confirm-form').onsubmit=async event=>{
 event.preventDefault();if(!withdrawalQuote||withdrawalSubmitting)return;
 if(swapFunding && Date.now() >= swapFunding.fund_by) {
  clearWithdrawalReview();
  withdrawalMessage('This exchange order is too old to fund. Open Swap and get a new quote.');
  return;
 }
 const quote=withdrawalQuote;
 withdrawalSubmitting=true;$('#withdrawal-send-all').disabled=true;$('#withdrawal-confirm').disabled=true;$('#withdrawal-cancel').disabled=true;$('#withdrawal-review').disabled=true;
 withdrawalMessage('Authorizing and submitting your transfer…');
 let result;
 try{
  const submit = data => {
  if(swapFunding && Date.now() >= swapFunding.fund_by) throw Error('The exchange order expired. Cancel and get a new swap quote.');
  return api('/withdrawals',{method:'POST',body:JSON.stringify({quote_id:quote.id,...data})});
 };
  result = await withTransactionPin('Authorize this transfer', pin => submit({pin}));
  if (result) clearWithdrawalReview();
  else withdrawalMessage('Review the address, amount and network fee.');
 }catch(error){withdrawalMessage(error.message);void loadWithdrawals().catch(()=>{});}
 finally{withdrawalSubmitting=false;$('#withdrawal-send-all').disabled=false;$('#withdrawal-confirm').disabled=false;$('#withdrawal-cancel').disabled=false;$('#withdrawal-review').disabled=false;}
 if(!result)return;
 openTransactionReceipt({...result,direction:'outgoing'});
 if(result.status==='broadcast'||result.status==='prepared') void watchTransfer(result.id);
 void Promise.allSettled([loadWithdrawals(),load()]);
};
async function watchTransfer(id){
 for(let attempt=0;attempt<8;attempt++){
  await new Promise(resolve=>setTimeout(resolve,8000));
  const receipt=$('#transaction-receipt');
  if(!receipt.open||receipt.dataset.transactionId!==id||lockDialog.open)return;
  if(document.hidden)continue;
  try{
   const transaction=await api('/withdrawals/'+encodeURIComponent(id)+'/refresh',{method:'POST',body:'{}'});
   if(!receipt.open||receipt.dataset.transactionId!==id||lockDialog.open)return;
   openTransactionReceipt({...transaction,direction:'outgoing'});
   if(!['broadcast','prepared'].includes(transaction.status)){void loadWithdrawals().catch(()=>{});return;}
  }catch{}
 }
}
function openTransactionReceipt(transaction) {
 const incoming = transaction.direction === 'incoming';
 const confirmed = ['confirmed','settled','paid'].includes(transaction.status);
 const direction = incoming ? 'Received' : 'Sent';
 $('#transaction-receipt').dataset.transactionId = transaction.id;
 $('#receipt-title').textContent = direction + ' receipt';
 const failed = transaction.status === 'failed';
 const icon = $('#receipt-icon');
 icon.replaceChildren(FatropayIcon(confirmed ? 'check' : failed ? 'alert' : 'clock'));
 icon.dataset.state = confirmed ? 'confirmed' : failed ? 'failed' : 'pending';
 $('#receipt-amount').textContent = transaction.amount + ' ' + transaction.currency;
 $('#receipt-status').textContent = confirmed ? direction + ' successfully' : ({broadcast:'Submitted · Awaiting network confirmation',prepared:'Saved · Checking submission',review:'Needs review',failed:'Network rejected the transfer'})[transaction.status] || transaction.status.replaceAll('_',' ');
 const details = $('#receipt-details');
 details.replaceChildren();
 for (const [label, value] of [
  ['Network', transaction.network_name], ['Date', new Date(transaction.created_at).toLocaleString()],
  ['From', transaction.source], ['To', transaction.destination],
  ['Reference', transaction.reference], ['Transaction hash', transaction.transaction_hash]
 ]) {
  if (!value) continue;
  const field = element('div'), detail = element('dd', value);
  if (['From', 'To', 'Transaction hash'].includes(label)) {
   const short = value.length > 19 ? value.slice(0,9) + '…' + value.slice(-7) : value;
   detail.className = 'receipt-address';
   const identifier = element('span',short), copy = element('button','Copy','receipt-copy secondary');
   identifier.title = value;
   copy.type = 'button';
   copy.setAttribute('aria-label','Copy ' + ({From:'sender address',To:'recipient address','Transaction hash':'transaction hash'})[label]);
   copy.onclick = async () => {
    try { await navigator.clipboard.writeText(value); copy.textContent = 'Copied'; }
    catch {
     identifier.textContent = value;
     copy.textContent = 'Try again';
    }
   };
   detail.replaceChildren(identifier,copy);
  }
  field.append(element('dt', label), detail);
  details.append(field);
 }
 const link = $('#receipt-explorer');
 link.hidden = !transaction.transaction_url;
 if (transaction.transaction_url) link.href = transaction.transaction_url;
 else link.removeAttribute('href');
 openWalletModal('transaction-receipt');
}
let transactionsLoading;
function loadWithdrawals(){
 return transactionsLoading ||= renderTransactions().finally(() => { transactionsLoading = undefined; });
}
async function renderTransactions(){
 const {data, wallet_history_unavailable} = await api('/wallet/transactions'), body = $('#withdrawal-history');
 const rows = data.map(transaction => {
  const incoming = transaction.direction === 'incoming';
  const row = element('li', null, 'transaction-list-item');
  const button = element('button', null, 'transaction-row');
  button.type = 'button';
  button.onclick = () => openTransactionReceipt(transaction);
  const icon = element('span', null, 'transaction-direction-icon');
  icon.dataset.direction = transaction.direction;
  icon.append(FatropayIcon(incoming ? 'arrow-down-left' : 'arrow-up-right'));
  const summary = element('span', null, 'transaction-row-summary');
  summary.append(element('strong', incoming ? 'Received' : 'Sent'),
   element('small', transaction.network_name + ' · ' + new Date(transaction.created_at).toLocaleDateString()));
  const amount = element('span', null, 'transaction-row-amount');
  amount.append(element('strong', tokenLabel(transaction.amount, transaction.currency, transaction.asset_id)),
   element('small', transaction.status.replaceAll('_', ' ')));
  button.append(icon, summary, amount, FatropayIcon('arrow-right'));
  row.append(button);
  if (!incoming && ['prepared','broadcast','review'].includes(transaction.status)) {
   const check = element('button', 'Check status', 'transaction-status-action secondary');
   check.type = 'button';
   check.onclick = () => refreshTransferHistory(check, transaction.id);
   row.append(check);
  }
  return row;
 });
 if (!rows.length || wallet_history_unavailable)
  rows.push(element('li', wallet_history_unavailable ? 'Some incoming activity is unavailable. Refresh to try again.' : 'No transactions yet.', 'transaction-empty'));
 body.replaceChildren(...rows);
}
async function refreshTransferHistory(button, id){
 const status=$('#transfer-message');button.disabled=true;status.textContent='Refreshing…';
 try{
  if(id) await api('/withdrawals/'+encodeURIComponent(id)+'/refresh',{method:'POST',body:'{}'});
  await loadWithdrawals();status.textContent='';
 }catch(error){status.textContent=error.message;}finally{button.disabled=false;}
}
$('#withdrawal-refresh').onclick=event=>refreshTransferHistory(event.currentTarget);

function closeWalletModal(dialog){
 if(dialog.id==='withdraw-modal'&&withdrawalSubmitting)return;
 dialog.close();
}
function openWalletModal(id){
 if(lockDialog.open)return;
 const dialog=$('#'+id);
 if(!dialog||dialog.open)return;
 const current=document.querySelector('dialog[open]');
 if(current?.id==='withdraw-modal'&&withdrawalSubmitting)return;
 current?.close();dialog.showModal();document.body.classList.add('modal-open');
 if(id==='withdraw-modal'){renderWithdrawalBalance();load().catch(error=>withdrawalMessage(error.message));}
}
function openWalletSwap(asset) {
 openWalletModal('swap-modal');
 if ($('#swap-modal').open) window.openAssetSwap?.(asset);
}
async function openInstantTransfer(draft) {
 openWalletModal('withdraw-modal');
 if (!$('#withdraw-modal').open) return;
 await load();
 if (!$('#withdraw-modal').open) return;
 const asset = $('#withdrawal-asset');
 if (![...asset.options].some(option => option.value === draft.asset_id && !option.disabled))
  throw Error('The source wallet for this asset is unavailable.');
 clearWithdrawalReview();
 swapFunding = undefined;
 $('#withdrawal-swap-order').hidden = true;
 asset.value = draft.asset_id;
 $('#withdrawal-destination').value = draft.destination;
 $('#withdrawal-unit').value = draft.unit;
 $('#withdrawal-amount').value = draft.amount;
 withdrawalEstimate();
 renderWithdrawalBalance();
 await reviewWithdrawal();
}
async function openSwapFunding(order) {
 openWalletModal('withdraw-modal');
 if (!$('#withdraw-modal').open) return;
 await load();
 if (!$('#withdraw-modal').open) return;
 const asset = $('#withdrawal-asset');
 if (![...asset.options].some(option => option.value === order.asset_id && !option.disabled))
   throw Error('Your source wallet is unavailable.');
 swapFunding = order;
 asset.value = order.asset_id;
 $('#withdrawal-destination').value = order.destination;
 $('#withdrawal-unit').value = 'token';
 $('#withdrawal-amount').value = order.amount;
 $('#withdrawal-swap-order').textContent = 'Funding ' + (order.provider || 'exchange') + ' order ' + order.id + '. ' +
   'The exchange pays ' + order.estimated + ' ' + order.symbol + ' to your Fatropay address once processed. Review and authorize by ' + new Date(order.fund_by).toLocaleTimeString() + '.';
 $('#withdrawal-swap-order').hidden = false;
 withdrawalEstimate();
 renderWithdrawalBalance();
 await reviewWithdrawal();
}
function openTokenTransfer(action, asset) {
 if (action === 'receive') {
  receiveAssetId = asset.id;
  receiveSymbol = asset.symbol;
  openWalletModal('receive-modal');
  renderReceive(lastWallet);
 } else {
  openWalletModal('withdraw-modal');
  if (!$('#withdraw-modal').open) return;
  const select = $('#withdrawal-asset');
  select.value = asset.id;
  select.dispatchEvent(new Event('input'));
  renderWithdrawalBalance();
 }
}
const profileForm = $('#account-profile-form');
const profileSave = $('#account-profile-save');
const profileStatus = $('#account-profile-status');
let profilePending = false;

$('#account-settings').addEventListener('click', async () => {
 if (profilePending) return;
 profilePending = profileSave.disabled = true;
 profileForm.reset();
 profileStatus.textContent = 'Loading account…';
 try {
  const profile = await api('/account/profile');
  $('#account-profile-name').value = profile.name;
  $('#account-profile-username').value = profile.username || '';
  $('#account-profile-email').value = profile.email;
  $('#account-qie-settings').hidden = lastWallet?.testnet !== false;
  renderLinkedQie(profile.qie_id);
  $('#account-qie-status').textContent = profile.qie_id ? 'Linked as ' + profile.qie_id + '.' : '';
  profileStatus.textContent = '';
  profileSave.disabled = false;
 } catch (error) { profileStatus.textContent = error.message; }
 finally { profilePending = false; }
});

profileForm.onsubmit = async event => {
 event.preventDefault();
 if (profilePending || profileSave.disabled) return;
 profilePending = profileSave.disabled = true;
 profileStatus.textContent = 'Saving…';
 try {
  const profile = await api('/account/profile', {method:'PATCH',body:JSON.stringify({name:$('#account-profile-name').value,username:$('#account-profile-username').value})});
  $('#account-profile-name').value = profile.name;
  $('#wallet-title').textContent = profile.name;
  profileStatus.textContent = 'Profile updated.';
 } catch (error) { profileStatus.textContent = error.message; }
 finally { profilePending = profileSave.disabled = false; }
};

function renderLinkedQie(name) {
 $('#account-qie-connected').textContent = name || '';
 $('#account-qie-connected').hidden = !name;
 $('#account-qie-button-label').textContent = name ? 'Manage QIE ID' : 'Connect QIE ID';
 $('#account-qie-disconnect').hidden = !name;
 $('#account-qie-link').hidden = Boolean(name);
}
const qiePanel = $('#account-qie-modal');
const qieStatus = $('#account-qie-status');
const qieConnect = $('#account-qie-link');
const qieDisconnect = $('#account-qie-disconnect');
function qieButtonsDisabled(disabled) { qieConnect.disabled = qieDisconnect.disabled = disabled; }
$('#account-qie-settings').addEventListener('click', async () => {
 qieButtonsDisabled(true);
 qieStatus.textContent = '';
 try { if (qiePanel.open) renderLinkedQie((await api('/account/qie-id')).qie_id); }
 catch (error) { qieStatus.textContent = error.message; }
 finally { qieButtonsDisabled(false); }
});

async function changeQieConnection(unlink) {
 if (qieConnect.disabled) return;
 qieButtonsDisabled(true);
 qieStatus.textContent = '';
 try {
  if (!await ensureTransactionPin()) return;
  if (!qiePanel.open) return;
  const authorized = await withTransactionPin( unlink ? 'Disconnect QIE ID from Fatropay' : 'Connect QIE ID to Fatropay', code =>
   api('/account/qie-id' + (unlink ? '' : '/authorize'), {method:unlink ? 'DELETE' : 'POST',body:JSON.stringify({pin:code})}));
  if (!authorized || !qiePanel.open) return;
  if (unlink) {
   renderLinkedQie(null);
   qieStatus.textContent = 'QIE ID disconnected.';
   return;
  }
  qieStatus.textContent = 'Waiting for your wallet…';
  const qie_proof = await signFatropayQieId('', 'link', async body => {
   const response = await fetch('/api/auth/qie/challenge', {method:'POST',
    headers:{'Content-Type':'application/json','X-Fatropay-Client':'dashboard'},body:JSON.stringify(body)});
   const result = await response.json();
   if (!response.ok) throw Error(result.error || 'Unable to start QIE ID verification');
   return result;
  });
  if (!qiePanel.open) return;
  qieStatus.textContent = 'Wallet signature received. Linking your QIE ID…';
  const result = await api('/account/qie-id', {method:'POST',body:JSON.stringify({qie_proof,grant:authorized.grant})});
  renderLinkedQie(result.qie_id);
  qieStatus.textContent = '';
 } catch (error) { qieStatus.textContent = error.message; }
 finally { qieButtonsDisabled(false); }
}
qieConnect.onclick = () => void changeQieConnection(false);
qieDisconnect.onclick = () => void changeQieConnection(true);

for (const trigger of document.querySelectorAll('[data-open-modal]')) trigger.addEventListener('click', () => {
 if(trigger.dataset.openModal === 'swap-modal') openWalletSwap();
 else openWalletModal(trigger.dataset.openModal);
 if (trigger.dataset.openModal === 'receive-modal') {
  receiveSymbol = null;
  if (lastWallet) renderReceive(lastWallet);
 }
});
for(const dialog of document.querySelectorAll('dialog.wallet-modal:not(.pin-dialog)')){
 dialog.querySelector('[data-close-modal]')?.addEventListener('click',()=>closeWalletModal(dialog));
 dialog.addEventListener('cancel',event=>{if(dialog.id==='withdraw-modal'&&withdrawalSubmitting)event.preventDefault();});
 dialog.addEventListener('click',event=>{if(event.target!==dialog)return;const rect=dialog.getBoundingClientRect();if(event.clientX<rect.left||event.clientX>rect.right||event.clientY<rect.top||event.clientY>rect.bottom)closeWalletModal(dialog);});
 dialog.addEventListener('close',()=>{
  if(!document.querySelector('dialog[open]'))document.body.classList.remove('modal-open');
  if(dialog.id==='withdraw-modal'){if(!withdrawalSubmitting)clearWithdrawalReview();}
 });
}
const selectWalletTab = FatropayAssets.bindTabs();
document.addEventListener('wallet-tab', event => {
 if (event.detail === 'transfers') void loadWithdrawals().catch(error => { $('#transfer-message').textContent = error.message; });
});
$('#view-transfers').onclick=()=>{if(withdrawalSubmitting)return;closeWalletModal($('#withdraw-modal'));selectWalletTab('transfers',true);};

let bitcoinPayment=null;
function openBitcoinCheck(payment){bitcoinPayment=payment.id;$('#bitcoin-check-address').textContent=payment.address;$('#bitcoin-txid').value='';$('#bitcoin-check-result').replaceChildren();openWalletModal('bitcoin-check-modal');}
$('#bitcoin-check-form').onsubmit=async event=>{
 event.preventDefault();if(!bitcoinPayment||$('#bitcoin-check-submit').disabled)return;
 const id=bitcoinPayment,panel=$('#bitcoin-check-result');$('#bitcoin-check-submit').disabled=true;panel.replaceChildren(element('p','Checking the transaction and address indexer…'));
 try{
  const result=await api('/payments/'+encodeURIComponent(id)+'/bitcoin-check',{method:'POST',body:JSON.stringify({txid:$('#bitcoin-txid').value.trim()})});
  if(bitcoinPayment!==id)return;panel.replaceChildren();
  if(result.received_btc!==undefined){panel.append(element('p',result.received_btc+' BTC sent to this address'),element('p',result.confirmations+' confirmations · '+result.required_confirmations+' required'),element('p','Recorded payment status: '+result.payment_status));}
  for(const check of result.checks){const row=element('p',null,check.ok?'':'token-error');row.append(FatropayIcon(check.ok?'check':'alert'),element('span',' '+check.stage.replaceAll('_',' ')+': '+(check.message||(check.ok?'Available':'Unavailable'))));panel.append(row);}
  const link=element('a','View transaction on mempool.space');link.href=result.transaction_url;link.target='_blank';link.rel='noopener noreferrer';panel.append(link);
  await load().catch(()=>{});
 }catch(error){panel.replaceChildren(element('p',error.message));}finally{$('#bitcoin-check-submit').disabled=false;}
};

function renderWithdrawalBalance(){
 const asset=lastWallet?.assets.find(a=>a.id===$('#withdrawal-asset').value),panel=$('#withdrawal-balance');
 $('#bitcoin-wallet-check').hidden=asset?.network!=='bitcoin';
 if(!asset){panel.textContent='Loading withdrawal balance…';return;}
 panel.replaceChildren(element('span','Total: '+(FatropayToken.hidden?'••••':asset.balance===null?'Unavailable':tokenLabel(asset.balance,asset.symbol,asset.id))),element('br'),element('span','Confirmed: '+(FatropayToken.hidden?'••••':asset.confirmed_balance===null?'Unavailable':tokenLabel(asset.confirmed_balance,asset.symbol,asset.id))),element('br'),element('span','Assigned wallet: '+(asset.address||'Unavailable')));
 if(['bitcoin','bitcoincash'].includes(asset.network))panel.append(element('br'),element('span',asset.confirmations_required+' confirmations required on incoming wallet transactions.'));
 if(asset.error)panel.append(element('br'),element('span',asset.error,'token-error'));
}
$('#withdrawal-asset').addEventListener('change',renderWithdrawalBalance);
async function checkBitcoinWallet(){
 const panel=$('#bitcoin-wallet-status');$('#bitcoin-wallet-refresh').disabled=true;panel.replaceChildren(element('p','Checking the live withdrawal wallet…'));
 try{
  const result=await api('/wallet/bitcoin-status');panel.replaceChildren(element('code',result.address,'recovery-address'),element('p','Total: '+result.balance+' BTC · Confirmed: '+result.confirmed_balance+' BTC'),element('p',result.required_confirmations+' confirmations required'));
  if(result.node_height!==null&&result.node_height!==undefined)panel.append(element('p','Bitcoin provider block height: '+result.node_height+(result.node_syncing?' · Synchronizing':'')));
  for(const output of result.outputs){const item=element('div',null,'payment-detail');item.append(element('p',output.amount+' BTC · '+output.confirmations+' confirmations'),element('p',output.reason));if(output.indexer_confirmations!==undefined&&output.indexer_confirmations!==output.confirmations)item.append(element('p','Address indexer reports '+output.indexer_confirmations+' confirmations; live node reports '+output.confirmations+'.'));const link=element('a','View this incoming transaction');link.href='https://mempool.space/tx/'+output.transaction_id;link.target='_blank';link.rel='noopener noreferrer';item.append(link);panel.append(item);}
  if(!result.outputs.length)panel.append(element('p','The provider currently reports no unspent outputs at this exact wallet address.'));
 }catch(error){panel.replaceChildren(element('p',error.message,'token-error'));}finally{$('#bitcoin-wallet-refresh').disabled=false;}
}
$('#bitcoin-wallet-check').onclick=()=>{openWalletModal('bitcoin-wallet-modal');void checkBitcoinWallet();};
$('#bitcoin-wallet-refresh').onclick=()=>void checkBitcoinWallet();
