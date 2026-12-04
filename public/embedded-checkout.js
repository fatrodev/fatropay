import { applyCheckoutDesign } from './checkout-design.js';

(() => {
    const $ = id => document.getElementById(id);
    const preview = location.pathname === '/chat/preview';
    const endpoint = '/api/checkout-widget/' + location.pathname.split('/').filter(Boolean).at(-1);
    let checkout, settings, quotes = [], poll, clientId, attemptKey, lastQr, lockedAsset;
    let parentAppearance;
    function paintDesign() {
        if (!settings) return;
        const inherited = settings.embed_origin && parentAppearance?.origin === settings.embed_origin
            ? parentAppearance.appearance : undefined;
        applyCheckoutDesign(document.body, settings, inherited);
    }
    window.addEventListener('message', event => {
        if (window.parent === window || event.source !== window.parent || event.data?.type !== 'fatropay:appearance') return;
        parentAppearance = { origin:event.origin, appearance:event.data.appearance };
        paintDesign();
    });
    const usd = cents => !Number.isSafeInteger(cents) ? 'Price needed' : new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD' }).format(cents / 100);
    const selectedProduct = () => settings.products?.find(product =>
        product.id === $('products').querySelector('input:checked')?.value);

    function renderProducts() {
        if (!settings.products?.length) {
            $('total').textContent = usd(settings.usd_cents);
            return;
        }
        $('product-field').hidden = false;
        $('total').hidden = $('start-button').disabled = true;
        $('products').replaceChildren(...settings.products.map(product => {
            const label = document.createElement('label'), input = document.createElement('input');
            const info = document.createElement('span'), price = document.createElement('strong');
            label.className = 'widget-product';
            input.type = 'radio';
            input.name = 'product';
            input.value = product.id;
            input.required = true;
            info.textContent = product.name;
            if (product.description) {
                const description = document.createElement('small');
                description.textContent = product.description;
                info.append(description);
            }
            price.textContent = usd(product.usd_cents);
            label.append(input, info, price);
            return label;
        }));
        $('products').onchange = () => {
            const product = selectedProduct();
            $('total').hidden = $('start-button').disabled = !product;
            if (product) $('total').textContent = usd(product.usd_cents);
        };
    }

    async function request(path, body) {
        const response = await fetch(path, {
            credentials: 'same-origin',
            ...(body ? { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) } : {})
        });
        if (response.status === 401) throw Error('Sign in to the test tunnel and reopen this checkout.');
        if (!response.headers.get('Content-Type')?.includes('application/json'))
            throw Error('Checkout could not be loaded. Refresh the page or try again shortly.');
        const result = await response.json();
        if (!response.ok) throw Error(result.error || 'Checkout is unavailable.');
        return result;
    }

    function showStage(id) {
        for (const stage of ['start', 'choose', 'payment']) $(stage).hidden = stage !== id;
    }

    async function action(button, task) {
        button.disabled = true;
        const confirming = button === $('choose-button');
        if (confirming) {
            $('asset').disabled = true;
            button.textContent = 'Preparing payment details…';
        }
        $('message').textContent = '';
        try { await task(); }
        catch (error) { $('message').textContent = error.message; }
        finally {
            button.disabled = false;
            if (confirming) button.textContent = 'Show payment address and QR';
            if (confirming && !$('choose').hidden) {
                $('asset').disabled = Boolean(lockedAsset);
                showQuote();
            }
        }
    }

    function showQuote() {
        const quote = quotes.find(item => item.id === $('asset').value);
        $('quote').textContent = quote
            ? preview
                ? quote.symbol + ' on ' + quote.network_name + ' selected. Live token amounts appear after publishing.'
                : FatropayAmount.label(quote.amount,{symbol:quote.symbol,price:quote.price_usd}) + ' ' + quote.symbol + ' on ' + quote.network_name
            : quotes.length ? 'Choose the token and network you want to use.' : 'No token quotes are available right now.';
        $('choose-button').disabled = !quote;
    }

    async function refreshChoices() {
        const session = await request(checkout.session_url);
        $('total').textContent = usd(session.usd_cents);
        if (session.checkout_api) return showPayment(session.checkout_api);
        if (session.expired) {
            $('message').textContent = 'The checkout expired. Start a new payment.';
            clientId = undefined;
            $('selected-product').hidden = true;
            showStage('start');
            return;
        }
        renderChoices(session.assets, session.selected_asset);
    }

    function renderChoices(assets, selectedAsset) {
        const selected = $('asset').value;
        quotes = assets;
        lockedAsset = selectedAsset;
        const placeholder = new Option('Choose a token and network', '');
        placeholder.disabled = true;
        $('asset').replaceChildren(placeholder, ...quotes.map(quote => TokenPicker.option(quote)));
        $('asset').value = lockedAsset || (quotes.some(quote => quote.id === selected) ? selected : '');
        $('asset').disabled = Boolean(lockedAsset);
        $('token-availability').hidden = preview || Boolean(lockedAsset) || quotes.length !== 1;
        showStage('choose');
        showQuote();
    }

    async function showPayment(paths) {
        clearTimeout(poll);
        showStage('payment');
        try {
            const payment = await request(paths.status_url);
            $('instructions').hidden = !payment.can_pay;
            $('amount-due').textContent = FatropayAmount.label(payment.amount_due,{symbol:payment.currency}) + ' ' + payment.currency;
            $('amount-due').title = payment.amount_due + ' ' + payment.currency;
            $('network').textContent = 'Send only on ' + payment.network_name + '.';
            $('deadline').textContent = 'Payment deadline ' + new Date(payment.expires_at).toLocaleTimeString();
            $('address').value = payment.address;
            $('copy-amount').value = payment.amount_due;
            $('open-wallet').hidden = !payment.payment_uri;
            if (payment.payment_uri) $('open-wallet').href = payment.payment_uri;
            if (payment.can_pay && lastQr !== payment.amount_due) {
                lastQr = payment.amount_due;
                $('qr').src = paths.qr_url + '?amount=' + encodeURIComponent(lastQr);
            }
            const status = {
                pending: 'Waiting for payment.',
                partial: 'Partial payment received. Send the remaining amount shown below.',
                confirming: 'Waiting for payment verification. Do not send another payment.',
                late_confirming: 'This payment request has expired. If you already sent funds, contact the merchant.',
                late_payment: 'Payment confirmed after expiry. Contact the merchant.',
                expired: 'This payment request has expired.'
            };
            $('payment-status').textContent = payment.status === 'paid' ? settings.receipt_text :
                payment.status === 'late_payment' ? status.late_payment :
                !payment.verification_available ? 'Network verification is temporarily unavailable.' : status[payment.status] || 'Checking payment…';
            if (payment.status === 'paid' && payment.success_url) {
                const successUrl = new URL(payment.success_url, location.origin).href;
                if (window.parent === window) {
                    location.replace(successUrl);
                } else {
                    $('success-link').href = successUrl;
                    $('success-link').hidden = false;
                    if (settings.embed_origin)
                        window.parent.postMessage({ type: 'fatropay:payment-confirmed', url: successUrl }, settings.embed_origin);
                }
            }
            if (payment.monitoring_active !== false && !['paid', 'late_payment'].includes(payment.status)) {
                const expired = Date.parse(payment.server_time) >= Date.parse(payment.expires_at);
                poll = setTimeout(() => showPayment(paths), expired ? 30_000 : 3000);
            }
        } catch (error) {
            $('payment-status').textContent = error.message;
            poll = setTimeout(() => showPayment(paths), 15000);
        }
    }

    function renderCheckout(data) {
        settings = data;
        paintDesign();
        $('test-network').hidden = data.testnet !== true;
        $('merchant').textContent = data.merchant || '';
        $('title').textContent = data.title;
        $('description').textContent = data.description || '';
        renderProducts();
        $('reference-field').hidden = !data.ask_reference;
        $('start-button').textContent = data.button_label || 'Continue to payment';
        showStage('start');
    }

    $('change-product').onclick = () => {
        $('selected-product').hidden = $('hosted').hidden = true;
        $('message').textContent = '';
        showStage('start');
    };
    $('asset').onchange = () => {
        showQuote();
        if (!$('choose-button').disabled) $('choose-button').focus();
    };

    if (preview) {
        document.body.classList.add('checkout-preview');
        $('preview-notice').hidden = false;
        try {
            const raw = new URLSearchParams(location.hash.slice(1)).get('draft');
            const draft = raw && raw.length <= 16000 ? JSON.parse(raw) : null;
            if (typeof draft?.title !== 'string') throw Error();
            draft.products = Array.isArray(draft.products) ? draft.products.slice(0, 12)
                .filter(product => typeof product?.name === 'string')
                .map((product, index) => ({ ...product, id: String(index) })) : [];
            const tokens = Array.isArray(draft.tokens) ? draft.tokens.slice(0, 100)
                .filter(token => typeof token?.symbol === 'string' && typeof token.network_name === 'string')
                .map((token, index) => ({ ...token, id: String(index) })) : [];
            renderCheckout(draft);
            $('refresh-tokens').hidden = true;
            $('choose-button').textContent = 'Preview payment details';
            $('choose').onsubmit = event => {
                event.preventDefault();
                const quote = quotes.find(item => item.id === $('asset').value);
                if (!quote) return;
                $('preview-payment-token').textContent = quote.symbol + ' on ' + quote.network_name;
                $('preview-payment').hidden = false;
                $('instructions').hidden = true;
                showStage('payment');
                $('preview-back').focus();
            };
            $('preview-back').onclick = () => {
                showStage('choose');
                $('choose-button').focus();
            };
            $('start').onsubmit = event => {
                event.preventDefault();
                const product = selectedProduct();
                $('selected-product').textContent = product?.name || '';
                $('selected-product').hidden = $('change-product').hidden = !product;
                $('total').textContent = usd(product ? product.usd_cents : settings.usd_cents);
                $('asset').value = '';
                renderChoices(tokens);
            };
        } catch {
            $('message').textContent = 'Open a preview link from your Fatropay AI conversation.';
        }
        return;
    }

    $('start').onsubmit = event => {
        event.preventDefault();
        void action($('start-button'), async () => {
            const product = selectedProduct(), reference = $('reference').value.trim();
            if (settings.products?.length && !product) throw Error('Choose a product to continue.');
            const key = JSON.stringify([product?.id, reference]);
            if (!clientId || key !== attemptKey) {
                clientId = crypto.randomUUID();
                attemptKey = key;
            }
            const result = await request(endpoint + '/session', {
                client_id: clientId, reference, product_id: product?.id,
                expected_usd_cents: product?.usd_cents ?? settings.usd_cents
            });
            if (checkout?.session_url !== result.checkout_api.session_url) $('asset').value = '';
            checkout = result.checkout_api;
            $('selected-product').hidden = !product;
            $('selected-product').textContent = product?.name || '';
            $('change-product').hidden = !product;
            $('hosted').href = result.checkout_url;
            $('hosted').hidden = false;
            await refreshChoices();
        });
    };
    $('refresh-tokens').onclick = () => void action($('refresh-tokens'), refreshChoices);
    $('choose').onsubmit = event => {
        event.preventDefault();
        const quote = quotes.find(item => item.id === $('asset').value);
        if (!quote) return;
        void action($('choose-button'), async () => {
            let selected;
            try {
                selected = await request(checkout.select_url, { asset_id: quote.id, price_units: quote.price_units, expected_amount:quote.amount });
            } catch (error) {
                await refreshChoices();
                throw error;
            }
            $('hosted').href = selected.checkout_url;
            await showPayment(selected.checkout_api);
        });
    };
    async function copy(value) {
        try { await navigator.clipboard.writeText(value); $('message').textContent = 'Copied.'; }
        catch { $('message').textContent = 'Select the text to copy it.'; }
    }
    $('copy').onclick = () => copy($('address').value);
    $('copy-amount').onclick = () => copy($('copy-amount').value);

    request(endpoint).then(renderCheckout).catch(error => { $('message').textContent = error.message; });
})();
