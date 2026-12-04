export function checkoutFeeRate(baseBps, minimumCents, valueCents) {
    if (!minimumCents) return baseBps;
    // Payments below the USD checkout minimum use the same rate as a $1 checkout.
    const denominator = valueCents < 100n ? 100n : valueCents;
    const elevated = (BigInt(minimumCents) * 10000n + denominator - 1n) / denominator;
    return Math.max(baseBps, Number(elevated));
}

const feeKey = id => 'payment-fee-bps:' + id;

export async function savedPaymentFeeRate(db, id, baseBps) {
    const saved = await db.prepare('SELECT value FROM app_meta WHERE key=?').get(feeKey(id));
    return saved ? Number(saved.value) : baseBps;
}

export async function savePaymentFeeRate(db, id, bps) {
    await db.prepare('INSERT INTO app_meta(key,value) VALUES(?,?)').run(feeKey(id), String(bps));
}

const sweptFeeKey = id => 'sweep-platform-fee:' + id;

export async function saveSweptPlatformFee(db, id, fee) {
    await db.prepare('INSERT INTO app_meta(key,value) VALUES(?,?)').run(sweptFeeKey(id), String(fee));
}

export async function savedSweptPlatformFee(db, id) {
    const saved = await db.prepare('SELECT value FROM app_meta WHERE key=?').get(sweptFeeKey(id));
    return saved ? BigInt(saved.value) : undefined;
}
