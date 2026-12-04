import { scheduleInstant, scheduleLocalInput, scheduleTimeZone, scheduleWallTime } from '../public/schedule-time.js';
import { missingScheduleDetails } from '../public/schedule-draft.js';
import { invoiceDraft, invoiceIssues, invoiceTotals } from '../public/invoice-data.js';
import { randomBytes } from 'node:crypto';
import { Resolver } from 'node:dns/promises';
import { isIP } from 'node:net';
import { failure } from './chain-utils.js';
import { databaseRateLimit } from './rate-limits.js';
import { normalizeAppearance } from '../public/checkout-design.js';
import { checkoutFrameworks } from './checkout-ai.js';

const resolver = new Resolver({ timeout: 3500, tries: 1 });
const siteId = () => randomBytes(24).toString('hex');
const text = (value, length) => typeof value === 'string' ? value.replaceAll('\0', '').trim().slice(0, length) : '';
// Preserve an unambiguous clock and fixed offset written together by the merchant.
function explicitScheduleClock(prompt) {
    const matches = [...prompt.matchAll(/\b(\d{1,2})(?::([0-5]\d))?\s*([ap]\.?m\.?)?\s*(?:GMT|UTC)\s*([+-])\s*(\d{1,2})(?::?([0-5]\d))?(?![\d:])/gi)];
    if (matches.length !== 1 || !/^[\s.!?]*$/.test(prompt.slice(matches[0].index + matches[0][0].length))) return null;
    const [, hour, minute = '00', meridiem, sign, offsetHours, offsetMinutes = '00'] = matches[0];
    const h = Number(hour);
    if (meridiem ? h < 1 || h > 12 : h > 23) return null;
    const pad = value => String(value).padStart(2, '0');
    const clock = meridiem ? h % 12 + (meridiem.toLowerCase().startsWith('p') ? 12 : 0) : h;
    return { time:pad(clock) + ':' + minute, offset:sign + pad(offsetHours) + ':' + offsetMinutes };
}

function ambiguousScheduleClock(messages) {
    for (const message of messages) {
        if (/^\s*(?:[ap]\.?m\.?|(?:this |tomorrow )?(?:morning|afternoon|evening)|tonight)[\s.!?]*$/i.test(message)) return null;
        const clocks = [...message.matchAll(/(?<![\w:+-])(0\d|1\d|2[0-3]|[1-9]):([0-5]\d)(?:\s*([ap]\.?m\.?))?(?![\w:])/gi)];
        if (clocks.length) {
            const ambiguous = clocks.find(([, hour, , meridiem]) => !meridiem && !hour.startsWith('0') && Number(hour) <= 12);
            return ambiguous ? ambiguous[1] + ':' + ambiguous[2] : null;
        }
        if (/\b(?:\d{1,2}\s*[ap]\.?m\.?|noon|midnight)\b/i.test(message)) return null;
    }
    return null;
}

function scheduleStart(item, explicitClock, deviceZone) {
    const { local_date:date, local_time, utc_offset, time_zone } = item || {};
    const time = explicitClock?.time ?? local_time;
    const offset = explicitClock?.offset ?? utc_offset;
    const zone = scheduleTimeZone(offset || time_zone || deviceZone);
    if (!zone) return {};
    const wall = scheduleLocalInput(date + 'T' + time);
    if (!Number.isFinite(wall)) return {};
    const instant = scheduleInstant(wall, zone);
    if (!Number.isFinite(instant)) return {};
    return { time_zone:zone, starts_at:zone.startsWith('+') || zone.startsWith('-')
        ? date + 'T' + time + ':00' + zone : new Date(instant).toISOString() };
}

const usdCents = value => Number.isSafeInteger(value) && value >= 100 && value <= 100000000 ? value : null;
const themes = ['light', 'dark'];
const accents = ['lime', 'blue', 'violet'];
const frameworkOf = value => checkoutFrameworks.includes(value) ? value : null;
const frameworkAliases = {
    'next.js':'next', 'next js':'next', 'vanilla javascript':'javascript', js:'javascript',
    'plain html':'html', 'react.js':'react', 'vue.js':'vue', 'shareable link':'hosted',
    'hosted link':'hosted', 'use a hosted link':'hosted', 'no website':'hosted'
};
const frameworkHint = prompt => {
    const value = prompt.trim().toLowerCase().replace(/[.!]+$/, '');
    return frameworkOf(value) || (Object.hasOwn(frameworkAliases, value) ? frameworkAliases[value] : null);
};

