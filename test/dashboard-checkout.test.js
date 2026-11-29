import {test} from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {createContext,runInContext} from 'node:vm';

test('dashboard creates a USD link, keeps it visible after completion and copies the public URL',async()=>{
 class Node{constructor(){this.attributes={};this.dataset={};this.value='';this.disabled=false;this.children=[];this.textContent='';}append(...nodes){this.children.push(...nodes);}replaceChildren(...nodes){this.children=nodes;}setAttribute(k,v){this.attributes[k]=v;}removeAttribute(k){delete this.attributes[k];}querySelector(key){return get(key);}get options(){return this.children;}get selectedOptions(){return this.children.filter(n=>n.value===this.value);}addEventListener(){}}
 const nodes=new Map(),get=id=>{if(!nodes.has(id))nodes.set(id,new Node());return nodes.get(id);};let request,copied;
 const context=createContext({FatropayToken:{hidden:false,open(){},update(){}},console,URL,Intl,Date,setInterval(){},setTimeout(){},crypto:{randomUUID:()=> 'unique-checkout-id'},location:{origin:'https://fatropay.example',assign(){}},navigator:{clipboard:{writeText:async value=>{copied=value;}}},document:{querySelector:get,querySelectorAll:()=>[],createElement:()=>new Node(),createElementNS:()=>new Node(),addEventListener(){}},fetch:async(path,options)=>{
  if(path==='/api/auth/me')return {ok:false,status:401};
  request={path,options};return {ok:true,status:201,json:async()=>({checkout_url:'/checkout/public-token'})};
 }});
 for(const file of ['icons.js','wallet-assets.js','amount-format.js','credential-digits.js','app.js'])runInContext(readFileSync(new URL('../public/'+file,import.meta.url),'utf8'),context);
 await new Promise(resolve=>setImmediate(resolve));
 runInContext("paymentAssets=['bitcoin:BTC','bsc:BNB'];csrf='csrf-token';",context);
 get('#amount').value='25.09';get('#reference').value='order-123';
 await get('#create').onsubmit({preventDefault(){}});
 assert.equal(request.path,'/api/v1/checkout-sessions');assert.deepEqual(JSON.parse(request.options.body),{usd_cents:2509,reference:'order-123',allowed_asset_ids:['bitcoin:BTC','bsc:BNB']});
 assert.equal(request.options.headers['Idempotency-Key'],'unique-checkout-id');assert.equal(request.options.headers['X-CSRF-Token'],'csrf-token');
 const result=get('#payment-result');assert.equal(result.children.length,4);assert.equal(result.children[2].value,'https://fatropay.example/checkout/public-token');
 await result.children[3].onclick();assert.equal(copied,'https://fatropay.example/checkout/public-token');assert.equal(get('#create-button').disabled,false);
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
});
