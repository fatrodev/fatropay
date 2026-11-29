import {test} from 'node:test';
import assert from 'node:assert/strict';
import '../public/wallet-assets.js';
test('asset ranking prioritizes funds and USD balance, then higher price, with unknown balances last',()=>{
 const rows=[
  {id:'unknown',balance:null,reference_value_usd:null,price_usd:100000},
  {id:'zero-low',balance:'0.0',reference_value_usd:0,price_usd:1},
  {id:'zero-high',balance:'0',reference_value_usd:0,price_usd:100},
  {id:'unpriced-funds',balance:'0.000000000000000001',reference_value_usd:null,price_usd:null},
  {id:'tie-low',balance:'1000',reference_value_usd:100,price_usd:0.1},
  {id:'largest',balance:'0.002',reference_value_usd:200,price_usd:100000},
  {id:'tie-high',balance:'0.001',reference_value_usd:100,price_usd:100000}
 ];
 const original=rows.map(a=>a.id);
 assert.deepEqual(FatropayAssets.sort(rows).map(a=>a.id),['largest','tie-high','tie-low','unpriced-funds','zero-high','zero-low','unknown']);
 assert.deepEqual(rows.map(a=>a.id),original);
 assert.deepEqual(FatropayAssets.sort([]),[]);
 assert.deepEqual(FatropayAssets.sort([{id:'b',balance:'0'},{id:'a',balance:'0'}]).map(a=>a.id),['a','b']);
});
