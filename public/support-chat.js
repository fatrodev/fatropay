(() => {
    const dialog = document.querySelector('#merchant-chat, #support-dialog');
    if (!dialog) return;
    const adminMode = dialog.hasAttribute('data-support-admin');
    const openButton = document.querySelector('#support-open');
    const isOpen = () => dialog.open;
    const active = () => isOpen() && (adminMode || !dialog.querySelector('#chat-support-panel')?.hidden);
    const messages = dialog.querySelector('[data-support-messages]');
    const account = dialog.querySelector('[data-support-account]');
    const earlier = dialog.querySelector('[data-support-earlier]');
    const status = dialog.querySelector('[data-support-status]');
    const form = dialog.querySelector('[data-support-compose]');
    const input = form.querySelector('textarea');
    const submit = form.querySelector('button');
    const search = dialog.querySelector('#support-search');
    const inbox = dialog.querySelector('[data-support-threads]');
    const ownSender = adminMode ? 'support' : 'merchant';

    let selected = null, revision = 0, before, loaded = new Map(), draft;
    let historyRequest = null, inboxRequest = null, inboxSnapshot = '', pollUntil = 0;
    let searchTimer, timer;

    function element(tag, text) {
        const node = document.createElement(tag);
        node.textContent = text;
        return node;
    }

    function request(path, body) {
        if (adminMode) return api(path, body);
        return api(path, body ? { method: 'POST', body: JSON.stringify(body) } : {});
    }

    function resetConversation() {
        revision++;
        loaded.clear();
        before = undefined;
        historyRequest = null;
        draft = undefined;
        messages.replaceChildren(element('p', adminMode && !selected ? 'Choose a merchant to read their messages.' : 'Loading messages…'));
        earlier.hidden = true;
        earlier.disabled = false;
        status.textContent = '';
        form.hidden = adminMode && !selected;
        input.value = '';
        input.disabled = false;
        submit.disabled = false;
    }

    function merge(incoming, options = {}) {
        const { prepend = false, follow = false } = options;
        const priorHeight = messages.scrollHeight;
        const atBottom = follow || priorHeight - messages.scrollTop - messages.clientHeight < 40;
        let changed = false;
        for (const message of incoming) {
            if (loaded.has(message.id)) continue;
            loaded.set(message.id, message);
            changed = true;
        }
        if (!changed && loaded.size) return;
        const items = [...loaded.values()].sort((a, b) => a.id - b.id);
        messages.replaceChildren(...items.map(message => {
            const node = element('article', '');
            node.className = 'support-message';
            node.dataset.own = String(message.sender === ownSender);
            const sender = message.sender === ownSender ? 'You' : adminMode ? 'Merchant' : 'Fatropay support';
            node.append(element('small', sender + ' · ' + new Date(message.created_at).toLocaleString()), element('p', message.body));
            return node;
        }));
        if (!items.length) messages.append(element('p', 'No messages yet.'));
        if (prepend) messages.scrollTop += messages.scrollHeight - priorHeight;
        else if (atBottom) messages.scrollTop = messages.scrollHeight;
    }

    function threadUrl() {
        return adminMode ? selected && '/support/' + encodeURIComponent(selected.id) : '/support';
    }

    async function refreshThread(older = false) {
        const path = threadUrl();
        if (!active() || !path || historyRequest || (older && !before)) return;
        const version = revision;
        const current = {};
        historyRequest = current;
        if (older) earlier.disabled = true;
        try {
            const result = await request(older ? path + '?before=' + before : path);
            if (version !== revision || !isOpen()) return;
            const initial = before === undefined;
            if (initial || older) before = result.before;
            earlier.hidden = !before;
            merge(result.messages, { prepend: older, follow: initial });
            if (status.dataset.kind === 'history') status.textContent = '';
        } catch (error) {
            if (version === revision && isOpen()) {
                status.dataset.kind = 'history';
                status.textContent = error.message;
            }
        } finally {
            if (historyRequest === current) {
                historyRequest = null;
                earlier.disabled = false;
            }
        }
    }

    async function refreshInbox() {
        if (!adminMode || !isOpen() || inboxRequest) return;
        const term = search.value.trim();
        const version = {};
        inboxRequest = version;
        try {
            const { data } = await request('/support?search=' + encodeURIComponent(term));
            if (inboxRequest !== version || !isOpen() || search.value.trim() !== term) return;
            const snapshot = JSON.stringify(data);
            if (snapshot === inboxSnapshot) return;
            inboxSnapshot = snapshot;
            inbox.replaceChildren(...data.map(thread => {
                const button = element('button', '');
                button.type = 'button';
                button.setAttribute('aria-pressed', String(selected?.id === thread.id));
                button.append(element('strong', thread.name), element('small', thread.body));
                button.onclick = () => {
                    if (selected?.id === thread.id) return;
                    selected = thread;
                    account.textContent = thread.name;
                    for (const other of inbox.querySelectorAll('button'))
                        other.setAttribute('aria-pressed', String(other === button));
                    resetConversation();
                    void refreshThread();
                };
                return button;
            }));
            if (!data.length) inbox.append(element('p', 'No conversations found.'));
        } catch (error) {
            if (inboxRequest === version && isOpen() && search.value.trim() === term) {
                inboxSnapshot = '';
                inbox.replaceChildren(element('p', error.message));
            }
        } finally {
            if (inboxRequest === version) {
                inboxRequest = null;
                if (dialog.open && search.value.trim() !== term) void refreshInbox();
            }
        }
    }

    earlier.onclick = () => void refreshThread(true);
    form.onsubmit = async event => {
        event.preventDefault();
        const path = threadUrl();
        const body = input.value.trim();
        if (!path || !body || submit.disabled) return;
        if (draft?.body !== body) draft = { body, client_id: crypto.randomUUID() };
        const version = revision;
        status.dataset.kind = 'send';
        status.textContent = 'Sending…';
        input.disabled = submit.disabled = true;
        try {
            const { message } = await request(path, draft);
            if (version !== revision || !isOpen()) return;
            draft = undefined;
            input.value = '';
            status.textContent = '';
            merge([message], { follow: true });
            void refreshThread();
            void refreshInbox();
        } catch (error) {
            if (version === revision && isOpen()) status.textContent = error.message;
        } finally {
            if (version === revision && isOpen()) {
                input.disabled = submit.disabled = false;
                input.focus();
            }
        }
    };

    if (adminMode) {
        dialog.querySelector('[data-close-modal]').onclick = () => dialog.close();
        search.oninput = () => {
            clearTimeout(searchTimer);
            searchTimer = setTimeout(refreshInbox, 250);
        };
    }

    function activate() {
        if (!active()) return;
        if (timer) { void refreshThread(); return; }
        resetConversation();
        void refreshInbox();
        void refreshThread();
        pollUntil = Date.now() + 16000;
        timer = setInterval(() => {
            if (document.hidden || !active()) return;
            void refreshThread();
            if (Date.now() >= pollUntil) {
                pollUntil = Date.now() + 16000;
                void refreshInbox();
            }
        }, 8000);
    }
    if (adminMode) {
        openButton.addEventListener('click', () => {
            if (!dialog.open) dialog.showModal();
            activate();
        });
    } else {
        dialog.addEventListener('support:activate', activate);
    }

    dialog.addEventListener('close', () => {
        clearInterval(timer);
        clearTimeout(searchTimer);
        timer = undefined;
        selected = null;
        inboxRequest = null;
        inboxSnapshot = '';
        if (adminMode) {
            inbox.replaceChildren();
            search.value = '';
            account.textContent = 'Select a conversation';
        }
        resetConversation();
    });
})();
