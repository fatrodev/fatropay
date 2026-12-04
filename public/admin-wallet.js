let adminWallet = null;
let adminAssetsExpanded = false;
let adminWithdrawalQuote = null;
let adminWithdrawalBusy = false;
let adminWithdrawalRevision = 0;
let usePreviousAdminWallet = false;
let adminScanRunning = false;
let adminScanStopped = false;

const assetDialog = $('#admin-asset-dialog');
const balanceToggle = $('#admin-balance-visibility');
const selectAdminTab = FatropayAssets.bindTabs();
let adminAssetSymbol, adminAssetId, adminBalancesHidden = false;
try { adminBalancesHidden = sessionStorage.getItem('fatropay-admin-hide-balances') === 'true'; } catch {}

function clearAdminWallet() {
    adminScanStopped = true;
    dismissAdminPull();
    clearAdminQuote();
    usePreviousAdminWallet = false;
    adminWallet = null;
    $('#assets').replaceChildren();
    $('#admin-transfer-history').replaceChildren();
    $('#portfolio').textContent = '—';
    adminAssetsExpanded = false;
    adminAssetSymbol = adminAssetId = undefined;
    selectAdminTab('assets');
    $('#admin-scan-results').replaceChildren();
    for (const id of ['admin-asset-dialog','admin-receive-dialog','admin-withdraw-dialog','admin-scan-dialog']) $('#'+id).close();
}
async function loadAdminWallet() {
    adminWallet = await api('/wallet');
    renderAdminWallet();
    const history = await api('/withdrawals');
    const panel = $('#admin-transfer-history');
    panel.replaceChildren();
    for (const transfer of history.data) {
        const row = node('article',''); row.className='admin-transfer';
        const heading = node('div',''); heading.className='admin-transfer-heading';
        const status = node('span',transfer.status.replaceAll('_',' ')); status.className='status-pill status-'+transfer.status;
        heading.append(node('strong',transfer.amount+' '+transfer.currency),status);
        const route = node('dl',''); route.className='admin-transfer-route';
        for (const [label,address] of [['From',transfer.source],['To',transfer.destination]]) {
            const value = node('dd',address); value.className='activity-address';
            route.append(node('dt',label),value);
        }
        const controls = node('div',''); controls.className='activity-controls';
        if (transfer.transaction_url) {
            const link = node('a','View transaction'); link.href=transfer.transaction_url;
            link.target='_blank'; link.rel='noopener noreferrer'; link.className='activity-primary';
            controls.append(link);
        }
        const refresh = node('button','Check transfer'); refresh.type='button';
        refresh.onclick=event=>action(event.currentTarget,async()=>{await api('/withdrawals/'+encodeURIComponent(transfer.id)+'/refresh',{});await loadAdminWallet();});
        controls.append(refresh);row.append(heading,route,controls);panel.append(row);
    }
    if (!history.data.length) panel.append(node('p','Fee collections and withdrawals will appear here.'));
}
function renderAdminBalances() {
    if (!adminWallet) return;
    const known = adminWallet.assets.filter(asset => Number.isFinite(asset.reference_value_usd));
    const total = known.length ? known.reduce((sum, asset) => sum + asset.reference_value_usd, 0) : null;
    FatropayAssets.renderBalances({...adminWallet, reference_total_usd:total}, adminAssetsExpanded,
        {hidden:adminBalancesHidden, open:openAdminAsset});
    $('#wallet-status').textContent = adminWallet.valuation_complete ? 'Confirmed fee collections appear in these wallets.' :
        'Some balances or market prices are unavailable.';
}
function renderBalanceToggle() {
    balanceToggle.setAttribute('aria-pressed', String(adminBalancesHidden));
    balanceToggle.setAttribute('aria-label', adminBalancesHidden ? 'Show balances' : 'Hide balances');
    balanceToggle.querySelector('use').setAttribute('href', '/icons.svg#' + (adminBalancesHidden ? 'eye-off' : 'eye'));
}

function openAdminAsset(symbol) {
    adminAssetSymbol = symbol;
    adminAssetId = undefined;
    if (renderAdminAsset()) assetDialog.showModal();
}

