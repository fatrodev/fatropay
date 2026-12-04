import {test} from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {createContext,runInContext} from 'node:vm';

test('admin controls authorize checks and recovery, hide keys on tab changes, and clear credentials on lock',async()=>{
 class Node{constructor(){this.style={setProperty(){}};this.dataset={};this.value='';this.textContent='';this.children=[];this.events={};this.open=false;}append(...n){this.children.push(...n);}replaceChildren(...n){this.children=n;}addEventListener(name,fn){this.events[name]=fn;}setAttribute(){}querySelector(){return this;}showModal(){this.open=true;}close(){this.open=false;this.events.close?.();}}
 const nodes=new Map(),get=id=>{if(!nodes.has(id))nodes.set(id,new Node());return nodes.get(id);},listeners={},calls=[];
 const p={id:'payment-one',reference:'order',address:'deposit',merchant_id:'merchant',amount:'1',currency:'ETH',network_name:'Ethereum',created_at:'2026-11-10T10:00:00Z',expires_at:'2026-11-10T10:30:00Z'};
 const storage=new Map(), windowEvents={};
 const context=createContext({console,Date,CustomEvent:class{},encodeURIComponent,clearTimeout(){},setTimeout(){return 1;},confirm:()=>true,window:{addEventListener:(name,fn)=>windowEvents[name]=fn},navigator:{clipboard:{writeText:async()=>{}}},sessionStorage:{setItem:(key,value)=>storage.set(key,value),getItem:key=>storage.get(key),removeItem:key=>storage.delete(key)},document:{hidden:false,dispatchEvent(){},querySelector:get,querySelectorAll:()=>[],createElement:()=>new Node(),addEventListener:(name,fn)=>listeners[name]=fn},fetch:async(path,options)=>{
  calls.push({path,options});let body;
  if(path.endsWith('/session'))body={token:'fixture-session-token'};
  else if(path.endsWith('/wallet'))body={assets:[],wallets:[]};
  else if(path.endsWith('/withdrawals'))body={data:[{id:'transfer-one',amount:'0.1',currency:'ETH',status:'broadcast',source:'source',destination:'destination'}]};
  else if(path.includes('recovery-key'))body={address:'deposit',format:'Fixture key',private_key:'fixture-private-key'};
  else if(path.endsWith('/check'))body={payment:p,funding_status:'underpaid',received_amount:'0.2',confirmed_received_amount:'0.2',difference:'-0.8',live_address_balance:'0.2',payment_window:{starts_at:p.created_at,expires_at:p.expires_at},observed_within_window:true,timing_note:'Observed balance'};
  else body={data:[p]};return {ok:true,status:200,json:async()=>body};
 }});
 for(const file of ['amount-format.js','wallet-assets.js','wallet-pull.js','admin.js','admin-wallet.js'])runInContext(readFileSync(new URL('../public/'+file,import.meta.url),'utf8'),context);
 get('#admin-token').value='fixture-admin-token';await get('#admin-login').onsubmit({preventDefault(){},submitter:new Node()});
 assert.equal(get('#admin-token').value,'');assert.equal(get('#admin-controls').hidden,false);assert.equal(calls[0].options.headers.Authorization,'Bearer fixture-admin-token');
 assert.equal(calls[1].options.headers.Authorization,'Bearer fixture-session-token');
 const transfer=get('#admin-transfer-history').children[0];
 assert.equal(transfer.children[0].children[1].textContent,'broadcast');
 assert.equal(transfer.children[2].children[0].textContent,'Check transfer');
 assert.equal(storage.get('fatropay-admin-session'),'fixture-session-token');
 windowEvents.pagehide();
 await listeners.DOMContentLoaded();
 assert.equal(get('#admin-controls').hidden,false);
 assert.equal(calls.filter(call=>call.path.endsWith('/session')).length,1);
 const controls=get('#admin-payments').children[0].children[2].children[0];await controls.children[0].onclick();assert.equal(get('#admin-check').children[0].textContent,'UNDERPAID');assert.equal(get('#admin-check-dialog').open,true);get('#admin-check-dialog').close();
 await controls.children[1].onclick();assert.equal(get('#admin-recovery-key').value,'fixture-private-key');assert.equal(get('#admin-recovery').open,true);
 context.document.hidden=true;listeners.visibilitychange();assert.equal(get('#admin-recovery-key').value,'');
 get('#admin-lock').onclick();assert.equal(get('#admin-controls').hidden,true);assert.equal(get('#admin-payments').children.length,0);assert.equal(runInContext('token',context),'');
 assert.equal(storage.has('fatropay-admin-session'),false);
});
