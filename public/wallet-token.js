globalThis.FatropayToken = (() => {
    const $ = id => document.getElementById('token-' + id);
    const page = $('page'), home = document.querySelector('.wallet-home');
    const toggles = [document.getElementById('balance-visibility'), $('balance-visibility')];
    const key = 'fatropay:hide-balances';
    let wallet, selected, group, days = 7, routeKey, cursor, historyLoading;
    let chartRequest = 0, historyRequest = 0, hidden = false, chartObserver;
    try { hidden = localStorage.getItem(key) === 'true'; } catch { /* Storage may be disabled. */ }

    function element(tag, text, className) {
        const node = document.createElement(tag);
        if (text != null) node.textContent = text;
        if (className) node.className = className;
        return node;
    }
    function iconState() {
        for (const toggle of toggles) {
            toggle.setAttribute('aria-pressed', String(hidden));
            toggle.setAttribute('aria-label', hidden ? 'Show balances' : 'Hide balances');
            toggle.querySelector('use').setAttribute('href', '/icons.svg#' + (hidden ? 'eye-off' : 'eye'));
        }
    }
    for (const toggle of toggles) toggle.onclick = () => {
        hidden = !hidden;
        try { localStorage.setItem(key, String(hidden)); } catch { /* Keep the preference in memory. */ }
        iconState();
        if (wallet) renderWallet(wallet);
    };
    iconState();

    const usd = value => FatropayAssets.usd(value);
    const amount = (value, asset) => FatropayAmount.label(value, {symbol:asset.symbol,price:asset.price_usd}) + ' ' + asset.symbol;
    const balance = (value, asset) => hidden ? '••••••' : value == null ? 'Unavailable' : amount(value, asset);
    const assetPath = id => '/wallet/assets/' + encodeURIComponent(id);
    const isoDay = timestamp => new Intl.DateTimeFormat(undefined, {
        ...(days === 1 ? {hour:'numeric',minute:'2-digit'} : {month:'short',day:'numeric'})
    }).format(timestamp);

    function navigate(symbol, network, method) {
        const url = new URL(location.href);
        for (const [key,value] of [['token',symbol],['network',network]]) {
            if (value) url.searchParams.set(key, value);
            else url.searchParams.delete(key);
        }
        history[method](symbol ? { fatropayToken:true } : null, '', url);
        update(wallet);
    }
    function open(symbol) {
        days = 7;
        const networks = FatropayAssets.sort(wallet.assets.filter(asset => asset.symbol === symbol));
        navigate(symbol, (networks.find(asset => asset.configured !== false) || networks[0])?.network, 'pushState');
        $('back').focus();
    }
    $('back').onclick = () => {
        const symbol = group?.symbol;
        if (history.state?.fatropayToken) history.back();
        else {
            navigate(null, null, 'replaceState');
            focusRow(symbol);
        }
    };
    function focusRow(symbol) {
        [...document.querySelectorAll('.wallet-token-row')].find(row => row.dataset.symbol === symbol)?.focus();
    }
    addEventListener('popstate', () => {
        const symbol = group?.symbol;
        update(wallet);
        if (page.hidden) focusRow(symbol);
    });

    function update(nextWallet) {
        if (!nextWallet) return;
        wallet = nextWallet;
        const params = new URLSearchParams(location.search);
        group = FatropayAssets.group(wallet.assets).find(asset => asset.symbol === params.get('token'));
        const openingToken = Boolean(group) && page.hidden;
        page.hidden = !group;
        home.hidden = Boolean(group);
        if (openingToken) page.dispatchEvent(new Event('wallet:token-open'));
        if (!group) {
            if (routeKey) { chartRequest++; chartObserver?.disconnect(); historyRequest++; historyLoading = false; }
            selected = routeKey = null;
            return;
        }
        selected = group.networks.find(asset => asset.network === params.get('network')) ||
            FatropayAssets.sort(group.networks).find(asset => asset.configured !== false) || group.networks[0];
        $('icon').src = group.logo;
        $('title').textContent = group.name;
        $('symbol').textContent = group.symbol;
        $('network-count').textContent = group.networks.length + (group.networks.length === 1 ? ' network' : ' networks');
        renderNetworks();
        renderDetails();
        if (routeKey !== selected.id) {
            routeKey = selected.id;
            refreshChart();
            void loadHistory();
        } else if (!$('chart').querySelector('svg')) $('price').textContent = usd(selected.price_usd);
    }

    function renderNetworks() {
        const networkList = $('networks');
        const focused = networkList.contains(document.activeElement) ? document.activeElement.dataset.network : null;
        networkList.replaceChildren(...group.networks.map(asset => {
            const button = element('button', asset.network_name, 'secondary');
            button.type = 'button';
            button.dataset.network = asset.network;
            button.setAttribute('aria-pressed', String(asset.id === selected.id));
            if (asset.configured === false) button.title = 'Network unavailable';
            button.onclick = () => navigate(group.symbol, asset.network, 'replaceState');
            return button;
        }));
        if (focused) [...networkList.children].find(button => button.dataset.network === focused)?.focus();
    }

    function renderDetails() {
        const available = selected.configured !== false;
        const rows = [
            ['Total across networks', balance(group.balance, group) + (!hidden && group.partial && group.networks.length > 1 ? ' (partial data)' : '')],
            [selected.legacy_wallet ? 'Main wallet balance' : 'Balance on this network', balance(selected.balance, selected)],
            ['Available on this network', balance(selected.available_balance ?? selected.confirmed_balance, selected)],
            ...(selected.legacy_wallet ? [
                ['Previous network wallet balance', balance(selected.legacy_wallet.balance, selected)],
                ['Previous network wallet address', selected.legacy_wallet.address]
            ] : []),
            ['Network', selected.network_name + (available ? '' : ' · Unavailable')],
            [selected.contract ? 'Token contract' : 'Asset type', selected.contract || 'Native coin']
        ];
        $('details').replaceChildren(...rows.flatMap(([label,value]) => [element('dt',label), element('dd',value)]));
        $('receive').disabled = !available || !selected.address;
        $('send').disabled = !available || !selected.address || (selected.available_balance ?? selected.confirmed_balance ?? selected.legacy_wallet?.available_balance) == null;
    }
    $('receive').onclick = () => openTokenTransfer('receive', selected);
    $('swap').onclick = () => openWalletSwap(selected);
    $('send').onclick = () => openTokenTransfer('send', selected);

    function svgElement(tag, attributes) {
        const node = document.createElementNS('http://www.w3.org/2000/svg', tag);
        for (const [name,value] of Object.entries(attributes)) node.setAttribute(name, value);
        return node;
    }
    function smoothChartPath(coordinates) {
        const intervals = coordinates.slice(1).map(([x, y], index) => {
            const [previousX, previousY] = coordinates[index];
            const width = x - previousX;
            return { width, slope:width > 0 ? (y - previousY) / width : 0 };
        });
        // Use monotone tangents so interpolation follows the data without overshooting local highs or lows.
        const handle = 0.44;
        const tangents = coordinates.map((_, index) => {
            const before = intervals[index - 1], after = intervals[index];
            if (!before || !after) return (before || after)?.slope ?? 0;
            if (before.slope * after.slope <= 0) return 0;
            const a = 2 * after.width + before.width, b = after.width + 2 * before.width;
            const shared = (a + b) / (a / before.slope + b / after.slope);
            const limit = Math.min(Math.abs(before.slope), Math.abs(after.slope)) / (2 * handle);
            return Math.sign(shared) * Math.min(Math.abs(shared), limit);
        });
        const [x, y] = coordinates[0];
        const commands = ['M' + x + ' ' + y];
        for (const [index, { width }] of intervals.entries()) {
            const [fromX, fromY] = coordinates[index], [toX, toY] = coordinates[index + 1], step = width * handle;
            if (width <= 0) commands.push('L' + toX + ' ' + toY);
            else commands.push('C' + [fromX + step, fromY + step * tangents[index],
                toX - step, toY - step * tangents[index + 1], toX, toY].join(' '));
        }
        return commands.join(' ');
    }

    function drawChart(points, symbol) {
        const [firstTime, firstPrice] = points[0], [lastTime, lastPrice] = points.at(-1);
        const values = points.map(point => point[1]), low = Math.min(...values), high = Math.max(...values);
        const span = (high - low) || Math.max(high * .002, .00000001);
        const start = Math.max(0, low - span * .16), end = high + span * .16;
        const precision = Math.max(2, Math.min(10, Math.ceil(-Math.log10(span)) + 1));
        const formatAxis = new Intl.NumberFormat('en-US', {style:'currency',currency:'USD',maximumFractionDigits:precision});
        const formatTime = new Intl.DateTimeFormat(undefined,{month:'short',day:'numeric',hour:'numeric',minute:'2-digit'});
        const chart = $('chart');
        const svg = svgElement('svg', {role:'img', 'aria-label':symbol + ' price from ' + isoDay(firstTime) + ' to ' +
            isoDay(lastTime) + ', low ' + formatAxis.format(low) + ', high ' + formatAxis.format(high)});
        const surface = element('div',null,'token-chart-surface');
        surface.tabIndex = 0;
        surface.setAttribute('aria-label', 'Price chart. Use left and right arrows to explore.');
        const tooltip = element('div',null,'chart-tooltip');
        const quote = element('strong'), timestamp = element('span');
        tooltip.hidden = true;
        tooltip.append(quote,timestamp);
        surface.append(svg,tooltip);
        chart.append(surface);

        let active = null, x, y, plotRight, plotBottom, guide, marker;
        function highlight(index) {
            active = index;
            tooltip.hidden = index === null;
            marker.style.display = guide.style.display = index === null ? 'none' : '';
            if (index === null) {
                surface.setAttribute('aria-label','Price chart. Use left and right arrows to explore.');
                return;
            }
            const [time, price] = points[index], left = x(time), top = y(price);
            guide.setAttribute('x1',left); guide.setAttribute('x2',left);
            marker.setAttribute('cx',left); marker.setAttribute('cy',top);
            quote.textContent = formatAxis.format(price);
            timestamp.textContent = formatTime.format(time);
            tooltip.style.left = Math.max(4,Math.min(surface.clientWidth - tooltip.offsetWidth - 4,left - tooltip.offsetWidth / 2)) + 'px';
            tooltip.style.top = Math.max(2,top - tooltip.offsetHeight - 12) + 'px';
            surface.setAttribute('aria-label', symbol + ' ' + quote.textContent + ' on ' + timestamp.textContent + '. Use arrow keys to explore.');
        }
        function paint() {
            const width = surface.clientWidth, height = surface.clientHeight;
            if (!width || !height) return;
            svg.setAttribute('viewBox', '0 0 ' + width + ' ' + height);
            const left = 8, top = 16;
            plotRight = Math.max(left + 20, width - Math.max(59, formatAxis.format(end).length * 7 + 13));
            plotBottom = height - 28;
            x = time => left + (time - firstTime) / (lastTime - firstTime || 1) * (plotRight - left);
            y = price => plotBottom - (price - start) / (end - start) * (plotBottom - top);
            const gradient = svgElement('linearGradient',{id:'token-chart-fill',x1:'0',y1:'0',x2:'0',y2:'1'});
            gradient.append(svgElement('stop',{offset:'0%','stop-color':'currentColor','stop-opacity':'.24'}),
                svgElement('stop',{offset:'100%','stop-color':'currentColor','stop-opacity':'0'}));
            const defs = svgElement('defs',{});
            defs.append(gradient);
            svg.replaceChildren(defs);
            for (let i=0;i<4;i++) {
                const at = top + i * (plotBottom - top) / 3;
                const label = svgElement('text',{x:plotRight+9,y:at+4});
                label.textContent = formatAxis.format(end - i * (end - start) / 3);
                svg.append(svgElement('line',{x1:left,x2:plotRight,y1:at,y2:at,class:'chart-grid'}),label);
            }
            const path = smoothChartPath(points.map(([time,price]) => [x(time),y(price)]));
            svg.append(svgElement('path',{d:path + ' L' + plotRight + ' ' + plotBottom + ' L' + left + ' ' + plotBottom + ' Z',
                fill:'url(#token-chart-fill)'}),svgElement('path',{d:path,class:'chart-line'}));
            const ticks = width < 440 ? 3 : 5;
            for (let i=0;i<ticks;i++) {
                const time = firstTime + i * (lastTime-firstTime)/(ticks-1);
                const label = svgElement('text',{x:x(time),y:height-6,'text-anchor':i===0?'start':i===ticks-1?'end':'middle'});
                label.textContent = isoDay(time);
                svg.append(label);
            }
            svg.append(svgElement('circle',{cx:x(lastTime),cy:y(lastPrice),r:4,class:'chart-last'}));
            guide = svgElement('line',{y1:top,y2:plotBottom,class:'chart-guide'});
            marker = svgElement('circle',{r:5,class:'chart-marker'});
            svg.append(guide,marker);
            highlight(active);
        }
        function highlightPointer(event) {
            if (!guide) return;
            const left = event.clientX - surface.getBoundingClientRect().left;
            const nearest = points.reduce((best, point, index) =>
                Math.abs(x(point[0])-left) < Math.abs(x(points[best][0])-left) ? index : best, 0);
            highlight(nearest);
        }
        surface.addEventListener('pointermove', highlightPointer);
        surface.addEventListener('pointerdown', highlightPointer);
        surface.addEventListener('pointerleave', event => { if (event.pointerType !== 'touch' && guide) highlight(null); });
        surface.addEventListener('blur', () => { if (guide) highlight(null); });
        surface.addEventListener('keydown', event => {
            if (!guide) return;
            if (event.key === 'Escape') { highlight(null); return; }
            if (!['ArrowLeft','ArrowRight','Home','End'].includes(event.key)) return;
            event.preventDefault();
            const index = event.key === 'Home' ? 0 : event.key === 'End' ? points.length - 1 :
                (active ?? points.length - 1) + (event.key === 'ArrowLeft' ? -1 : 1);
            highlight(Math.min(points.length - 1,Math.max(0,index)));
        });
        chartObserver = new ResizeObserver(paint);
        chartObserver.observe(surface);
        paint();
        $('price').textContent = usd(lastPrice);
        const change = (lastPrice / firstPrice - 1) * 100;
        $('change').textContent = (change > 0 ? '+' : '') + change.toFixed(2) + '% · ' + days + (days === 1 ? ' day' : ' days');
        $('change').dataset.direction = change < 0 ? 'down' : 'up';
    }
    function refreshChart() {
        const request = ++chartRequest, asset = selected;
        chartObserver?.disconnect();
        $('chart').querySelector('.token-chart-surface')?.remove();
        $('chart-source').textContent = '';
        $('price').textContent = usd(asset.price_usd);
        $('change').textContent = '';
        const status = $('chart-status');
        status.hidden = false;
        status.textContent = wallet.testnet ? 'Market history is unavailable for test assets.' : 'Loading chart…';
        for (const button of page.querySelectorAll('[data-token-days]')) button.setAttribute('aria-pressed', String(Number(button.dataset.tokenDays) === days));
        if (wallet.testnet) return;
        void api(assetPath(asset.id) + '/chart?days=' + days).then(data => {
            if (request !== chartRequest) return;
            if (data.prices.length < 2) { status.textContent = 'Price history is currently unavailable.'; return; }
            status.hidden = true;
            drawChart(data.prices, asset.symbol);
            $('chart-source').textContent = data.source ? 'Source · ' + data.source : '';
        }).catch(() => {
            if (request === chartRequest) status.textContent = 'Price history is currently unavailable.';
        });
    }
    for (const button of page.querySelectorAll('[data-token-days]')) button.onclick = () => {
        days = Number(button.dataset.tokenDays);
        refreshChart();
    };

    async function loadHistory(append = false) {
        const request = ++historyRequest, asset = selected;
        const status = $('activity-status'), more = $('history-more'), list = $('activity');
        historyLoading = more.disabled = true;
        if (!append) {
            list.replaceChildren();
            cursor = null;
            more.hidden = true;
        }
        status.textContent = 'Loading activity…';
        try {
            const data = await api(assetPath(asset.id) + '/history' + (cursor ? '?before=' + encodeURIComponent(cursor) : ''));
            if (request !== historyRequest) return;
            for (const item of data.data) {
                const row = element('li'), time = new Date(item.created_at).toLocaleString();
                const incoming = item.direction === 'incoming';
                const statusLabel = walletTransactionStatus(item);
                const heading = incoming ? 'Received' : statusLabel === 'Sent' ? 'Sent' : 'Outgoing transfer';
                const control = element('button');
                control.className = 'transaction-row';
                control.type = 'button';
                control.onclick = () => openTransactionReceipt({ ...item, source:item.from_address,
                    destination:item.destination || asset.address, currency:asset.symbol, network_name:asset.network_name });
                const icon = element('span', null, 'transaction-direction-icon');
                icon.dataset.direction = item.direction;
                icon.append(FatropayIcon(incoming ? 'arrow-down-left' : 'arrow-up-right'));
                const summary = element('span', null, 'transaction-row-summary');
                summary.append(element('strong', heading), element('small', time));
                const total = element('span', null, 'transaction-row-amount');
                total.append(element('strong', amount(item.amount, asset)), element('small', statusLabel));
                control.append(icon, summary, total, FatropayIcon('arrow-right'));
                row.append(control);
                list.append(row);
            }
            cursor = data.next;
            more.hidden = !cursor;
            status.textContent = data.wallet_history_unavailable ? 'Wallet deposits are temporarily unavailable. Saved transfers are still shown.' :
                list.children.length ? '' : 'No sends or receives on this network yet.';
        } catch (error) {
            if (request === historyRequest) status.textContent = error.message;
        } finally {
            if (request === historyRequest) historyLoading = more.disabled = false;
        }
    }
    $('history-more').onclick = () => { if (cursor && !historyLoading) void loadHistory(true); };
    return { get hidden() { return hidden; }, open, update };
})();
