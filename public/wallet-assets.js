/* Funded wallets first, ranked by USD balance value; higher unit price breaks ties. */
globalThis.FatropayAssets={sort(assets){
 const known=a=>typeof a.balance==='string'&&/^[0-9]+(?:\.[0-9]+)?$/.test(a.balance);
 const funded=a=>known(a)&&/[1-9]/.test(a.balance);
 const score=value=>Number.isFinite(value)&&value>=0?value:-1;
 return [...assets].sort((a,b)=>Number(known(b))-Number(known(a))||Number(funded(b))-Number(funded(a))||score(b.reference_value_usd)-score(a.reference_value_usd)||score(b.price_usd)-score(a.price_usd)||a.id.localeCompare(b.id));
}};

FatropayAssets.group = assets => {
  const groups = new Map();
  for (const asset of assets) {
    if (!groups.has(asset.symbol)) groups.set(asset.symbol, []);
    groups.get(asset.symbol).push(asset);
  }
  return FatropayAssets.sort([...groups].map(([symbol, networks]) => {
    const first = networks.find(asset => asset.name === asset.symbol) || networks[0];
    const known = networks.filter(asset => typeof asset.balance === 'string' && /^[0-9]+(?:\.[0-9]+)?$/.test(asset.balance));
    const decimals = Math.max(...known.map(asset => asset.balance.split('.')[1]?.length || 0), 0);
    const units = known.reduce((total, asset) => {
      const [whole, fraction = ''] = asset.balance.split('.');
      return total + BigInt(whole + fraction.padEnd(decimals, '0'));
    }, 0n).toString().padStart(decimals + 1, '0');
    const balance = decimals ? units.slice(0, -decimals) + '.' + units.slice(-decimals) : units;
    const values = networks.filter(asset => Number.isFinite(asset.reference_value_usd));
    const price = networks.find(asset => Number.isFinite(asset.price_usd));
    return { ...first, id:symbol, networks, balance:known.length ? balance : null,
      reference_value_usd:values.length ? values.reduce((sum, asset) => sum + asset.reference_value_usd, 0) : null,
      price_usd:price?.price_usd, price_updated_at:price?.price_updated_at, partial:known.length !== networks.length || values.length !== networks.length };
  }));
};

(() => {
const $ = selector => document.querySelector(selector);
const usd = value => Number.isFinite(value)&&value>0&&value<0.000001 ? '$'+FatropayAmount.label(String(value)).replace('≈ ','') : Number.isFinite(value) ? new Intl.NumberFormat('en-US', {style:'currency', currency:'USD', maximumFractionDigits:value < 0.01 && value > 0 ? 6 : 2}).format(value) : 'Unavailable';
function element(tag, text, className) {
  const node = document.createElement(tag);
  if (text != null) node.textContent = text;
  if (className) node.className = className;
  return node;
}
function renderBalances(wallet, expanded, {hidden = false, open} = {}) {
  $('#portfolio').textContent = hidden ? '••••••' : usd(wallet.reference_total_usd);
  const unavailable = wallet.assets.some(asset => asset.balance === null);
  $('#wallet-status').textContent = unavailable ? 'Some balances could not be loaded. See each asset for details.' : wallet.valuation_complete ? 'Balances updated · estimated USD value' : 'Estimated USD value · some market prices unavailable';
  const sorted=open?FatropayAssets.group(wallet.assets):FatropayAssets.sort(wallet.assets),visible=expanded?sorted:sorted.slice(0,4);
  $('#asset-count').textContent=visible.length+' of '+sorted.length+(open?' tokens':' assets');
  $('#assets-more').hidden=sorted.length<=4;
  $('#assets-more').setAttribute('aria-expanded',String(expanded));
  $('#assets-more-label').textContent=expanded?'Show less':'More ('+Math.max(0,sorted.length-4)+')';
  $('#assets').replaceChildren();
  for (const asset of visible) {
    const grouped = open && asset.networks.length > 1;
    const rowClass = open ? 'asset-row wallet-token-row' : 'asset-row';
    const row = element(open ? 'button' : 'article', null, rowClass + (grouped ? ' wallet-token-stack' : ''));
    const identity = element('div', null, 'asset-identity');
    if (open) {
      row.type = 'button';
      row.dataset.symbol = asset.symbol;
      row.onclick = () => open(asset.symbol);
    }
    const image = element('img', null, 'token-logo'); image.src = asset.logo; image.alt = ''; image.width = 38; image.height = 38;
    const name = element('div');
    const networkLabel = asset.networks?.length > 1 ? asset.networks.length + ' networks' : asset.network_name;
    name.append(element('b', asset.name),element('small',asset.symbol + ' · ' + networkLabel));
    const price = element('small', Number.isFinite(asset.price_usd) ? usd(asset.price_usd)+' per '+asset.symbol : 'Price unavailable','asset-price');
    if (asset.price_updated_at) price.title = 'Price updated '+new Date(asset.price_updated_at).toLocaleString();
    name.append(price);
    identity.append(image, name);row.append(identity);
    const amounts=element('div',null,'asset-amounts');
    const balance = element('span', hidden ? '••••' : asset.balance === null ? 'Unavailable' :
      FatropayAmount.label(asset.balance,{symbol:asset.symbol,price:asset.price_usd})+' '+asset.symbol);
    if (!hidden && asset.balance !== null) balance.title = asset.balance+' '+asset.symbol;
    amounts.append(element('strong', hidden ? '••••••' : usd(asset.reference_value_usd)), balance);
    if (!hidden && asset.partial && asset.networks.length > 1) amounts.append(element('small', 'Partial data'));
    if (!open && asset.error) amounts.append(element('small',asset.error,'token-error'));
    row.append(amounts);
    $('#assets').append(row);
  }
}
function bindTabs() {
function selectWalletTab(name,focus=false){
 for(const tab of document.querySelectorAll('[data-wallet-tab]')){const active=tab.dataset.walletTab===name;tab.setAttribute('aria-selected',String(active));tab.tabIndex=active?0:-1;$('#panel-'+tab.dataset.walletTab).hidden=!active;if(active&&focus)tab.focus();}
 document.dispatchEvent(new CustomEvent('wallet-tab',{detail:name}));
}
for(const tab of document.querySelectorAll('[data-wallet-tab]')){
 tab.addEventListener('click',()=>selectWalletTab(tab.dataset.walletTab));
 tab.addEventListener('keydown',event=>{const tabs=[...document.querySelectorAll('[data-wallet-tab]')],index=tabs.indexOf(tab);let next;if(event.key==='ArrowRight')next=(index+1)%tabs.length;else if(event.key==='ArrowLeft')next=(index+tabs.length-1)%tabs.length;else if(event.key==='Home')next=0;else if(event.key==='End')next=tabs.length-1;else return;event.preventDefault();selectWalletTab(tabs[next].dataset.walletTab,true);});
}
 return selectWalletTab;
}
Object.assign(FatropayAssets, {usd, renderBalances, bindTabs});
})();
