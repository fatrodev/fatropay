import { quoteQieSwap, submitWalletSwap, qieSwapBalances, quoteWalletSwap, walletSwapBalance } from './qie-swaps.js?v=wallet-balance-source';

const get = name => document.getElementById('asset-swap-' + name);
const form = get('form'), modal = document.getElementById('swap-modal'), status = get('status');
const track = get('track'), orderButton = get('order'), quoteButton = get('quote');
const alternative = get('alternative');
let walletRoutes = new Map(), managedRoutes = new Set(), walletTokens = {};
const trackingKey = 'fatropay-swap-last';
let balanceVersion = 0;
let listing = [], reviewed, busy = false, exchangeEnabled = false, version = 0;
let tracking;
try { tracking = sessionStorage.getItem(trackingKey); } catch {}
track.hidden = !tracking;

function clearReview() {
    reviewed = null;
    get('review').hidden = true;
    get('estimate').textContent = '—';
}

function options(select, entries, selected = select.value) {
    select.replaceChildren(...entries.map(asset => {
        const option = TokenPicker.option(asset);
        option.disabled = !asset.available;
        return option;
    }));
    if (entries.some(asset => asset.id === selected && asset.available)) select.value = selected;
}

function walletRoute(from,to) { return walletRoutes.get(from?.id + '>' + to?.id); }

function isManaged(route) { return route === 'managed' || route === 'exchange'; }

function exchangeRoute(from,to) {
    return exchangeEnabled && from.exchangeAvailable !== false && to.exchangeAvailable !== false;
}

function routeFor(from,to) {
    if (!from || !to || from === to) return null;
    if (from.dexOnly || to.dexOnly) return from.dexSymbol && to.dexSymbol ? 'QIEDEX' : null;
    if (managedRoutes.has(from.id + '>' + to.id)) return 'managed';
    return exchangeRoute(from,to) ? 'exchange' : walletRoute(from,to);
}

function assetFor(id) { return listing.find(asset => asset.id === id); }
function label(asset) { return asset.symbol + ' · ' + asset.network_name; }

function balanceText(value, asset) {
    if (value === null || value === undefined) return ' unavailable';
    if (FatropayToken.hidden) return ' ••••';
    return ' ' + FatropayAmount.label(value,{symbol:asset.symbol}) + ' ' + asset.symbol;
}

async function updateBalances(connect = false) {
    const revision = ++balanceVersion;
    const from = assetFor(get('from').value), to = assetFor(get('to').value);
    const panels = [get('from-balance'),get('to-balance')];
    panels.forEach(panel => { panel.textContent = ''; });
    if (!from || !to) return;
    const route = reviewed?.route || routeFor(from,to);
    const connected = route && !isManaged(route);
    const source = connected ? 'Connected wallet balance' : 'Fatropay available balance';
    panels[0].textContent = connected ? 'Balance from your connected wallet' : source;
    let amounts;
    if (route === 'QIEDEX') {
        try { amounts = await qieSwapBalances([from.dexToken,to.dexToken],connect); }
        catch (error) {
            if (revision === balanceVersion) panels[0].textContent = 'Connected wallet balance unavailable';
            if (connect) throw error;
        }
    } else if (route && !isManaged(route)) {
        try { amounts = [await walletSwapBalance(walletTokens[from.id],connect)]; }
        catch (error) {
            if (revision === balanceVersion) panels[0].textContent = 'Connected wallet balance unavailable';
            if (connect) throw error;
        }
    } else {
        amounts = [from,to].map(asset => {
            const balance = lastWallet?.assets.find(entry => entry.id === asset.id);
            return balance?.available_balance ?? balance?.confirmed_balance;
        });
    }
    if (revision !== balanceVersion || !amounts) return;
    amounts.forEach((amount,index) => { panels[index].textContent = source + balanceText(amount,[from,to][index]); });
    return amounts[0];
}

function selectDestination(preferred) {
    const source = assetFor(get('from').value);
    options(get('to'),listing.filter(asset => asset !== source && (!source?.dexOnly || asset.dexSymbol) &&
        (!asset.dexOnly || source?.dexSymbol)),preferred);
}

