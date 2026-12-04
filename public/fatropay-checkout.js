(() => {
    const script = document.currentScript;
    const id = script?.dataset.fatropaySite;
    if (!id || !/^[a-f0-9]{48}$/.test(id)) return;
    const mount = document.querySelector('[data-fatropay-checkout]') || document.body;
    const src = new URL('/embed/checkout/' + id, script.src);
    const frame = document.createElement('iframe');
    frame.src = src;
    frame.title = 'Pay with Fatropay';
    frame.width = '100%';
    frame.height = '740';
    frame.style.border = '0';
    frame.allow = 'clipboard-write';
    frame.referrerPolicy = 'no-referrer';
    function hex(value) {
        value = (value || '').trim();
        if (/^#[0-9a-f]{6}$/i.test(value)) return value;
        if (/^#[0-9a-f]{3}$/i.test(value)) return '#' + [...value.slice(1)].map(char => char + char).join('');
        const rgb = /^rgba?\(\s*(\d{1,3}),\s*(\d{1,3}),\s*(\d{1,3})(?:,\s*1(?:\.0+)?)?\s*\)$/.exec(value);
        if (!rgb || rgb.slice(1).some(channel => Number(channel) > 255)) return null;
        return '#' + rgb.slice(1).map(channel => Number(channel).toString(16).padStart(2, '0')).join('');
    }

    frame.addEventListener('load', () => {
        const style = getComputedStyle(mount), root = getComputedStyle(document.documentElement);
        const primary = document.querySelector('button.primary, a.primary, [data-primary-action], .button');
        const font = style.fontFamily.toLowerCase();
        const appearance = {
            surface: hex(style.getPropertyValue('--fatropay-surface')) || hex(style.backgroundColor) ||
                hex(getComputedStyle(document.body).backgroundColor) || hex(root.backgroundColor),
            text: hex(style.getPropertyValue('--fatropay-text')) || hex(style.color),
            accent: hex(style.getPropertyValue('--fatropay-accent')) ||
                hex(document.querySelector('meta[name="theme-color"]')?.content) ||
                (primary ? hex(getComputedStyle(primary).backgroundColor) : null),
            font: font.includes('monospace') ? 'mono' : /(^|,)\s*serif\s*($|,)/.test(font) ? 'serif' : 'sans'
        };
        frame.contentWindow.postMessage({ type:'fatropay:appearance', appearance }, src.origin);
    });
    window.addEventListener('message', event => {
        if (event.source !== frame.contentWindow || event.origin !== src.origin ||
            event.data?.type !== 'fatropay:payment-confirmed') return;
        try {
            const url = new URL(event.data.url);
            const defaultReceipt = url.origin === src.origin && /^\/pay\/[a-f0-9]{48}\/confirmed$/.test(url.pathname);
            if ((url.protocol === 'https:' || defaultReceipt) && !url.username && !url.password)
                location.replace(url.href);
        } catch {}
    });
    mount.append(frame);
})();
