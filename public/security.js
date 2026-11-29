(() => {
    const $ = id => document.getElementById('security-' + id);
    const modal = $('modal'), route = '/security/two-factor';
    let mode = 'setup', revision = 0;
    function render(next) {
        mode = next;
        const enrolling = next === 'enable', enabled = next === 'enabled', disabling = next === 'disable';
        $('setup').hidden = !enrolling;
        $('disable').hidden = !enabled;
        $('cancel').hidden = !disabling;
        $('password-field').hidden = $('password').disabled = enrolling || enabled;
        $('password').value = '';
        if (!enrolling) {
            $('qr').removeAttribute('src');
            $('secret').textContent = '';
        }
        $('submit').textContent = { setup:'Set up authenticator', enable:'Enable 2FA', disable:'Confirm disable' }[next] || '';
        $('form').hidden = enabled;
    }
    function showEnabled() {
        render('enabled');
        $('status').textContent = '2FA is enabled.';
    }
    $('disable').onclick = () => {
        render('disable');
        $('status').textContent = 'Enter your password, then confirm with your transaction PIN.';
        $('password').focus();
    };
    $('cancel').onclick = () => {
        showEnabled();
        $('disable').focus();
    };
    async function load() {
        const request = ++revision;
        $('form').hidden = $('disable').hidden = true;
        $('status').textContent = 'Loading security settings…';
        try {
            const { enabled } = await api(route);
            if (!modal.open || request !== revision) return;
            if (enabled) showEnabled();
            else {
                render('setup');
                $('status').textContent = 'Enable 2FA to protect sign-in.';
            }
        } catch (error) { if (modal.open && request === revision) $('status').textContent = error.message; }
    }
    $('form').onsubmit = async event => {
        event.preventDefault();
        if ($('submit').disabled || mode === 'enabled') return;
        const request = revision;
        $('submit').disabled = $('cancel').disabled = true;
        try {
            const password = $('password').value;
            const submit = code => api(route + '/' + mode, {method:'POST',body:JSON.stringify({password,code})});
            if (mode === 'disable' && !await ensureTransactionPin()) return;
            const result = mode === 'setup' ? await submit() : mode === 'enable'
                ? await withCredential('totp','Enable two-factor authentication',submit)
                : await withTransactionPin('Disable two-factor authentication',pin =>
                    api(route + '/disable',{method:'POST',body:JSON.stringify({password,pin})}));
            if (!result) return;
            if (!modal.open || request !== revision) return;
            if (mode === 'setup') {
                render('enable');
                $('secret').textContent = result.secret;
                $('qr').src = '/api/v1' + route + '/qr?' + Date.now();
                $('status').textContent = 'Enter the code from your authenticator to finish setup.';
            } else if (result.enabled) showEnabled();
            else {
                render('setup');
                $('status').textContent = '2FA has been disabled.';
            }
        } catch (error) {
            if (modal.open && request === revision) {
                $('password').value = '';
                $('status').textContent = error.message;
            }
        } finally { $('submit').disabled = $('cancel').disabled = false; }
    };
    modal.addEventListener('close', () => {
        revision++;
        render('setup');
        $('form').hidden = true;
    });
    window.openFatropaySecurity = () => { openWalletModal(modal.id); if (modal.open) void load(); };
    for (const trigger of document.querySelectorAll('[data-open-modal="security-modal"]'))
        trigger.addEventListener('click', () => { if (modal.open) void load(); });
})();
