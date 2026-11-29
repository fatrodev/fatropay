import {test} from 'node:test';
import assert from 'node:assert/strict';
import '../public/amount-format.js';
const {label}=globalThis.FatropayAmount;
test('compact display marks approximations and never rounds small token fees to zero',()=>{
 assert.equal(label('0.000000000000000001'),'≈ 1e-18');
 assert.equal(label('0.000000123456789'),'≈ 1.2346e-7');
 assert.equal(label('1234567.890123456789'),'≈ 1.2346M');
 assert.equal(label('0.123456789123456789'),'≈ 0.123457');
 assert.equal(label('0.00000123'),'0.00000123');
 assert.equal(label('0.0'),'0');assert.equal(label('25.00'),'25');
 assert.equal(label('Unavailable'),'Unavailable');
});

test('stablecoin summaries show two decimals and volatile assets use price-based precision', () => {
 assert.equal(label('25',{symbol:'USDT'}),'25.00');
 assert.equal(label('25.12345',{symbol:'USDC'}),'≈ 25.12');
 assert.equal(label('0.001',{symbol:'USDC'}),'< 0.01');
 assert.equal(label('2.343545676545',{symbol:'BNB',price:600}),'≈ 2.34355');
 assert.equal(label('2.343545676545',{symbol:'TRX',price:0.2}),'≈ 2.34');
});
