import { deviceTimeZone, formatScheduleTime, scheduleWallTime } from './schedule-time.js';

const openPaymentSchedule = (() => {
    const $ = key => document.getElementById('schedule-' + key);
    const dialog = document.getElementById('transfer-schedules-modal');
    if (!dialog) return () => {};
    const cadences = { once:'Once', daily:'Daily', weekly:'Weekly', biweekly:'Every two weeks',
        monthly:'Monthly', month_end:'Last day of each month' };
    const panels = ['overview', 'form', 'confirm', 'history'];
    const path = '/transfer-schedules';
    let assets = [], reviewed, feeCap, busy = false, requestNumber = 0, historyTimer;

    const post = (suffix, data) => api(path + suffix, { method:'POST', body:JSON.stringify(data) });
    const zone = deviceTimeZone();
    $('date-zone').textContent = 'Time zone ' + zone;
    const node = (tag, text, className) => {
        const element = document.createElement(tag);
        element.textContent = text;
        if (className) element.className = className;
        return element;
    };
    function show(panel) {
        for (const name of panels) $(name).hidden = name !== panel;
        $('status').textContent = '';
    }
    function button(text, handler) {
        const control = node('button', text, 'secondary');
        control.type = 'button';
        control.onclick = handler;
        return control;
    }
    function fillAssets() {
        const initial = new Option('Choose an asset and network', '');
        initial.disabled = true;
        $('asset').replaceChildren(initial, ...assets.map(asset => new Option(asset.symbol + ' · ' + asset.network_name, asset.id)));
    }
    function fillForm(draft, fromAI = false) {
        $('label').value = draft.label || '';
        $('asset').value = assets.some(asset => asset.id === draft.asset_id) ? draft.asset_id : '';
        $('destination').value = draft.destination || '';
        $('amount').value = draft.amount || '';
        feeCap = draft.fee_cap || undefined;
        const start = Date.parse(draft.starts_at);
        $('date').value = Number.isFinite(start) ? new Date(scheduleWallTime(start, zone)).toISOString().slice(0, 16) : '';
        $('cadence').value = Object.hasOwn(cadences, draft.cadence) ? draft.cadence : fromAI ? '' : 'once';

    }
    function showHistory(row) {
        show('history');
        const number = ++requestNumber;
        $('run-list').replaceChildren(node('li', 'Loading transfer history…'));
        const active = () => number === requestNumber && dialog.open && !$('history').hidden;
        const refreshHistory = () => api(path + '/' + encodeURIComponent(row.id) + '/runs').then(({ data }) => {
            if (!active()) return;
            $('run-list').replaceChildren(...(data.length ? data.map(run => {
                const item = document.createElement('li');
                item.append(node('strong', formatScheduleTime(run.due_at, zone)), node('p', run.error || run.status || 'Recorded'));
                if (run.tx_hash) item.append(node('code', run.tx_hash));
                return item;
            }) : [node('li', 'No transfers have run yet.')]));
            const pending = data.some(run => ['prepared','broadcast','review'].includes(run.status));
            if (row.next_at || pending) historyTimer = setTimeout(refreshHistory, 12000);
        }).catch(error => {
            if (number === requestNumber && dialog.open) {
                $('run-list').replaceChildren();
                $('status').textContent = error.message;
            }
            if (active()) historyTimer = setTimeout(refreshHistory, 15000);
        });
        void refreshHistory();
    }
    function renderList(rows) {
        $('list').replaceChildren(...(rows.length ? rows.map(row => {
            const item = document.createElement('li'), actions = node('div', '', 'schedule-actions');
            const amount = FatropayAmount.label(row.amount,{symbol:row.currency}) + ' ' + row.currency;
            item.append(node('strong', row.label ? row.label + ' · ' + amount : amount),
                node('p', row.network_name + ' · ' + cadences[row.cadence], 'muted'),
                node('code', row.destination),
                node('p', row.next_at ? 'Next transfer ' + formatScheduleTime(row.next_at, zone) : row.cancelled_at ? 'Canceled' : 'Finished'));
            actions.append(button('Transfer history', () => showHistory(row)));
            if (row.next_at) actions.append(button('Cancel schedule', async event => {
                if (!confirm('Cancel future transfers for this schedule?')) return;
                const control = event.currentTarget;
                control.disabled = true;
                try {
                    if (!await ensureTransactionPin()) return;
                    const result = await withTransactionPin('Cancel this scheduled transfer', pin => post('/' + encodeURIComponent(row.id) + '/cancel', {pin}));
                    if (result) await load();
                }
                catch (error) { $('status').textContent = error.message; }
                finally { control.disabled = false; }
            }));
            item.append(actions);
            return item;
        }) : [node('li', 'No scheduled transfers yet.')]));
    }
    async function load(draft) {
        clearTimeout(historyTimer);
        const number = ++requestNumber;
        show('overview');
        $('new').disabled = $('refresh').disabled = true;
        $('list').replaceChildren(node('li', 'Loading schedules…'));
        try {
            const data = await api(path);
            if (number !== requestNumber || !dialog.open) return;
            assets = data.assets;
            fillAssets();
            renderList(data.data);
            if (draft) { fillForm(draft, true); show('form'); }
        } catch (error) {
            if (number === requestNumber && dialog.open) {
                $('list').replaceChildren();
                $('status').textContent = error.message;
            }
        } finally {
            if (number === requestNumber) {
                $('refresh').disabled = false;
                $('new').disabled = !assets.length;
            }
        }
    }

    $('refresh').onclick = () => void load();
    $('new').onclick = () => { fillForm({}); show('form'); };
    $('edit').onclick = () => show('form');
    for (const control of dialog.querySelectorAll('[data-schedule-overview]')) control.onclick = () => { requestNumber++; clearTimeout(historyTimer); show('overview'); };
    $('form').onsubmit = async event => {
        event.preventDefault();
        if (busy) return;
        busy = true;
        const submit = event.submitter, number = requestNumber;
        submit.disabled = true;
        try {
            if (!await ensureTransactionPin()) return;
            const details = await post('/review', { label:$('label').value, asset_id:$('asset').value,
                destination:$('destination').value.trim(), amount:$('amount').value.trim(),
                fee_cap:feeCap, local_start:$('date').value, time_zone:zone, cadence:$('cadence').value });
            if (number !== requestNumber || !dialog.open || $('form').hidden) return;
            reviewed = details;
            const entries = { Recipient:reviewed.label || reviewed.destination, Address:reviewed.destination,
                'From wallet':reviewed.source, Network:reviewed.network_name,
                ...(reviewed.payout_contract ? { 'QIE payout contract':reviewed.payout_contract } : {}),
                ...(reviewed.asset_contract ? { 'Token contract':reviewed.asset_contract } : {}),
                Amount:reviewed.amount + ' ' + reviewed.currency, 'Maximum fee':reviewed.fee_cap + ' ' + reviewed.fee_currency,
                'First transfer':formatScheduleTime(reviewed.starts_at, reviewed.time_zone || zone), Repeat:cadences[reviewed.cadence] };
            $('details').replaceChildren(...Object.entries(entries).flatMap(([key,value]) => [node('dt', key), node('dd', value)]));
            show('confirm');
            $('confirm').querySelector('button[type=submit]').focus();
        } catch (error) { if (number === requestNumber && dialog.open) $('status').textContent = error.message; }
        finally { busy = submit.disabled = false; }
    };
    $('confirm').onsubmit = async event => {
        event.preventDefault();
        if (busy) return;
        const submit = event.submitter;
        busy = submit.disabled = true;
        $('edit').disabled = true;
        try {
            const review_id = reviewed.review_id;
            const schedule = await withTransactionPin('Authorize this schedule', pin => post('', {review_id,pin}));
            if (schedule && dialog.open) { await load(); $('status').textContent = 'Schedule authorized.'; }
        } catch (error) { if (dialog.open) $('status').textContent = error.message; }
        finally { busy = submit.disabled = $('edit').disabled = false; }
    };
    dialog.addEventListener('close', () => { requestNumber++; clearTimeout(historyTimer); });
    document.querySelector('[data-open-modal="transfer-schedules-modal"]').addEventListener('click', () => {
        if (dialog.open) void load();
    });
    return draft => { openWalletModal(dialog.id); if (dialog.open) void load(draft); };
})();
