// Wallet discovery follows QIE's EIP-6963 announcement format.
const fatropayWalletProviders = new Map();
window.addEventListener('eip6963:announceProvider', ({detail}) => {
    if (typeof detail?.provider?.request === 'function' && typeof detail.info?.rdns === 'string')
        fatropayWalletProviders.set(detail.info.rdns, detail.provider);
});
window.dispatchEvent(new Event('eip6963:requestProvider'));

function fatropayMobileBrowser() {
    return /Android|iPhone|iPad|iPod|Mobile/.test(navigator.userAgent) ||
        (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
}
function fatropayQieProvider() {
    const qieProviders = [fatropayWalletProviders.get('me.qiewallet'), window.qie];
    const providers = fatropayMobileBrowser() ? qieProviders : [...qieProviders,
        ...(Array.isArray(window.ethereum?.providers) ? window.ethereum.providers : []), window.ethereum,
        ...fatropayWalletProviders.values()];
    return providers.find(provider => typeof provider?.request === 'function');
}

function fatropaySignRequest(message, address) {
    const bytes = new TextEncoder().encode(message);
    const hex = '0x' + Array.from(bytes, byte => byte.toString(16).padStart(2, '0')).join('');
    return {method:'personal_sign', params:[hex,address]};
}

async function signFatropayQieId(name, purpose, requestChallenge) {
    const challengeFor = address => requestChallenge({name:name.trim(),purpose,address});
    window.dispatchEvent(new Event('eip6963:requestProvider'));
    const provider = fatropayQieProvider();
    if (provider) {
        const [address] = await provider.request({method:'eth_requestAccounts'});
        if (!address) throw Error('Connect the wallet linked to your QIE ID.');
        const challenge = await challengeFor(address);
        const signature = await provider.request(fatropaySignRequest(challenge.message,address));
        return {nonce:challenge.nonce,signature};
    }
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 10000);
    let config;
    try {
        const response = await fetch('/api/auth/qie/mobile', {signal:controller.signal});
        if (!response.ok) throw Error();
        config = await response.json();
    } catch {
        throw Error('Could not load mobile wallet pairing. Check your connection and try again.');
    } finally { clearTimeout(timer); }
    if (!config.project_id) throw Error('Mobile wallet connection is unavailable. Use the QIE Wallet browser or sign in with email.');
    const { mobileWalletProof } = await import('/vendor/walletconnect.js?v=qie-auto-connect');
    return mobileWalletProof({config,challengeFor,autoOpen:fatropayMobileBrowser(),makeSignature:fatropaySignRequest});
}