function domainOrigin(value) {
    if (typeof value !== 'string' || value.length > 253)
        throw failure(400, 'Enter a valid HTTPS website origin');
    try {
        const url = new URL(value);
        const validHost = url.hostname.includes('.') && !isIP(url.hostname) &&
            url.hostname.split('.').every(label => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label));
        if (url.protocol === 'https:' && validHost && !url.port && !url.username && !url.password &&
            url.pathname === '/' && !url.search && !url.hash)
            return url.origin;
    } catch {}
    throw failure(400, 'Enter a public HTTPS website origin without a page path');
}

function optionalOrigin(value) {
    if (!value) return null;
    try { return domainOrigin(value); } catch { return null; }
}

function normalizeProducts(value, draft) {
    if (value === undefined) return [];
    if (!Array.isArray(value) || (!draft && value.length > 12))
        throw failure(400, 'Add up to 12 products');
    const ids = new Set();
    return value.slice(0, 12).map((entry, index) => {
        const product = entry && typeof entry === 'object' ? entry : {};
        const name = text(product.name, 80), price = usdCents(product.usd_cents);
        if (!draft && (!name || price === null))
            throw failure(400, 'Enter a name and a price of $1–$1,000,000 for every product');
        let id = typeof product.id === 'string' && /^[a-f0-9]{20}$/.test(product.id) ? product.id : null;
        if (!id || ids.has(id)) id = randomBytes(10).toString('hex');
        ids.add(id);
        return { id, name: name || 'Product ' + (index + 1), description: text(product.description, 160), usd_cents: price };
    });
}

function normalizeSettings(body, assets, draft = false, minimumTokens = 2) {
    const allowed = new Map(assets.map(asset => [asset.id, asset.symbol]));
    const ids = Array.isArray(body.allowed_asset_ids) ? [...new Set(body.allowed_asset_ids.filter(id => allowed.has(id)))] : [];
    const symbols = new Set(ids.map(id => allowed.get(id)));
    const qieOnly = ids.length === 1 && ids[0] === 'qie:QIEV3';
    if (draft && !qieOnly) {
        for (const asset of assets) {
            if (symbols.size >= minimumTokens) break;
            if (symbols.has(asset.symbol)) continue;
            ids.push(asset.id);
            symbols.add(asset.symbol);
        }
    }
    const products = normalizeProducts(draft && !Array.isArray(body.products) ? [] : body.products, draft);
    const cents = products.length ? null : usdCents(body.usd_cents);
    const settings = {
        title: text(body.title, 80) || 'Pay with crypto',
        description: text(body.description, 240),
        button_label: text(body.button_label, 35) || 'Continue to payment',
        receipt_text: text(body.receipt_text, 160) || 'Your payment is confirmed.',
        theme: themes.includes(body.theme) ? body.theme : 'dark',
        accent: accents.includes(body.accent) ? body.accent : 'lime',
        ...(body.appearance ? { appearance: normalizeAppearance(body.appearance) } : {}),
        ...(frameworkOf(body.framework) ? { framework:body.framework } : {}),
        usd_cents: cents,
        ask_reference: body.ask_reference === true,
        allowed_asset_ids: ids,
        products
    };
    if (!draft && !products.length && !cents)
        throw failure(400, 'Set a price or add products');
    if (!draft && !qieOnly && symbols.size < minimumTokens)
        throw failure(400, minimumTokens === 1 ? 'Select the testnet asset for the test checkout' : 'Select at least two different tokens so customers can choose how to pay');
    return settings;
}