function renderAdminAsset() {
    const networks = FatropayAssets.sort(adminWallet.assets.filter(asset => asset.symbol === adminAssetSymbol));
    const selected = networks.find(asset => asset.id === adminAssetId) || networks[0];
    if (!selected) { assetDialog.close(); return false; }
    adminAssetId = selected.id;
    $('#admin-asset-title').textContent = selected.name;
    $('#admin-asset-logo').src = selected.logo;
    $('#admin-asset-networks').replaceChildren(...networks.map(asset => {
        const button = node('button', asset.network_name);
        button.type = 'button';
        button.className = 'secondary';
        button.setAttribute('aria-pressed', String(asset.id === selected.id));
        button.onclick = () => { adminAssetId = asset.id; renderAdminAsset(); };
        return button;
    }));
    const amount = selected.balance == null ? 'Unavailable' : FatropayAmount.label(selected.balance, selected) + ' ' + selected.symbol;
    $('#admin-asset-details').replaceChildren(...[
        ['Balance', adminBalancesHidden ? '••••••' : amount],
        ['Estimated value', adminBalancesHidden ? '••••••' : FatropayAssets.usd(selected.reference_value_usd)],
        ['Market price', FatropayAssets.usd(selected.price_usd)],
        ['Network', selected.network_name],
        ...(selected.error ? [['Status', selected.error]] : []),
    ].flatMap(([label, value]) => [node('dt', label), node('dd', value)]));
    $('#admin-asset-receive').disabled = !adminWallet.wallets.some(network => network.id === selected.network && network.address);
    $('#admin-asset-withdraw').disabled = !(selected.address || selected.legacy_wallet?.address);
    return true;
}

function renderAdminWallet() {
    renderAdminBalances();
    renderBalanceToggle();
    if (assetDialog.open) renderAdminAsset();
    const assets = FatropayAssets.sort(adminWallet.assets);
    const receive = $('#admin-receive-network'), withdraw = $('#admin-withdraw-asset');
    const oldNetwork = receive.value, oldAsset = withdraw.value;
    receive.replaceChildren(); withdraw.replaceChildren();
    for (const network of adminWallet.wallets) {
        const native = assets.find(asset => asset.network === network.id && !asset.contract);
        receive.append(native ? TokenPicker.option({...native,id:network.id}, native.symbol+' · '+network.name) : new Option(network.name, network.id));
    }
    for (const asset of assets) {
        const option = TokenPicker.option(asset);
        option.disabled = !(asset.address || asset.legacy_wallet?.address); withdraw.append(option);
    }
    if (adminWallet.wallets.some(n=>n.id===oldNetwork)) receive.value = oldNetwork;
    if (assets.some(a=>a.id===oldAsset)) withdraw.value = oldAsset;
    if (withdraw.value !== oldAsset) clearAdminQuote();
    renderAdminWithdrawalSource();
    renderAdminReceive();
}
function renderAdminReceive() {
    const network = adminWallet?.wallets.find(n=>n.id===$('#admin-receive-network').value);
    $('#admin-receive-address').textContent = network?.address || 'Wallet unavailable. Configure this network’s RPC and refresh.';
    $('#admin-receive-copy').disabled = !network?.address;
}
$('#assets-more').onclick = () => { adminAssetsExpanded = !adminAssetsExpanded; renderAdminBalances(); };
balanceToggle.onclick = () => {
    adminBalancesHidden = !adminBalancesHidden;
    try { sessionStorage.setItem('fatropay-admin-hide-balances', String(adminBalancesHidden)); } catch {}
    renderBalanceToggle();
    renderAdminBalances();
};
$('#admin-asset-receive').onclick = () => {
    const asset = adminWallet?.assets.find(entry => entry.id === adminAssetId);
    if (!asset) return;
    $('#admin-receive-network').value = asset.network;
    renderAdminReceive();
    assetDialog.close();
    $('#admin-receive-dialog').showModal();
};
$('#admin-asset-withdraw').onclick = () => {
    if (!adminAssetId) return;
    assetDialog.close();
    openAdminWithdrawal(adminAssetId);
};
$('#admin-wallet-refresh').onclick = event => action(event.currentTarget,loadAdminWallet);
$('#admin-receive-open').onclick = () => $('#admin-receive-dialog').showModal();
$('#admin-receive-network').onchange = renderAdminReceive;
$('#admin-receive-copy').onclick = event => action(event.currentTarget,async()=>{await navigator.clipboard.writeText($('#admin-receive-address').textContent);});

