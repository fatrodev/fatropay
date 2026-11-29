import express from 'express';
import Database from 'better-sqlite3';
import {verifyWebhook} from '../src/webhook-signatures.js';

// Run on your merchant backend, separately from the Fatropay gateway.
const secret=process.env.FATROPAY_WEBHOOK_SECRET;
if(!secret)throw Error('Set FATROPAY_WEBHOOK_SECRET to the secret shown by Fatropay');
const db=new Database(process.env.WEBHOOK_RECEIVER_DB||'data/merchant-webhooks.db');
db.pragma('journal_mode = WAL');
db.exec(`CREATE TABLE IF NOT EXISTS processed_webhook_events(id TEXT PRIMARY KEY,type TEXT NOT NULL,payload TEXT NOT NULL,received_at TEXT NOT NULL);
 CREATE TABLE IF NOT EXISTS orders(reference TEXT PRIMARY KEY,payment_id TEXT NOT NULL UNIQUE,amount TEXT NOT NULL,currency TEXT NOT NULL,network TEXT NOT NULL,status TEXT NOT NULL DEFAULT 'pending');`);
const app=express();
// Keep this route before express.json(): verification needs the exact raw bytes.
app.post('/webhooks/fatropay',express.raw({type:'application/json',limit:'64kb'}),(req,res)=>{
 if(!verifyWebhook(req.body,req.get('X-Fatropay-Signature'),secret))return res.status(400).send('Invalid or stale signature');
 let event;try{event=JSON.parse(req.body.toString('utf8'));}catch{return res.status(400).send('Invalid JSON');}
 if(typeof event.id!=='string'||typeof event.type!=='string')return res.status(400).send('Invalid event');
 try{
  db.transaction(()=>{
   if(db.prepare('SELECT 1 FROM processed_webhook_events WHERE id=?').get(event.id))return;
   if(event.type==='payment.confirmed'){
    const payment=event.data?.payment;
    const order=payment&&db.prepare('SELECT * FROM orders WHERE payment_id=?').get(payment.id);
    // Store the exact amount/currency/network returned when your backend creates the payment.
    if(!order||payment.late||order.reference!==payment.reference||order.amount!==payment.amount||order.currency!==payment.currency||order.network!==payment.network)throw Error('Order does not match this confirmed payment');
    db.prepare("UPDATE orders SET status='paid' WHERE payment_id=?").run(payment.id);
    // Enqueue any fulfillment work durably here; do not fulfill again for another delivery.
   }
   db.prepare('INSERT INTO processed_webhook_events VALUES(?,?,?,?)').run(event.id,event.type,req.body.toString('utf8'),new Date().toISOString());
  })();
  res.sendStatus(200);
 }catch{res.status(409).send('Order verification failed; delivery may be retried');}
});
app.listen(Number(process.env.WEBHOOK_RECEIVER_PORT||3081),'127.0.0.1',()=>console.log('Merchant webhook receiver listening on loopback'));
