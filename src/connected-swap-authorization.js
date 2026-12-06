import { failure } from './chain-utils.js';

export function connectedSwapAuthorization(app, { route, requireSession, authorizeTransaction, keys, now, onAuthorize }) {
    const context = req => 'connected-swap:' + route + ':' + req.session.token_hash;

    app.post(route + '/authorize', requireSession, async (req, res) => {
        let prepared;
        try {
            const ticket = req.body.ticket;
            if (typeof ticket !== 'string' || ticket.length > 80000) throw Error();
            prepared = JSON.parse(keys.decrypt(ticket, context(req)));
            if (prepared.expires_at <= now()) throw Error();
        } catch {
            throw failure(409, 'This swap quote is invalid or expired. Get a fresh quote.');
        }
        await authorizeTransaction(req);
        if (prepared.expires_at <= now()) throw failure(409, 'This swap quote expired. Get a fresh quote.');
        res.set('Cache-Control', 'no-store').json(onAuthorize ? onAuthorize(req,prepared) : prepared);
    });

    return (req, { approval, tx, order, ...quote }) => ({
        ...quote,
        ticket: keys.encrypt(JSON.stringify({ approval, tx, order, expires_at:quote.expires_at }), context(req))
    });
}
