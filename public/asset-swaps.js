import { quoteQieSwap, submitWalletSwap, qieSwapBalances, quoteWalletSwap, walletSwapBalance } from './qie-swaps.js?v=auto-quote';

const get = name => document.getElementById('asset-swap-' + name);
const form = get('form'), modal = document.getElementById('swap-modal'), status = get('status');
const orderButton = get('order');
const layout = form.closest('.swap-layout');
const alternative = get('alternative');
let walletRoutes = new Map(), managedRoutes = new Set(), walletTokens = {}, managedQieTokens = new Set(), estimateRoutes = new Set();
let balanceVersion = 0;
let listing = [], reviewed, busy = false, exchangeEnabled = false, version = 0;
let quoteTimer, countdown, activeQuote;
let swapPrices = new Map(), priceRequest, nextPriceCheck = 0;

function syncSwapButton() {
    orderButton.disabled = busy || !reviewed?.canFund || reviewed.estimate_only || reviewed.expires_at <= Date.now();
}

function cancelQuote() {
    clearTimeout(quoteTimer);
    activeQuote?.abort();
    activeQuote = undefined;
    get('estimate').classList.remove('swap-quote-glow');
    get('estimate').removeAttribute('aria-busy');
}

function clearReview() {
    clearInterval(countdown);
    reviewed = null;
    get('review').hidden = true;
    get('estimate').textContent = '—';
    renderSwapUsd();
    syncSwapButton();
}

function updateCountdown(quote) {
    clearInterval(countdown);
    const tick = () => {
        if (reviewed !== quote || !modal.open) return;
        const remaining = Math.max(0,Math.ceil((quote.expires_at-Date.now())/1000));
        const display = get('expiry');
        if (display) display.textContent = Math.floor(remaining/60) + ':' + String(remaining%60).padStart(2,'0');
        if (remaining) return;
        syncSwapButton();
        if (busy) return;
        clearInterval(countdown);
        if (!quote.prepared && document.visibilityState !== 'hidden') scheduleQuote();
        else status.textContent = 'Quote expired. Change the amount to get a fresh quote.';
    };
    countdown = setInterval(tick,250);
    tick();
}

modal.addEventListener('close',() => {
    ++version;
    ++balanceVersion;
    cancelQuote();
    clearReview();
});

function options(select, entries, selected = select.value) {
    select.replaceChildren(...entries.map(asset => {
        const option = TokenPicker.option(asset);
        option.disabled = !asset.available;
        return option;
    }));
    if (entries.some(asset => asset.id === selected && asset.available)) select.value = selected;
}

function walletRoute(from,to) { return walletRoutes.get(from?.id + '>' + to?.id); }

function isManaged(route) { return route === 'managed' || route === 'qiedex-managed' || route === 'exchange'; }

function exchangeRoute(from,to) {
    return estimateRoutes.has(from.id + '>' + to.id) ||
        (exchangeEnabled && from.exchangeAvailable !== false && to.exchangeAvailable !== false);
}

function routeFor(from,to) {
    if (!from || !to || from === to) return null;
    if (from.dexOnly || to.dexOnly) {
        if (!from.dexSymbol || !to.dexSymbol) return null;
        return from.dexSymbol === 'QIE' && managedQieTokens.has(to.dexSymbol) ? 'qiedex-managed' : 'QIEDEX';
    }
    if (managedRoutes.has(from.id + '>' + to.id)) return 'managed';
    return exchangeRoute(from,to) ? 'exchange' : walletRoute(from,to);
}

function assetFor(id) { return listing.find(asset => asset.id === id); }
function label(asset) { return asset.symbol + ' · ' + asset.network_name; }

function usableUsdPrice(asset) {
    const updated = Date.parse(asset?.price_updated_at), now = Date.now();
    return Number.isFinite(asset?.price_usd) && asset.price_usd > 0 &&
        updated > now - 600000 && updated <= now + 60000;
}

