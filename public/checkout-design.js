const color = value => typeof value === 'string' && /^#[0-9a-f]{6}$/i.test(value) ? value.toLowerCase() : null;

export function normalizeAppearance(value) {
    return {
        surface: color(value?.surface),
        text: color(value?.text),
        accent: color(value?.accent),
        radius: ['square', 'soft', 'rounded'].includes(value?.radius) ? value.radius : null,
        font: ['sans', 'serif', 'mono'].includes(value?.font) ? value.font : null,
        alignment: ['left', 'center'].includes(value?.alignment) ? value.alignment : null,
        layout: ['stacked', 'split', 'grid'].includes(value?.layout) ? value.layout : null,
        inherit_site: value?.inherit_site === true
    };
}

function luminance(hex) {
    const [r, g, b] = hex.slice(1).match(/../g).map(pair => {
        const channel = parseInt(pair, 16) / 255;
        return channel <= .04045 ? channel / 12.92 : ((channel + .055) / 1.055) ** 2.4;
    });
    return .2126 * r + .7152 * g + .0722 * b;
}

function readableText(background, preferred) {
    const base = luminance(background);
    const contrast = candidate => {
        const value = luminance(candidate);
        return (Math.max(base, value) + .05) / (Math.min(base, value) + .05);
    };
    if (preferred && contrast(preferred) >= 4.5) return preferred;
    return contrast('#000000') >= contrast('#ffffff') ? '#000000' : '#ffffff';
}

export function applyCheckoutDesign(target, settings, siteAppearance) {
    const custom = normalizeAppearance(settings.appearance);
    const site = custom.inherit_site ? normalizeAppearance(siteAppearance) : {};
    const { surface, text, accent, radius, font, alignment, layout } = Object.fromEntries(
        Object.entries(custom).map(([key, value]) => [key, value ?? site[key]])
    );
    const panel = surface || (settings.theme === 'light' ? '#ffffff' : '#162017');
    target.dataset.theme = settings.theme;
    target.dataset.accent = settings.accent;
    target.dataset.layout = layout || 'stacked';
    const styles = {
        '--brand-surface': surface,
        '--brand-text': surface || text ? readableText(panel, text) : null,
        '--brand-accent': accent,
        '--brand-accent-text': accent ? readableText(accent) : null,
        '--brand-radius': radius && { square: '0px', soft: '10px', rounded: '24px' }[radius],
        '--brand-font': font && { sans: 'system-ui, sans-serif', serif: 'Georgia, serif', mono: 'ui-monospace, monospace' }[font],
        '--brand-align': alignment
    };
    for (const [property, value] of Object.entries(styles)) {
        if (value) target.style.setProperty(property, value);
        else target.style.removeProperty(property);
    }
}
