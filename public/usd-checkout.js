const $ = id => document.getElementById(id);
const token = location.pathname.split('/').filter(Boolean).at(-1);
const endpoint = '/api/usd-checkout/' + encodeURIComponent(token);
const select = $('asset'), form = $('selection'), error = $('error'), retry = $('retry'), button = $('continue');
let choices = [], expiresAt = 0, offset = 0, lockedAsset, busy = false;

function countdown() {
    if (!expiresAt) return;
    const seconds = Math.max(0, Math.ceil((expiresAt - Date.now() - offset) / 1000));
    $('timer').textContent = String(Math.floor(seconds / 60)).padStart(2, '0') + ':' + String(seconds % 60).padStart(2, '0');
    if (!seconds) {
        button.disabled = true;
        form.hidden = true;
        error.textContent = 'This checkout has expired. Contact the merchant for a new payment link.';
    }
}

function showQuote() {
    const selected = choices.find(asset => asset.id === select.value);
    $('quote').textContent = selected ? FatropayAmount.label(selected.amount,{symbol:selected.symbol,price:selected.price_usd}) + ' ' + selected.symbol + ' on ' + selected.network_name : '';
    $('exact-quote').textContent = selected ? selected.amount + ' ' + selected.symbol : '';
    $('quote-summary').hidden = !selected;
    button.disabled = busy || !selected || Date.now() + offset >= expiresAt;
}

async function load() {
    if (busy) return;
    busy = button.disabled = true;
    error.textContent = '';
    retry.hidden = true;
    const previous = select.value;
    try {
        const response = await fetch(endpoint, { cache: 'no-store' });
        const data = await response.json();
        if (!response.ok) throw Error(data.error || 'Checkout unavailable.');
        expiresAt = Date.parse(data.expires_at);
        offset = Date.parse(data.server_time) - Date.now();
        countdown();
        $('reference').textContent = data.reference ? 'Reference: ' + data.reference : '';
        $('checkout-environment').textContent = data.testnet ? data.network_name.toUpperCase() + ' · SAMPLE USD RATE' : 'MAINNET';
        $('merchant').textContent = 'Payment to ' + data.merchant;
        $('total').textContent = new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD' }).format(data.usd_cents / 100);
        if (data.checkout_url) {
            location.replace(data.checkout_url);
            return;
        }
        if (data.expired) throw Error('This checkout has expired. Contact the merchant for a new payment link.');
        lockedAsset = data.selected_asset;
        choices = data.assets;
        if (!choices.length) throw Error('No tokens currently have an available exchange rate. Please retry.');
        const placeholder = new Option('Choose a token and network', '');
        placeholder.disabled = true;
        select.replaceChildren(placeholder, ...choices.map(asset => new Option(asset.symbol + ' · ' + asset.network_name, asset.id)));
        select.value = lockedAsset || (choices.some(asset => asset.id === previous) ? previous : '');
        select.disabled = Boolean(lockedAsset);
        $('token-availability').hidden = Boolean(lockedAsset) || choices.length !== 1;
        retry.hidden = Boolean(lockedAsset);
        form.hidden = false;
    } catch (reason) {
        error.textContent = reason.message;
        form.hidden = true;
        retry.hidden = false;
    } finally {
        busy = false;
        showQuote();
    }
}

select.addEventListener('change', showQuote);
retry.addEventListener('click', () => void load());
form.addEventListener('submit', async event => {
    event.preventDefault();
    const selected = choices.find(asset => asset.id === select.value);
    if (!selected || busy || button.disabled) return;
    if (Date.now() + offset >= expiresAt) { countdown(); return; }
    busy = button.disabled = select.disabled = true;
    error.textContent = '';
    try {
        const response = await fetch(endpoint + '/select', {
            method: 'POST', headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ asset_id: selected.id, price_units: selected.price_units, expected_amount:selected.amount })
        });
        const data = await response.json();
        if (!response.ok) throw Error(data.error || 'Payment could not be prepared.');
        location.assign(data.checkout_url);
    } catch (reason) {
        busy = false;
        error.textContent = reason.message;
        retry.hidden = false;
        select.disabled = Boolean(lockedAsset);
        showQuote();
    }
});
setInterval(countdown, 1000);
void load();
