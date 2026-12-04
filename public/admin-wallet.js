let adminWallet = null;
let adminAssetsExpanded = false;
let adminWithdrawalQuote = null;
let adminWithdrawalBusy = false;
let adminScanRunning = false;
let adminScanStopped = false;

const money = value => Number.isFinite(value) ? new Intl.NumberFormat('en-US',{style:'currency',currency:'USD',maximumFractionDigits:2}).format(value) : 'Unavailable';

function clearAdminWallet() {
    adminScanStopped = true;
    adminWithdrawalQuote = null;
    adminWallet = null;
    $('#admin-assets').replaceChildren();
    $('#admin-transfer-history').replaceChildren();
    $('#admin-portfolio').textContent = '—';
    $('#admin-scan-results').replaceChildren();
    for (const id of ['admin-receive-dialog','admin-withdraw-dialog','admin-scan-dialog']) $('#'+id).close();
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
function renderAdminWallet() {
    const assets = FatropayAssets.sort(adminWallet.assets);
    const visible = adminAssetsExpanded ? assets : assets.slice(0,4);
    $('#admin-assets').replaceChildren();
    for (const asset of visible) {
        const row = node('article',''); row.className = 'asset-row';
        const identity = node('div',''); identity.className = 'asset-identity';
        const image = node('img',''); image.src = asset.logo; image.alt = ''; image.className = 'token-logo';
        const name = node('div','');
        name.append(node('b',asset.name),node('small',asset.symbol+' · '+asset.network_name),node('small',money(asset.price_usd)+' per '+asset.symbol));
        identity.append(image,name);
        const balance = node('div',''); balance.className = 'asset-amounts';
        balance.append(node('strong',money(asset.reference_value_usd)),node('span',asset.balance === null ? 'Unavailable' : FatropayAmount.label(asset.balance,{symbol:asset.symbol,price:asset.price_usd})+' '+asset.symbol));
        if (asset.error) balance.append(node('small',asset.error));
        row.append(identity,balance); $('#admin-assets').append(row);
    }
    const known = assets.filter(a=>Number.isFinite(a.reference_value_usd));
    $('#admin-portfolio').textContent = known.length ? money(known.reduce((total,a)=>total+a.reference_value_usd,0)) : 'Unavailable';
    $('#admin-wallet-status').textContent = known.length < assets.length ? 'Some balances or market prices are unavailable.' : 'Confirmed fee collections appear in these wallets.';
    $('#admin-assets-more').hidden = assets.length <= 4;
    $('#admin-assets-more').textContent = adminAssetsExpanded ? 'Show less' : 'More ('+(assets.length-4)+')';
    const receive = $('#admin-receive-network'), withdraw = $('#admin-withdraw-asset');
    const oldNetwork = receive.value, oldAsset = withdraw.value;
    receive.replaceChildren(); withdraw.replaceChildren();
    for (const network of adminWallet.wallets) {
        const native = assets.find(asset => asset.network === network.id && !asset.contract);
        receive.append(native ? TokenPicker.option({...native,id:network.id}, native.symbol+' · '+network.name) : new Option(network.name, network.id));
    }
    for (const asset of assets) {
        const option = TokenPicker.option(asset);
        option.disabled = !asset.address; withdraw.append(option);
    }
    if (adminWallet.wallets.some(n=>n.id===oldNetwork)) receive.value = oldNetwork;
    if (assets.some(a=>a.id===oldAsset)) withdraw.value = oldAsset;
    renderAdminReceive();
}
function renderAdminReceive() {
    const network = adminWallet?.wallets.find(n=>n.id===$('#admin-receive-network').value);
    $('#admin-receive-address').textContent = network?.address || 'Wallet unavailable. Configure this network’s RPC and refresh.';
    $('#admin-receive-copy').disabled = !network?.address;
}
$('#admin-assets-more').onclick = () => {adminAssetsExpanded=!adminAssetsExpanded;renderAdminWallet();};
$('#admin-wallet-refresh').onclick = event => action(event.currentTarget,loadAdminWallet);
$('#admin-receive-open').onclick = () => $('#admin-receive-dialog').showModal();
$('#admin-receive-network').onchange = renderAdminReceive;
$('#admin-receive-copy').onclick = event => action(event.currentTarget,async()=>{await navigator.clipboard.writeText($('#admin-receive-address').textContent);});
$('#admin-withdraw-open').onclick = () => $('#admin-withdraw-dialog').showModal();
function clearAdminQuote() {
    adminWithdrawalQuote = null;
    $('#admin-withdraw-review').replaceChildren();
    $('#admin-withdraw-review').hidden = true;
    $('#admin-withdraw-confirm').hidden = true;
}
for (const id of ['admin-withdraw-asset','admin-withdraw-destination','admin-withdraw-amount']) $('#'+id).addEventListener('input',clearAdminQuote);
$('#admin-withdraw-form').onsubmit = async event => {
    event.preventDefault(); if (adminWithdrawalBusy) return;
    const snapshot = {asset_id:$('#admin-withdraw-asset').value,destination:$('#admin-withdraw-destination').value,amount:$('#admin-withdraw-amount').value};
    clearAdminQuote(); adminWithdrawalBusy = true;
    try {
        const quote = await api('/withdrawals/quote',snapshot);
        if (snapshot.asset_id!==$('#admin-withdraw-asset').value || snapshot.destination!==$('#admin-withdraw-destination').value || snapshot.amount!==$('#admin-withdraw-amount').value) throw Error('Details changed. Review the updated withdrawal.');
        adminWithdrawalQuote = quote;
        $('#admin-withdraw-review').append(node('p','Recipient receives '+quote.amount+' '+quote.currency),node('p',quote.destination),node('p','Maximum network fee '+quote.maximum_network_fee+' '+quote.fee_currency));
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
$('#admin-scan-dialog').addEventListener('close',()=>{adminScanStopped=true;});
