const $ = selector => document.querySelector(selector);
const emailModes = {
    forgot: ['Reset your password', 'Enter the email address you use to sign in.', 'Send reset link', 'forgot-password'],
    resend: ['Verify your email', 'Enter your email address to get a new verification link.', 'Send verification link', 'resend-verification'],
    verify: ['Confirm your email address', 'Confirm this address to activate your Fatropay account.', 'Verify email', 'verify-email'],
    reset: ['Choose a new password', 'Enter and confirm your new Fatropay password.', 'Update password', 'reset-password']
};
let mode = 'login', busy = false, useQie = false, qieProof;
const linkToken = new URLSearchParams(location.hash.slice(1)).get('token');

function notify(text, success = false) {
    const status = $('#auth-message');
    status.textContent = text;
    status.dataset.success = String(success);
}

const accountTypeField = $('#account-type-field');

function updateSignupName() {
    const selected = accountTypeField.querySelector('input:checked');
    const business = selected?.value === 'business';
    const name = $('#name');
    const autocomplete = business ? 'organization' : 'name';
    if (name.autocomplete !== autocomplete) name.value = '';
    $('#signup-name-label').textContent = business ? 'Business name' : 'Full name';
    name.autocomplete = autocomplete;
    name.placeholder = business ? 'Your business name' : 'Your full name';
    name.required = mode === 'register' && Boolean(selected);
    name.disabled = $('#name-field').hidden = !name.required;
}

accountTypeField.addEventListener('change', updateSignupName);

function setMode(value, initial = false) {
    mode = Object.hasOwn(emailModes, value) || value === 'register' ? value : 'login';
    const emailMode = emailModes[mode], register = mode === 'register';
    const reset = mode === 'reset', verify = mode === 'verify', needsAddress = mode === 'forgot' || mode === 'resend';
    $('#auth-tabs').hidden = Boolean(emailMode);
    $('#auth-form').hidden = Boolean(emailMode);
    $('#account-email-form').hidden = !emailMode;
    $('#login-links').hidden = mode !== 'login';
    $('#email-links').hidden = !emailMode;
    $('#verify-retry').hidden = !verify;
    $('#reset-retry').hidden = !reset;
    $('#recovery-email-field').hidden = !needsAddress;
    $('#recovery-email').disabled = !needsAddress;
    $('#reset-password-field').hidden = !reset;
    $('#new-password').disabled = $('#confirm-password').disabled = !reset;
    $('#new-password').value = $('#confirm-password').value = '';
    $('#login-tab').setAttribute('aria-selected', String(!register));
    $('#register-tab').setAttribute('aria-selected', String(register));
    $('#username-field').hidden = $('#username').disabled = !register;
    accountTypeField.hidden = accountTypeField.disabled = !register;
    updateSignupName();
    $('#password-help').hidden = !register;
    $('#password').minLength = register ? 12 : 1;
    $('#password').autocomplete = register ? 'new-password' : 'current-password';
    setQieMode(false);
    const sandbox = document.body.dataset.sandbox;
    const title = register ? 'Create your account' : 'Welcome back.';
    const description = register ? 'Create your workspace and verify your email to sign in.' : 'Sign in to your Fatropay workspace.';
    $('#auth-title').textContent = emailMode?.[0] || (sandbox ? sandbox + ' sandbox' : title);
    $('#auth-description').textContent = emailMode?.[1] || (sandbox
        ? (register ? 'Create a separate test account to try payments.' : 'Sign in with your sandbox account.')
        : description);
    $('#email-submit').textContent = emailMode?.[2] || '';
    $('#email-submit').disabled = (reset || verify) && !linkToken;
    if (needsAddress) $('#recovery-email').value ||= $('#email').value;
    notify($('#email-submit').disabled ? 'Open the link from your email or request a new one.' : '');
    if (!initial) history.replaceState(null, '', mode === 'login' ? '/login' : '/login?mode=' + mode);
}

function setQieMode(enabled) {
    useQie = enabled;
    qieProof = undefined;
    const login = mode === 'login', register = mode === 'register';
    const walletLogin = login && useQie;
    $('#auth-methods').hidden = Boolean(document.body.dataset.sandbox) || (!login && !register);
    $('#password-method').setAttribute('aria-pressed', String(!useQie));
    $('#qie-method').setAttribute('aria-pressed', String(useQie));
    $('#password-method span').textContent = register ? 'Email' : 'Email or username';
    $('#qie-id-help').textContent = register ? 'Connect your wallet to find your QIE ID. Your email and password are used for account recovery.'
        : 'Connect your wallet and Fatropay will find your linked QIE ID.';
    $('#qie-login-field').hidden = !useQie;
    $('#qie-login-wallet-help').hidden = !useQie || Boolean(fatropayQieProvider());
    $('#login-identifier-field').hidden = $('#email').disabled = walletLogin;
    $('#login-identifier-label').textContent = register ? 'Email address' : 'Email or username';
    $('#email').type = register ? 'email' : 'text';
    $('#email').placeholder = register ? 'you@example.com' : 'Email address or username';
    $('#login-password-field').hidden = $('#password').disabled = walletLogin;
    $('#login-links').hidden = !login || walletLogin;
    $('#submit').replaceChildren(document.createTextNode(register
        ? (useQie ? 'Create account with QIE ID ' : 'Create account ')
        : (walletLogin ? 'Sign in with QIE ID ' : 'Sign in ')), FatropayIcon('arrow-up-right'));
}