const withdrawalDialog = $('#admin-withdraw-dialog');
const withdrawalAsset = $('#admin-withdraw-asset');
const currentSource = $('#admin-source-current');
const previousSource = $('#admin-source-previous');

function selectedAdminWithdrawalAsset() {
    return adminWallet?.assets.find(asset => asset.id === withdrawalAsset.value);
}

function renderAdminWithdrawalSource() {
    const asset = selectedAdminWithdrawalAsset();
    const previous = asset?.legacy_wallet;
    const hasPrevious = Boolean(previous?.address && previous.address.toLowerCase() !== asset.address?.toLowerCase());
    if (!hasPrevious) usePreviousAdminWallet = false;
    else if (!asset.address) usePreviousAdminWallet = true;
    currentSource.disabled = !asset?.address;
    previousSource.disabled = !hasPrevious;
    currentSource.setAttribute('aria-pressed', String(!usePreviousAdminWallet));
    previousSource.setAttribute('aria-pressed', String(usePreviousAdminWallet));
    $('#admin-withdraw-source-options').hidden = !hasPrevious;
    const wallet = usePreviousAdminWallet ? previous : asset;
    const balance = wallet?.available_balance ?? wallet?.balance;
    $('#admin-withdraw-source-details').hidden = !wallet?.address;
    $('#admin-withdraw-source-address').textContent = wallet?.address || '';
    $('#admin-withdraw-source-balance').textContent = balance == null ? 'Balance unavailable' :
        'Available: ' + FatropayAmount.label(balance, asset) + ' ' + asset.symbol;
}

function openAdminWithdrawal(assetId) {
    if (assetId) {
        withdrawalAsset.value = assetId;
        withdrawalAsset.dispatchEvent(new Event('change'));
    }
    usePreviousAdminWallet = false;
    clearAdminQuote();
    $('#admin-withdraw-message').textContent = '';
    renderAdminWithdrawalSource();
    withdrawalDialog.showModal();
}

function clearAdminQuote() {
    adminWithdrawalRevision++;
    adminWithdrawalQuote = null;
    $('#admin-withdraw-review').replaceChildren();
    $('#admin-withdraw-review').hidden = true;
    $('#admin-withdraw-confirm').hidden = true;
}