function renderSwapUsd() {
    for (const [side,amount] of [['from',get('amount').value],['to',reviewed?.estimated || reviewed?.estimate]]) {
        const id = get(side).value;
        const market = swapPrices.get(id);
        const asset = usableUsdPrice(market) ? market : lastWallet?.assets.find(item => item.id === id);
        const quantity = Number(amount);
        const value = usableUsdPrice(asset) ? quantity * asset.price_usd : null;
        get(side + '-usd').textContent = Number.isFinite(value) && value > 0 ? '≈ ' + usd(value)
            : Number.isFinite(quantity) && quantity > 0 ? 'USD estimate unavailable' : '';
    }
}

function refreshSwapPrices() {
    if (priceRequest || Date.now() < nextPriceCheck) return;
    priceRequest = api('/quotes',{signal:AbortSignal.timeout(8000)}).then(({data}) => {
        swapPrices = new Map(data.filter(usableUsdPrice).map(asset => [asset.id,asset]));
        nextPriceCheck = Date.now() + (swapPrices.size ? 60000 : 15000);
    }).catch(() => {
        nextPriceCheck = Date.now() + 15000;
    }).finally(() => {
        priceRequest = undefined;
        if (modal.open) renderSwapUsd();
    });
}

function quoteError(error) {
    if (error.code === 4001) return 'You declined the request in your wallet.';
    if (/^Session expired|^Unlock your wallet|^Connect |^Switch |^Open Fatropay/.test(error.message)) return error.message;
    const limit = error.message.match(/(?:Minimum|Maximum) amount allowed is [0-9]+(?:\.[0-9]+)? [A-Z0-9]+\./);
    return limit?.[0] || 'No swap route available for this token pair.';
}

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
    options(get('to'),listing.filter(asset => asset.available && routeFor(source,asset)),preferred);
}

function updateRoute() {
    const from = assetFor(get('from').value), to = assetFor(get('to').value);
    const route = routeFor(from,to);
    syncSwapButton();
    alternative.hidden = !route || isManaged(route);
    status.textContent = from && !route ? 'No configured provider can swap from ' + label(from) + '.' : '';
}

window.openAssetSwap = async asset => {
    cancelQuote();
    clearReview();
    get('amount').value = '';
    renderSwapUsd();
    get('explorer').hidden = true;
    const request = ++version;
    form.hidden = orderButton.hidden = false;
    form.inert = true;
    form.setAttribute('aria-busy','true');
    layout.classList.add('is-loading');
    refreshSwapPrices();
    alternative.hidden = true;
    get('from-balance').textContent = get('to-balance').textContent = '';
    status.textContent = '';
    try {
        const [exchange,dex,wallet] = await Promise.all([api('/asset-swaps'),api('/qie-swaps'),api('/wallet-swaps').catch(() => null)]);
        if (request !== version || !modal.open) return;
        exchangeEnabled = exchange.enabled;
        estimateRoutes = new Set((exchange.estimate_routes || []).map(({from,to}) => from + '>' + to));
        walletRoutes = new Map((wallet?.routes || []).map(({from,to,provider}) => [from + '>' + to,provider]));
        managedRoutes = new Set((wallet?.routes || []).filter(route => route.managed).map(({from,to}) => from + '>' + to));
        walletTokens = wallet?.tokens || {};
        const connected = new Set([...(wallet?.routes || []),...(exchange.estimate_routes || [])].flatMap(({from,to}) => [from,to]));
        managedQieTokens = new Set(dex.managed_tokens || []);
        const dexTokens = dex.enabled ? dex.tokens : [];
        listing = exchange.assets.map(item => {
            const token = dexTokens.find(entry => entry.asset_id === item.id ||
                (item.id === 'qie:QIEV3' && entry.symbol === 'QIE'));
            if (token) return {...item,symbol:token.symbol,available:true,exchangeAvailable:item.available,
                dexOnly:token.symbol !== 'QIE',dexSymbol:token.symbol,dexToken:token};
            return {...item,available:item.available || connected.has(item.id),exchangeAvailable:item.available};
        });
        listing.push(...dexTokens.filter(token => token.symbol !== 'QIE' && !listing.some(item => item.dexSymbol === token.symbol))
            .map(token => ({id:token.asset_id || 'dex:' + token.symbol,symbol:token.symbol,network_name:'QIE',
                available:true,dexOnly:true,dexSymbol:token.symbol,dexToken:token})));
        const defaultRoute = !exchangeEnabled && wallet?.routes?.[0];
        const preferred = asset?.id || (defaultRoute ? defaultRoute.from : !exchangeEnabled ? 'qie:QIEV3' : undefined);
        options(get('from'),listing,preferred);
        selectDestination(defaultRoute && !asset ? defaultRoute.to : !exchangeEnabled ? (dexTokens.find(token => token.symbol === 'QUSDC')?.asset_id || 'dex:QUSDC') : undefined);
        form.hidden = orderButton.hidden = !listing.length;
        if (listing.length) {
            updateRoute();
            if (asset && !listing.some(item => item.id === asset.id && item.available))
                status.textContent = 'No configured provider can swap from ' + label(asset) + '. Choose another asset.';
            void updateBalances();
        } else status.textContent = 'Swaps are available on mainnet.';
    } catch (error) {
        if (request === version) {
            form.hidden = orderButton.hidden = true;
            status.textContent = error.message;
        }
    } finally {
        if (request === version) {
            form.inert = false;
            form.removeAttribute('aria-busy');
            layout.classList.remove('is-loading');
        }
    }
};

