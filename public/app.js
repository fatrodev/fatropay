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
async function api(path, options={}, readResponse) {
  if (lockDialog.open) throw Error('Unlock your wallet with your transaction PIN');
  if (options.method && !['GET','HEAD'].includes(options.method) && !await dashboardSession()) throw Error('Session expired');
  const response = await fetch('/api/v1' + path, {...options, headers:{'Content-Type':'application/json', 'X-CSRF-Token':csrf, ...options.headers}});
  checkLocked(response);
  const body = response.ok && readResponse ? await readResponse(response) : await response.json();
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
function sendChoices(wallet) {
  return wallet.assets.filter(asset => asset.configured !== false && asset.address &&
    (asset.available_balance ?? asset.confirmed_balance ?? asset.legacy_wallet?.available_balance) != null);
}
function updateWithdrawalAssets(wallet) {
  if ($('#withdraw-modal').open && !$('#send-asset-view').hidden) renderSendList(sendChoices(wallet));
  renderWithdrawalBalance();
}
function receiveChoices(wallet) {
  return wallet.assets.filter(asset => asset.configured && asset.address && (!receiveSymbol || asset.symbol === receiveSymbol));
}
const walletAssetGroup = { receive:'', send:'' };
function renderWalletAssetList(view, choices, onSelect, unavailable, activeCoin = walletAssetGroup[view]) {
  const list = $('#'+view+'-assets'), search = $('#'+view+'-search');
  search.hidden = Boolean(activeCoin);
  const rows = TokenPicker.coinRows(choices, search.value, activeCoin);
  const signature = JSON.stringify([activeCoin, rows.map(({networks})=>networks.map(asset=>asset.id))]);
  if (list.dataset.assets !== signature) {
    list.dataset.assets = signature;
    list.replaceChildren(...rows.map(({asset,networks}) => {
      const grouped = networks.length > 1;
      const row = element('li'), button = element('button',null,'wallet-asset-row token-network-row' + (grouped ? ' wallet-token-stack' : ''));
      const logo = element('img'), label = element('span');
      logo.src = asset.logo;
      logo.alt = '';
      logo.width = logo.height = 32;
      label.append(element('strong',asset.symbol), element('small', grouped ? networks.length + ' networks' : asset.network_name));
      button.type = 'button';
      button.dataset.asset = grouped ? asset.symbol : asset.id;
      const mark = grouped ? null : TokenPicker.networkMark(asset);
      if (mark) button.append(mark);
      button.append(logo,label,FatropayIcon('arrow-right'));
      button.onclick = () => {
        if (!grouped) return onSelect(asset);
        walletAssetGroup[view] = asset.symbol;
        search.value = '';
        if (view === 'send') renderSendList(sendChoices(lastWallet));
        else renderReceive(lastWallet);
        const heading = view === 'send' ? $('#withdraw-modal-title') : $('#receive-modal-title');
        heading.focus();
      };
      row.append(button);
      return row;
    }));
  }
  $('#'+view+'-assets-status').textContent = rows.length ? '' : choices.length ? 'No matching tokens.' : unavailable;
}
function renderReceiveList(choices) {
  renderWalletAssetList('receive', choices, asset => {
    receiveAssetId = asset.id;
    $('#receive-message').textContent = '';
    renderReceive(lastWallet);
    $('#receive-modal-title').focus();
    void refreshReceivingAsset();
  }, 'No receiving addresses are available.', receiveSymbol || walletAssetGroup.receive);
}
function renderSendList(choices) {
  const coin = walletAssetGroup.send;
  $('#withdrawal-back').hidden = !coin;
  $('#withdraw-modal-title').textContent = coin ? 'Send ' + coin : 'Send crypto';
  renderWalletAssetList('send', choices, asset => selectSendAsset(asset.id), 'No sending wallets are available.');
}
function renderReceive(wallet) {
  const choices = receiveChoices(wallet);
  const selected = choices.find(asset => asset.id === receiveAssetId);
  const network = selected && wallet.wallets.find(n => n.id === selected.network);
  const showAddress = Boolean(selected && network);
  $('#receive-asset-view').hidden = showAddress;
  $('#receive-address-view').hidden = !showAddress;
  const coin = selected?.symbol || receiveSymbol || walletAssetGroup.receive;
  $('#receive-back').hidden = !showAddress && !coin;
  $('#receive-modal-title').textContent = coin ? 'Receive ' + coin : 'Receive crypto';
  walletAddress = showAddress ? selected.address : '';
  if (!showAddress) {
    receiveAssetId = '';
    if ($('#receive-modal').open) renderReceiveList(choices);
    return;
  }
  $('#wallet-address').textContent = walletAddress || 'Receiving address unavailable.';
  $('#receive-network-note').textContent = 'Send only '+selected.symbol+' on '+network.name+' to this address.';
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
  const balance = selected?.available_balance ?? selected?.confirmed_balance;
  const receiveBalance = $('#receive-balance');
  receiveBalance.hidden = balance == null;
  if (!receiveBalance.hidden) {
    const value = 'Available balance ' + (FatropayToken.hidden ? '••••' : tokenLabel(balance,selected.symbol,selected.id));
    if (receiveBalance.textContent !== value) receiveBalance.textContent = value;
  }
  $('#copy-address').disabled = !walletAddress;
  $('#wallet-explorer').hidden = !walletAddress;
  if (walletAddress) $('#wallet-explorer').href = network.explorer + walletAddress;
  $('#gas-note').textContent = !network ? '' : ['bitcoin','bitcoincash'].includes(network.id) ? 'Sweep fees are deducted from the payment in ' + network.native_symbol + '. Use only ' + network.name + ' for this address.' :
    network.id === 'solana' ? 'Keep SOL here for SPL token transaction fees and associated token account rent.' : 'Keep ' + network.native_symbol + ' on ' + network.name + ' here for token settlement gas. Gas top-ups are sent automatically from this wallet.';
}
let receiveRefresh;
async function refreshReceivingAsset() {
  const assetId = receiveAssetId;
  if (!assetId || !lastWallet || receiveRefresh) return;
  receiveRefresh = true;
  const walletAtRequest = lastWallet;
  try {
    const result = await api('/wallet/receive-balance/' + encodeURIComponent(assetId));
    if (!$('#receive-modal').open || receiveAssetId !== assetId || lastWallet !== walletAtRequest) return;
    const asset = lastWallet?.assets.find(item => item.id === assetId);
    if (!asset || (asset.balance === result.balance && asset.available_balance === result.available_balance)) return;
    Object.assign(asset,result,{error:null});
    asset.reference_value_usd = Number.isFinite(asset.price_usd) ? Number(asset.balance)*asset.price_usd : null;
    lastWallet.valuation_complete = lastWallet.assets.every(item => item.reference_value_usd !== null);
    lastWallet.reference_total_usd = lastWallet.valuation_complete
      ? lastWallet.assets.reduce((total,item) => total+item.reference_value_usd,0) : null;
    renderWallet(lastWallet);
  } catch {} finally { receiveRefresh = false; }
}
$('#receive-search').oninput = () => { if(lastWallet)renderReceiveList(receiveChoices(lastWallet)); };
$('#receive-back').onclick = () => {
 const previous = receiveAssetId || walletAssetGroup.receive;
 if ((!receiveAssetId && receiveSymbol) || (receiveSymbol && receiveChoices(lastWallet).length <= 1)) {
  closeWalletModal($('#receive-modal'));
  $('#token-receive')?.focus();
  return;
 }
 if (!receiveAssetId) walletAssetGroup.receive = '';
 receiveAssetId = '';
 $('#receive-message').textContent = '';
 renderReceive(lastWallet);
 const options = [...$('#receive-assets').querySelectorAll('button')];
 (options.find(button=>button.dataset.asset===previous) || options[0] || $('#receive-modal-title')).focus();
};
function tokenLabel(amount, symbol, assetId) {
  const price = lastWallet?.assets.find(asset => asset.id === assetId)?.price_usd;
  return FatropayAmount.label(amount,{symbol,price})+' '+symbol;
}
function merchantPaymentStatus(payment) {
  if (['paid', 'late_payment'].includes(payment.checkout_status) ||
      ['paid', 'sweeping', 'swept', 'sweep_failed'].includes(payment.status)) return 'complete';
  return ['expired','cancelled'].includes(payment.checkout_status || payment.status) ? 'expired' : 'funding';
}

const paymentLabels = { complete:'Complete', expired:'Expired', funding:'Funding' };
const merchantPaymentDialog = $('#merchant-payment-details');

function paymentLinkActions(payment, status) {
  const copy = element('button');
  copy.type = 'button';
  copy.title = 'Copy payment link';
  copy.setAttribute('aria-label', copy.title);
  copy.append(FatropayIcon('clipboard'));
  copy.onclick = async () => {
    try {
      await navigator.clipboard.writeText(new URL(payment.checkout_url, location.origin).href);
      status.textContent = 'Payment link copied.';
    } catch {
      status.textContent = 'Could not copy the link. Open the payment page to copy its address.';
    }
  };
  const checkout = element('a', null, 'activity-primary');
  checkout.href = payment.checkout_url;
  checkout.title = 'Open payment link';
  checkout.setAttribute('aria-label', checkout.title);
  checkout.append(FatropayIcon('arrow-up-right'));
  return [copy, checkout];
}

function renderMerchantPaymentDetails(payment) {
  const state = merchantPaymentStatus(payment);
  $('#merchant-payment-total').textContent = payment.amount + ' ' + payment.currency;
  const badge = $('#merchant-payment-state');
  badge.className = 'status-pill status-' + state;
  badge.textContent = state === 'complete' ? 'Complete · Payment received' : paymentLabels[state];
  const date = value => value ? new Date(value).toLocaleString() : '';
  const fields = [
    ['Reference', payment.reference], ['Payment ID', payment.id],
    ['Network', payment.network_name], ['Deposit address', payment.address], ['Fiber payment hash', payment.payment_hash],
    ['Receiving wallet', payment.settlement_wallet],
    ['Platform fee', payment.platform_fee == null ? '' : payment.platform_fee + ' ' + payment.currency + (Number.isInteger(payment.fee_bps) ? ' (' + payment.fee_bps / 100 + '%)' : '')],
    ['Created', date(payment.created_at)], ['Expires', date(payment.expires_at)],
  ];
  $('#merchant-payment-fields').replaceChildren(...fields.filter(([,value]) => value)
    .flatMap(([label,value]) => [element('dt', label), element('dd', value)]));
}

function openMerchantPayment(payment) {
  merchantPaymentDialog.dataset.paymentId = payment.id;
  renderMerchantPaymentDetails(payment);
  const status = $('#merchant-payment-details-status');
  status.textContent = '';
  $('#merchant-payment-details-actions').replaceChildren(...paymentLinkActions(payment, status));
  if (payment.kind==='hold' && ['open','received'].includes(payment.status)) {
    for (const action of payment.status==='received' ? ['settle','cancel'] : ['cancel']) {
      const button = element('button',action==='settle' ? 'Settle payment' : 'Cancel hold','secondary');
      button.type = 'button';
      button.onclick = async () => {
        if (!confirm(action==='settle' ? 'Settle this held payment?' : 'Cancel this payment hold?')) return;
        button.disabled = true;
        try {
          await api('/fiber-checkout/'+payment.id+'/resolve',{method:'POST',body:JSON.stringify({action})});
          status.textContent = action==='settle' ? 'Payment settled.' : 'Payment hold canceled.';
          await loadPayments();
          button.closest('dialog').close();
        } catch (error) { status.textContent = error.message; }
        finally { button.disabled = false; }
      };
      $('#merchant-payment-details-actions').append(button);
    }
  }
  openWalletModal('merchant-payment-details');
}

function renderPayments(payments) {
  $('#payment-count').textContent = payments.length + (payments.length === 1 ? ' payment' : ' payments');
  const activePayment = merchantPaymentDialog.open && payments.find(payment => payment.id === merchantPaymentDialog.dataset.paymentId);
  if (activePayment) renderMerchantPaymentDetails(activePayment);
  $('#rows').replaceChildren(...(payments.length ? payments.map(payment => {
    const state = merchantPaymentStatus(payment);
    const row = element('li', null, 'merchant-activity-card');
    const summary = element('button', null, 'merchant-activity-summary');
    summary.type = 'button';
    summary.setAttribute('aria-haspopup', 'dialog');
    summary.setAttribute('aria-controls', 'merchant-payment-details');
    summary.onclick = () => openMerchantPayment(payment);
    const identity = element('span', null, 'merchant-activity-identity');
    identity.append(element('strong', payment.reference || payment.id), element('small', payment.network_name));
    const value = element('span', null, 'merchant-activity-value');
    value.append(element('strong', tokenLabel(payment.amount,payment.currency,payment.asset_id)),
      element('span', paymentLabels[state], 'status-pill status-' + state));
    summary.append(identity, value);
    const actions = element('div', null, 'activity-controls payment-link-actions merchant-activity-actions');
    actions.append(...paymentLinkActions(payment, $('#payment-link-status')));
    row.append(summary, actions);
    return row;
  }) : [element('li', 'No payments yet. Use Create payment to get started.', 'transaction-empty')]));
  paymentsLoaded = true;
}

let paymentsLoaded = false;
function showActivityState(list, text, loading = false) {
  const row = element('li', text, loading ? 'wallet-list-loading' : 'transaction-empty');
  row.setAttribute('role', 'status');
  list.replaceChildren(row);
}

let paymentsLoading;
function loadPayments() {
  if (paymentsLoading) return paymentsLoading;
  if (!paymentsLoaded) showActivityState($('#rows'), 'Loading payments…', true);
  paymentsLoading = Promise.all([
    api('/payments'),
    api('/fiber-checkout').catch(()=>null)
  ]).then(([payments,fiber])=>{
    $('#fiber-payment-choice').hidden = !fiber?.enabled;
    if (!fiber?.enabled) showFiberPaymentMethod(false);
    renderPayments([...payments.data,...(fiber?.data || [])].sort((a,b)=>String(b.created_at||'').localeCompare(String(a.created_at||''))));
  }).catch(error => {
    if (!paymentsLoaded) showActivityState($('#rows'), 'Could not load payments. Pull down to retry.');
    throw error;
  }).finally(() => { paymentsLoading = undefined; });
  return paymentsLoading;
}

function showFiberPaymentMethod(fiber) {
  $('#payment-crypto-fields').hidden = fiber;
  $('#payment-fiber-fields').hidden = !fiber;
  $('#payment-method-fiber').setAttribute('aria-pressed',String(fiber));
  $('#payment-method-crypto').setAttribute('aria-pressed',String(!fiber));
}
for (const [id,fiber] of [['#payment-method-crypto',false],['#payment-method-fiber',true]]) {
  $(id).onclick = () => {
    $('#payment-result').replaceChildren();
    $('#payment-message').textContent = '';
    showFiberPaymentMethod(fiber);
  };
}
let fiberDraft;
function showFulfillmentFields() {
  $('#fiber-credit-fields').hidden = $('#fiber-kind').value !== 'credits';
  $('#fiber-download-fields').hidden = $('#fiber-kind').value !== 'download';
}
$('#fiber-kind').onchange = showFulfillmentFields;
$('#create-fiber-payment').onsubmit = async event => {
  event.preventDefault();
  const form = event.currentTarget, button = event.submitter;
  if (button.disabled) return;
  button.disabled = true;
  const details = {reference:$('#fiber-order-reference').value.trim(),amount:$('#fiber-order-amount').value};
  const status = $('#payment-message');
  try {
    details.kind = $('#fiber-kind').value;
    if (details.kind==='credits') details.quantity = Number($('#fiber-credit-quantity').value);
    if (details.kind==='download') {
      const file = $('#fiber-product-file').files[0];
      if (!file?.size || file.size > 256*1024) throw Error('Choose a file up to 256 KB.');
      details.filename = file.name;
      const bytes = new Uint8Array(await file.arrayBuffer());
      let binary = '';
      for (const byte of bytes) binary += String.fromCharCode(byte);
      details.file = btoa(binary);
    }
  } catch (error) {
    status.textContent = error.message;
    button.disabled = false;
    return;
  }
  const body = JSON.stringify(details);
  if (fiberDraft?.body !== body) fiberDraft = {body,key:crypto.randomUUID()};
  status.textContent = 'Creating Fiber invoice…';
  try {
    const payment = await api('/fiber-checkout',{method:'POST',body,headers:{'Idempotency-Key':fiberDraft.key}});
    const link = element('a','Open Fiber payment link','checkout-link');
    link.href = payment.checkout_url;
    $('#payment-result').replaceChildren(link,...paymentLinkActions(payment,status).slice(0,1));
    status.textContent = 'Fiber payment link ready.';
    fiberDraft = undefined;
    form.reset();
    showFulfillmentFields();
    void loadPayments().catch(()=>{});
  } catch (error) { status.textContent = error.message; }
  finally {button.disabled = false;}
};

function load() {
  if (loading) return loading;
  loading = Promise.allSettled([
    api('/wallet').then(renderWallet).catch(error => {
      if (!lastWallet) $('#assets').replaceChildren(element('p', 'Could not load assets. Pull down to retry.', 'muted'));
      throw error;
    }),
    loadPayments(),
  ]).then(results => {
    const failed = results.find(result => result.status === 'rejected');
    if (failed) throw failed.reason;
  }).finally(() => { loading = null; });
  return loading;
}
async function run(fn) {
  try { message('Working…'); await fn(); message(''); }
  catch (error) { message(error.message); }
}
$('#copy-address').onclick = () => run(async () => { await navigator.clipboard.writeText(walletAddress); $('#copy-address').textContent = 'Copied'; setTimeout(() => { $('#copy-address').textContent = 'Copy address'; }, 2000); });
$('#logout').onclick = () => {
  if (!confirm('Sign out of Fatropay?')) return;
  return run(async () => {
    const response = await fetch('/api/auth/logout', {method:'POST', headers:{'Content-Type':'application/json', 'X-Fatropay-Client':'dashboard', 'X-CSRF-Token':csrf}, body:'{}'});
    if (!response.ok) throw Error('Could not sign out');
    location.assign('/login');
  });
};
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
  $('#api-key').textContent = body.api_key;
  $('#api-key-copy-status').textContent = '';
  $('#api-key-result').hidden = false;
});
$('#copy-api-key').onclick = async () => {
  const key = $('#api-key').textContent;
  if (!key) return;
  const status = $('#api-key-copy-status');
  try {
    await navigator.clipboard.writeText(key);
    status.textContent = 'API key copied.';
  } catch {
    status.textContent = 'Copy unavailable. Select and copy the key above.';
  }
};
let webhookLoading=false;
async function loadWebhooks(){
  if(webhookLoading)return;webhookLoading=true;
  try{
    const [settings,deliveries,checkoutSettings]=await Promise.all([api('/webhooks'),api('/webhooks/deliveries'),api('/checkout-settings')]);
    if(document.activeElement!==$('#checkout-success-url'))$('#checkout-success-url').value=checkoutSettings.success_url||'';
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
$('#checkout-success-form').onsubmit=async event=>{
  event.preventDefault();
  const button=event.currentTarget.querySelector('button'), message=$('#checkout-success-message');
  button.disabled=true;
  try{
    const result=await api('/checkout-settings',{method:'PUT',body:JSON.stringify({success_url:$('#checkout-success-url').value.trim()})});
    $('#checkout-success-url').value=result.success_url||'';
    message.textContent=result.success_url?'Redirect saved.':'Fatropay confirmation page restored.';
  }catch(error){message.textContent=error.message;}
  finally{button.disabled=false;}
};
$('#webhook-form').onsubmit=event=>{
  event.preventDefault();if($('#webhook-save').disabled)return;
  webhookRun(async()=>{$('#webhook-save').disabled=true;try{const settings=await api('/webhooks',{method:'PUT',body:JSON.stringify({url:$('#webhook-url').value,enabled:$('#webhook-enabled').checked})});showWebhookSecret(settings);await loadWebhooks();}finally{$('#webhook-save').disabled=false;}},'Webhook settings saved.');
};
$('#webhook-test').onclick=()=>webhookRun(async()=>{await api('/webhooks/test',{method:'POST',body:'{}'});await loadWebhooks();},'Test event queued. Refresh the delivery log to see its result.');
$('#webhook-rotate').onclick=()=>{if(!confirm('Rotate the signing secret? Update your receiver afterward. Outstanding deliveries will be cancelled; replay them once your receiver is ready.'))return;webhookRun(async()=>{showWebhookSecret(await api('/webhooks/rotate-secret',{method:'POST',body:'{}'}));await loadWebhooks();},'Signing secret rotated. Update your receiver before replaying events.');};
$('#webhook-refresh').onclick=()=>webhookRun(loadWebhooks);
const dismissWalletPull = bindWalletPull({
  refresh: () => Promise.all([load(), $('#panel-transfers').hidden ? null : loadWithdrawals()]),
  onError: error => message(error.message),
  exclude: '#token-page, .table-wrap, input, select, textarea',
});
$('#token-page').addEventListener('wallet:token-open', dismissWalletPull);
const allowAllPaymentTokens = $('#payment-allow-all'), choosePaymentTokens = $('#payment-choose-tokens');
const paymentTokenList = $('#payment-token-list'), paymentTokensStatus = $('#payment-tokens-status');
let paymentRegistry, paymentCatalog=[], paymentCoin='';
let paymentFeePolicy;
const selectedPaymentTokens = new Set();
function paymentAmountCents(value) {
  const amount = value.trim();
  if (!/^[0-9]+(?:\.[0-9]{1,2})?$/.test(amount)) return null;
  const [whole, fraction = ''] = amount.split('.');
  return BigInt(whole) * 100n + BigInt(fraction.padEnd(2, '0'));
}
function showPaymentFeePreview() {
  const cents = paymentAmountCents($('#amount').value);
  const base = paymentFeePolicy?.fee_bps;
  const minimum = paymentFeePolicy?.minimum_fee_usd_cents || 0;
  const preview = $('#payment-fee-preview');
  if (!Number.isInteger(base) || cents === null || cents < 100n || cents > 100000000n) {
    preview.textContent = '';
    return;
  }
  const threshold = (BigInt(minimum) * 10000n + cents - 1n) / cents;
  const rate = Math.max(base, Number(threshold));
  preview.textContent = 'Platform fee: ' + rate / 100 + '% deducted from your proceeds. Network fees are separate.';
}
$('#amount').addEventListener('input', showPaymentFeePreview);

function loadPaymentRegistry() {
  return paymentRegistry ||= api('/assets').then(registry => {
    renderPaymentTokens(registry.data);
    paymentFeePolicy = registry;
    showPaymentFeePreview();
    $('#payment-window').textContent = 'Each payment page has a ' + registry.checkout_duration_minutes + '-minute payment window.';
    return registry;
  }).catch(error => {
    paymentRegistry = undefined;
    paymentTokensStatus.textContent = error.message;
    throw error;
  });
}
function setPaymentTokenMode(all) {
  allowAllPaymentTokens.setAttribute('aria-pressed', String(all));
  choosePaymentTokens.setAttribute('aria-pressed', String(!all));
  $('#payment-token-panel').hidden = all;
  if (!all) void loadPaymentRegistry().catch(() => {});
}
allowAllPaymentTokens.onclick = () => setPaymentTokenMode(true);
choosePaymentTokens.onclick = () => setPaymentTokenMode(false);
function renderPaymentTokens(assets) {
  paymentCatalog = assets.filter(asset => asset.enabled !== false);
  paymentAssets = paymentCatalog.map(asset => asset.id);
  renderPaymentTokenChoices();
}
function renderPaymentTokenChoices() {
  const back = $('#payment-token-back');
  back.hidden = !paymentCoin;
  paymentTokensStatus.textContent = paymentCatalog.length ? '' : 'No supported tokens are available.';
  paymentTokenList.replaceChildren(...TokenPicker.coinRows(paymentCatalog, '', paymentCoin).map(({asset,networks}) => {
    const grouped = networks.length > 1;
    const row = element(grouped ? 'button' : 'label',null,'payment-token-option token-network-row' + (grouped ? ' wallet-token-stack' : ''));
    const logo = element('img'), name = element('span');
    logo.src = asset.logo;
    logo.alt = '';
    logo.width = logo.height = 24;
    if (grouped) {
      row.type = 'button';
      const count = networks.filter(entry => selectedPaymentTokens.has(entry.id)).length;
      name.textContent = asset.symbol + ' · ' + networks.length + ' networks' + (count ? ' · ' + count + ' selected' : '');
      row.append(logo, name, FatropayIcon('arrow-right'));
      row.onclick = () => {
        paymentCoin = asset.symbol;
        renderPaymentTokenChoices();
        back.focus();
      };
    } else {
      const checkbox = element('input');
      checkbox.type = 'checkbox';
      checkbox.value = asset.id;
      checkbox.checked = selectedPaymentTokens.has(asset.id);
      checkbox.onchange = () => checkbox.checked ? selectedPaymentTokens.add(asset.id) : selectedPaymentTokens.delete(asset.id);
      name.textContent = asset.symbol + ' · ' + asset.network_name;
      const mark = TokenPicker.networkMark(asset);
      if (mark) row.append(mark);
      row.append(checkbox, logo, name);
    }
    return row;
  }));
}
$('#payment-token-back').onclick = () => {
  paymentCoin = '';
  renderPaymentTokenChoices();
  choosePaymentTokens.focus();
};
$('#create').onsubmit = async event => {
  event.preventDefault();
  if ($('#create-button').disabled) return;
  return run(async () => {
    $('#create-button').disabled = true;
    try {
      const cents = paymentAmountCents($('#amount').value);
      if (cents === null) throw Error('Enter a USD amount with up to two decimal places.');
      if(cents<100n||cents>100000000n)throw Error('Enter a USD amount between $1 and $1,000,000.');
      await loadPaymentRegistry();
      const accepted = allowAllPaymentTokens.getAttribute('aria-pressed') === 'true' ? paymentAssets :
        paymentAssets.filter(id => selectedPaymentTokens.has(id));
      if (!accepted.length) throw Error('Choose at least one token and network.');
      const signature=JSON.stringify({usd_cents:Number(cents),reference:$('#reference').value,allowed_asset_ids:accepted});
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
  void loadPaymentRegistry().catch(() => {});
  const merchant = await api('/merchant');
  $('#wallet-title').textContent = merchant.name;
  const initialLoad = Promise.all([load(),loadWebhooks()]);
  async function refreshActivity() {
    if (document.hidden) return;
    try {
      if (!$('#panel-payments').hidden) await loadPayments();
    } catch (error) { message(error.message); }
  }
  setInterval(refreshActivity, 12000);
  setInterval(() => {
    if (document.hidden || lockDialog.open) return;
    if (!$('#panel-transfers').hidden) void loadWithdrawals().catch(error => message(error.message));
    else if (!$('#panel-assets').hidden && $('#token-page').hidden && !document.querySelector('dialog[open]'))
      load().catch(error => message(error.message));
  }, 60_000);
  setInterval(() => { if (!document.hidden && !lockDialog.open && $('#receive-modal').open) void refreshReceivingAsset(); }, 5000);
  document.addEventListener('visibilitychange', refreshActivity);
  await initialLoad;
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
let withdrawalQuote=null,withdrawalSubmitting=false, swapFunding, sendDraftAsset='';
const withdrawalMessage=text=>{$('#withdrawal-message').textContent=text;};
function clearWithdrawalReview(){
 withdrawalQuote=null;
 $('#withdrawal-quote').hidden=true;
 const selected = Boolean($('#withdrawal-asset').value);
 $('#withdrawal-form').hidden=!selected;
 $('#send-asset-view').hidden=selected;
 $('#withdrawal-back').hidden=!selected;
 $('#view-transfers').hidden=selected;
 $('#withdraw-modal-title').textContent='Send crypto';
}
function withdrawalEstimate(){
 const amount = $('#withdrawal-amount'), unit = $('#withdrawal-unit'), inUsd = unit.value === 'usd';
 const asset = lastWallet?.assets.find(value => value.id === $('#withdrawal-asset').value);
 const symbol = asset?.symbol || 'Token';
 $('#withdrawal-unit-symbol').textContent = inUsd ? 'USD' : symbol;
 unit.setAttribute('aria-label', 'Switch amount to ' + (inUsd ? symbol : 'USD'));
 const price = asset?.price_usd, value = Number(amount.value);
 $('#withdrawal-amount-label').textContent = inUsd ? 'Amount in USD' : 'Amount';
 if (inUsd) amount.pattern = '[0-9]{1,10}([.][0-9]{1,2})?';
 else amount.removeAttribute('pattern');
 const estimate = value > 0 && price > 0 ? (inUsd ? value / price : value * price) : NaN;
 const hint = Number.isFinite(estimate) ? (inUsd ? '≈ ' + FatropayAmount.label(String(estimate),{symbol:asset.symbol,price}) + ' ' + asset.symbol : '≈ ' + usd(estimate))
   : inUsd && !(price > 0) ? 'USD estimate unavailable. A current price is required to review.'
   : 'Network fee shown before you send.';
 $('#withdrawal-value').textContent = hint;
}
let recipientCheckTimer, recipientCheckKey;
function validateWithdrawalRecipient(){
 const field=$('#withdrawal-destination'), status=$('#withdrawal-address-status');
 const destination=field.value.trim(), asset_id=$('#withdrawal-asset').value;
 const key=JSON.stringify([asset_id,destination]);
 if(key===recipientCheckKey)return;
 recipientCheckKey=key;
 clearTimeout(recipientCheckTimer);
 field.setCustomValidity('');
 field.removeAttribute('aria-invalid');
 status.textContent='';
 if(!destination||!asset_id||!$('#withdraw-modal').open){recipientCheckKey=undefined;return;}
 recipientCheckTimer=setTimeout(async()=>{
  try{
   const response=await fetch('/api/v1/withdrawals/validate-recipient',{
    method:'POST', headers:{'Content-Type':'application/json','X-CSRF-Token':csrf},
    body:JSON.stringify({asset_id,destination})
   });
   const body=await response.json();
   if(recipientCheckKey!==key||!$('#withdraw-modal').open)return;
   if(response.ok)status.textContent='Address format verified.';
   else if(response.status===400){
    const asset=lastWallet?.assets.find(candidate=>candidate.id===asset_id);
    const error=body.error==='Use the recipient wallet address, not the token contract'
     ? body.error
     : asset ? 'This is not a valid '+asset.symbol+' address on '+asset.network_name+'.'
     : 'Enter a valid address for the selected network.';
    field.setCustomValidity(error);
    field.setAttribute('aria-invalid','true');
    status.textContent=error;
   }
  }catch{/* Transfer review still validates the recipient. */}
 },450);
}
for(const id of ['withdrawal-destination','withdrawal-amount'])$('#'+id).addEventListener('input',()=>{
 if(!withdrawalSubmitting)clearWithdrawalReview();
 if(id!=='withdrawal-amount')validateWithdrawalRecipient();
 if(swapFunding) { swapFunding = undefined; $('#withdrawal-swap-order').hidden = true; }
 withdrawalEstimate();
});
$('#withdrawal-unit').onclick=event=>{
 const unit=event.currentTarget, amount=$('#withdrawal-amount');
 const asset=lastWallet?.assets.find(value=>value.id===$('#withdrawal-asset').value);
 const toUsd=unit.value!=='usd', price=asset?.price_usd, current=Number(amount.value);
 const converted=toUsd ? current*price : current/price;
 const digits=toUsd ? 2 : (asset?.decimals ?? 8);
 const formatted=current>0 && price>0 && Number.isFinite(converted)
  ? new Intl.NumberFormat('en-US',{useGrouping:false, maximumFractionDigits:digits}).format(converted)
  : '';
 unit.value=toUsd?'usd':'token';
 amount.value=Number(formatted)>0?formatted:'';
 amount.dispatchEvent(new Event('input'));
};
$('#withdraw-modal').addEventListener('close',()=>{
 clearTimeout(recipientCheckTimer);
 recipientCheckKey=undefined;
 clearWithdrawalReview();
 swapFunding=undefined;
 $('#withdrawal-swap-order').hidden=true;
});
$('#withdrawal-cancel').onclick=()=>{
 if(withdrawalSubmitting)return;
 clearWithdrawalReview();
 withdrawalMessage('');
 $('#withdrawal-review').focus();
};
$('#withdrawal-paste').onclick=async()=>{
 try{
  const text=(await navigator.clipboard.readText()).trim(), recipient=$('#withdrawal-destination');
  if(!text || text.length>recipient.maxLength || /\s/.test(text))throw Error('Copy a wallet address before pasting.');
  recipient.value=text;
  recipient.dispatchEvent(new Event('input'));
  withdrawalMessage('');
  recipient.focus();
 }catch(error){
  withdrawalMessage(error.name==='Error'?error.message:'Paste the wallet address directly into the field.');
 }
};
async function reviewWithdrawal(sendAll=false){
 if(withdrawalSubmitting||$('#withdrawal-review').disabled)return;
 if(!sendChoices(lastWallet || {assets:[]}).some(asset=>asset.id===$('#withdrawal-asset').value)){
  withdrawalMessage('Choose an available token and network.');
  return;
 }
 if(!$('#withdrawal-destination').reportValidity())return;
 clearWithdrawalReview();$('#withdrawal-review').disabled=true;$('#withdrawal-send-all').disabled=true;withdrawalMessage('Checking your balance and network fees…');
 try{
  if (!await ensureTransactionPin() || !$('#withdraw-modal').open || $('#withdrawal-form').hidden) return;
  const asset_id=$('#withdrawal-asset').value,amount=$('#withdrawal-amount').value,recipient=$('#withdrawal-destination').value,destination=recipient.trim(),unit=$('#withdrawal-unit').value;
  const value=sendAll?{send_all:true}:unit==='usd'?{usd_amount:amount}:{amount};
  const source=$('#send-source').value;
  const source_address=source==='legacy'?lastWallet.assets.find(asset=>asset.id===asset_id)?.legacy_wallet?.address:undefined;
  if(source==='legacy'&&!source_address)throw Error('The previous wallet is unavailable.');
  const quote=await api('/withdrawals/quote',{method:'POST',body:JSON.stringify({asset_id,destination,source_address,...value,funding_ticket:swapFunding?.funding_ticket})});
  if(!$('#withdraw-modal').open)return;
  if(asset_id!==$('#withdrawal-asset').value||amount!==$('#withdrawal-amount').value||recipient!==$('#withdrawal-destination').value||unit!==$('#withdrawal-unit').value||source!==$('#send-source').value){withdrawalMessage('Details changed. Review the updated withdrawal.');return;}
  if(sendAll){$('#withdrawal-unit').value='token';$('#withdrawal-amount').value=quote.amount;withdrawalEstimate();}
  withdrawalQuote=quote;
  $('#withdrawal-review-amount').textContent=quote.amount+' '+quote.currency;
  const quoteDetails = [
   ['Network',quote.network_name], ['To',quote.destination], ['From',quote.source],
   ...(quote.usd_amount?[['Quoted USD value',usd(Number(quote.usd_amount))]]:[]),
   ['Maximum network fee',quote.maximum_network_fee+' '+quote.fee_currency],
   ...(Number(quote.account_rent)>0?[['Recipient account rent',quote.account_rent+' '+quote.fee_currency]]:[]),
   ['Maximum native-coin debit',quote.maximum_native_debit+' '+quote.fee_currency],
   ['Quote expires',new Date(quote.expires_at).toLocaleTimeString()],
   ...(quote.payout_contract?[['QIE payout contract',quote.payout_contract]]:[])
  ];
  $('#withdrawal-summary').replaceChildren(...quoteDetails.map(([label,value])=>{
   const row=element('div');
   row.append(element('dt',label),element('dd',value));
   return row;
  }));
  $('#withdrawal-form').hidden=true;
  $('#view-transfers').hidden=true;
  $('#withdrawal-quote').hidden=false;
  $('#withdraw-modal-title').textContent='Review transfer';
  withdrawalMessage('');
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
 withdrawalMessage('Authorize your transfer to continue.');
 let result;
 try{
  const submit = data => {
  if(swapFunding && Date.now() >= swapFunding.fund_by) throw Error('The exchange order expired. Cancel and get a new swap quote.');
  $('#transaction-pin-prompt-status').textContent = 'Sending…';
  withdrawalMessage('Sending…');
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
let transferWatcher=0;
async function watchTransfer(id){
 const watcher=++transferWatcher;
 for(let attempt=0;attempt<20;attempt++){
  await new Promise(resolve=>setTimeout(resolve,attempt<2?2000:attempt<6?4000:8000));
  const receipt=$('#transaction-receipt');
  if(watcher!==transferWatcher||!receipt.open||receipt.dataset.transactionId!==id||lockDialog.open)return;
  if(document.hidden)continue;
  try{
   const transaction=await api('/withdrawals/'+encodeURIComponent(id)+'/refresh',{method:'POST',body:'{}'});
   if(watcher!==transferWatcher||!receipt.open||receipt.dataset.transactionId!==id||lockDialog.open)return;
   openTransactionReceipt({...transaction,direction:'outgoing'});
   if(!['broadcast','prepared'].includes(transaction.status)){void loadWithdrawals().catch(()=>{});return;}
  }catch{}
 }
}
function walletTransactionStatus(transaction) {
 const incoming = transaction.direction === 'incoming';
 const confirmed = ['confirmed','settled','paid'].includes(transaction.status);
 const included = transaction.status === 'broadcast' ? transaction.confirmation_progress?.count > 0 : transaction.included;
 if (confirmed || included) return incoming ? 'Received' : 'Sent';
 return ({broadcast:'Sending',prepared:'Sending',confirming:'Receiving',review:'Needs review',failed:'Failed'})[transaction.status] ||
  transaction.status.replaceAll('_',' ');
}

function openTransactionReceipt(transaction) {
 const incoming = transaction.direction === 'incoming';
 const status = walletTransactionStatus(transaction);
 const received = status === 'Received', sent = status === 'Sent';
 $('#transaction-receipt').dataset.transactionId = transaction.id;
 $('#receipt-title').textContent = received || sent ? status + ' receipt' : 'Transfer receipt';
 const failed = transaction.status === 'failed';
 const icon = $('#receipt-icon');
 const receiptIcon = received ? 'arrow-down-left' : sent ? 'arrow-up-right' : failed ? 'alert' : 'clock';
 icon.replaceChildren(FatropayIcon(receiptIcon));
 icon.dataset.state = received || sent ? 'confirmed' : failed ? 'failed' : 'pending';
 $('#receipt-amount').textContent = transaction.amount + ' ' + transaction.currency;
 $('#receipt-status').textContent = failed ? 'Network rejected the transfer' : status;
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
let transactionsLoading, transactionsLoaded = false;
function loadWithdrawals() {
 if (transactionsLoading) return transactionsLoading;
 const history = $('#withdrawal-history');
 if (!transactionsLoaded) showActivityState(history, 'Loading transactions…', true);
 transactionsLoading = renderTransactions().then(() => { transactionsLoaded = true; }).catch(error => {
  if (!transactionsLoaded) showActivityState(history, 'Could not load transactions. Refresh to retry.');
  throw error;
 }).finally(() => { transactionsLoading = undefined; });
 return transactionsLoading;
}
async function renderTransactions(){
 const {data, wallet_history_unavailable} = await api('/wallet/transactions'), body = $('#withdrawal-history');
 const rows = data.map(transaction => {
  const incoming = transaction.direction === 'incoming';
  const row = element('li', null, 'merchant-activity-card');
  const button = element('button', null, 'merchant-activity-summary merchant-transaction-summary');
  button.type = 'button';
  button.setAttribute('aria-haspopup', 'dialog');
  button.setAttribute('aria-controls', 'transaction-receipt');
  button.onclick = () => {
   openTransactionReceipt(transaction);
   if (!incoming && ['broadcast','prepared'].includes(transaction.status)) void watchTransfer(transaction.id);
  };
  const icon = element('span', null, 'transaction-direction-icon');
  icon.dataset.direction = transaction.direction;
  icon.append(FatropayIcon(incoming ? 'arrow-down-left' : 'arrow-up-right'));
  const summary = element('span', null, 'merchant-activity-identity');
  const status = walletTransactionStatus(transaction);
  summary.append(element('strong', incoming ? 'Incoming transfer' : 'Outgoing transfer'),
   element('small', transaction.network_name + ' · ' + new Date(transaction.created_at).toLocaleDateString()));
  const amount = element('span', null, 'merchant-activity-value');
  const badge = ['Received','Sent'].includes(status) ? 'complete' : status === 'Failed' ? 'failed' : 'funding';
  amount.append(element('strong', tokenLabel(transaction.amount, transaction.currency, transaction.asset_id)),
   element('span', status, 'status-pill status-' + badge));
  button.append(icon, summary, amount, FatropayIcon('arrow-right'));
  row.append(button);
  if (!incoming && ['prepared','broadcast','review'].includes(transaction.status)) {
   const actions = element('div', null, 'activity-controls merchant-activity-actions');
   const check = element('button');
   check.type = 'button';
   check.title = 'Check transaction status';
   check.setAttribute('aria-label', check.title);
   check.append(FatropayIcon('refresh'));
   check.onclick = () => refreshTransferHistory(check, transaction.id);
   actions.append(check);
   row.append(actions);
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
 if(id==='withdraw-modal') load().catch(error=>withdrawalMessage(error.message));
 if(id==='payment-modal') void loadPaymentRegistry().catch(error=>message(error.message));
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
 if (!sendChoices(lastWallet).some(asset => asset.id === draft.asset_id))
  throw Error('The source wallet for this asset is unavailable.');
 selectSendAsset(draft.asset_id);
 $('#send-source').value='main';
 swapFunding = undefined;
 $('#withdrawal-swap-order').hidden = true;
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
 if (!sendChoices(lastWallet).some(asset => asset.id === order.asset_id))
   throw Error('Your source wallet is unavailable.');
 selectSendAsset(order.asset_id);
 $('#send-source').value='main';
 swapFunding = order;
 $('#withdrawal-destination').value = order.destination;
 $('#withdrawal-unit').value = 'token';
 $('#withdrawal-amount').value = order.amount;
 $('#withdrawal-swap-order').textContent = 'Funding ' + (order.provider || 'exchange') + ' order ' + order.id + '. ' +
   (order.floating ? 'Estimated payout is ' : 'The exchange pays ') + order.estimated + ' ' + order.symbol + ' to your Fatropay address once processed. Review and authorize by ' + new Date(order.fund_by).toLocaleTimeString() + '.';
 $('#withdrawal-swap-order').hidden = false;
 withdrawalEstimate();
 renderWithdrawalBalance();
 await reviewWithdrawal();
}
function openTokenTransfer(action, asset) {
 if (action === 'receive') {
  openReceive(asset);
 } else {
  openSend(asset);
 }
}
const profileForm = $('#account-profile-form');
const profileDetails = $('#account-profile-details');
const profileEdit = $('#account-profile-edit');
const profileSave = $('#account-profile-save');
const profileCancel = $('#account-profile-cancel');
const profileStatus = $('#account-profile-status');
let accountProfile, profilePending = false;

function showProfile() {
 profileForm.hidden = true;
 profileDetails.hidden = profileEdit.hidden = !accountProfile;
 if (!accountProfile) return;
 const personal = accountProfile.account_type === 'personal';
 const nameLabel = personal ? 'Full name' : 'Business name';
 $('#account-profile-name-heading').textContent = nameLabel;
 $('#account-profile-name-label').textContent = nameLabel;
 $('#account-profile-name').autocomplete = personal ? 'name' : 'organization';
 $('#account-profile-display-name').textContent = accountProfile.name;
 $('#account-profile-display-username').textContent = accountProfile.username || 'Not set';
 $('#account-profile-display-email').textContent = accountProfile.email;
}

$('#account-settings').addEventListener('click', async () => {
 if (profilePending) return;
 profilePending = true;
 showProfile();
 profileStatus.textContent = 'Loading account…';
 try {
  accountProfile = await api('/account/profile');
  showProfile();
  $('#account-qie-settings').hidden = !accountProfile.qie_id_available;
  renderLinkedQie(accountProfile.qie_id);
  $('#account-qie-status').textContent = accountProfile.qie_id ? 'Linked as ' + accountProfile.qie_id + '.' : '';
  profileStatus.textContent = '';
 } catch (error) { profileStatus.textContent = error.message; }
 finally { profilePending = false; }
});

profileEdit.onclick = () => {
 if (profilePending || !accountProfile) return;
 $('#account-profile-name').value = accountProfile.name;
 $('#account-profile-username').value = accountProfile.username || '';
 profileStatus.textContent = '';
 profileDetails.hidden = profileEdit.hidden = true;
 profileForm.hidden = false;
 $('#account-profile-name').focus();
};
profileCancel.onclick = () => {
 showProfile();
 profileStatus.textContent = '';
 profileEdit.focus();
};

profileForm.onsubmit = async event => {
 event.preventDefault();
 if (profilePending || profileForm.hidden) return;
 profilePending = profileSave.disabled = profileCancel.disabled = true;
 profileStatus.textContent = 'Saving…';
 try {
  accountProfile = await api('/account/profile', {
   method:'PATCH',
   body:JSON.stringify({name:$('#account-profile-name').value,username:$('#account-profile-username').value}),
  });
  $('#wallet-title').textContent = accountProfile.name;
  showProfile();
  if ($('#account-settings-modal').open) profileEdit.focus();
  profileStatus.textContent = 'Profile updated.';
 } catch (error) { profileStatus.textContent = error.message; }
 finally { profilePending = profileSave.disabled = profileCancel.disabled = false; }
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

function openReceive(asset) {
 walletAssetGroup.receive = '';
 receiveAssetId = asset?.id || '';
 receiveSymbol = asset?.symbol || null;
 $('#receive-search').value = '';
 $('#receive-message').textContent = '';
 if (lastWallet) renderReceive(lastWallet);
 openWalletModal('receive-modal');
 if (lastWallet) renderReceive(lastWallet);
 else load().catch(error => { $('#receive-assets-status').textContent = error.message; });
 $('#receive-modal-title').focus();
}
function selectSendAsset(id) {
 const field = $('#withdrawal-asset');
 if (id && id !== sendDraftAsset) {
  sendDraftAsset = id;
  $('#withdrawal-destination').value = '';
  $('#withdrawal-amount').value = '';
  $('#withdrawal-unit').value = 'token';
  $('#send-source').value = 'main';
 }
 field.value = id;
 clearWithdrawalReview();
 withdrawalMessage('');
 renderWithdrawalBalance();
 $('#withdraw-modal-title').focus();
}
function openSend(asset) {
 walletAssetGroup.send = '';
 $('#send-source').value='main';
 const selected = asset && lastWallet && sendChoices(lastWallet).some(choice => choice.id === asset.id);
 $('#send-search').value = '';
 selectSendAsset(selected ? asset.id : '');
 openWalletModal('withdraw-modal');
 if (lastWallet && !selected) renderSendList(sendChoices(lastWallet));
 $('#withdraw-modal-title').focus();
}
$('#send-search').oninput = () => { if (lastWallet) renderSendList(sendChoices(lastWallet)); };
function showSendAssetList() {
 if (withdrawalSubmitting) return;
 const selected = $('#withdrawal-asset').value;
 const previous = selected || walletAssetGroup.send;
 if (!selected) walletAssetGroup.send = '';
 if (swapFunding) {
  $('#withdrawal-destination').value = '';
  $('#withdrawal-amount').value = '';
 }
 swapFunding = undefined;
 $('#withdrawal-swap-order').hidden = true;
 selectSendAsset('');
 if (lastWallet) renderSendList(sendChoices(lastWallet));
 [...$('#send-assets').querySelectorAll('button')].find(button=>button.dataset.asset===previous)?.focus();
}
$('#send-change-asset').onclick = showSendAssetList;
$('#withdrawal-back').onclick = () => {
 if (withdrawalSubmitting) return;
 if (withdrawalQuote) $('#withdrawal-cancel').click();
 else showSendAssetList();
};
for (const trigger of document.querySelectorAll('[data-open-modal]')) trigger.addEventListener('click', () => {
 if(trigger.dataset.openModal === 'swap-modal') openWalletSwap();
 else if(trigger.dataset.openModal === 'receive-modal') openReceive();
 else if(trigger.dataset.openModal === 'withdraw-modal') openSend();
 else openWalletModal(trigger.dataset.openModal);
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
 if (event.detail === 'payments') void loadPayments().catch(error => message(error.message));
});
$('#view-transfers').onclick=()=>{if(withdrawalSubmitting)return;closeWalletModal($('#withdraw-modal'));selectWalletTab('transfers',true);};

function renderWithdrawalBalance(){
 const asset=lastWallet?.assets.find(a=>a.id===$('#withdrawal-asset').value);
 const panel=$('#withdrawal-balance');
 $('#bitcoin-wallet-check').hidden=asset?.network!=='bitcoin';
 const logo = $('#send-token-logo');
 logo.hidden = !asset?.logo;
 if (asset?.logo && logo.getAttribute('src') !== asset.logo) logo.src = asset.logo;
 $('#send-token-symbol').textContent = asset?.symbol || '';
 $('#send-token-network').textContent = asset?.network_name || '';
 $('#withdrawal-network-note').textContent=asset ? 'Use a recipient address on '+asset.network_name+'.' : '';
 const source = $('#send-source'), legacy = asset?.legacy_wallet;
 $('#send-source-options').hidden = !legacy || Boolean(swapFunding);
 if (!legacy || swapFunding) source.value = 'main';
 const wallet = source.value === 'legacy' ? legacy : asset;
 $('#send-source-address').textContent = wallet?.address || '';
 const available=wallet?.available_balance ?? wallet?.confirmed_balance;
 panel.textContent=asset ? 'Available '+(FatropayToken.hidden?'••••':available==null?'—':tokenLabel(available,asset.symbol,asset.id)) : 'Loading balance…';
 if(asset?.error)panel.append(element('span',' · '+asset.error,'token-error'));
 validateWithdrawalRecipient();
 withdrawalEstimate();
}
async function checkBitcoinWallet(){
 const panel=$('#bitcoin-wallet-status');$('#bitcoin-wallet-refresh').disabled=true;panel.replaceChildren(element('p','Checking the live withdrawal wallet…'));
 try{
  const result=await api('/wallet/bitcoin-status');panel.replaceChildren(element('code',result.address,'recovery-address'),element('p','Total: '+result.balance+' BTC · Confirmed: '+result.confirmed_balance+' BTC'),element('p',result.required_confirmations+' confirmations required'));
  if(result.node_height!==null&&result.node_height!==undefined)panel.append(element('p','Bitcoin provider block height: '+result.node_height+(result.node_syncing?' · Synchronizing':'')));
  for(const output of result.outputs){const item=element('div',null,'payment-detail');item.append(element('p',output.amount+' BTC · '+output.confirmations+' confirmations'),element('p',output.reason));if(output.indexer_confirmations!==undefined&&output.indexer_confirmations!==output.confirmations)item.append(element('p','Address indexer reports '+output.indexer_confirmations+' confirmations; live node reports '+output.confirmations+'.'));const link=element('a','View this incoming transaction');link.href='https://mempool.space/tx/'+output.transaction_id;link.target='_blank';link.rel='noopener noreferrer';item.append(link);panel.append(item);}
  if(!result.outputs.length)panel.append(element('p','The provider currently reports no unspent outputs at this exact wallet address.'));
 }catch(error){panel.replaceChildren(element('p',error.message,'token-error'));}finally{$('#bitcoin-wallet-refresh').disabled=false;}
}
$('#send-source').onchange=()=>{
 clearWithdrawalReview();
 withdrawalMessage('');
 renderWithdrawalBalance();
};
$('#bitcoin-wallet-check').onclick=()=>{openWalletModal('bitcoin-wallet-modal');void checkBitcoinWallet();};
$('#bitcoin-wallet-refresh').onclick=()=>void checkBitcoinWallet();