function updateRoute() {
    const from = assetFor(get('from').value), to = assetFor(get('to').value);
    const route = routeFor(from,to), fallback = walletRoute(from,to);
    quoteButton.disabled = busy || !route;
    quoteButton.textContent = route && !isManaged(route) && route !== 'QIEDEX' ? 'Get ' + route + ' wallet quote' : 'Get quote';
    alternative.hidden = !(isManaged(route) && fallback);
    alternative.textContent = fallback ? 'Get ' + fallback + ' wallet quote' : '';
    if (!exchangeEnabled && from && to && !routeFor(from,to))
        status.textContent = 'Choose a supported pair for a connected wallet swap.';
    else if (from && to && !routeFor(from,to)) status.textContent = 'Choose another pair. No configured provider covers this route.';
    else status.textContent = '';
}

window.openAssetSwap = async asset => {
    clearReview();
    get('explorer').hidden = true;
    const request = ++version;
    form.hidden = true;
    status.textContent = 'Loading swap assets…';
    try {
        const [exchange,dex,wallet] = await Promise.all([api('/asset-swaps'),api('/qie-swaps'),api('/wallet-swaps').catch(() => null)]);
        if (request !== version || !modal.open) return;
        exchangeEnabled = exchange.enabled;
        walletRoutes = new Map((wallet?.routes || []).map(({from,to,provider}) => [from + '>' + to,provider]));
        managedRoutes = new Set((wallet?.routes || []).filter(route => route.managed).map(({from,to}) => from + '>' + to));
        walletTokens = wallet?.tokens || {};
        const connected = new Set((wallet?.routes || []).flatMap(({from,to}) => [from,to]));
        listing = exchange.assets.map(item => item.id === 'qie:QIEV3' && dex.enabled
            ? {...item, available:true, exchangeAvailable:item.available, dexSymbol:'QIE', dexToken:dex.tokens.find(token => token.symbol === 'QIE')}
            : {...item,available:item.available || connected.has(item.id),exchangeAvailable:item.available});
        if (dex.enabled) listing.push(...dex.tokens.filter(token => token.symbol !== 'QIE').map(token => ({
            id:'dex:' + token.symbol,symbol:token.symbol,network_name:'QIE',available:true,dexOnly:true,dexSymbol:token.symbol,dexToken:token
        })));
        const defaultRoute = !exchangeEnabled && wallet?.routes?.[0];
        const preferred = asset?.id || (defaultRoute ? defaultRoute.from : !exchangeEnabled ? 'qie:QIEV3' : undefined);
        options(get('from'),listing,preferred);
        selectDestination(defaultRoute && !asset ? defaultRoute.to : !exchangeEnabled ? 'dex:QUSDC' : undefined);
        form.hidden = !listing.length;
        if (listing.length) { updateRoute(); void updateBalances(); }
        else status.textContent = 'Swaps are available on mainnet.';
    } catch (error) { if (request === version) status.textContent = error.message; }
};

form.addEventListener('input', event => {
    if (event.target === get('from')) selectDestination();
    clearReview();
    updateRoute();
    if (event.target !== get('amount')) void updateBalances();
});

get('flip').onclick = () => {
    const from = get('from').value, to = get('to').value;
    if (!to) return;
    get('from').value = to;
    TokenPicker.sync(get('from'));
    selectDestination(from);
    clearReview();
    updateRoute();
    void updateBalances();
};

async function run(task,button) {
    if (busy) return;
    const request = version;
    busy = button.disabled = true;
    for (const input of form.elements) input.disabled = true;
    try { await task(request); }
    catch (error) {
        if (request === version) status.textContent = error.code === 4001 ? 'You declined the request in your wallet.' : error.message;
    } finally {
        busy = button.disabled = false;
        for (const input of form.elements) input.disabled = false;
        quoteButton.disabled = !routeFor(assetFor(get('from').value),assetFor(get('to').value));
    }
}

