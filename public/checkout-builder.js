import { deviceTimeZone, formatScheduleTime } from './schedule-time.js';
import { missingScheduleDetails } from './schedule-draft.js';
import { invoicePreviewUrl, openInvoiceEditor } from './invoice-editor.js?v=pdf';

(() => {
    const $ = id => document.getElementById('builder-' + id);
    const workspace = document.getElementById('merchant-chat');
    const aiPanel = document.getElementById('chat-ai-panel');
    if (!workspace || !aiPanel) return;
    const aiTab = document.getElementById('chat-ai-tab');
    const supportTab = document.getElementById('chat-support-tab');
    const supportPanel = document.getElementById('chat-support-panel');
    const send = $('prompt').querySelector('button');
    const guides = {
        html:'html', javascript:'javascript', php:'php', laravel:'php', next:'next', react:'next',
        vue:'vue', nuxt:'vue', django:'templates', flask:'templates', express:'templates', wordpress:'wordpress'
    };

    let site, merchant, testnet = false, minimumTokens = 2, draft, framework, origin, assets = [], initialized = false, loading = false;
    let dirty = false, aiAvailable = false, busy = false;
    const previewModal = document.getElementById('draft-preview-modal');
    const previewFrame = document.getElementById('draft-preview-frame');
    const previewSchedule = document.getElementById('draft-preview-schedule');
    const previewConfirm = document.getElementById('draft-preview-confirm');
    let authorization, previewedReview, authorizedDrafts = new Set(), reviewing = false, authorizing = false;
    function showPreview(title, url) {
        document.getElementById('draft-preview-title').textContent = title;
        previewFrame.hidden = !url;
        previewSchedule.hidden = Boolean(url);
        if (url) previewFrame.src = url;
        if (!previewModal.open) previewModal.showModal();
    }
    document.getElementById('draft-preview-close').onclick = () => previewModal.close();
    previewModal.addEventListener('close', () => {
        previewFrame.removeAttribute('src');
        previewConfirm.onclick = null;
    });

    let invoiceDraft, transferDraft, checkoutAction, scheduleDrafts = [], activeTask, conversation = [], pendingEntries = [], chats = [], chatId, revision = 0;
    const greeting = 'Hi! Tell me what you’d like to do. I can build a checkout, draft an invoice, look up payments or balances, or help you prepare an instant or scheduled transfer.';

    async function request(action, body, onReply) {
        const signal = AbortSignal.timeout(action === '/draft' ? 32000 : 10000);
        try {
            return await api('/checkout-builder' + action, {
                signal, ...(body ? { method:'POST', body:JSON.stringify(body) } : {}),
                ...(onReply ? { headers:{ Accept:'application/x-ndjson' } } : {})
            }, onReply ? response => readDraft(response, onReply) : undefined);
        } catch (error) {
            if (error.name === 'TimeoutError' || signal.aborted)
                throw Error(action === '/draft' ? 'The AI took too long to reply. Try again.' : 'The chat request timed out. Try again.');
            throw error;
        }
    }

    async function readDraft(response, onReply) {
        if (!response.headers.get('Content-Type')?.startsWith('application/x-ndjson') || !response.body)
            return response.json();
        const reader = response.body.getReader(), decoder = new TextDecoder();
        let pending = '';
        try {
            while (true) {
                const { done, value } = await reader.read();
                if (done) throw Error('The AI reply was interrupted. Try again.');
                pending += decoder.decode(value, { stream:true });
                const lines = pending.split('\n');
                pending = lines.pop();
                for (const line of lines) {
                    if (!line) continue;
                    const event = JSON.parse(line);
                    if (event.error) throw Error(event.error);
                    if (event.result) return event.result;
                    if (typeof event.text === 'string') onReply(event.text);
                }
            }
        } finally { reader.releaseLock(); }
    }

    function appendReplyText(bubble, text) {
        if (/<script\b|\x60/.test(text)) {
            bubble.textContent = text;
            return;
        }
        const links = /\[([^\]\n]+)\]\((https?:\/\/[^\s)]+)\)|(https?:\/\/[^\s<>"\x60]+)/g;
        let end = 0;
        for (const match of text.matchAll(links)) {
            const href = (match[2] || match[3]).replace(/[.,!?;:)]+$/, '');
            let url;
            try { url = new URL(href); } catch { continue; }
            if (url.username || url.password || (url.protocol !== 'https:' && url.origin !== location.origin)) continue;
            bubble.append(document.createTextNode(text.slice(end, match.index)));
            const link = document.createElement('a');
            link.href = url.href;
            link.target = '_blank';
            link.rel = 'noopener noreferrer';
            link.textContent = match[1] ? match[1] + ' (' + url.hostname + ')' : href;
            bubble.append(link);
            if (match[3] && href.length < match[3].length) bubble.append(document.createTextNode(match[3].slice(href.length)));
            end = match.index + match[0].length;
        }
        bubble.append(document.createTextNode(text.slice(end)));
    }

    let actionTurn = 0;
    function retireInlineActions() {
        actionTurn++;
        for (const action of $('messages').querySelectorAll('[data-inline-action]')) {
            action.dataset.inlineAction = 'retired';
            action.hidden = true;
        }
    }

    function appendInlineAction(action) {
        action.dataset.inlineAction = 'current';
        $('messages').append(action);
    }

    function displayMessage(role, text) {
        const own = role === 'user';
        if (own) retireInlineActions();
        const row = document.createElement('div');
        row.className = 'merchant-message-row';
        row.dataset.own = String(own);
        row.setAttribute('role', 'group');
        row.setAttribute('aria-label', own ? 'You' : 'Fatropay AI');

        const avatar = document.createElement('span');
        avatar.className = 'merchant-message-avatar';
        avatar.setAttribute('aria-hidden', 'true');
        if (own) avatar.append(FatropayIcon('person'));
        else {
            const logo = document.createElement('img');
            logo.src = '/brand/fatropay-logo-square.png';
            logo.alt = '';
            avatar.append(logo);
        }

        const bubble = document.createElement('div');
        bubble.className = 'support-message';
        bubble.dataset.own = String(own);
        if (own) bubble.textContent = text;
        else appendReplyText(bubble, text);
        row.append(avatar, bubble);
        $('messages').append(row);
        return row;
    }

    function message(role, text) {
        displayMessage(role, text);
        const entry = { role, text };
        conversation.push(entry);
        pendingEntries.push(entry);
    }

    function scrollToLatest() {
        $('timeline').scrollTop = $('timeline').scrollHeight;
    }

    function displayPreview(draft) {
        const { title, description, usd_cents, products, button_label, theme, accent, appearance, ask_reference } = draft;
        const tokens = assets.filter(asset => draft.allowed_asset_ids.includes(asset.id));
        const snapshot = { merchant, testnet, title, description, usd_cents, products, button_label, theme, accent, appearance, ask_reference, tokens };
        const link = document.createElement('a');
        link.className = 'wallet-docs-link merchant-preview-link';
        link.dataset.checkoutPreview = '';
        link.href = '/chat/preview#' + new URLSearchParams({ draft:JSON.stringify(snapshot) });
        link.onclick = event => { event.preventDefault(); showPreview('Checkout preview', link.href); };
        link.textContent = 'Open preview';
        appendInlineAction(link);
    }

    function previewLink() {
        activeTask = 'checkout';
        displayPreview(draft);
        pendingEntries.push({ role:'preview', draft });
    }

    function displaySchedule(draft) {
        if (missingScheduleDetails(draft).length) return;
        const button = document.createElement('button');
        button.type = 'button';
        button.className = 'merchant-schedule-action';
        button.textContent = draft.label ? 'Review transfer for ' + draft.label : 'Review scheduled transfer';
        button.onclick = () => void reviewSchedule(draft);
        appendInlineAction(button);
    }

    function clearAuthorization() { authorization = null; }

    function requestAuthorization(reviewed, draft) {
        authorization = { id:reviewed.review_id, draft };
        if (previewModal.open) previewModal.close();
        void authorizeSchedule();
    }

    async function reviewSchedule(draft, confirmed = false) {
        if (reviewing || authorizing) return;
        if (authorizedDrafts.has(JSON.stringify(draft))) {
            $('status').textContent = 'You already authorized this draft. Manage it under More → Scheduled transfers.';
            return;
        }
        if (confirmed && previewedReview?.draft === draft && Date.now() - previewedReview.at < 540000) {
            requestAuthorization(previewedReview.details, draft);
            return;
        }
        const missing = missingScheduleDetails(draft);
        if (missing.length) {
            message('assistant', 'Before this can be authorized, provide the ' + missing.join(', ') + '.');
            scrollToLatest();
            return;
        }
        const currentChat = chatId, turn = actionTurn;
        reviewing = true;
        $('status').textContent = 'Preparing schedule review…';
        try {
            if (!await ensureTransactionPin()) return;
            const reviewed = await api('/transfer-schedules/review', { method:'POST', body:JSON.stringify({
                ...draft, starts_at:new Date(draft.starts_at).toISOString()
            }) });
            if (currentChat !== chatId || turn !== actionTurn || !workspace.open) return;
            const entries = { Recipient:reviewed.destination, 'From wallet':reviewed.source,
                Network:reviewed.network_name, Amount:reviewed.amount + ' ' + reviewed.currency,
                'Maximum network fee':reviewed.fee_cap + ' ' + reviewed.fee_currency,
                'First transfer':formatScheduleTime(reviewed.starts_at), Repeat:reviewed.cadence.replace('_',' ') };
            if (reviewed.time_zone && reviewed.time_zone !== deviceTimeZone())
                entries['Schedule time zone'] = formatScheduleTime(reviewed.starts_at, reviewed.time_zone);
            if (reviewed.payout_contract) entries['QIE payout contract'] = reviewed.payout_contract;
            if (reviewed.label) entries.Name = reviewed.label;
            document.getElementById('draft-preview-details').replaceChildren(...Object.entries(entries).flatMap(([label, text]) =>
                ['dt','dd'].map(tag => {
                    const entry = document.createElement(tag);
                    entry.textContent = tag === 'dt' ? label : text;
                    return entry;
                })));
            showPreview('Review scheduled transfer', null);
            previewedReview = { draft, details:reviewed, at:Date.now() };
            previewConfirm.onclick = () => requestAuthorization(reviewed, draft);
            $('status').textContent = '';
        } catch (error) {
            if (currentChat !== chatId || turn !== actionTurn) return;
            $('status').textContent = error.message;
            if (error.message.includes('More → Security')) {
                const setup = document.createElement('button');
                setup.type = 'button';
                setup.className = 'secondary merchant-preview-link';
                setup.textContent = 'Open security settings';
                setup.onclick = openFatropaySecurity;
                appendInlineAction(setup);
                scrollToLatest();
            }
        } finally { reviewing = false; }
    }

    async function authorizeSchedule() {
        if (!authorization || authorizing) return;
        const reviewed = authorization;
        authorizing = true;
        try {
            const schedule = await withTransactionPin('Authorize this schedule', pin => api('/transfer-schedules', {
                method:'POST',body:JSON.stringify({review_id:reviewed.id,pin})
            }));
            clearAuthorization();
            if (!schedule) return;
            authorizedDrafts.add(JSON.stringify(reviewed.draft));
            pendingEntries.push({ role:'schedule_authorized', draft:reviewed.draft });
            message('assistant', 'Transfer scheduled. The first run is ' + formatScheduleTime(schedule.starts_at) + '. Manage it under More → Scheduled transfers.');
            $('status').textContent = '';
            try { await saveChat(); } catch (error) { $('status').textContent = error.message; }
            scrollToLatest();
        } catch (error) { $('status').textContent = error.message; }
        finally { authorizing = false; renderHistory(); }
    }
    workspace.addEventListener('close', () => { if (!authorizing) clearAuthorization(); });

    function displayTransfer(draft) {
        transferDraft = draft;
        activeTask = 'transfer';
        if (!draft.destination || !draft.asset_id || !draft.amount || !draft.unit) return;
        const button = document.createElement('button');
        button.type = 'button';
        button.className = 'merchant-schedule-action';
        button.textContent = 'Review instant transfer';
        button.onclick = async () => {
            button.disabled = true;
            try { await openInstantTransfer(draft); }
            catch (error) { $('status').textContent = error.message; }
            finally { button.disabled = false; }
        };
        appendInlineAction(button);
    }

    function displayInvoice(draft) {
        invoiceDraft = draft;
        activeTask = 'invoice';
        const actions = document.createElement('div'), preview = document.createElement('a'), edit = document.createElement('button');
        actions.className = 'invoice-editor-actions';
        preview.className = 'wallet-docs-link';
        preview.textContent = 'Preview invoice';
        preview.href = invoicePreviewUrl(draft);
        preview.onclick = event => { event.preventDefault(); showPreview('Invoice preview', preview.href); };
        edit.className = 'secondary';
        edit.type = 'button';
        edit.textContent = 'Review invoice';
        edit.onclick = () => openInvoiceEditor(draft);
        actions.append(preview, edit);
        appendInlineAction(actions);
    }

    function toggleHistory(open) {
        aiPanel.classList.toggle('show-history', open);
        $('history-toggle').setAttribute('aria-expanded', String(open));
    }

    function renderHistory() {
        $('new-chat').disabled = busy || !initialized;
        $('chat-list').replaceChildren(...chats.map(chat => {
            const row = document.createElement('li');
            const button = document.createElement('button');
            button.type = 'button';
            button.className = 'secondary';
            button.disabled = busy;
            button.textContent = button.title = chat.title;
            if (chat.id === chatId) button.setAttribute('aria-current', 'true');
            button.onclick = () => void changeChat(chat.id);
            row.append(button);
            return row;
        }));
        $('history-status').hidden = !initialized || chats.length > 0;
    }

    function resetChat(saved) {
        clearAuthorization();
        previewedReview = null;
        chatId = saved?.id;
        revision = saved?.revision ?? 0;
        invoiceDraft = transferDraft = null;
        scheduleDrafts = [];
        authorizedDrafts = new Set();
        activeTask = null;
        conversation = [];
        pendingEntries = [];
        retireInlineActions();
        $('messages').replaceChildren();
        $('instructions').value = $('screenshot').value = $('file-name').textContent = '';
        $('retry-save').hidden = true;
        const state = saved?.state;
        draft = state?.draft ?? null;
        framework = state?.framework ?? null;
        origin = state?.origin ?? null;
        checkoutAction = state?.checkout_actions ?? null;
        dirty = state?.dirty ?? false;
        if (saved) {
            for (const entry of state.entries) {
                if (entry.role === 'preview' && entry.draft) {
                    activeTask = 'checkout';
                    displayPreview(entry.draft);
                }
                else if (entry.role === 'transfer') displayTransfer(entry.draft);
                else if (entry.role === 'invoice') displayInvoice(entry.draft);
                else if (entry.role === 'schedule_authorized') authorizedDrafts.add(JSON.stringify(entry.draft));
                else if (entry.role === 'schedule_batch') {
                    scheduleDrafts = entry.drafts;
                    activeTask = 'schedule';
                    entry.drafts.forEach(displaySchedule);
                } else if (entry.role === 'schedule') {
                    // Older transcripts stored one entry per proposed transfer.
                    activeTask = 'schedule';
                    scheduleDrafts.push(entry.draft);
                    scheduleDrafts = scheduleDrafts.slice(-8);
                    displaySchedule(entry.draft);
                }
                else if (entry.role !== 'preview') {
                    conversation.push(entry);
                    displayMessage(entry.role, entry.text);
                }
            }
            if (Object.hasOwn(state,'active_task')) activeTask = state.active_task;
        } else {
            message('assistant', greeting);
        }
    }

    async function saveChat() {
        if (!pendingEntries.length) return;
        chatId ||= crypto.randomUUID();
        try {
            const saved = await request('/chats', { id:chatId, revision, entries:pendingEntries, draft, framework, origin, dirty, checkout_actions:checkoutAction, active_task:activeTask });
            revision = saved.revision;
            pendingEntries = [];
            chats = [saved, ...chats.filter(chat => chat.id !== saved.id)];
            $('retry-save').hidden = true;
        } catch (error) {
            $('retry-save').hidden = false;
            throw Error('Chat could not be saved. ' + error.message);
        }
    }

    async function changeChat(id) {
        if (busy || authorizing || !initialized) return;
        if (!$('retry-save').hidden && !confirm('This chat has unsaved messages. Leave it anyway?')) return;
        await run($('new-chat'), async () => {
            const saved = id ? await request('/chats/' + encodeURIComponent(id)) : null;
            resetChat(saved);
            toggleHistory(false);
        });
        if (!id && !send.disabled) $('instructions').focus();
    }

    function nextQuestion() {
        if (!draft) return '';
        const missing = (draft.products || []).filter(product => product.usd_cents === null);
        if (missing.length) return 'How much should ' + missing.map(product => product.name).join(', ') + ' cost in USD?';
        if (!draft.products?.length && draft.usd_cents === null) return 'How much should customers pay? Give me a price in USD.';
        if (!framework) return 'What is your website built with? If you only want a checkout link to share, choose Just give me a link below.';
        if (framework !== 'hosted' && !origin) return 'Where should I put the checkout? Paste your website address, for example https://shop.example.com.';
        return '';
    }

    function render() {
        $('starters').hidden = !aiAvailable || Boolean(draft) || conversation.some(entry => entry.role === 'user');
        const tokens = assets.filter(asset => draft?.allowed_asset_ids.includes(asset.id));
        const enoughTokens = new Set(tokens.map(asset => asset.symbol)).size >= minimumTokens ||
            (tokens.length === 1 && tokens[0].id === 'qie:QIEV3');
        const sameOrigin = Boolean(origin && site?.origin === origin);
        const linkMode = framework === 'hosted';
        const question = nextQuestion();
        const workflow = checkoutAction === 'workflow';
        const previews = [...$('messages').querySelectorAll('[data-checkout-preview][data-inline-action=current]')];
        previews.forEach((preview,index) => { preview.hidden = !workflow || index !== previews.length - 1; });
        const dns = checkoutAction === 'dns' || (workflow && sameOrigin);
        const live = Boolean(site?.settings);
        $('quick-replies').hidden = !(workflow && dirty && !framework && question.startsWith('What is your website'));
        for (const button of workspace.querySelectorAll('[data-chat-prompt]')) button.disabled = busy || !aiAvailable;
        const ready = draft && !question && enoughTokens;
        $('publish').hidden = !(workflow && dirty && ready && (linkMode || (sameOrigin && site?.verified_at)));
        $('connect').hidden = !(workflow && origin && !linkMode && !sameOrigin);
        $('verify').hidden = !(dns && site?.origin && !site.verified_at);
        $('copy-dns-name').hidden = $('copy-dns-value').hidden = $('verify').hidden;
        $('copy-link').hidden = $('open-live').hidden = !(live && checkoutAction === 'link');
        $('copy-script').hidden = $('guide').hidden = !(live && site?.origin && checkoutAction === 'install');
        $('unpublish').hidden = !(live && checkoutAction === 'manage');
        $('actions').hidden = [...$('actions').children].every(node => node.hidden);
        if (live) $('open-live').href = publishedCheckoutUrl();
        const section = guides[site?.settings?.framework || framework];
        $('guide').href = '/developers/checkout/install.html' + (section ? '#' + section : '');
        const website = $('website-status');
        website.hidden = !(workflow && (origin || sameOrigin)) && !dns && checkoutAction !== 'install';
        const current = site?.origin && (dns || sameOrigin || checkoutAction === 'install')
            ? (site.verified_at ? 'Connected website · ' : 'Awaiting DNS verification · ') + site.origin
                + (site.settings ? ' · Checkout published' : '')
            : '';
        const candidate = origin && !sameOrigin ? 'Selected website · ' + origin : '';
        website.textContent = [current, candidate].filter(Boolean).join(' | ');
        send.disabled = busy || !aiAvailable;
        renderHistory();
        if (initialized && !aiAvailable && !$('status').textContent)
            $('status').textContent = testnet ? 'AI is unavailable in this sandbox until an OpenAI API key is configured.' : 'Fatropay AI is temporarily unavailable.';
        if (workflow && draft && !enoughTokens && aiAvailable) $('status').textContent = testnet ? 'Enable the testnet asset to publish a test checkout.' : 'At least two available tokens are needed to publish.';
    }

    async function screenshotData(file) {
        if (!file) return undefined;
        if (!['image/png', 'image/jpeg', 'image/webp'].includes(file.type) || file.size > 12000000)
            throw Error('Choose a PNG, JPEG, or WebP screenshot under 12 MB.');
        let bitmap;
        try { bitmap = await createImageBitmap(file); }
        catch { throw Error('This screenshot could not be read.'); }
        try {
            const canvas = document.createElement('canvas');
            const scale = Math.min(1, 1100 / Math.max(bitmap.width, bitmap.height));
            const context = canvas.getContext('2d', {alpha:false});
            for (const factor of [1, .75, .5]) {
                canvas.width = Math.max(1, Math.round(bitmap.width * scale * factor));
                canvas.height = Math.max(1, Math.round(bitmap.height * scale * factor));
                context.fillStyle = '#ffffff';
                context.fillRect(0, 0, canvas.width, canvas.height);
                context.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
                const data = canvas.toDataURL('image/jpeg', .78);
                if (data.length <= 400000) return data;
            }
            throw Error('The screenshot is too large. Choose a smaller image.');
        } finally {
            bitmap.close();
        }
    }

    async function loadBuilder() {
        if (initialized || loading) return;
        loading = true;
        try {
            const [data, history] = await Promise.all([request(''), request('/chats')]);
            site = data.site;
            merchant = data.merchant;
            testnet = data.testnet === true;
            minimumTokens = data.minimum_tokens ?? 2;
            origin = site?.origin;
            assets = data.assets;
            aiAvailable = data.ai_available;
            chats = history.chats;
            const saved = chats.length ? await request('/chats/' + encodeURIComponent(chats[0].id)) : null;
            resetChat(saved);
            $('status').textContent = '';
            initialized = true;
            render();
            scrollToLatest();
        } catch (error) {
            $('status').textContent = error.message;
        } finally {
            loading = false;
        }
    }

    function showChat(mode) {
        const support = mode === 'support';
        aiPanel.hidden = $('history-toggle').hidden = support;
        supportPanel.hidden = !support;
        aiTab.setAttribute('aria-pressed', String(!support));
        supportTab.setAttribute('aria-pressed', String(support));
        if (support) workspace.dispatchEvent(new Event('support:activate'));
        else {
            void loadBuilder();
            scrollToLatest();
        }
    }

    async function run(button, work, working = 'Working…') {
        if (busy) return;
        busy = button.disabled = send.disabled = true;
        renderHistory();
        $('status').textContent = working;
        try {
            await work();
            if (button !== send && button !== $('new-chat') && (revision || conversation.some(entry => entry.role === 'user'))) await saveChat();
            $('status').textContent = '';
        } catch (error) { $('status').textContent = error.message; }
        finally {
            busy = button.disabled = false;
            render();
            scrollToLatest();
        }
    }

    $('history-toggle').onclick = () => toggleHistory(!aiPanel.classList.contains('show-history'));
    $('new-chat').onclick = () => void changeChat();
    $('retry-save').onclick = event => void run(event.currentTarget, saveChat);

    aiTab.onclick = () => showChat('ai');
    supportTab.onclick = () => showChat('support');
    document.getElementById('merchant-chat-launcher').addEventListener('click', () => {
        if (workspace.open) showChat(aiPanel.hidden ? 'support' : 'ai');
    });
    for (const button of workspace.querySelectorAll('[data-chat-prompt]')) {
        button.onclick = () => {
            $('instructions').value = button.dataset.chatPrompt;
            if (button.closest('#builder-quick-replies')) $('prompt').requestSubmit();
            else $('instructions').focus();
        };
    }
    $('screenshot').onchange = () => { $('file-name').textContent = $('screenshot').files[0]?.name || ''; };
    $('instructions').onkeydown = event => {
        if (event.key === 'Enter' && !event.shiftKey && !event.isComposing) {
            event.preventDefault();
            if (!send.disabled) $('prompt').requestSubmit();
        }
    };

    $('prompt').onsubmit = event => {
        event.preventDefault();
        const prompt = $('instructions').value.trim();
        if (!aiAvailable || !prompt || busy || authorization || authorizing) return;
        if (/\b(?:transaction pin|my pin|otp|2fa|authenticator code)\b[^\d]{0,30}\b\d{6}\b/i.test(prompt) ||
            (['schedule','transfer'].includes(activeTask) && /^\d{6}$/.test(prompt))) {
            $('instructions').value = '';
            $('status').textContent = 'Enter your transaction PIN only in Fatropay’s secure authorization prompt.';
            return;
        }
        if (activeTask === 'schedule' && scheduleDrafts.length &&
            /^(?:yes(?: please)?|confirm(?:ed)?|go ahead|looks good|approve(?:d)?|authoriz(?:e|ed)(?: it)?|proceed|ok(?:ay)?)[.! ]*$/i.test(prompt)) {
            $('instructions').value = '';
            if (scheduleDrafts.length === 1) void reviewSchedule(scheduleDrafts[0], true);
            else {
                retireInlineActions();
                message('assistant', 'Choose a transfer below to review and authorize it individually.');
                scheduleDrafts.forEach(displaySchedule);
                scrollToLatest();
            }
            return;
        }
        const file = $('screenshot').files[0];
        const context = {
            active_task:activeTask, previous_draft:draft, previous_invoice:invoiceDraft, previous_schedules:scheduleDrafts, previous_transfer:transferDraft,
            framework, website_origin:origin, messages:conversation.slice(-14)
        };
        $('instructions').value = '';
        checkoutAction = null;
        $('website-status').hidden = $('quick-replies').hidden = $('actions').hidden = $('starters').hidden = true;
        message('user', prompt);
        const waiting = displayMessage('assistant', 'Fatropay AI is thinking…');
        waiting.classList.add('merchant-chat-waiting');
        const replyBubble = waiting.querySelector('.support-message');
        replyBubble.setAttribute('role', 'status');
        const streamReply = text => {
            const timeline = $('timeline');
            const follow = timeline.scrollHeight - timeline.scrollTop - timeline.clientHeight < 80;
            waiting.classList.remove('merchant-chat-waiting');
            replyBubble.removeAttribute('role');
            replyBubble.textContent = text;
            if (follow) scrollToLatest();
        };
        scrollToLatest();
        void run(send, async () => {
            try {
                await saveChat();
                const wantsCheckoutLink = !file && asksForCheckoutLink(prompt);
                if (wantsCheckoutLink) {
                    waiting.remove();
                    if (site?.settings && !dirty) {
                        checkoutAction = 'link';
                        message('assistant', 'Open your published checkout: ' + publishedCheckoutUrl());
                    } else if (draft) {
                        checkoutAction = 'workflow';
                        message('assistant', 'Open the preview below. Publish this checkout to get a customer link.');
                        previewLink();
                    } else message('assistant', 'There is no published checkout yet. Tell me what you’re selling and the price to start a draft.');
                    await saveChat();
                    return;
                }
                const installReply = file ? null : websiteReply(prompt);
                if (installReply?.action) checkoutAction = installReply.action;
                const reference_image = await screenshotData(file);
                const result = installReply ? { message:installReply.message } :
                    await request('/draft', { prompt, reference_image, conversation:context, time_zone:deviceTimeZone() }, streamReply);
                waiting.remove();
                if (!result.draft) {
                    activeTask = null;
                    if (result.website_origin) {
                        checkoutAction = 'workflow';
                        origin = result.website_origin;
                        if (framework === 'hosted') framework = null;
                    }
                    message('assistant', result.message);
                    if (result.transfer) {
                        displayTransfer(result.transfer);
                        pendingEntries.push({role:'transfer',draft:result.transfer});
                    }
                    if (result.invoice) {
                        displayInvoice(result.invoice);
                        pendingEntries.push({ role:'invoice', draft:result.invoice });
                    }
                    if (result.schedules?.length) {
                        activeTask = 'schedule';
                        scheduleDrafts = result.schedules;
                        scheduleDrafts.forEach(displaySchedule);
                        pendingEntries.push({ role:'schedule_batch', drafts:scheduleDrafts });
                    }
                } else {
                    applyCheckoutDraft(result);
                }
                if ($('screenshot').files[0] === file) {
                    $('screenshot').value = '';
                    $('file-name').textContent = '';
                }
            } catch (error) {
                waiting.remove();
                $('instructions').value ||= prompt;
                message('assistant', error.message);
                if ($('retry-save').hidden) await saveChat();
                throw error;
            } finally {
                waiting.remove();
            }
            await saveChat();
        }, '');
    };

    function publishedCheckoutUrl() {
        return new URL('/embed/checkout/' + site.id, location.origin).href;
    }

    function asksForCheckoutLink(prompt) {
        return (/^(?:please )?(?:show|send|share|copy|provide|where|what|give|can you|could you)\b/i.test(prompt) ||
            /^(?:(?:the|my) )?(?:checkout |payment |customer )?link[?!. ]*$/i.test(prompt)) &&
            /\b(?:checkout link|payment link|customer link|the link|my link)\b|^link[?!. ]*$/i.test(prompt) &&
            !/\b(?:create|build|draft|redesign|generate|invoice|website|script|api|documentation)\b/i.test(prompt);
    }

    function websiteReply(prompt) {
        if (/^(?:please )?(?:show|give|send|copy|what|where|check|i need).{0,60}\b(?:dns|txt record)\b/i.test(prompt)) {
            if (!site?.origin) return {message:'Send the website address you want to verify.'};
            return {action:'dns',message:site.verified_at ? site.origin + ' is already verified.'
                : 'Add this DNS TXT record for ' + site.origin + '.\n\nName: ' + site.txt_name + '\nValue: ' + site.txt_value};
        }
        if (/^(?:please )?unpublish\b.*\bcheckout\b/i.test(prompt) && site?.settings)
            return {action:'manage',message:'Select Unpublish checkout to remove your live checkout.'};
        if (/^(?:please )?(?:(?:show|open|give|send)\b.{0,40}\b)?(?:checkout )?preview[?!. ]*$/i.test(prompt) && draft) {
            previewLink();
            return {action:'workflow',message:'Open the checkout preview below.'};
        }
        if (/^(?:please )?publish\b.*\bcheckout\b/i.test(prompt) && draft && dirty)
            return {action:'workflow',message:nextQuestion() || 'Review your checkout, then use the available publishing action.'};
        if (/^(?:show|list|what(?: is|'s)|which is) (?:me )?(?:my |the )?connected website[?.! ]*$/i.test(prompt)) {
            if (!site?.origin) return {message:'No website is connected yet. Send your domain to get started.'};
            return {message:site.origin + (site.verified_at ? ' is connected and verified.' : ' is awaiting DNS verification.') +
                (site.settings ? ' Its checkout is published.' : '')};
        }
        const requesting = /^(?:please )?(?:show|give|send|provide|where|how|can you|could you|i need)\b/i.test(prompt);
        const script = /\b(?:script|snippet|(?:embed|install|installation|next\.?js|checkout) code|code for (?:the |my )?(?:next\.?js|website|checkout|react|html|wordpress|php))\b/i.test(prompt);
        const editing = /\b(?:redesign|change|replace|modify|remove|rewrite)\b/i.test(prompt);
        return requesting && script && !editing ? {action:'install',message:installInstructions()} : null;
    }

    function installInstructions() {
        if (!site?.origin) return 'Send me the website address you want to connect. A hosted checkout link can be shared without an install script.';
        if (!site.verified_at) return 'Verify ' + site.origin + ' using the DNS TXT record, then publish your checkout.';
        if (!site.settings) return site.origin + ' is verified. Publish your checkout to get the install script.';
        return 'Install on ' + site.origin + ' by placing this before the closing </body> tag. Use the installation guide for framework-specific placement.\n\n' + installScript();
    }

    function installScript() {
        return '<script defer src="' + location.origin + '/fatropay-checkout.js" data-fatropay-site="' + site.id + '"><' + '/script>';
    }

    function applyCheckoutDraft(result) {
        const previousQuestion = nextQuestion();
        checkoutAction = 'workflow';
        draft = result.draft;
        framework = result.framework;
        origin = result.website_origin;
        dirty = true;
        const question = nextQuestion();
        const summary = result.message || 'Your draft is ready. Open the preview to see how it looks.';
        const next = framework === 'hosted' || (site?.origin === origin && site?.verified_at)
            ? 'If the preview looks right, choose Publish checkout.'
            : site?.origin === origin ? 'When your DNS record is in place, choose Check DNS record.' :
                'Choose Connect website to get the DNS record for your site.';
        message('assistant', summary);
        previewLink();
        const guidance = question || next;
        const lastGuidance = conversation.slice(-6, -1).some(entry => entry.role === 'assistant' && entry.text === guidance);
        if (guidance !== summary && (!lastGuidance || (question && question !== previousQuestion)))
            message('assistant', guidance);
    }

    $('connect').onclick = event => {
        if (site?.settings && site.origin !== origin && !confirm('Connecting a different website will replace your existing checkout link. Continue?')) return;
        void run(event.currentTarget, async () => {
            site = (await request('/site', { origin })).site;
            checkoutAction = 'workflow';
            message('assistant', 'Add this DNS TXT record for ' + site.origin + ', then choose Check DNS record.\n\n' +
                'Name: ' + site.txt_name + '\nValue: ' + site.txt_value);
        });
    };
    $('verify').onclick = event => void run(event.currentTarget, async () => {
        site = (await request('/verify', { site_id:site.id })).site;
        checkoutAction = draft && dirty && origin === site.origin ? 'workflow' : null;
        message('assistant', site.origin + ' is connected and verified. ' + (nextQuestion() || 'Publish your checkout when it is ready.'));
    });
    $('publish').onclick = event => {
        const linkMode = framework === 'hosted';
        if (linkMode && site?.settings && site.origin &&
            !confirm('Publishing a hosted link will replace your current website embed. Continue?')) return;
        void run(event.currentTarget, async () => {
            site = (await request('/publish', {
                ...draft, framework, site_id:site?.id, ...(linkMode ? { mode:'link' } : {})
            })).site;
            draft = site.settings;
            dirty = false;
            checkoutAction = site.origin ? 'install' : 'link';
            const platform = { next:'Next.js', wordpress:'WordPress', html:'HTML', php:'PHP', javascript:'JavaScript' }[framework];
            message('assistant', site.origin
                ? 'Your checkout is published. Copy the install script or open the ' +
                    (platform ? platform + ' installation guide.' : 'installation guide for your framework.')
                : 'Your checkout is published. Share this link with customers: ' + publishedCheckoutUrl());
            if (site.origin) message('assistant', installInstructions());
        });
    };
    $('unpublish').onclick = event => void run(event.currentTarget, async () => {
        site = (await request('/unpublish', { site_id:site.id })).site;
        dirty = Boolean(draft);
        checkoutAction = null;
        message('assistant', 'Checkout unpublished.');
    });
    async function copy(value, label) {
        try { await navigator.clipboard.writeText(value); message('assistant', label + ' copied.'); }
        catch { message('assistant', value); }
    }
    $('copy-link').onclick = event => void run(event.currentTarget, () => copy($('open-live').href, 'Checkout link'));
    $('copy-dns-name').onclick = event => void run(event.currentTarget, () => copy(site.txt_name, 'DNS name'));
    $('copy-dns-value').onclick = event => void run(event.currentTarget, () => copy(site.txt_value, 'TXT value'));
    $('copy-script').onclick = event => void run(event.currentTarget, async () => {
        message('assistant', installInstructions());
        try {
            await navigator.clipboard.writeText(installScript());
            message('assistant', 'Install script copied.');
        } catch { /* The script is visible in the conversation. */ }
    }, '');
    const params = new URLSearchParams(location.search), entry = params.get('chat');
    if (entry === 'ai' || entry === 'support') {
        params.delete('chat');
        history.replaceState(null, '', location.pathname + (params.size ? '?' + params : '') + location.hash);
        openWalletModal('merchant-chat');
        if (workspace.open) showChat(entry);
    }
})();
