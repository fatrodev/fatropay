/* Display only. Payment requests, clipboard values and QR payloads stay exact. */
const fatropayStablecoins = new Set(['USDT','USDC','DAI','USDP','TUSD','FDUSD']);
globalThis.FatropayAmount={label(value,{symbol,price} = {}){
 const raw=String(value),number=Number(raw);
 if(!/^[0-9]+(?:\.[0-9]+)?$/.test(raw)||!Number.isFinite(number))return raw;
 const exact=raw.includes('.')?raw.replace(/0+$/,'').replace(/\.$/,''):raw;
 if(fatropayStablecoins.has(symbol)){
  if(number>0&&number<0.01)return '< 0.01';
  const display = number.toFixed(2);
  return Number(display)===number?display:'≈ '+display;
 }
 if(number===0)return '0';
 let short;
 if(number>=1e3){const groups=[[1e12,'T'],[1e9,'B'],[1e6,'M'],[1e3,'K']],group=groups.find(([limit])=>number>=limit);short=Number((number/group[0]).toPrecision(5))+group[1];}
 else if(number<0.000001)short=number.toExponential(4).replace(/\.?0+e/,'e');
 else if(Number.isFinite(price)&&price>0){
  const digits=Math.min(18,Math.max(0,Math.ceil(Math.log10(price)+2)));
  short=number.toFixed(digits).replace(/(\.\d*?[1-9])0+$|\.0+$/,'$1');
  if(Number(short)===0)short=number.toExponential(2);
 }
 else short=new Intl.NumberFormat('en-US',{maximumSignificantDigits:6,maximumFractionDigits:8,useGrouping:false}).format(number);
 return short===exact?short:'≈ '+short;
}};
