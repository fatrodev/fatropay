import { generateKeyPair, signJWT } from '@walletconnect/relay-auth';
import { SignClient } from '@walletconnect/sign-client';
import { paymentQrSvg } from './qr.js';

const qieChain = 'eip155:1990';
const ethereumChain = 'eip155:1';
const signingChains = [qieChain, ethereumChain];
const timeout = 4 * 60000;
const relays = ['wss://relay.walletconnect.com', 'wss://relay.walletconnect.org'];
let clientPromise, currentRelay;

async function reachableRelay(projectId, signal) {
    const key = generateKeyPair();
    const attempt = new AbortController();
    const stop = () => attempt.abort();
    signal.addEventListener('abort', stop, {once:true});
    const timer = setTimeout(stop, 6000);
    try {
        return await Promise.any(relays.map(async relay => {
            const auth = await signJWT(crypto.randomUUID(), relay, 60, key);
            if (attempt.signal.aborted) throw Error('Relay check canceled');
            return new Promise((resolve, reject) => {
                const url = new URL(relay);
                url.searchParams.set('projectId', projectId);
                url.searchParams.set('auth', auth);
                const socket = new WebSocket(url);
                const settle = success => {
                    attempt.signal.removeEventListener('abort', cancel);
                    socket.onopen = socket.onerror = socket.onclose = null;
                    if (socket.readyState < WebSocket.CLOSING) socket.close();
                    if (success) resolve(relay);
                    else reject(Error('WalletConnect relay unavailable'));
                };
                const cancel = () => settle(false);
                socket.onopen = () => settle(true);
                socket.onerror = socket.onclose = cancel;
                attempt.signal.addEventListener('abort', cancel, {once:true});
            });
        }));
    } catch {
        throw Error('Could not reach WalletConnect. Try another network or sign in with email.');
    } finally {
        clearTimeout(timer);
        stop();
        signal.removeEventListener('abort', stop);
    }
}

async function walletClient(config, signal) {
    const existing = clientPromise && await clientPromise;
    if (existing?.core.relayer.connected) return existing;
    const relayUrl = await reachableRelay(config.project_id, signal);
    if (signal.aborted) throw signal.reason;
    if (existing) {
        if (relayUrl !== currentRelay) {
            await existing.core.relayer.restartTransport(relayUrl);
            currentRelay = relayUrl;
        }
        return existing;
    }
    const initializing = SignClient.init({
        projectId:config.project_id, relayUrl,
        metadata:{ name:'Fatropay', description:'Sign in to Fatropay with your QIE ID',
            url:location.origin, icons:[location.origin + '/apple-touch-icon.png'] }
    });
    currentRelay = relayUrl;
    clientPromise = initializing;
    try { return await initializing; }
    catch (error) {
        if (clientPromise === initializing) clientPromise = undefined;
        throw error;
    }
}

function signingAccount(session) {
    for (const chain of signingChains) {
        const namespace = session.namespaces[chain] || session.namespaces.eip155;
        if (!namespace?.methods.includes('personal_sign')) continue;
        for (const account of namespace.accounts) {
            const [namespaceId, reference, address] = account.split(':');
            if (namespaceId + ':' + reference === chain && /^0x[a-f0-9]{40}$/i.test(address))
                return {chain, address};
        }
    }
    return null;
}

function walletDialog() {
    const existing = document.getElementById('qie-mobile-wallet');
    if (existing) return existing;
    const dialog = document.createElement('dialog');
    dialog.id = 'qie-mobile-wallet';
    dialog.className = 'qie-mobile-dialog';
    dialog.setAttribute('aria-labelledby','qie-mobile-title');
    dialog.innerHTML = `<header><h2 id="qie-mobile-title">Connect mobile wallet</h2>
        <button id="qie-mobile-cancel" type="button" aria-label="Close wallet connection">Cancel</button></header>
        <p id="qie-mobile-status" role="status" aria-live="polite"></p>
        <div id="qie-mobile-qr" aria-label="Wallet pairing QR code"></div>
        <input id="qie-mobile-uri" type="text" aria-label="Wallet pairing link" readonly hidden>
        <div class="qie-mobile-actions"><a id="qie-mobile-open" hidden>Open QIE Wallet</a>
        <button id="qie-mobile-copy" type="button" hidden>Copy pairing link</button>
        <button id="qie-mobile-switch" type="button" hidden>Use another wallet</button></div>`;
    document.body.append(dialog);
    return dialog;
}