form.addEventListener('input', event => {
    if (event.target === get('from')) selectDestination();
    updateRoute();
    scheduleQuote();
    if (event.target !== get('amount')) void updateBalances();
});

get('flip').onclick = () => {
    const from = get('from').value, to = get('to').value;
    if (!to) return;
    get('from').value = to;
    TokenPicker.sync(get('from'));
    selectDestination(from);
    updateRoute();
    scheduleQuote();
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
        syncSwapButton();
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
    scheduleQuote();
},get('max'));

function quoteAmount(quote, decimals) {
    const [whole,fraction = ''] = (quote.minimum || quote.estimate).split('.');
    return BigInt(whole + fraction.padEnd(decimals,'0').slice(0,decimals));
}

async function fatropayQuote(from,to,amount,route,signal) {
    if (route === 'qiedex-managed') return {route,quote:await api('/qie-swaps/managed-quote',{
        method:'POST',body:JSON.stringify({from:from.dexSymbol,to:to.dexSymbol,amount}),signal
    })};
    const options = {method:'POST',body:JSON.stringify({from:from.id,to:to.id,amount}),signal};
    const exchange = () => api('/asset-swaps/quote',options);
    if (route === 'exchange') return {route,quote:await exchange()};
    const managed = api('/wallet-swaps/managed-quote',options);
    if (!exchangeRoute(from,to)) return {route,quote:await managed};
    const [direct,provider] = await Promise.allSettled([managed,exchange()]);
    const now = Date.now();
    const directQuote = direct.status === 'fulfilled' && direct.value.expires_at > now ? direct.value : null;
    const exchangeQuote = provider.status === 'fulfilled' && provider.value.expires_at > now ? provider.value : null;
    const decimals = walletTokens[to.id].decimals;
    if (directQuote && (!exchangeQuote || (!directQuote.estimate_only && (exchangeQuote.floating ||
        quoteAmount(directQuote,decimals) >= quoteAmount(exchangeQuote,decimals))))) return {route,quote:directQuote};
    if (exchangeQuote) return {route:'exchange',quote:{
        uniswap_estimate:directQuote?.uniswap_estimate, uniswap_gas_usd:directQuote?.uniswap_gas_usd,
        uniswap_expires_at:directQuote?.uniswap_expires_at, ...exchangeQuote
    }};
    if (direct.reason && provider.reason && direct.reason.message !== provider.reason.message)
        throw Error(direct.reason.message + ' ' + provider.reason.message);
    throw direct.reason || provider.reason || Error('The quotes expired. Get a fresh quote.');
}