async function submit(endpoint, payload) {
    const response = await fetch('/api/auth/' + endpoint, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Fatropay-Client': 'dashboard' },
        body: JSON.stringify(payload)
    });
    const result = await response.json();
    if (!response.ok && !result.verification_required && !result.two_factor_required)
        throw Error(result.error || 'Unable to complete your request');
    return result;
}

function handleForm(button, task) {
    return async event => {
        event.preventDefault();
        if (busy || button.disabled) return;
        busy = button.disabled = true;
        notify('');
        try {
            await task(event.target);
        } catch (error) {
            notify(error.message);
        } finally {
            busy = button.disabled = false;
        }
    };
}

$('#login-tab').onclick = () => { if (!busy) setMode('login'); };
$('#register-tab').onclick = () => { if (!busy) setMode('register'); };
for (const [id, method] of [['password-method', false], ['qie-method', true]]) {
    $('#' + id).onclick = () => {
        if (busy || useQie === method) return;
        setQieMode(method);
        notify('');
    };
}
for (const link of document.querySelectorAll('[data-auth-mode]')) {
    link.onclick = event => {
        event.preventDefault();
        if (!busy) setMode(link.dataset.authMode);
    };
}
$('#show-password').onclick = () => {
    const show = $('#password').type === 'password';
    $('#password').type = show ? 'text' : 'password';
    $('#show-password').textContent = show ? 'Hide' : 'Show';
    $('#show-password').setAttribute('aria-pressed', String(show));
};

const loginCodeDialog = $('#login-authenticator');
const loginCodeForm = $('#login-authenticator-form');
const loginDigits = pinDigits(loginCodeForm,'totp');
let pendingLogin;
function requestLoginCode(endpoint,payload) {
    pendingLogin = {endpoint,payload};
    $('#login-authenticator-status').textContent = '';
    loginDigits.clear();
    loginCodeDialog.showModal();
    loginDigits.focus();
}
$('#login-authenticator-close').onclick = () => loginCodeDialog.close();
loginCodeDialog.addEventListener('close', () => { pendingLogin = undefined; loginDigits.clear(); });
loginCodeForm.onsubmit = async event => {
    event.preventDefault();
    const button = event.submitter, code = loginDigits.value(), status = $('#login-authenticator-status');
    if (!pendingLogin || button.disabled) return;
    if (!/^\d{6}$/.test(code)) { status.textContent = 'Enter all six digits.'; return; }
    const attempt = pendingLogin;
    button.disabled = true;
    loginDigits.clear();
    try {
        const result = await submit(attempt.endpoint,{...attempt.payload,totp_code:code});
        if (pendingLogin !== attempt) return;
        if (result.two_factor_required) throw Error('Enter a fresh authenticator code.');
        if (result.verification_required) {
            loginCodeDialog.close();
            setMode('resend');
            notify(result.error || 'Verify your email before signing in.');
            return;
        }
        location.assign('/dashboard');
    } catch (error) {
        if (pendingLogin === attempt) { status.textContent = error.message; loginDigits.focus(); }
    } finally { button.disabled = false; }
};

$('#auth-form').onsubmit = handleForm($('#submit'), async form => {
    const payload = Object.fromEntries(new FormData(form));
    if (useQie) {
        const walletDetected = Boolean(fatropayQieProvider());
        $('#qie-login-wallet-help').hidden = walletDetected;
        payload.qie_proof = qieProof ||= await signFatropayQieId('', mode, body => submit('qie/challenge', body));
    }
    if (useQie) notify('Wallet signature received. Verifying your QIE ID…', true);
    let result;
    try {
        result = await submit(useQie && mode === 'login' ? 'qie/login' : mode, payload);
    } catch (error) {
        qieProof = undefined;
        throw error;
    }
    if (result.two_factor_required) {
        requestLoginCode(useQie ? 'qie/login' : mode,payload);
        return;
    }
    if (!result.verification_required) {
        location.assign('/dashboard');
        return;
    }
    $('#password').value = '';
    if (result.email) $('#recovery-email').value = result.email;
    setMode('resend');
    notify(result.error || (result.email_delivery_failed ?
        'Your account was created. Request a new verification email in a minute.' :
        'Check your inbox for the link to verify your email.'), !result.error && !result.email_delivery_failed);
});

$('#account-email-form').onsubmit = handleForm($('#email-submit'), async () => {
    const reset = mode === 'reset', verify = mode === 'verify';
    const password = $('#new-password').value;
    if (reset && password !== $('#confirm-password').value)
        throw Error('The passwords do not match.');
    await submit(emailModes[mode][3], reset ? { token: linkToken, password } :
        verify ? { token: linkToken } : { email: $('#recovery-email').value });
    if (reset || verify) {
        setMode('login');
        notify(reset ? 'Password updated. Sign in with your new password.' : 'Email verified. You can now sign in.', true);
    } else {
        notify(mode === 'forgot' ? 'If this address can receive a reset link, we’ll send one shortly.' :
            'If this address needs verification, we’ll send a link shortly.', true);
    }
});

setMode(new URLSearchParams(location.search).get('mode'), true);