export async function installCheckoutBuilder(app, {
    db, requireSession, now, draftCheckout, createSession, availableAssets, accountReply, testnet = false,
    lookupSiteTxt = name => resolver.resolveTxt(name)
}) {
    await db.initializeSqliteSchema(`
        CREATE TABLE IF NOT EXISTS checkout_builder_sites (
            merchant_id TEXT PRIMARY KEY REFERENCES merchants(id) ON DELETE CASCADE,
            public_id TEXT NOT NULL UNIQUE,
            origin TEXT NOT NULL,
            challenge TEXT NOT NULL,
            verified_at TEXT,
            settings TEXT
        );
        CREATE TABLE IF NOT EXISTS checkout_builder_chats (
            merchant_id TEXT NOT NULL REFERENCES merchants(id) ON DELETE CASCADE,
            id TEXT NOT NULL, title TEXT NOT NULL, revision INTEGER NOT NULL,
            updated_at TEXT NOT NULL, state TEXT NOT NULL,
            PRIMARY KEY (merchant_id, id)
        );
        CREATE INDEX IF NOT EXISTS checkout_builder_chats_recent ON checkout_builder_chats (merchant_id, updated_at DESC);
    `);
    const counts = new Map();
    async function limit(scope, id, max, window) {
        if (db.dialect === 'postgres') {
            if (await databaseRateLimit(db, scope, id, max, window)) return;
            throw failure(429, 'Too many requests. Try again later.');
        }
        const time = now();
        if (counts.size > 1000)
            for (const [key, entry] of counts) if (entry.until <= time) counts.delete(key);
        const key = scope + ':' + id;
        let count = counts.get(key);
        if (!count || count.until <= time) {
            count = { until: time + window, used: 0 };
            counts.set(key, count);
        }
        if (++count.used > max)
            throw failure(429, 'Too many requests. Try again later.');
    }
    const get = id => db.prepare('SELECT * FROM checkout_builder_sites WHERE merchant_id=?').get(id);
    const txtName = origin => '_fatropay-challenge.' + new URL(origin).hostname;
    const view = site => site ? {
        id: site.public_id, mode: site.origin ? 'embed' : 'link', origin: site.origin || null, verified_at: site.verified_at,
        txt_name: site.origin ? txtName(site.origin) : null, txt_value: site.origin ? site.challenge : null,
        settings: site.settings ? JSON.parse(site.settings) : null
    } : null;
    const validPublicId = id => /^[a-f0-9]{48}$/.test(id);
    async function published(id) {
        const site = validPublicId(id) && await db.prepare("SELECT * FROM checkout_builder_sites WHERE public_id=? AND (origin='' OR verified_at IS NOT NULL) AND settings IS NOT NULL").get(id);
        if (!site) throw failure(404, 'Checkout is unpublished or unavailable');
        return site;
    }
    const minimumTokens = testnet ? 1 : 2;
    const assets = () => availableAssets().map(({ id, symbol, network_name }) => ({ id, symbol, network_name }));

    app.get('/api/v1/checkout-builder', requireSession, async (req, res) => {
        res.json({ site: view(await get(req.merchant.id)), assets: assets(), merchant: req.merchant.name, testnet, minimum_tokens:minimumTokens, ai_available: Boolean(draftCheckout) });
    });
    const chatPath = '/api/v1/checkout-builder/chats';
    const readChat = (merchantId, id) => db.prepare(
        'SELECT id,title,revision,state FROM checkout_builder_chats WHERE merchant_id=? AND id=?'
    ).get(merchantId, id);
    app.get(chatPath, requireSession, async (req, res) => {
        const chats = await db.prepare(
            'SELECT id,title FROM checkout_builder_chats WHERE merchant_id=? ORDER BY updated_at DESC,id DESC'
        ).all(req.merchant.id);
        res.json({ chats });
    });
    app.get(chatPath + '/:id', requireSession, async (req, res) => {
        const chat = await readChat(req.merchant.id, req.params.id);
        if (!chat) throw failure(404, 'Chat not found');
        res.json({ ...chat, state: JSON.parse(chat.state) });
    });
    const scheduleDraft = item => ({
        label:text(item?.label, 80), destination:text(item?.destination, 200),
        asset_id:text(item?.asset_id, 80), amount:text(item?.amount, 100),
        fee_cap:text(item?.fee_cap, 40), starts_at:text(item?.starts_at, 30), time_zone:scheduleTimeZone(item?.time_zone), cadence:text(item?.cadence, 20)
    });
    const transferDraft = item => ({
        destination:text(item?.destination,200), asset_id:text(item?.asset_id,80),
        amount:text(item?.amount,100), unit:['token','usd'].includes(item?.unit) ? item.unit : null
    });
    const chatTask = value => ['checkout','invoice','schedule','transfer'].includes(value) ? value : null;
    const checkoutActions = value => ['workflow','dns','link','install','manage'].includes(value) ? value : null;
    app.post(chatPath, requireSession, async (req, res) => {
        const { id, revision, entries, draft, framework, origin, dirty, checkout_actions, active_task } = req.body;
        if (typeof id !== 'string' || !/^[a-f0-9-]{36}$/.test(id) ||
            !Number.isSafeInteger(revision) || revision < 0 || !Array.isArray(entries) || entries.length > 32)
            throw failure(400, 'Invalid chat update');
        const catalog = assets();
        const normalizeDraft = value => value && typeof value === 'object' && !Array.isArray(value)
            ? normalizeSettings(value, catalog, true) : null;
        const additions = entries.map(entry => {
            if (entry?.role === 'transfer') return {role:'transfer',draft:transferDraft(entry.draft)};
            if (entry?.role === 'invoice') return { role:'invoice', draft:invoiceDraft(entry.draft) };
            if (entry?.role === 'schedule_authorized') return { role:'schedule_authorized', draft:scheduleDraft(entry.draft) };
            if (entry?.role === 'schedule_batch' && Array.isArray(entry.drafts))
                return { role:'schedule_batch', drafts:entry.drafts.slice(0, 8).map(scheduleDraft) };
            if (entry?.role === 'schedule') return { role:'schedule', draft:scheduleDraft(entry.draft) };
            if (entry?.role === 'preview' && entry.draft) return { role:'preview', draft:normalizeDraft(entry.draft) };
            if (['user', 'assistant'].includes(entry?.role) && typeof entry.text === 'string')
                return { role:entry.role, text:text(entry.text, 24000) };
            throw failure(400, 'Invalid chat message');
        });
        const merchantId = req.merchant.id;
        const chat = await readChat(merchantId, id);
        if ((chat?.revision ?? 0) !== revision)
            throw failure(409, 'This chat changed in another tab. Reopen it to see the latest messages.');
        const previous = chat ? JSON.parse(chat.state).entries : [];
        const state = JSON.stringify({ entries:previous.concat(additions), draft:normalizeDraft(draft),
            framework:frameworkOf(framework), origin:optionalOrigin(origin), dirty:dirty === true, checkout_actions:checkoutActions(checkout_actions), active_task:chatTask(active_task) });
        const title = chat?.title || additions.find(entry => entry.role === 'user')?.text.replace(/\s+/g, ' ').slice(0, 80) || 'New chat';
        const updatedAt = new Date(now()).toISOString();
        const saved = chat ? await db.prepare(
            'UPDATE checkout_builder_chats SET state=?,revision=?,updated_at=? WHERE merchant_id=? AND id=? AND revision=?'
        ).run(state, revision + 1, updatedAt, merchantId, id, revision) : await db.prepare(
            'INSERT INTO checkout_builder_chats (merchant_id,id,title,revision,updated_at,state) VALUES (?,?,?,?,?,?) ON CONFLICT (merchant_id,id) DO NOTHING'
        ).run(merchantId, id, title, 1, updatedAt, state);
        if (!saved.changes) throw failure(409, 'This chat changed in another tab. Reopen it to see the latest messages.');
        res.json({ id, title, revision:revision + 1 });
    });
    async function buildDraft(req, reply, onReply, signal) {
        if (!draftCheckout) throw failure(503, 'AI checkout is temporarily unavailable.');
        const prompt = req.body.prompt;
        if (typeof prompt !== 'string' || !prompt.trim() || prompt.length > 24000)
            throw failure(400, 'Enter a message of 1 to 24,000 characters');
        const referenceImage = req.body.reference_image;
        if (referenceImage !== undefined && (typeof referenceImage !== 'string' || referenceImage.length > 400000 ||
            !/^data:image\/jpeg;base64,\/9j\/[A-Za-z0-9+/]+={0,2}$/.test(referenceImage)))
            throw failure(400, 'Choose a valid website screenshot');
        const catalog = assets();
        const deviceZone = scheduleTimeZone(req.body.time_zone);
        const context = req.body.conversation;
        const conversation = context && typeof context === 'object' && !Array.isArray(context) ? {
            active_task:chatTask(context.active_task),
            previous_transfer:context.previous_transfer ? transferDraft(context.previous_transfer) : null,
            previous_schedules: Array.isArray(context.previous_schedules) ? context.previous_schedules.slice(0, 8).map(scheduleDraft) : [],
            previous_invoice: context.previous_invoice && typeof context.previous_invoice === 'object' ? invoiceDraft(context.previous_invoice) : null,
            previous_draft: context.previous_draft && typeof context.previous_draft === 'object' && !Array.isArray(context.previous_draft)
                ? normalizeSettings(context.previous_draft, catalog, true) : null,
            framework: frameworkOf(context.framework),
            website_origin: optionalOrigin(context.website_origin),
            messages: Array.isArray(context.messages) ? context.messages.slice(-14).flatMap(message =>
                ['user', 'assistant'].includes(message?.role) && typeof message.text === 'string'
                    ? [{ role:message.role, text:text(message.text, 2000) }] : []) : []
        } : null;
        if (conversation && /^(?:hi|hello|hey|good morning|good afternoon|good evening|thanks|thank you)[!. ]*$/i.test(prompt.trim()) && !referenceImage) {
            const greeting = /^(thanks|thank you)/i.test(prompt.trim())
                ? 'You’re welcome. Let me know if you’d like to change anything.'
                : 'Hi! What would you like to do? I can help with an invoice, a checkout, a wallet question, or an instant or scheduled transfer.';
            return reply({ message:greeting });
        }
        if (conversation && !referenceImage && /^how (?:do|can) i (?:create|make|issue|send|share|publish) (?:an?|my) invoice[?.! ]*$/i.test(prompt.trim())) {
            return reply({ message:'Open More → Invoices → New invoice. Add your company, the billing name, and the items with quantities and USD prices. Preview it, then publish and share the link. You can also ask me to draft it if you have the billing details handy.' });
        }
        const directFramework = conversation?.active_task && conversation.active_task !== 'checkout' ? null : frameworkHint(prompt);
        const websiteRequest = /^(?:(?:connect(?: to)?|use|my website is|website:)\s+)?((?:https?:\/\/)?[a-z0-9.-]+\.[a-z]{2,}(?:[/?#][^\s]*)?)[.!]?$/i.exec(prompt.trim());
        let explicitOrigin;
        const workingCheckout = conversation?.previous_draft && (!conversation.active_task || conversation.active_task === 'checkout');
        if (conversation && !directFramework && websiteRequest && (workingCheckout || /^(?:connect|my website is|website:)/i.test(prompt.trim()))) {
            const supplied = websiteRequest[1];
            try {
                const url = new URL(/^https?:/i.test(supplied) ? supplied : 'https://' + supplied);
                if (!url.username && !url.password && !url.port && url.protocol === 'https:') explicitOrigin = optionalOrigin(url.origin);
            } catch {}
            if (explicitOrigin && !referenceImage) {
                return reply({ website_origin:explicitOrigin,
                    message:'I’ve selected ' + explicitOrigin + ' for this checkout. Choose Connect website if it’s a new domain, then verify the DNS record.',
                    ...(workingCheckout ? { draft:conversation.previous_draft,
                        framework:conversation.framework === 'hosted' ? null : conversation.framework } : {}) });
            }
        }
        if (!referenceImage && directFramework && conversation?.previous_draft)
            return reply({
                draft: conversation.previous_draft, framework: directFramework,
                website_origin: directFramework === 'hosted' ? null : conversation.website_origin,
                message: directFramework === 'hosted' ? 'I’ll make this a link you can share.' : 'Got it. I’ll show you how to add the checkout to your site.'
            });
        await limit('checkout-builder-ai', req.merchant.id, 12, 3600000);
        let draft;
        const currentTime = now();
        try {
            draft = await draftCheckout({ prompt: prompt.trim(), assets: catalog, currentTime:new Date(currentTime).toISOString(),
                onReply, signal, timeZone:deviceZone, currentLocalTime:deviceZone && new Date(scheduleWallTime(currentTime, deviceZone)).toISOString().slice(0, -1),
                ...(referenceImage ? { referenceImage } : {}), ...(conversation ? { conversation } : {}) });
        }
        catch { throw failure(503, 'The AI draft is unavailable. Try again shortly.'); }
        if (!draft || typeof draft !== 'object' || Array.isArray(draft))
            throw failure(503, 'The AI draft is unavailable.');
        if (conversation && draft.operation === 'invoice') {
            const invoice = invoiceDraft({ ...draft.invoice, appearance:draft.appearance, theme:draft.theme });
            const issues = invoiceIssues(invoice);
            if (!issues.length) {
                const { subtotal_cents, total_cents } = invoiceTotals(invoice);
                if (invoice.discount_cents > subtotal_cents || total_cents < 100 || total_cents > 100000000)
                    issues.push('a valid discount and a final total between $1 and $1,000,000');
            }
            const message = issues.length ? 'To finish your invoice, please provide ' + issues.join('; ') + '.'
                : text(draft.assistant_message, 2000) || 'Your invoice draft is ready to preview and review.';
            return reply({ invoice, message });
        }
        if (conversation && draft.operation === 'prepare_transfer') {
            const transfer = transferDraft(draft.transfer);
            const prior = conversation.active_task === 'transfer' ? conversation.previous_transfer : null;
            const userText = [prompt,...(prior ? conversation.messages.filter(entry => entry.role === 'user').map(entry => entry.text) : [])];
            const addressGiven = transfer.destination && userText.some(value =>
                value.split(/[\s,;()<>“”"']+/).some(word =>
                    word.replace(/^[\[]|[.?!\]]+$/g,'') === transfer.destination));
            if (!addressGiven) transfer.destination = '';
            if (!catalog.some(asset => asset.id === transfer.asset_id)) transfer.asset_id = '';
            const canonicalAmount = value => {
                const [whole,fraction = ''] = value.replaceAll(',','').split('.');
                return BigInt(whole).toString() + '.' + fraction.replace(/0+$/,'');
            };
            const statedAmount = /^\d{1,40}(\.\d{1,18})?$/.test(transfer.amount) && userText.some(value =>
                [...value.matchAll(/(?<![a-z0-9.,])\d+(?:,\d{3})*(?:\.\d+)?(?![\d.,]\d)/gi)]
                    .some(match => canonicalAmount(match[0]) === canonicalAmount(transfer.amount)));
            if (!statedAmount || !/[1-9]/.test(transfer.amount) ||
                (transfer.unit === 'usd' && (transfer.amount.split('.')[1]?.length || 0) > 2)) transfer.amount = '';
            const missing = [!transfer.destination && 'the recipient wallet address', !transfer.asset_id && 'the token and network',
                (!transfer.amount || !transfer.unit) && 'the amount in tokens or USD'].filter(Boolean);
            return reply({transfer,message:missing.length
                ? 'To prepare an instant transfer, please provide ' + missing.join(', ') + '.'
                : 'Your instant transfer is ready to review. Open the transfer to check the recipient, amount, and fees before you authorize it.'});
        }
        if (conversation && draft.operation === 'prepare_schedule') {
            const priorRequests = conversation.messages.filter(entry => entry.role === 'user').map(entry => entry.text);
            const userText = [prompt, ...priorRequests].join(' ');
            const explicitClock = draft.schedules?.length === 1 ? explicitScheduleClock(prompt) : null;
            const ambiguous = ambiguousScheduleClock(conversation.active_task === 'schedule' ? [prompt, ...priorRequests.reverse()] : [prompt]);
            const schedules = Array.isArray(draft.schedules) ? draft.schedules.slice(0, 8).map(item => {
                const plan = scheduleDraft({ ...item, starts_at:null, time_zone:null, ...(!ambiguous && scheduleStart(item, explicitClock, deviceZone)) });
                return { ...plan, destination:userText.includes(plan.destination) ||
                        conversation.previous_schedules.some(previous => previous.destination === plan.destination) ? plan.destination : '',
                    asset_id:catalog.some(asset => asset.id === plan.asset_id) ? plan.asset_id : '' };
            }) : [];
            const missing = [...new Set(schedules.flatMap(plan => missingScheduleDetails(plan, now())))];
            const message = ambiguous ? 'Did you mean ' + ambiguous + ' a.m. or p.m.? Tell me which day you want the transfer to run.'
                : !schedules.length ? 'Tell me the recipient wallet, asset and network, amount, and time for the transfer.'
                : missing.length ? 'Before you can authorize this schedule, I still need: ' + missing.join(', ') + '.'
                : 'Your transfer draft is ready. Open the preview below or reply “confirm” to review it, then authorize it in Fatropay.';
            return reply({ schedules, message });
        }
        if (conversation && draft.operation === 'help')
            return reply({ message:text(draft.assistant_message, 2000) || 'What would you like to do in Fatropay?' });
        if (conversation && accountReply && ['balance', 'payments', 'received_total', 'schedules'].includes(draft.operation))
            return reply({ message:await accountReply({ merchantId:req.merchant.id, operation:draft.operation, query:draft.query, timeZone:deviceZone }) });
        const design = normalizeSettings(draft, catalog, true);
        if (!conversation) return reply({ draft: design });
        const framework = directFramework || frameworkOf(draft.framework) || conversation.framework;
        const origin = framework === 'hosted' ? null : explicitOrigin || optionalOrigin(draft.website_origin) || conversation.website_origin;
        reply({ draft: design, framework, website_origin: origin, message: text(draft.assistant_message, 500) });
    }
    app.post('/api/v1/checkout-builder/draft', requireSession, async (req, res) => {
        const wantsStream = req.accepts(['json', 'application/x-ndjson']) === 'application/x-ndjson';
        const client = wantsStream ? new AbortController() : null;
        if (client) res.once('close', () => client.abort());
        const write = (event) => res.write(JSON.stringify(event) + '\n');
        const reply = body => {
            if (!res.headersSent) return res.json(body);
            if (res.destroyed) return;
            write({ result:body });
            res.end();
        };
        const onReply = wantsStream ? text => {
            if (res.destroyed) return;
            if (!res.headersSent) res.set('Content-Type', 'application/x-ndjson; charset=utf-8');
            write({ text });
        } : undefined;
        try {
            await buildDraft(req, reply, onReply, client?.signal);
        } catch (error) {
            if (!res.headersSent && !res.destroyed) throw error;
            if (res.destroyed) return;
            write({ error:error.status ? error.message : 'The AI draft is unavailable. Try again shortly.' });
            res.end();
        }
    });
    app.post('/api/v1/checkout-builder/site', requireSession, async (req, res) => {
        const origin = req.body.mode === 'link' ? '' : domainOrigin(req.body.origin), id = req.merchant.id;
        const site = await db.serialized('checkout-builder-site:' + id, async () => {
            const current = await get(id);
            if (current?.origin === origin) return current;
            await db.prepare(`INSERT INTO checkout_builder_sites(merchant_id,public_id,origin,challenge)
                VALUES(?,?,?,?) ON CONFLICT(merchant_id) DO UPDATE SET
                public_id=excluded.public_id,origin=excluded.origin,challenge=excluded.challenge,verified_at=NULL,settings=NULL`)
                .run(id, siteId(), origin, 'fatropay-verification=' + siteId());
            return get(id);
        });
        res.json({ site: view(site) });
    });
    app.post('/api/v1/checkout-builder/verify', requireSession, async (req, res) => {
        const site = await get(req.merchant.id);
        if (!site?.origin || req.body.site_id !== site.public_id) throw failure(409, 'Save the current website first');
        if (!site.verified_at) {
            await limit('checkout-builder-dns', req.merchant.id, 12, 60000);
            let records;
            try { records = await lookupSiteTxt(txtName(site.origin)); } catch { records = []; }
            if (!records.some(parts => parts.join('') === site.challenge))
                throw failure(409, 'The verification TXT record is not visible yet');
            const updated = await db.prepare('UPDATE checkout_builder_sites SET verified_at=? WHERE merchant_id=? AND public_id=?')
                .run(new Date(now()).toISOString(), req.merchant.id, site.public_id);
            if (!updated.changes) throw failure(409, 'The website changed. Verify the current website.');
        }
        res.json({ site: view(await get(req.merchant.id)) });
    });
    app.post('/api/v1/checkout-builder/publish', requireSession, async (req, res) => {
        const settings = normalizeSettings(req.body, assets(), false, minimumTokens);
        const merchantId = req.merchant.id, stored = JSON.stringify(settings);
        const site = await db.serialized('checkout-builder-site:' + merchantId, async () => {
            const current = await get(merchantId);
            if (req.body.mode === 'link' && (!current ? req.body.site_id === undefined : current.public_id === req.body.site_id)) {
                await db.prepare(`INSERT INTO checkout_builder_sites(merchant_id,public_id,origin,challenge,settings)
                    VALUES(?,?,?,?,?) ON CONFLICT(merchant_id) DO UPDATE SET public_id=excluded.public_id,
                    origin=excluded.origin,challenge=excluded.challenge,verified_at=NULL,settings=excluded.settings`)
                    .run(merchantId, current && !current.origin ? current.public_id : siteId(), '', '', stored);
                return get(merchantId);
            }
            if (!current || current.public_id !== req.body.site_id || (current.origin && !current.verified_at))
                throw failure(409, 'Refresh the builder or verify the website before publishing');
            await db.prepare('UPDATE checkout_builder_sites SET settings=? WHERE merchant_id=? AND public_id=?')
                .run(stored, merchantId, current.public_id);
            return get(merchantId);
        });
        res.json({ site: view(site) });
    });
    app.post('/api/v1/checkout-builder/unpublish', requireSession, async (req, res) => {
        const updated = await db.prepare('UPDATE checkout_builder_sites SET settings=NULL WHERE merchant_id=? AND public_id=?')
            .run(req.merchant.id, typeof req.body.site_id === 'string' ? req.body.site_id : '');
        if (!updated.changes) throw failure(409, 'Reload the current checkout first');
        res.json({ site: view(await get(req.merchant.id)) });
    });

    app.get('/embed/checkout/:id', async (req, res) => {
        const site = await published(req.params.id);
        res.set({ 'Cache-Control': 'no-store', 'X-Robots-Tag': 'noindex, nofollow' });
        if (site.origin) {
            res.removeHeader('X-Frame-Options');
            res.set('Content-Security-Policy', "default-src 'self'; frame-ancestors " + site.origin);
        }
        res.sendFile(new URL('./views/embedded-checkout.html', import.meta.url).pathname);
    });
    app.get('/api/checkout-widget/:id', async (req, res) => {
        const site = await published(req.params.id);
        const settings = JSON.parse(site.settings);
        const merchant = await db.prepare('SELECT name FROM merchants WHERE id=?').get(site.merchant_id);
        const { allowed_asset_ids, ...display } = settings;
        res.json({ merchant: merchant.name, embed_origin: site.origin || null, testnet, ...display });
    });
    app.post('/api/checkout-widget/:id/session', async (req, res) => {
        const origin = req.get('Origin');
        if (origin && origin !== req.protocol + '://' + req.get('Host'))
            throw failure(403, 'Request origin not allowed');
        if (req.get('Content-Type')?.split(';')[0].trim().toLowerCase() !== 'application/json')
            throw failure(415, 'Use application/json');
        const site = await published(req.params.id), settings = JSON.parse(site.settings);
        const { client_id: clientId, reference, product_id: productId } = req.body;
        if (typeof clientId !== 'string' || !/^[a-f0-9-]{36}$/.test(clientId) ||
            (reference !== undefined && (typeof reference !== 'string' || reference.length > 100 || reference.includes('\0'))))
            throw failure(400, 'Invalid checkout request');
        await limit('checkout-builder-public', site.public_id, 120, 60000);
        const products = settings.products || [];
        const product = products.find(item => item.id === productId);
        if ((products.length && !product) || (!products.length && productId !== undefined))
            throw failure(400, 'Select an available product');
        const amount = product?.usd_cents ?? settings.usd_cents;
        if (req.body.expected_usd_cents !== undefined && req.body.expected_usd_cents !== amount)
            throw failure(409, 'The price changed. Reload the checkout to review the updated price.');
        const note = settings.ask_reference && reference?.trim();
        const orderReference = product
            ? ('Product ' + product.id + ': ' + product.name + ' · ' + (note || clientId.slice(0, 8))).slice(0, 200)
            : note || 'Web checkout ' + clientId.slice(0, 8);
        const result = await createSession({
            merchantId: site.merchant_id, usd: amount, ids: settings.allowed_asset_ids,
            reference: orderReference,
            key: 'widget:' + site.public_id + ':' + clientId
        });
        res.status(result.created ? 201 : 200).json({
            checkout_api: result.checkout.checkout_api, checkout_url: result.checkout.checkout_url
        });
    });
}
