import {test} from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {createContext,runInContext} from 'node:vm';

test('dashboard creates a USD link, keeps it visible after completion and copies the public URL',async()=>{
 class Node{constructor(){this.attributes={};this.dataset={};this.value='';this.disabled=false;this.children=[];this.textContent='';}append(...nodes){this.children.push(...nodes);}replaceChildren(...nodes){this.children=nodes;}setAttribute(k,v){this.attributes[k]=v;}removeAttribute(k){delete this.attributes[k];}getAttribute(k){return this.attributes[k]??null;}setCustomValidity(){}querySelectorAll(){return this.children.flatMap(n=>n.children).filter(n=>n.checked);}querySelector(key){return get(key);}get options(){return this.children;}get selectedOptions(){return this.children.filter(n=>n.value===this.value);}addEventListener(){}}
 const nodes=new Map(),get=id=>{if(!nodes.has(id))nodes.set(id,new Node());return nodes.get(id);};let request,copied,transactions=[];
 const context=createContext({FatropayToken:{hidden:false,open(){},update(){}},console,URL,Intl,Date,setInterval(){},setTimeout(){},clearTimeout(){},crypto:{randomUUID:()=> 'unique-checkout-id'},location:{origin:'https://fatropay.example',assign(){}},navigator:{clipboard:{writeText:async value=>{copied=value;}}},document:{querySelector:get,querySelectorAll:()=>[],createElement:()=>new Node(),createElementNS:()=>new Node(),addEventListener(){}},fetch:async(path,options)=>{
  if(path==='/api/auth/me')return {ok:false,status:401};
  if(path==='/api/v1/wallet/transactions')return {ok:true,status:200,json:async()=>({data:transactions})};
  if(path==='/api/v1/assets')return {ok:true,status:200,json:async()=>({data:[
   {id:'bitcoin:BTC',symbol:'BTC',network_name:'Bitcoin',enabled:true},
   {id:'bsc:BNB',symbol:'BNB',network_name:'BNB Smart Chain',enabled:true}
  ],checkout_duration_minutes:30,fee_bps:50,minimum_fee_usd_cents:2})};
  request={path,options};return {ok:true,status:201,json:async()=>({checkout_url:'/checkout/public-token'})};
 }});
 for(const file of ['icons.js','wallet-assets.js','amount-format.js','credential-digits.js','token-picker.js','wallet-pull.js','app.js'])runInContext(readFileSync(new URL('../public/'+file,import.meta.url),'utf8'),context);
 await new Promise(resolve=>setImmediate(resolve));
 runInContext("csrf='csrf-token';",context);
 get('#payment-allow-all').onclick();
 get('#amount').value='25.09';get('#reference').value='order-123';
 await get('#create').onsubmit({preventDefault(){}});
 assert.equal(request.path,'/api/v1/checkout-sessions');assert.deepEqual(JSON.parse(request.options.body),{usd_cents:2509,reference:'order-123',allowed_asset_ids:['bitcoin:BTC','bsc:BNB']});
 get('#amount').value='1';
 runInContext('showPaymentFeePreview()',context);
 assert.match(get('#payment-fee-preview').textContent,/2%/);
 get('#amount').value='25.09';
 assert.equal(request.options.headers['Idempotency-Key'],'unique-checkout-id');assert.equal(request.options.headers['X-CSRF-Token'],'csrf-token');
 const result=get('#payment-result');assert.equal(result.children.length,4);assert.equal(result.children[2].value,'https://fatropay.example/checkout/public-token');
 await result.children[3].onclick();assert.equal(copied,'https://fatropay.example/checkout/public-token');assert.equal(get('#create-button').disabled,false);
 get('#payment-choose-tokens').onclick();assert.equal(get('#payment-token-panel').hidden,false);
 const choice = get('#payment-token-list').children[1].children.find(child=>child.type==='checkbox');
 choice.checked=true;choice.onchange();
 await get('#create').onsubmit({preventDefault(){}});
 assert.deepEqual(JSON.parse(request.options.body).allowed_asset_ids,['bsc:BNB']);

 const assets=Array.from({length:6},(_,i)=>({id:'ethereum:T'+i,name:'Token '+i,symbol:'T'+i,network:'ethereum',network_name:'Ethereum',balance:String(i),confirmed_balance:String(i),reference_value_usd:i*10,price_usd:10,address:'0xwallet'}));
 context.fixture={wallets:[{id:'ethereum',name:'Ethereum',native_symbol:'ETH',address:'0xwallet',explorer:'https://example.com/'}],assets,reference_total_usd:150,valuation_complete:true};
 runInContext('renderWallet(fixture)',context);
 const tokenNames=()=>get('#assets').children.map(row=>row.children[0].children[1].children[0].textContent);
 assert.deepEqual(tokenNames(),['Token 5','Token 4','Token 3','Token 2']);assert.equal(get('#assets-more').hidden,false);assert.equal(get('#assets-more-label').textContent,'More (2)');
 get('#assets-more').onclick();assert.equal(get('#assets').children.length,6);assert.equal(get('#assets-more').attributes['aria-expanded'],'true');
 runInContext('renderWallet(fixture)',context);assert.equal(get('#assets').children.length,6);
 get('#assets-more').onclick();assert.equal(get('#assets').children.length,4);assert.equal(get('#assets-more').attributes['aria-expanded'],'false');
 context.fixture.assets=assets.slice(0,3);runInContext('renderWallet(fixture)',context);assert.equal(get('#assets-more').hidden,true);assert.equal(get('#assets').children.length,3);
 request=null;get('#amount').value='1.999';await get('#create').onsubmit({preventDefault(){}});assert.equal(request,null);assert.match(get('#payment-message').textContent,/two decimal/);

 context.paymentFixture = [
   {id:'in-progress',amount:'1',currency:'BTC',checkout_url:'/pay/first',status:'confirming',checkout_status:'confirming'},
   {id:'included',amount:'1',currency:'BTC',network_name:'Bitcoin',address:'deposit-address',checkout_url:'/pay/second',status:'sweeping',checkout_status:'paid'},
 ];
 runInContext('renderPayments(paymentFixture)',context);
 const [funding,complete]=get('#rows').children;
 assert.equal(funding.children[0].children[1].children[1].textContent,'Funding');
 assert.equal(complete.children[0].children[1].children[1].textContent,'Complete');
 assert.equal(complete.children[0].children[0].children[1].textContent,'Bitcoin');
 runInContext('openWalletModal = () => {}',context);
 complete.children[0].onclick();
 assert.equal(get('#merchant-payment-state').textContent,'Complete · Payment received');
 assert.ok(get('#merchant-payment-fields').children.some(field=>field.textContent==='deposit-address'));
 const links=complete.children[1].children;
 assert.deepEqual(links.map(link=>link.getAttribute('aria-label')),['Copy payment link','Open payment link']);
 await links[0].onclick();
 assert.equal(copied,'https://fatropay.example/pay/second');
 assert.equal(links[1].href,'/pay/second');
 assert.equal(runInContext("walletTransactionStatus({direction:'outgoing',status:'broadcast'})",context),'Sending');
 assert.equal(runInContext("walletTransactionStatus({direction:'outgoing',status:'broadcast',confirmation_progress:{count:1}})",context),'Sent');


 transactions = [
   {id:'outgoing',direction:'outgoing',status:'broadcast',amount:'1',currency:'ETH',network_name:'Ethereum',created_at:'2026-12-01T00:00:00Z'},
   {id:'incoming',direction:'incoming',status:'confirmed',amount:'2',currency:'ETH',network_name:'Ethereum',created_at:'2026-12-01T00:00:00Z'},
 ];
 await runInContext('renderTransactions()',context);
 const [outgoing,incoming]=get('#withdrawal-history').children;
 assert.equal(outgoing.className,complete.className);
 assert.equal(outgoing.children[0].children[2].children[1].textContent,'Sending');
 assert.equal(incoming.children[0].children[2].children[1].textContent,'Received');
 assert.equal(outgoing.children[1].children[0].getAttribute('aria-label'),'Check transaction status');
 runInContext('openTransactionReceipt = transaction => { globalThis.openedTransaction = transaction.id; }',context);
 incoming.children[0].onclick();
 assert.equal(context.openedTransaction,'incoming');

});
