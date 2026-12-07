import {getAddress, parseUnits, Interface} from 'ethers';
import {networks} from './networks.js';
import {base58Bytes,tronHex} from './chain-utils.js';

export const erc20 = new Interface([
  'function balanceOf(address) view returns (uint256)',
  'function decimals() view returns (uint8)',
  'function transfer(address,uint256) returns (bool)',
  'event Transfer(address indexed from,address indexed to,uint256 value)',
]);
export const qieDexAssets = [
  {symbol:'QUSDC', dexSymbol:'QUSDC', name:'QUSDC', decimals:6, contract:'0x3f43da82ec9a4f5285f10faf1f26eca7319e5da5', network:'qie'},
  {symbol:'WUSDC', dexSymbol:'wUSDC.eth', name:'Wrapped USDC from Ethereum', decimals:6, contract:'0x0e93facc0a2cfd418403f3ad3eefb5c8b2dfaec7', network:'qie'},
  {symbol:'WUSDT', dexSymbol:'wUSDT.eth', name:'Wrapped USDT from Ethereum', decimals:6, contract:'0xcb7bbc584475dce754a918ccd92ff6e0211f3cee', network:'qie'}
];

// Verified issuer/project references are recorded in README.md. BSC stablecoins are Binance-Peg representations.
export const defaultTokens = [
  {symbol:'USDC', name:'USD Coin', decimals:6, contract:'0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48', price_id:'usd-coin', network:'ethereum'},
  {symbol:'USDT', name:'Tether USD', decimals:6, contract:'0xdac17f958d2ee523a2206206994597c13d831ec7', price_id:'tether', network:'ethereum', transfer_returns:'optional'},
  {symbol:'LINK', name:'Chainlink', decimals:18, contract:'0x514910771af9ca656af840dff83e8264ecf986ca', price_id:'chainlink', network:'ethereum'},
  {symbol:'WBTC', name:'Wrapped Bitcoin', decimals:8, contract:'0x2260fac5e5542a773aa44fbcfedf7c193bc2c599', price_id:'wrapped-bitcoin', network:'ethereum'},
  {symbol:'USDT', name:'Binance-Peg USDT', decimals:18, contract:'0x55d398326f99059ff775485246999027b3197955', price_id:'tether', network:'bsc'},
  {symbol:'USDC', name:'Binance-Peg USDC', decimals:18, contract:'0x8ac76a51cc950d9822d68b83fe1ad97b32cd580d', price_id:'usd-coin', network:'bsc'},
  {symbol:'USDT', name:'USDT0', decimals:6, contract:'0xc2132d05d31c914a87c6611c10748aeb04b58e8f', price_id:'tether', network:'polygon'},
  {symbol:'USDC', name:'USD Coin', decimals:6, contract:'0x3c499c542cef5e3811e1192ce70d8cc03d5c3359', price_id:'usd-coin', network:'polygon'},
  {symbol:'USDT', name:'Tether USD', decimals:6, contract:'0x9702230a8ea53601f5cd2dc00fdbc13d4df4a8c7', price_id:'tether', network:'avalanche'},
  {symbol:'USDT',name:'Tether USD',decimals:6,contract:'Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB',price_id:'tether',network:'solana'},
  {symbol:'USDC',name:'USD Coin',decimals:6,contract:'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v',price_id:'usd-coin',network:'solana'},
  {symbol:'USDT',name:'Tether USD',decimals:6,contract:'TR7NHqjeKQxGTCi8q8ZY4pL8otSzgjLj6t',price_id:'tether',network:'tron'},
  {symbol:'USDC', name:'USD Coin', decimals:6, contract:'0xb97ef9ef8734c71904d8002f8b6bc66dd9c48a6e', price_id:'usd-coin', network:'avalanche'},
  ...qieDexAssets,
];
const logos = {ETH:'eth',BNB:'bnb',BTC:'btc',USDC:'usdc',USDT:'usdt',QUSDC:'usdc',WUSDC:'usdc',WUSDT:'usdt',POL:'pol',AVAX:'avax',LINK:'link',WBTC:'btc',BCH:'bch',SOL:'sol',TRX:'trx'};
const assetLogo = (symbol, network) => ['qie','qietestnet'].includes(network) && ['QIE','QIEV3'].includes(symbol)
  ? '/tokens/qie.png'
  : '/tokens/' + (logos[symbol] || 'token') + '.svg';
