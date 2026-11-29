const day = 86400000;
const offsetPattern = /^([+-])((?:0\d|1[0-3]):[0-5]\d|14:00)$/;

export function scheduleTimeZone(value) {
    if (typeof value !== 'string' || value.length > 80) return null;
    if (offsetPattern.test(value)) return value;
    if (!/^(?:UTC|[A-Za-z_]+(?:\/[A-Za-z0-9_+\-]+)+)$/.test(value)) return null;
    try { return new Intl.DateTimeFormat('en', { timeZone:value }).resolvedOptions().timeZone; }
    catch { return null; }
}

export const deviceTimeZone = () => Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';

const fixedOffset = zone => {
    const match = offsetPattern.exec(zone);
    if (!match) return null;
    const [hours, minutes] = match[2].split(':').map(Number);
    return (hours * 60 + minutes) * 60000 * (match[1] === '-' ? -1 : 1);
};

export function scheduleWallTime(instant, zone) {
    const offset = fixedOffset(zone);
    if (offset !== null) return instant + offset;
    const formatter = new Intl.DateTimeFormat('en-GB', {
        timeZone:zone, year:'numeric', month:'2-digit', day:'2-digit',
        hour:'2-digit', minute:'2-digit', second:'2-digit', hourCycle:'h23'
    });
    const parts = Object.fromEntries(formatter.formatToParts(instant).map(({type,value}) => [type,value]));
    return Date.parse(parts.year.padStart(4, '0') + '-' + parts.month + '-' + parts.day +
        'T' + parts.hour + ':' + parts.minute + ':' + parts.second + 'Z') + new Date(instant).getUTCMilliseconds();
}

// Compare offsets on either side of the requested wall time to handle clock changes.
export function scheduleInstant(wall, zone, disambiguate = false) {
    const offset = fixedOffset(zone);
    if (offset !== null) return wall - offset;
    if (zone === 'UTC') return wall;
    const offsets = [...new Set([-day, 0, day].map(delta => scheduleWallTime(wall + delta, zone) - (wall + delta)))];
    const candidates = offsets.map(value => wall - value).sort((a,b) => a - b);
    const exact = candidates.filter(instant => scheduleWallTime(instant, zone) === wall);
    if (exact.length === 1) return exact[0];
    if (!disambiguate) return NaN;
    return exact[0] ?? candidates.at(-1);
}

export function scheduleLocalInput(value) {
    if (typeof value !== 'string' || !/^\d{4}-\d\d-\d\dT(?:[01]\d|2[0-3]):[0-5]\d$/.test(value)) return NaN;
    const date = new Date(value + ':00Z');
    return Number.isFinite(+date) && date.toISOString().slice(0,16) === value ? +date : NaN;
}

export function formatScheduleTime(value, zone = deviceTimeZone()) {
    if (!value) return '';
    const offset = fixedOffset(zone);
    if (offset !== null) {
        const date = new Date(Date.parse(value) + offset).toLocaleString(undefined, { timeZone:'UTC' });
        return date + ' UTC' + zone;
    }
    return new Date(value).toLocaleString(undefined, { timeZone:zone, timeZoneName:'short' });
}
