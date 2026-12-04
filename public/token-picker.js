(() => {
    const pickers = new WeakMap();
    const logos = { ETH:'eth', BNB:'bnb', BTC:'btc', USDC:'usdc', QUSDC:'usdc', USDT:'usdt', POL:'pol', AVAX:'avax',
        LINK:'link', WBTC:'btc', BCH:'bch', SOL:'sol', TRX:'trx' };

    const networkLogos = { ethereum:'eth.svg', sepolia:'eth.svg', bsc:'bnb.svg', polygon:'pol.svg',
        avalanche:'avax.svg', qie:'qie.png', qietestnet:'qie.png', bitcoin:'btc.svg', bitcoincash:'bch.svg',
        solana:'sol.svg', tron:'trx.svg' };
    const networkIds = { 'Ethereum':'ethereum', 'Ethereum Sepolia':'sepolia', 'BNB Smart Chain':'bsc',
        'Polygon PoS':'polygon', 'Polygon':'polygon', 'Avalanche C-Chain':'avalanche', 'QIE':'qie',
        'QIE Mainnet':'qie', 'QIE Testnet':'qietestnet', 'Bitcoin':'bitcoin', 'Bitcoin Cash':'bitcoincash',
        'Solana':'solana', 'Tron':'tron' };

    function coinRows(assets, query = '', symbol = '') {
        const groups = new Map();
        for (const asset of assets) {
            if (!groups.has(asset.symbol)) groups.set(asset.symbol, []);
            groups.get(asset.symbol).push(asset);
        }
        if (symbol) return (groups.get(symbol) || []).map(asset => ({ asset, networks:[asset] }));
        const search = query.trim().toLowerCase();
        return Array.from(groups.values()).filter(networks => networks.some(asset =>
            [asset.symbol, asset.name, asset.network_name].some(value => value?.toLowerCase().includes(search))
        )).map(networks => ({ asset:networks[0], networks }));
    }

    function networkMark(asset) {
        const id = asset.network || asset.id.split(':')[0];
        const source = networkLogos[id] || networkLogos[networkIds[asset.network_name]];
        if (!source) return null;
        const logo = document.createElement('img');
        logo.className = 'token-network-mark';
        logo.src = '/tokens/' + source;
        logo.alt = '';
        logo.setAttribute('aria-hidden', 'true');
        return logo;
    }

    function option(asset, label = asset.symbol + ' · ' + asset.network_name) {
        const node = new Option(label, asset.id);
        node.dataset.symbol = asset.symbol;
        node.dataset.network = asset.network_name;
        if (asset.network) node.dataset.chain = asset.network;
        if (asset.logo) node.dataset.logo = asset.logo;
        return node;
    }

    function icon(name) {
        const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
        const use = document.createElementNS(svg.namespaceURI, 'use');
        svg.setAttribute('class', 'ui-icon');
        svg.setAttribute('aria-hidden', 'true');
        use.setAttribute('href', '/icons.svg#' + name);
        svg.append(use);
        return svg;
    }

    function token(node, placeholder, subtitle) {
        const label = document.createElement('span');
        label.className = 'token-picker-label';
        if (!node?.value) {
            label.textContent = node?.text || placeholder;
            return [label];
        }
        const symbol = node.dataset.symbol || node.value.split(':')[1] || node.text;
        const logo = document.createElement('img');
        const standard = ['QIE','QIEV3'].includes(symbol) ? 'qie.png' : (logos[symbol] || 'token') + '.svg';
        logo.src = /^\/tokens\/[a-z0-9.-]+$/i.test(node.dataset.logo || '') ? node.dataset.logo : '/tokens/' + standard;
        logo.alt = '';
        logo.width = logo.height = 28;
        const title = document.createElement('strong'), network = document.createElement('small');
        title.textContent = symbol;
        network.textContent = subtitle || node.dataset.network || node.text.split(' · ')[1] || '';
        label.append(title, network);
        return [logo, label];
    }

    function enhance(select) {
        const root = document.createElement('div'), button = document.createElement('button');
        const label = select.labels?.[0]?.textContent.trim() || select.getAttribute('aria-label') || 'Asset and network';
        const popup = select.hasAttribute('data-token-picker-popup');
        const panel = document.createElement(popup ? 'dialog' : 'div'), list = document.createElement('div');
        let dismiss, group = '';
        const back = document.createElement('button');
        back.type = 'button';
        back.className = 'token-picker-back';
        back.setAttribute('aria-label', 'Back to tokens');
        back.append(icon('arrow-left'), document.createTextNode('Tokens'));
        back.hidden = true;
        const groupTitle = document.createElement('p');
        groupTitle.className = 'token-picker-group-title';
        groupTitle.hidden = true;
        const search = document.createElement('input'), empty = document.createElement('p');
        root.className = 'token-picker';
        button.className = 'token-picker-trigger';
        button.type = 'button';
        button.setAttribute('aria-haspopup', popup ? 'dialog' : 'listbox');
        button.setAttribute('aria-expanded', 'false');
        button.setAttribute('aria-controls', select.id + (popup ? '-popup' : '-options'));
        panel.className = 'token-picker-panel';
        panel.hidden = true;
        if (popup) {
            panel.id = select.id + '-popup';
            panel.classList.add('token-picker-popup');
            const heading = document.createElement('header'), title = document.createElement('h2');
            title.id = panel.id + '-title';
            title.textContent = 'Select token';
            panel.setAttribute('aria-labelledby', title.id);
            dismiss = document.createElement('button');
            dismiss.type = 'button';
            dismiss.className = 'close-modal';
            dismiss.autofocus = true;
            dismiss.setAttribute('aria-label', 'Close token picker');
            dismiss.append(icon('close'));
            dismiss.onclick = () => close(true);
            heading.append(title, dismiss);
            panel.append(heading);
        }
        list.className = 'token-picker-options';
        list.id = select.id + '-options';
        list.setAttribute('role', 'listbox');
        list.setAttribute('aria-label', label);
        search.type = 'search';
        search.placeholder = 'Search tokens or networks';
        search.setAttribute('aria-label', search.placeholder);
        empty.className = 'token-picker-empty';
        empty.textContent = 'No matching tokens.';
        panel.append(back, groupTitle, search, list, empty);
        root.append(button, panel);
        select.after(root);
        select.classList.add('token-picker-native');
        select.tabIndex = -1;
        select.setAttribute('aria-hidden', 'true');

        function close(restoreFocus = false) {
            if (panel.hidden) return;
            panel.hidden = true;
            if (popup && panel.open) panel.close();
            button.setAttribute('aria-expanded', 'false');
            if (restoreFocus) button.focus();
        }

        let renderedOptions;
        function renderOptions() {
            const assets = Array.from(select.options).filter(node => node.value).map(node => ({
                node, id:node.value, symbol:node.dataset.symbol || node.value.split(':')[1] || node.text,
                name:node.text, network_name:node.dataset.network || node.text.split(' · ')[1], network:node.dataset.chain
            }));
            const choices = coinRows(assets, search.value, group);
            back.hidden = groupTitle.hidden = !group;
            groupTitle.textContent = group ? 'Choose a network for ' + group : '';
            search.hidden = Boolean(group) || (!popup && select.options.length < 8);
            const signature = JSON.stringify([group,choices.map(({networks})=>networks.map(({node})=>
                [node.value,node.text,node.disabled,node.selected,node.dataset.logo,node.dataset.chain]))]);
            if (signature === renderedOptions) return;
            renderedOptions = signature;
            list.replaceChildren(...choices.map(({asset,networks}) => {
                const {node} = asset, grouped = networks.length > 1;
                const selected = networks.some(entry => entry.node.selected);
                const item = document.createElement('button');
                item.type = 'button';
                item.className = 'token-picker-option token-network-row' + (grouped ? ' wallet-token-stack' : '');
                item.setAttribute('role', 'option');
                item.setAttribute('aria-selected', String(selected));
                item.disabled = networks.every(entry => entry.node.disabled) || select.disabled;
                const mark = grouped ? null : networkMark(asset);
                if (mark) item.append(mark);
                item.append(...token(node, '', grouped ? networks.length + ' networks' : ''),
                    ...(grouped ? [icon('arrow-right')] : selected ? [icon('check')] : []));
                item.onclick = () => {
                    if (grouped) {
                        group = asset.symbol;
                        renderOptions();
                        list.scrollTop = 0;
                        back.focus();
                        return;
                    }
                    select.value = node.value;
                    close(true);
                    sync();
                    select.dispatchEvent(new Event('input', { bubbles:true }));
                    select.dispatchEvent(new Event('change', { bubbles:true }));
                };
                return item;
            }));
            empty.hidden = choices.length > 0;
        }

        function showCoins() {
            group = '';
            renderOptions();
            list.scrollTop = 0;
            (list.querySelector('[aria-selected="true"]:not(:disabled)') || list.querySelector('button:not(:disabled)') || button).focus();
        }
        back.onclick = showCoins;

        function sync() {
            const selected = select.selectedOptions[0];
            button.replaceChildren(...token(selected, 'Choose a token and network'), icon('chevron-down'));
            button.setAttribute('aria-label', label + ': ' + (selected?.text || 'Choose a token and network'));
            button.disabled = select.disabled || !Array.from(select.options).some(node => node.value && !node.disabled);
            if (button.disabled) close();
            else if (!panel.hidden) renderOptions();
        }

        function open() {
            if (button.disabled) return;
            search.value = '';
            group = '';
            panel.hidden = false;
            button.setAttribute('aria-expanded', 'true');
            renderOptions();
            if (popup) {
                panel.showModal();
                dismiss.focus({ preventScroll:true });
            } else button.focus({ preventScroll:true });
        }

        button.onclick = () => panel.hidden ? open() : close(true);
        search.addEventListener('input', event => { event.stopPropagation(); renderOptions(); });
        root.addEventListener('keydown', event => {
            if (event.key === 'Escape' && !panel.hidden) {
                event.preventDefault();
                event.stopPropagation();
                if (group) showCoins();
                else close(true);
            } else if (event.key === 'Enter' && event.target === search) {
                event.preventDefault();
            } else if (['ArrowUp','ArrowDown'].includes(event.key)) {
                event.preventDefault();
                if (panel.hidden) open();
                const options = [...list.querySelectorAll('button:not(:disabled)')];
                const index = options.indexOf(document.activeElement);
                options[index < 0 && event.key === 'ArrowUp' ? options.length - 1 :
                    Math.max(0, Math.min(options.length - 1, index + (event.key === 'ArrowDown' ? 1 : -1)))]?.focus();
            }
        });
        if (popup) {
            panel.addEventListener('cancel', event => { event.preventDefault(); close(true); });
            panel.addEventListener('click', event => {
                if (event.target !== panel) return;
                const rect = panel.getBoundingClientRect();
                if (event.clientX < rect.left || event.clientX > rect.right ||
                    event.clientY < rect.top || event.clientY > rect.bottom) close(true);
            });
            select.closest('dialog')?.addEventListener('close', () => close());
        } else {
            root.addEventListener('focusout', event => { if (event.relatedTarget && !root.contains(event.relatedTarget)) close(); });
            document.addEventListener('pointerdown', event => { if (!root.contains(event.target)) close(); });
        }
        select.addEventListener('change', sync);
        select.addEventListener('invalid', event => {
            event.preventDefault();
            open();
        });
        select.labels?.[0]?.addEventListener('click', event => {
            event.preventDefault();
            button.focus();
        });
        new MutationObserver(sync).observe(select, { attributes:true, childList:true, subtree:true, characterData:true });
        pickers.set(select, sync);
        sync();
    }

    globalThis.TokenPicker = { option, coinRows, networkMark, sync: select => pickers.get(select)?.() };
    document.addEventListener('DOMContentLoaded', () => document.querySelectorAll('select[data-token-picker]').forEach(enhance));
})();