function scheduleQuote(connect = false) {
    cancelQuote();
    clearReview();
    refreshSwapPrices();
    const amount = get('amount').value;
    const from = assetFor(get('from').value), to = assetFor(get('to').value);
    if (!routeFor(from,to)) return;
    if (!/^\d+(?:\.\d+)?$/.test(amount) || !/[1-9]/.test(amount)) {
        if (connect) void run(() => updateBalances(true),alternative);
        return;
    }
    status.textContent = '';
    get('estimate').classList.add('swap-quote-glow');
    get('estimate').setAttribute('aria-busy','true');
    if (connect) void getQuote(from,to,amount,true);
    else quoteTimer = setTimeout(() => void getQuote(from,to,amount),450);
}

function enoughBalance(balance,amount) {
    if (!/^\d+(?:\.\d+)?$/.test(balance || '')) return false;
    const decimals = Math.max(balance.split('.')[1]?.length || 0,amount.split('.')[1]?.length || 0);
    return quoteAmount({estimate:balance},decimals) >= quoteAmount({estimate:amount},decimals);
}

async function getQuote(from,to,amount,connect = false) {
    const controller = new AbortController();
    activeQuote = controller;
    const signal = controller.signal;
    try {
        let route = routeFor(from,to), quote;
        if (isManaged(route)) ({route,quote} = await fatropayQuote(from,to,amount,route,signal));
        else if (route === 'QIEDEX') quote = await quoteQieSwap(from.dexSymbol,to.dexSymbol,amount,connect,signal);
        else quote = await quoteWalletSwap(from.id,to.id,amount,walletTokens[from.id],connect,signal);
        if (signal.aborted || !modal.open || !quote) return;
        const estimate = quote.estimated || quote.estimate;
        reviewed = {...quote,route};
        get('estimate').textContent = estimate;
        renderSwapUsd();
        const entries = [
            ['You pay',quote.amount + ' ' + label(from)],
            ['Estimated receive',estimate + ' ' + label(to)],
            ...(quote.estimate_only ? [['Rate','Estimate only']] :
                quote.floating ? [['Rate','Floating. The final payout can change before execution.']] : []),
            ['Execution',!isManaged(route) ? (quote.provider || route) + ' · Connected wallet' : (quote.provider || 'Exchange') + ' · Fatropay balance'],
            ...(quote.minimum ? [[quote.cross_chain ? 'Swap limit' : 'Minimum received',quote.minimum + ' ' + to.symbol],
                ['Slippage tolerance',quote.slippage_bps / 100 + '%']] : []),
            ...(Number.isFinite(quote.price_impact) ? [['Price impact',quote.price_impact.toFixed(3) + '%']] : []),
            ...(quote.destination ? [['Payout address',quote.destination]] : []),
            ['Network fee',quote.estimate_only ? 'Available when the transaction can be prepared' : quote.fee || (quote.order_type === 'signed' ? 'A token approval may require gas' : route !== 'exchange' ? 'Shown in your wallet' : 'Shown before PIN confirmation')],
            ...(quote.uniswap_estimate && quote.uniswap_expires_at > Date.now() ? [
                ...(quote.provider === 'Uniswap' ? [] : [['Uniswap estimate',quote.uniswap_estimate + ' ' + label(to)]]),
                ...(Number.isFinite(quote.uniswap_gas_usd) ? [['Uniswap estimated gas',new Intl.NumberFormat('en-US',{style:'currency',currency:'USD',maximumFractionDigits:4}).format(quote.uniswap_gas_usd)]] : [])
            ] : []),
            ['Quote expires in','']
        ];
        get('terms').replaceChildren(...entries.flatMap(([label,value]) => [element('dt',label),element('dd',value)]));
        get('terms').lastElementChild.id = 'asset-swap-expiry';
        get('review').hidden = false;
        const current = reviewed;
        updateCountdown(current);
        status.textContent = quote.unavailable_reason || '';
        if (!lastWallet) await load();
        if (signal.aborted || reviewed !== current) return;
        renderSwapUsd();
        const balance = await updateBalances();
        if (signal.aborted || reviewed !== current) return;
        current.canFund = enoughBalance(balance,quote.amount);
        syncSwapButton();
        if (!current.canFund && balance != null)
            status.textContent = 'Insufficient ' + from.symbol + ' balance to complete this swap.';
        else if (!current.canFund && !quote.unavailable_reason)
            status.textContent = 'Available balance could not be verified.';
    } catch (error) {
        if (!signal.aborted && modal.open) status.textContent = quoteError(error);
    } finally {
        if (activeQuote === controller) {
            activeQuote = undefined;
            get('estimate').classList.remove('swap-quote-glow');
            get('estimate').removeAttribute('aria-busy');
        }
    }
}

