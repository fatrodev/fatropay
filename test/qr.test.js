import {test} from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import {paymentQrSvg} from '../src/qr.js';
import {installCheckout} from '../src/checkout.js';
import {client} from './helpers/client.js';

test('QR SVG includes a four-module quiet zone and standard finder patterns',()=>{
 const svg=paymentQrSvg('bitcoin:bc1qexample?amount=0.001');
 const dimension=Number(svg.match(/viewBox="0 0 (\d+)/)[1]);
 const dots=[...svg.matchAll(/M(\d+) (\d+)h1v1h-1z/g)].map(m=>[Number(m[1]),Number(m[2])]);
 const dark=new Set(dots.map(([x,y])=>x+','+y));
 for(const [x,y] of dots){assert.ok(x>=4&&y>=4&&x<dimension-4&&y<dimension-4);}
 for(let y=0;y<7;y++)for(let x=0;x<7;x++){
  const expected=x===0||y===0||x===6||y===6||(x>=2&&x<=4&&y>=2&&y<=4);
  assert.equal(dark.has((x+4)+','+(y+4)),expected);
 }
 assert.doesNotMatch(svg,/<script|https?:\/\/(?!www.w3.org)/);
 assert.throws(()=>paymentQrSvg('<script>\u0000'));
});

test('networks without a payment URI use the deposit address, and confirmed invoices have no QR',async()=>{
 const now=Date.now(),token='a'.repeat(48),address='TJRabPrwbZy45sbavfcjinPJC18kjpRTv8';
 const payment={id:'p',status:'pending',amount:'1000000',address,expires_at:new Date(now+60000).toISOString()};
 const db={prepare:()=>({get:()=>payment})};
 const app=express();
 installCheckout(app,{db,auth:(req,res,next)=>next(),assetFor:()=>({network:'tron',symbol:'TRX',decimals:6}),settlements:{refresh:async()=>({latest:0n,confirmed:0n})},now:()=>now});
 const request=client(app),path='/api/checkout/'+token+'/qr.svg';
 const qr=await request(path,'');assert.equal(qr.status,200);assert.equal(qr.body,paymentQrSvg(address));
 payment.status='paid';assert.equal((await request(path,'')).status,410);
});