get('max').onclick = () => void run(async () => {
    const route = reviewed?.route || routeFor(assetFor(get('from').value),assetFor(get('to').value));
    if (isManaged(route) && !lastWallet) await load();
    const balance = await updateBalances(true);
    if (!balance || !/[1-9]/.test(balance)) throw Error(route && !isManaged(route)
        ? 'Your connected wallet has no available balance for this asset on the selected network.'
        : 'Your Fatropay wallet has no available balance for this asset on the selected network.');
    get('amount').value = route === 'THORChain'
        ? balance.replace(/(\.\d{8})\d+$/,'$1') : balance;
    clearReview();
    status.textContent = 'Leave enough native currency for network fees.';
},get('max'));

function quoteAmount(quote, decimals) {
    const [whole,fraction = ''] = (quote.minimum || quote.estimate).split('.');
    return BigInt(whole + fraction.padEnd(decimals,'0').slice(0,decimals));
}

async function fatropayQuote(from,to,amount,route) {
    const options = {method:'POST',body:JSON.stringify({from:from.id,to:to.id,amount})};
    const exchange = () => api('/asset-swaps/quote',options);
    if (route === 'exchange') return {route,quote:await exchange()};
    const managed = api('/wallet-swaps/managed-quote',options);
    if (!exchangeRoute(from,to)) return {route,quote:await managed};
    const [direct,provider] = await Promise.allSettled([managed,exchange()]);
    const now = Date.now();
    const directQuote = direct.status === 'fulfilled' && direct.value.expires_at > now ? direct.value : null;
    const exchangeQuote = provider.status === 'fulfilled' && provider.value.expires_at > now ? provider.value : null;
    const decimals = walletTokens[to.id].decimals;
    if (directQuote && (!exchangeQuote || exchangeQuote.floating ||
        quoteAmount(directQuote,decimals) >= quoteAmount(exchangeQuote,decimals))) return {route,quote:directQuote};
    if (exchangeQuote) return {route:'exchange',quote:exchangeQuote};
    throw provider.reason || direct.reason || Error('The quotes expired. Get a fresh quote.');
}

function getQuote(button,connected = false) {
    void run(async request => {
        clearReview();
        const from = assetFor(get('from').value), to = assetFor(get('to').value), amount = get('amount').value;
        let route = connected ? walletRoute(from,to) : routeFor(from,to);
        if (!route) return;
        status.textContent = isManaged(route) ? 'Checking live swap availability…' : 'Connect your wallet to get a live quote…';
        let quote;
        if (isManaged(route)) ({route,quote} = await fatropayQuote(from,to,amount,route));
        else if (route === 'QIEDEX') quote = await quoteQieSwap(from.dexSymbol,to.dexSymbol,amount);
        else quote = await quoteWalletSwap(from.id,to.id,amount,walletTokens[from.id]);
        if (!quote) { status.textContent = ''; return; }
        if (request !== version || !modal.open || from.id !== get('from').value || to.id !== get('to').value || amount !== get('amount').value) return;
        const estimate = quote.estimated || quote.estimate;
        reviewed = {...quote,route};
        get('estimate').textContent = estimate;
        const entries = [
            ['You pay',quote.amount + ' ' + label(from)],
            ['Estimated receive',estimate + ' ' + label(to)],
            ...(quote.floating ? [['Rate','Floating. The final payout can change before execution.']] : []),
            ['Execution',!isManaged(route) ? (quote.provider || route) + ' · Connected wallet' : (quote.provider || 'Exchange') + ' · Fatropay balance'],
            ...(quote.minimum ? [[quote.cross_chain ? 'Swap limit' : 'Minimum received',quote.minimum + ' ' + to.symbol],
                ['Slippage tolerance',quote.slippage_bps / 100 + '%']] : []),
            ...(Number.isFinite(quote.price_impact) ? [['Price impact',quote.price_impact.toFixed(3) + '%']] : []),
            ...(quote.destination ? [['Payout address',quote.destination]] : []),
            ['Network fee',quote.fee || (quote.order_type === 'signed' ? 'A token approval may require gas' : route !== 'exchange' ? 'Shown in your wallet' : 'Shown in transfer review')],
            ...(quote.minimum_amount ? [['Exchange minimum',quote.minimum_amount + ' ' + from.symbol]] : []),
            ...(quote.maximum_amount ? [['Exchange maximum',quote.maximum_amount + ' ' + from.symbol]] : []),
            ['Quote expires',new Date(quote.expires_at).toLocaleTimeString()]
        ];
        get('terms').replaceChildren(...entries.flatMap(([label,value]) => [element('dt',label),element('dd',value)]));
        get('review').hidden = false;
        status.textContent = '';
        void updateBalances();
    },button);
}