form.onsubmit = event => {
    event.preventDefault();
    if (!orderButton.disabled) orderButton.click();
};
alternative.onclick = () => {
    if (busy) return;
    updateRoute();
    scheduleQuote(true);
};

orderButton.onclick = () => void run(async request => {
    if (!reviewed?.canFund || reviewed.estimate_only) return;
    if (Date.now() >= reviewed.expires_at) { clearReview(); throw Error('This quote expired. Get a fresh quote.'); }
    const quote = reviewed;
    const from = assetFor(get('from').value);
    const balance = await updateBalances();
    if (request !== version || reviewed !== quote || !modal.open) return;
    if (!enoughBalance(balance,quote.amount)) {
        quote.canFund = false;
        throw Error(balance == null ? 'Available balance could not be verified.' :
            'Insufficient ' + from.symbol + ' balance to complete this swap.');
    }
    if (!await ensureTransactionPin() || request !== version || reviewed !== quote || !modal.open) return;
    if (quote.route === 'managed' || quote.route === 'qiedex-managed') {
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
    status.textContent = 'Preparing the swap and checking network fees…';
    const order = quote.prepared || await api('/asset-swaps/prepare',{method:'POST',body:JSON.stringify({ticket:quote.ticket})});
    if (request !== version || reviewed !== quote || !modal.open) return;
    quote.prepared = order;
    quote.expires_at = Date.parse(order.transfer.expires_at);
    updateCountdown(quote);
    if (Date.now() >= quote.expires_at) { clearReview(); throw Error('This exchange order expired. Get a fresh quote.'); }
    const fee = order.transfer.maximum_network_fee + ' ' + order.transfer.fee_currency;
    const rent = /[1-9]/.test(order.transfer.account_rent) ?
        ' Account rent up to ' + order.transfer.account_rent + ' ' + order.transfer.fee_currency + '.' : '';
    const description = 'Swap ' + order.amount + ' ' + order.transfer.currency + ' for ' + order.estimated + ' ' +
        order.symbol + ' via ' + order.provider + '. Network fee up to ' + fee + '.' + rent;
    status.textContent = 'Authorize the swap with your transaction PIN.';
    const result = await withTransactionPin(description, pin =>
        api('/withdrawals',{method:'POST',body:JSON.stringify({quote_id:order.transfer.id,pin})}));
    if (!result || request !== version || reviewed !== quote || !modal.open) return;
    clearReview();
    const link = get('explorer');
    link.href = result.transaction_url;
    link.textContent = 'View funding transaction';
    link.hidden = false;
    if (result.status === 'confirmed') status.textContent = 'Funding confirmed. ' + order.provider + ' is processing the swap.';
    else if (result.status === 'failed' || result.status === 'review')
        status.textContent = 'Check the funding transaction before trying again.';
    else if (result.status === 'prepared') status.textContent = 'Funding is pending. Check its status before starting another swap.';
    else status.textContent = 'Swap submitted.';
    void load().catch(() => {});
},orderButton);