$('#admin-withdraw-open').onclick = () => openAdminWithdrawal();
currentSource.onclick = () => {
    usePreviousAdminWallet = false;
    clearAdminQuote();
    renderAdminWithdrawalSource();
};
previousSource.onclick = () => {
    usePreviousAdminWallet = true;
    clearAdminQuote();
    renderAdminWithdrawalSource();
};
withdrawalDialog.addEventListener('close', clearAdminQuote);
withdrawalAsset.addEventListener('change', () => {
    usePreviousAdminWallet = false;
    clearAdminQuote();
    renderAdminWithdrawalSource();
});
for (const id of ['admin-withdraw-destination','admin-withdraw-amount']) $('#'+id).addEventListener('input',clearAdminQuote);
$('#admin-withdraw-form').onsubmit = async event => {
    event.preventDefault(); if (adminWithdrawalBusy) return;
    const asset = selectedAdminWithdrawalAsset();
    const source = usePreviousAdminWallet ? asset?.legacy_wallet : asset;
    if (!source?.address) {
        $('#admin-withdraw-message').textContent = 'Choose an available source wallet.';
        return;
    }
    const snapshot = {
        asset_id:asset.id,
        destination:$('#admin-withdraw-destination').value,
        amount:$('#admin-withdraw-amount').value,
        source_address:source.address,
    };
    clearAdminQuote(); adminWithdrawalBusy = true;
    const revision = adminWithdrawalRevision;
    try {
        const quote = await api('/withdrawals/quote',snapshot);
        if (!withdrawalDialog.open || revision !== adminWithdrawalRevision) return;
        adminWithdrawalQuote = quote;
        $('#admin-withdraw-review').append(
            node('p','From '+quote.source),
            node('p','Recipient receives '+quote.amount+' '+quote.currency),
            node('p','To '+quote.destination),
            node('p','Maximum network fee '+quote.maximum_network_fee+' '+quote.fee_currency),
        );
        $('#admin-withdraw-review').hidden = false;
        $('#admin-withdraw-confirm').hidden = false;
        $('#admin-withdraw-message').textContent = 'Review the address and amount before authorizing.';
    } catch (error) {$('#admin-withdraw-message').textContent=error.message;}
    finally {adminWithdrawalBusy=false;}
};
$('#admin-withdraw-confirm').onclick = async () => {
    if (!adminWithdrawalQuote || adminWithdrawalBusy) return;
    adminWithdrawalBusy = true;
    try {
        const result = await api('/withdrawals',{quote_id:adminWithdrawalQuote.id});
        $('#admin-withdraw-message').textContent = 'Withdrawal '+result.status+'. Transaction '+result.transaction_hash;
        clearAdminQuote(); await loadAdminWallet();
    } catch (error) {$('#admin-withdraw-message').textContent=error.message;}
    finally {adminWithdrawalBusy=false;}
};
function showReconciliation(result) {
    const round = result.reconciliation?.rounds.at(-1);
    const row = node('article','');
    row.append(node('strong',result.address || result.payment_id));
    if (result.received !== undefined) row.append(node('p','Received '+result.received+' · Confirmed '+result.confirmed+' '+result.currency));
    const status = result.result?.status || result.status || round?.status || result.funding_status;
    const fundingLabels={pending_gas_merchant:'Funding merchant transfer gas — waiting for confirmation',pending_gas_fee:'Funding fee collection gas — waiting for confirmation'};
    row.append(node('p',fundingLabels[status] || status || 'Checked'));
    const details = result.result?.reconciliation?.rounds.at(-1) || round;
    if (details?.failure_reason) row.append(node('p',details.failure_reason.replaceAll('_',' ')));
    const error = result.error || details?.error;
    if (error) row.append(node('p',error));
    for (const [leg,funding] of Object.entries(details?.gas_funding || {})) {
        const transfer=funding.transfer;
        if(transfer){row.append(node('p','Gas funding for '+(leg==='merchant'?'merchant transfer':'fee collection')+': '+transfer.amount+' '+transfer.currency+' → '+transfer.destination+' · '+transfer.status+' · '+transfer.transaction_hash));if(transfer.last_error)row.append(node('p',transfer.last_error));}
    }
    for (const transfer of [details?.merchant_transfer,details?.fee_transfer]) {
        if (transfer) row.append(node('p',transfer.amount+' '+transfer.currency+' → '+transfer.destination+' · '+transfer.status+' · '+transfer.transaction_hash));
    }
    $('#admin-scan-results').append(row);
    if (!$('#admin-scan-dialog').open) $('#admin-scan-dialog').showModal();
}
$('#admin-scan-open').onclick = () => $('#admin-scan-dialog').showModal();
async function scanAdminAddresses(sweep) {
    if (adminScanRunning) return;
    if (sweep && !confirm('Sweep confirmed balances from unchecked, active, and recently expired payment addresses?')) return;
    adminScanRunning = true; adminScanStopped = false;
    $('#admin-scan-results').replaceChildren();
    $('#admin-scan-start').disabled = true; $('#admin-sweep-start').disabled = true; $('#admin-scan-stop').disabled = false;
    let cursor = 0, end, checked = 0;
    try {
        while (!adminScanStopped && token) {
            const page = await api('/reconcile/scan',{cursor,end_cursor:end,sweep});
            for (const item of page.data) showReconciliation(item);
            checked += page.data.length;
            $('#admin-scan-status').textContent = checked+' addresses checked'+(page.complete ? '. Scan complete.' : '. Processing…');
            if (page.complete) break;
            cursor = page.next_cursor; end = page.end_cursor;
        }
        if (adminScanStopped) $('#admin-scan-status').textContent=checked+' addresses checked. Scan stopped.';
        if (token) await loadAdminWallet();
    } catch (error) {$('#admin-scan-status').textContent=error.message;}
    finally {
        adminScanRunning=false;
        $('#admin-scan-start').disabled=false; $('#admin-sweep-start').disabled=false; $('#admin-scan-stop').disabled=true;
    }
}
$('#admin-scan-start').onclick = () => scanAdminAddresses(false);
$('#admin-sweep-start').onclick = () => scanAdminAddresses(true);
$('#admin-scan-stop').onclick = () => {adminScanStopped=true;};
const dismissAdminPull = bindWalletPull({
    enabled: () => Boolean(token) && !$('#admin-controls').hidden,
    refresh: () => Promise.all([loadAdminWallet(), list()]),
    onError: error => { $('#admin-message').textContent = error.message; }
});
$('#admin-scan-dialog').addEventListener('close',()=>{adminScanStopped=true;});
