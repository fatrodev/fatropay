export function missingScheduleDetails(draft, now = Date.now()) {
    const missing = [];
    if (!draft.destination) missing.push('recipient wallet address');
    if (!draft.asset_id) missing.push('asset and network');
    if (!/^\d+(?:\.\d+)?$/.test(draft.amount || '') || !(Number(draft.amount) > 0)) missing.push('exact token amount');
    if (!/^\d{4}-\d\d-\d\dT\d\d:\d\d(?::\d\d(?:\.\d{1,3})?)?(?:Z|[+-]\d\d:\d\d)$/.test(draft.starts_at || '') || !(Date.parse(draft.starts_at) > now)) missing.push('future date, time, and time zone');
    if (!['once','daily','weekly','biweekly','monthly','month_end'].includes(draft.cadence)) missing.push('repeat interval');
    return missing;
}