export function assetRegistry(tokens = defaultTokens, environment = 'mainnet') {
  const testNetwork = networks[environment];
  if (testNetwork?.testnet) {
    const {id, native_symbol, native_decimals, chain_id, name} = testNetwork;
    return [{ id:id + ':' + native_symbol, symbol:native_symbol, name:id === 'sepolia' ? 'Sepolia Ether' : 'Test QIE',
      decimals:native_decimals, contract:null, price_id:null, network:id, chain_id,
      native_symbol, network_name:name, logo:assetLogo(native_symbol,id) }];
  }
  if (!Array.isArray(tokens) || tokens.length > 64) throw Error('TOKENS_JSON must be an array of at most 64 token assets');
  const assets = [
    {symbol:'ETH', name:'Ethereum', decimals:18, contract:null, price_id:'ethereum', network:'ethereum'},
    {symbol:'BNB', name:'BNB', decimals:18, contract:null, price_id:'binancecoin', network:'bsc'},
    {symbol:'POL', name:'Polygon', decimals:18, contract:null, price_id:'polygon-ecosystem-token', network:'polygon'},
    {symbol:'AVAX', name:'Avalanche', decimals:18, contract:null, price_id:'avalanche-2', network:'avalanche'},
    {symbol:'QIEV3', name:'QIE Blockchain', decimals:18, contract:null, price_id:'qie', network:'qie'},
    {symbol:'BCH',name:'Bitcoin Cash',decimals:8,contract:null,price_id:'bitcoin-cash',network:'bitcoincash'},
    {symbol:'SOL',name:'Solana',decimals:9,contract:null,price_id:'solana',network:'solana'},
    {symbol:'TRX',name:'Tron',decimals:6,contract:null,price_id:'tron',network:'tron'},
    {symbol:'BTC', name:'Bitcoin', decimals:8, contract:null, price_id:'bitcoin', network:'bitcoin'},
  ];
  for (const token of tokens) {
    const network = token?.network || 'ethereum';
    if (!token || typeof token !== 'object' || !/^[A-Z][A-Z0-9]{1,11}$/.test(token.symbol) || assets.some(a => a.symbol === token.symbol && a.network === network) ||
        typeof token.name !== 'string' || !token.name.trim() || token.name.length > 60 ||
        !Number.isInteger(token.decimals) || token.decimals < 0 || token.decimals > 18 ||
        (token.price_id != null && !/^[a-z0-9-]{1,80}$/.test(token.price_id)) ||
        (token.transfer_returns != null && !['bool','optional'].includes(token.transfer_returns))) throw Error('Invalid token configuration');
    if (network === 'qie' && !qieDexAssets.some(asset => asset.symbol === token.symbol &&
        asset.decimals === token.decimals && asset.contract === String(token.contract).toLowerCase()))
      throw Error('QIE token must match a supported QIEDEX asset');
    if (!networks[network] || networks[network].testnet || networks[network].family === 'utxo') throw Error('Token network must support configured smart-contract tokens');
    let contract;
    if(networks[network].family==='solana'){if(base58Bytes(token.contract).length!==32)throw Error('Invalid SPL mint');contract=token.contract;}
    else if(networks[network].family==='tron'){tronHex(token.contract);contract=token.contract;}
    else contract = getAddress(token.contract);
    if (contract === '0x0000000000000000000000000000000000000000' || assets.some(a => a.contract === contract && a.network === network)) throw Error('Invalid or duplicate token contract');
    assets.push({symbol:token.symbol, name:token.name.trim(), decimals:token.decimals, contract, price_id:token.price_id || null,
      transfer_returns:token.transfer_returns || 'bool', network});
  }
  const order = Object.keys(networks);
  return assets.sort((a,b) => order.indexOf(a.network) - order.indexOf(b.network))
    .map(asset => ({...asset, id:asset.network + ':' + asset.symbol, logo:assetLogo(asset.symbol,asset.network),
      network_name:networks[asset.network].name, chain_id:networks[asset.network].chain_id, native_symbol:networks[asset.network].native_symbol}));
}
export function amountUnits(value, asset) {
  try {
    if (typeof value !== 'string' || value.length > 100 || !/^\d+(\.\d+)?$/.test(value) ||
        (value.split('.')[1]?.length || 0) > asset.decimals) throw Error();
    const amount = parseUnits(value, asset.decimals);
    if (amount <= 0n || amount >= 2n ** 256n || (['bitcoin','bitcoincash'].includes(asset.network) && amount > 21000000n * 100000000n)) throw Error();
    return amount;
  } catch {
    throw Object.assign(Error(`amount must be a positive ${asset.symbol} decimal string, up to ${asset.decimals} decimal places`), {status:400});
  }
}

// USD estimates use fresh market data, independent of spendable onchain balances.
export function marketPrices(assets, {apiKey, fetcher=fetch, now=Date.now} = {}) {
  let cache = {}, expires = 0, pending;
  const fresh = timestamp => timestamp > now() - 600000 && timestamp <= now() + 60000;
  async function update() {
    let refreshAfter = 15000;
    try {
      const ids = [...new Set(assets.map(a => a.price_id).filter(Boolean))].join(',');
      const url = new URL('https://api.coingecko.com/api/v3/simple/price');
      url.search = new URLSearchParams({ids, vs_currencies:'usd', include_last_updated_at:'true'}).toString();
      const response = await fetcher(url, {signal:AbortSignal.timeout(5000), headers:apiKey ? {'x-cg-demo-api-key':apiKey} : {}});
      if (!response.ok) throw Error('Price feed unavailable');
      const body = await response.json();
      cache = Object.fromEntries(assets.map(asset => {
        const price = body[asset.price_id];
        const id = asset.id || asset.symbol, last = cache[id];
        const current = Number.isFinite(price?.last_updated_at) && fresh(price.last_updated_at * 1000) &&
          Number.isFinite(price.usd) && price.usd > 0 ? {usd:price.usd, updated_at:new Date(price.last_updated_at * 1000).toISOString()} : null;
        return [id, current ?? (fresh(Date.parse(last?.updated_at)) ? last : null)];
      }));
      if (Object.values(cache).some(Boolean)) refreshAfter = 60000;
    } catch {
      cache = Object.fromEntries(Object.entries(cache).filter(([,price]) => fresh(Date.parse(price?.updated_at))));
    } finally { expires = now() + refreshAfter; pending = null; }
    return cache;
  }
  return async () => {
    const prices = now() < expires ? cache : await (pending ||= update());
    return Object.fromEntries(Object.entries(prices).map(([id,price]) => [id, fresh(Date.parse(price?.updated_at)) ? price : null]));
  };
}
