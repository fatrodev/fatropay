(() => {
    if (window.top !== window.self || ['/chat/preview', '/invoice-preview'].includes(location.pathname.replace(/\/+$/, ''))) return;

    const cookie = 'fatropay_cookie_notice=v1';
    let acknowledged = false;
    try {
        acknowledged = document.cookie.split(';').some(value => value.trim() === cookie);
    } catch {
        // The browser may deny cookie access.
    }
    const notice = document.createElement('section');
    notice.className = 'fatropay-cookie-notice';
    notice.setAttribute('aria-labelledby', 'fatropay-cookie-title');
    notice.innerHTML = `
        <div>
            <h2 id="fatropay-cookie-title">Cookies on Fatropay</h2>
            <p>We use essential cookies to keep you signed in and remember your choice.
                <a href="/terms#cookies">Read our cookie terms</a>.</p>
        </div>
        <button type="button">Acknowledge cookies</button>`;

    const acknowledge = notice.querySelector('button');
    let returnFocus;
    acknowledge.addEventListener('click', () => {
        const secure = location.protocol === 'https:' ? '; Secure' : '';
        try {
            document.cookie = cookie + '; Max-Age=15552000; Path=/; SameSite=Lax' + secure;
        } catch {
            // Keep the acknowledgment for this page when cookies are blocked.
        }
        acknowledged = true;
        notice.hidden = true;
        returnFocus?.focus();
        returnFocus = undefined;
    });
    notice.hidden = acknowledged;
    document.body.append(notice);

    function showNotice(trigger) {
        returnFocus = trigger;
        notice.hidden = false;
        acknowledge.focus();
    }

    for (const trigger of document.querySelectorAll('[data-cookie-notice]')) {
        trigger.addEventListener('click', () => showNotice(trigger));
    }

    const signup = document.querySelector('#auth-form');
    signup?.addEventListener('submit', event => {
        if (acknowledged || document.querySelector('#register-tab').getAttribute('aria-selected') !== 'true') return;
        event.preventDefault();
        event.stopImmediatePropagation();
        showNotice(event.submitter);
    }, { capture: true });
})();