export async function mobileWalletProof({ config, challengeFor, autoOpen, makeSignature }) {
    const dialog = walletDialog();
    const status = document.getElementById('qie-mobile-status');
    const qr = document.getElementById('qie-mobile-qr');
    const link = document.getElementById('qie-mobile-open');
    const copy = document.getElementById('qie-mobile-copy');
    const switchWallet = document.getElementById('qie-mobile-switch');
    const manualUri = document.getElementById('qie-mobile-uri');
    const cancel = document.getElementById('qie-mobile-cancel');
    const abort = new AbortController();
    let wallet, session, timer, startupTimer, handoffTimer, returned;
    const finish = () => abort.abort(Error('Wallet connection canceled.'));
    const stopped = new Promise((_, reject) => abort.signal.addEventListener('abort', () => reject(abort.signal.reason), {once:true}));
    const wait = operation => Promise.race([operation, stopped]);
    const disconnect = value => value && wallet.disconnect({
        topic:value.topic, reason:{code:6000,message:'Connection attempt ended'}
    }).catch(() => {});
    function openWallet(pairingUri, fallback) {
        const base = pairingUri ? config.wallet_url : config.wallet_resume_url || config.wallet_open_url;
        if (!base) { fallback(); return; }
        const target = new URL(base);
        if (pairingUri) target.searchParams.set('uri', pairingUri);
        link.href = target.href;
        if (!autoOpen || target.protocol === 'https:') {
            link.hidden = false;
            fallback();
            return;
        }
        status.textContent = 'Opening QIE Wallet…';
        const showFallback = () => {
            if (document.hidden) {
                returned = () => { if (!document.hidden) showFallback(); };
                document.addEventListener('visibilitychange',returned);
                return;
            }
            document.removeEventListener('visibilitychange',returned);
            returned = undefined;
            fallback();
        };
        handoffTimer = setTimeout(showFallback,1500);
        try { location.href = target.href; } catch { clearTimeout(handoffTimer); showFallback(); }
    }
    const reset = () => {
        clearTimeout(handoffTimer);
        document.removeEventListener('visibilitychange',returned);
        returned = undefined;
        qr.replaceChildren();
        manualUri.hidden = true;
        manualUri.value = '';
        link.hidden = copy.hidden = switchWallet.hidden = true;
        link.removeAttribute('href');
        copy.onclick = switchWallet.onclick = null;
    };
    reset();
    status.textContent = 'Preparing a connection to your wallet…';
    dialog.addEventListener('close', finish, {once:true});
    cancel.onclick = finish;
    if (typeof dialog.showModal === 'function') dialog.showModal();
    else dialog.setAttribute('open','');
    startupTimer = setTimeout(() => {
        abort.abort(Error('WalletConnect did not finish creating a pairing. Try again or sign in with email.'));
    }, 20000);
    timer = setTimeout(() => abort.abort(Error('The wallet request expired. Return to this tab and try again.')), timeout);
    try {
        wallet = await wait(walletClient(config, abort.signal));
        const reusable = wallet.session.getAll().filter(value =>
            value.expiry > Date.now() / 1000 && signingAccount(value));
        if (reusable.length === 1) { clearTimeout(startupTimer); session = reusable[0]; }
        else {
            const { uri, approval } = await wait(wallet.connect({
                requiredNamespaces:{eip155:{chains:[ethereumChain],methods:['personal_sign'],events:[]}},
                optionalNamespaces:{eip155:{chains:[qieChain],methods:['personal_sign'],events:[]}}
            }));
            if (!uri) throw Error('Could not create a wallet pairing. Try again.');
            const approved = approval().then(async value => {
                if (abort.signal.aborted) { await disconnect(value); return null; }
                return value;
            });
            clearTimeout(startupTimer);
            copy.onclick = async () => {
                try { await navigator.clipboard.writeText(uri); status.textContent = 'Pairing link copied. Open it in a compatible wallet.'; }
                catch {
                    manualUri.hidden = false;
                    manualUri.value = uri;
                    manualUri.focus();
                    manualUri.select();
                    status.textContent = 'Select and copy the pairing link, then open it in QIE Wallet.';
                }
            };
            openWallet(uri, () => {
                copy.hidden = false;
                try {
                    qr.innerHTML = paymentQrSvg(uri);
                    status.textContent = 'If QIE Wallet did not open, scan the QR code or copy the pairing link.';
                } catch {
                    status.textContent = 'Copy the pairing link, then open it in QIE Wallet and approve the connection.';
                }
            });
            session = await wait(approved);
        }
        const account = signingAccount(session);
        if (!account) throw Error('The wallet did not approve message signing. Choose another wallet or use email sign-in.');
        reset();
        switchWallet.hidden = false;
        switchWallet.onclick = async () => {
            switchWallet.disabled = true;
            try {
                await disconnect(session);
                abort.abort(Error('Select the QIE ID action again to connect another wallet.'));
            } finally { switchWallet.disabled = false; }
        };
        status.textContent = 'Wallet connected. Preparing your QIE ID verification…';
        const challenge = await wait(challengeFor(account.address));
        const signing = wallet.request({
            topic:session.topic, chainId:account.chain,
            request:makeSignature(challenge.message,account.address), expiry:300
        });
        openWallet(null, () => {
            link.hidden = !link.hasAttribute('href');
            status.textContent = 'Approve the message for ' + challenge.name + ' in your wallet, then return to this tab.';
        });
        const signature = await wait(signing);
        if (typeof signature !== 'string' || !/^0x[0-9a-f]{130}$/i.test(signature))
            throw Error('The wallet returned an invalid signature. Try signing again.');
        return {nonce:challenge.nonce,signature};
    } finally {
        clearTimeout(timer);
        clearTimeout(startupTimer);
        cancel.onclick = null;
        dialog.removeEventListener('close',finish);
        if (dialog.open && typeof dialog.close === 'function') dialog.close();
        else dialog.removeAttribute('open');
        reset();
    }
}