form.onsubmit = event => {
    event.preventDefault();
    getQuote(event.submitter || quoteButton);
};
alternative.onclick = () => getQuote(alternative,true);

orderButton.onclick = () => void run(async request => {
    if (!reviewed) return;
    if (Date.now() >= reviewed.expires_at) { clearReview(); throw Error('This quote expired. Get a fresh quote.'); }
    const quote = reviewed;
    if (!await ensureTransactionPin() || request !== version || reviewed !== quote || !modal.open) return;
    if (quote.route === 'managed') {
        const transfer = await withTransactionPin('Authorize the reviewed swap', pin =>
            api('/withdrawals',{method:'POST',body:JSON.stringify({quote_id:quote.quote_id,pin})}));
        if (!transfer || request !== version || reviewed !== quote || !modal.open) return;
        clearReview();
        const link = get('explorer');
        link.href = transfer.transaction_url;
        link.textContent = 'View swap transaction';
        link.hidden = false;
        status.textContent = transfer.status === 'confirmed' ? 'Swap confirmed.'
            : transfer.status === 'failed' || transfer.status === 'review' ? 'Check the transaction status.'
                : 'Swap submitted. Track its status from the transaction link.';
        return;
    }
    if (quote.route !== 'exchange') {
        const path = quote.route === 'QIEDEX' ? '/qie-swaps/authorize' : '/wallet-swaps/authorize';
        const approved = await withTransactionPin('Authorize the reviewed swap', pin =>
            api(path,{method:'POST',body:JSON.stringify({ticket:quote.ticket,pin})}));
        if (!approved || request !== version || reviewed !== quote || !modal.open) return;
        status.textContent = 'Review the transaction in your wallet…';
        const outcome = await submitWalletSwap({...quote,...approved},(hash,approval) => {
            if (request !== version) return;
            clearReview();
            get('explorer').href = (quote.explorer || 'https://mainnet.qie.digital/tx/') + hash;
            get('explorer').textContent = 'View source transaction';
            get('explorer').hidden = false;
            status.textContent = approval ? 'Token approval submitted.' : 'Swap submitted.';
        });
        if (request !== version) return;
        if (outcome.order) {
            clearReview();
            const link = get('explorer');
            link.href = 'https://explorer.cow.fi/orders/' + outcome.order.uid;
            link.textContent = 'Track CoW Swap order';
            link.hidden = false;
            status.textContent = 'Order submitted. Track it to see when it fills.';
        } else if (outcome.result === 'failed') status.textContent = 'The network rejected the transaction.';
        else if (outcome.result === 'confirmed') status.textContent = outcome.approval
            ? 'Token approval confirmed. Get a fresh quote to complete the swap.' : quote.cross_chain ? 'Source confirmed. ' + quote.provider + ' is processing the payout on the destination network.' : 'Swap confirmed.';
        return;
    }
    status.textContent = 'Preparing the exchange order…';
    const order = await api('/asset-swaps/order',{method:'POST',body:JSON.stringify({ticket:quote.ticket})});
    if (request !== version || reviewed !== quote || !modal.open) return;
    clearReview();
    tracking = order.tracking;
    try { sessionStorage.setItem(trackingKey,tracking); } catch {}
    track.hidden = false;
    await openSwapFunding(order);
},orderButton);

track.onclick = () => void run(async () => {
    const trackingStatus = get('tracking-status');
    trackingStatus.textContent = 'Checking the exchange…';
    try {
        const result = await api('/asset-swaps/status',{method:'POST',body:JSON.stringify({tracking})});
        trackingStatus.textContent = result.id + ' · ' + result.status;
    } catch (error) { trackingStatus.textContent = error.message; }
},track);
