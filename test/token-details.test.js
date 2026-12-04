import { test } from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import express from 'express';
import Database from 'better-sqlite3';
import { sqliteDatabase } from '../src/database.js';
import { installTokenDetails } from '../src/token-details.js';
import { walletHistory } from '../src/wallet-history.js';

test('token history combines direct wallet receipts with settled checkout funds and outgoing activity without counting settlements twice', async () => {
    const db = sqliteDatabase(new Database(':memory:'));
    await db.exec(`
      CREATE TABLE payments(id,merchant_id,network,currency,amount,created_at,expires_at,received_at,status,reference,checkout_token,received_amount,address);
      CREATE TABLE sweeps(id,payment_id,tx_hash,status,amount_units,amount,created_at);
      CREATE TABLE withdrawals(id,merchant_id,asset_id,network,amount_units,created_at,status,tx_hash,source,destination);
    `);
    const asset = { id:'ethereum:USDC', network:'ethereum', symbol:'USDC', decimals:6, contract:'0x'+'1'.repeat(40) };
    const address = '0x' + '2'.repeat(40);
    const tx = n => '0x' + n.toString(16).padStart(64,'0');
    const clock = Date.parse('2026-11-26T12:00:00.000Z');
    const time = n => new Date(clock - n * 1000).toISOString();
    await db.prepare('INSERT INTO payments VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)')
        .run('checkout-id','merchant','ethereum','USDC','1000000',time(1),time(0),time(1),'swept','Workshop','checkout-token','1000000',address);
    await db.prepare('INSERT INTO payments VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)')
        .run('unswept-id','merchant','ethereum','USDC','1000000',time(0),time(0),time(0),'paid','Unswept','unswept-token','1000000',address);
    await db.prepare('INSERT INTO sweeps VALUES(?,?,?,?,?,?,?)')
        .run('sweep-id','checkout-id',tx(1),'confirmed','995000','0.995',time(1));
    await db.prepare('INSERT INTO withdrawals VALUES(?,?,?,?,?,?,?,?,?,?)')
        .run('withdrawal-id','merchant',asset.id,'ethereum','3000000',time(2),'confirmed',tx(2),address,'0x'+'4'.repeat(40));
    const transfers = Array.from({length:27},(_,i)=>({
        hash:tx(i+1), uniqueId:'id-'+i, category:'erc20', from:'0x'+'3'.repeat(40), to:address,
        blockNum:'0x50', rawContract:{address:asset.contract,value:'0x1e8480'}, metadata:{blockTimestamp:time(i+1)}
    }));
    transfers.push(transfers[3],{...transfers[4],hash:tx(28),uniqueId:'wrong-contract',rawContract:{address:'0x'+'5'.repeat(40),value:'0xff'}});
    let fail = false;
    const source = walletHistory({
        assignedWallet:async (merchant,network)=>{assert.equal(merchant,'merchant');assert.equal(network,'ethereum');return address;},
        rpc:async()=>({
            getBlockNumber:async()=>100,
            send:async (method,[filter])=>{
                assert.equal(method,'alchemy_getAssetTransfers');
                assert.deepEqual(filter.contractAddresses,[asset.contract]);
                assert.equal(filter.toAddress,address);
                if (fail) throw Error('indexer offline');
                return {transfers};
            }
        }),
        confirmations:12, now:()=>clock
    });
    const app = express();
    installTokenDetails(app,{
        db, assets:[asset], assignedWallet:async()=>address,
        requireSession:(req,res,next)=>{if(req.headers.cookie!=='session=fixture')return res.sendStatus(401);req.merchant={id:'merchant'};next();},
        walletActivity:(...args)=>fail ? Promise.reject(Error('indexer offline')) : source(...args)
    });
    const http = app.listen(0,'127.0.0.1');
    await once(http,'listening');
    try {
        const base = 'http://127.0.0.1:'+http.address().port+'/api/v1/wallet/assets/'+asset.id+'/history';
        assert.equal((await fetch(base)).status,401);
        const get = async (query='') => (await fetch(base+query,{headers:{cookie:'session=fixture'}})).json();
        const first = await get();
        assert.equal(first.data.length,25);
        assert.equal(first.data[0].id,'sweep-id');
        assert.equal(first.data[0].amount,'0.995');
        assert.equal(first.data[0].destination,address);
        assert.ok(first.data.every(row=>!row.checkout_url && row.id!=='unswept-id'));
        assert.equal(first.data[1].direction,'outgoing');
        assert.equal(first.data[2].direction,'incoming');
        assert.equal(first.data[2].status,'confirmed');
        assert.equal(first.data[2].amount,'2.0');
        assert.match(first.data[2].transaction_url,/^https:\/\/etherscan.io\/tx\//);
        assert.equal(first.data[1].transaction_hash, tx(2));
        assert.equal(first.data[1].from_address, address);
        assert.equal(first.data.filter(row=>row.transaction_hash===tx(1)).length,1);
        assert.equal(first.data.filter(row=>row.transaction_hash===tx(2)).length,1);
        assert.equal(first.data.find(row=>row.transaction_hash===tx(4)).amount,'2.0');
        const next = await get('?before='+encodeURIComponent(first.next));
        assert.equal(next.data.length,2);
        assert.equal(next.next,null);
        assert.equal(new Set([...first.data,...next.data].map(row=>row.id)).size,27);
        await db.prepare("UPDATE sweeps SET status='broadcast' WHERE id='sweep-id'").run();
        const included = (await get()).data.filter(row=>row.transaction_hash===tx(1));
        assert.equal(included.length,1);
        assert.equal(included[0].direction,'incoming');
        assert.equal(included[0].included,true);
        await db.prepare("UPDATE sweeps SET status='confirmed' WHERE id='sweep-id'").run();
        fail = true;
        const fallback = await get();
        assert.equal(fallback.wallet_history_unavailable,true);
        assert.equal(fallback.data.length,2);
    } finally {
        await new Promise(resolve=>http.close(resolve));
        await db.close();
    }
});

test('wallet deposit sources count UTXO receipts in base units and exclude self-spend change', async () => {
    const value = '125000000';
    const address = 'bc1q-fixture';
    const hash = 'a'.repeat(64);
    const source = walletHistory({
        assignedWallet:async()=>address, bitcoinConfirmations:6,
        bitcoinIndex:{get:async path=>{
            assert.match(path,/details=txs/);
            const receipt = { blockTime:1700000000, confirmations:4, vout:[{value,addresses:[address]}] };
            return {transactions:[
                {...receipt,txid:hash,vin:[{addresses:['other']}]},
                {...receipt,txid:'b'.repeat(64),vin:[{addresses:[address]}]}
            ]};
        }}
    });
    const results = await source({network:'bitcoin',id:'bitcoin:BTC'},'merchant');
    assert.equal(results.length,1);
    assert.equal(results[0].amount,value);
    assert.equal(results[0].transaction_hash,hash);
    assert.equal(results[0].status,'confirming');
});

test('QIE wallet receipts use the correct explorer and never include outgoing or failed transactions', async () => {
    const address = '0x' + '2'.repeat(40);
    const sender = {hash:'0x' + '3'.repeat(40)};
    const hash = '0x' + 'a'.repeat(64);
    const source = walletHistory({
        assignedWallet:async()=>address, confirmations:6,
        fetcher:async url=>{
            assert.equal(url.origin,'https://mainnet.qie.digital');
            assert.equal(url.pathname,'/api/v2/addresses/'+address+'/transactions');
            assert.equal(url.searchParams.get('filter'),'to');
            const tx = {hash,value:'1000000000000000000',status:'ok',confirmations:12,timestamp:'2025-01-01T12:00:00Z',from:sender,to:{hash:address}};
            return Response.json({items:[tx,{...tx,hash:'0x'+'b'.repeat(64),from:tx.to,to:tx.from},
                {...tx,hash:'0x'+'c'.repeat(64),status:'error'}]});
        }
    });
    const results = await source({network:'qie',id:'qie:QIEV3'},'merchant');
    assert.deepEqual(results.map(({transaction_hash,amount,status})=>({transaction_hash,amount,status})),
        [{transaction_hash:hash,amount:'1000000000000000000',status:'confirmed'}]);
});

test('the background worker emails a confirmed wallet deposit once without a dashboard visit', async () => {
    const { emailAlerts } = await import('../src/email-alerts.js');
    const { walletDepositAlerts } = await import('../src/wallet-deposit-alerts.js');
    const db = sqliteDatabase(new Database(':memory:'));
    await db.exec(`
        CREATE TABLE users(id TEXT PRIMARY KEY, merchant_id TEXT, email TEXT);
        CREATE TABLE app_meta(key TEXT PRIMARY KEY,value TEXT);
        CREATE TABLE account_wallets(merchant_id TEXT);
        CREATE TABLE network_wallets(merchant_id TEXT,network TEXT);
        CREATE TABLE bitcoin_wallets(merchant_id TEXT);
        CREATE TABLE chain_wallets(merchant_id TEXT,network TEXT);
        CREATE TABLE payments(id,merchant_id,network);
        CREATE TABLE withdrawals(merchant_id,network,tx_hash);
        CREATE TABLE sweeps(payment_id,tx_hash);
        INSERT INTO users VALUES('owner','merchant','user@example.invalid');
        INSERT INTO account_wallets VALUES('merchant'),('no-account');
        INSERT INTO payments VALUES('payment','merchant','ethereum');
        INSERT INTO sweeps VALUES('payment','checkout-sweep');
        INSERT INTO withdrawals VALUES('merchant','ethereum','wallet-withdrawal');
    `);
    const messages = [];
    let clock = Date.parse('2026-11-26T12:00:00.000Z');
    const asset = {id:'ethereum:USDC',network:'ethereum',symbol:'USDC',decimals:6};
    const alerts = await emailAlerts(db,{now:()=>clock,sendAccountEmail:async mail=>messages.push(mail)});
    const receipt = {transaction_hash:'direct-wallet-payment',amount:'2500000',created_at:new Date(clock-1000).toISOString()};
    let confirmed = false;
    const deposits = walletDepositAlerts({
        db, assets:[asset], enabled:()=>true, alerts, now:()=>clock,
        walletActivity:async (selected,merchant)=>{
            assert.equal(selected.id,asset.id);
            assert.equal(merchant,'merchant');
            return [
                {...receipt,status:confirmed?'confirmed':'confirming'},
                {...receipt,status:'confirmed',transaction_hash:'checkout-sweep'},
                {...receipt,status:'confirmed',transaction_hash:'wallet-withdrawal'},
                {...receipt,status:'confirmed',transaction_hash:'historic',created_at:'2025-01-01T00:00:00.000Z'}
            ];
        }
    });
    try {
        await deposits.tick();
        await alerts.tick();
        assert.deepEqual(messages,[]);
        confirmed = true;
        await deposits.tick();
        await alerts.tick();
        assert.deepEqual(messages, []);
        for (let i=0;i<4;i++) {
            clock += 3 * 60_000;
            await deposits.tick();
            await alerts.tick();
        }
        assert.equal(messages.length,1);
        assert.equal(messages[0].email,'user@example.invalid');
        assert.match(messages[0].subject,/received USDC/);
        assert.match(messages[0].message,/2.5 USDC on Ethereum/);
        assert.match(messages[0].message,/direct-wallet-payment/);
    } finally { await db.close(); }
});

test('EVM wallet history returns deposits on both the shared and previous network addresses', async () => {
    const primary = '0x' + '1'.repeat(40), legacy = '0x' + '2'.repeat(40);
    const now = Date.parse('2026-12-03T12:00:00.000Z'), seen = new Set();
    const history = walletHistory({
        assignedWallet:async()=>primary, legacyWallet:async()=>legacy, now:()=>now, confirmations:12,
        rpc:async()=>({getBlockNumber:async()=>50,send:async (_, [filter])=>{
            if (filter.fromAddress) return {transfers:[]};
            seen.add(filter.toAddress);
            return {transfers:[{
                hash:'0x'+'3'.repeat(64), uniqueId:filter.toAddress, category:'external',
                from:'0x'+'4'.repeat(40), to:filter.toAddress, blockNum:'0x32',
                rawContract:{value:filter.toAddress===primary?'0x1':'0x2'}, metadata:{blockTimestamp:new Date(now).toISOString()}
            }]};
        }})
    });
    const rows = await history({id:'bsc:BNB',network:'bsc',symbol:'BNB'},'merchant');
    assert.deepEqual(seen,new Set([primary,legacy]));
    assert.equal(new Set(rows.map(row=>row.id)).size,2);
    assert.deepEqual(rows.map(({destination,amount})=>[destination,amount]),[[primary,'1'],[legacy,'2']]);
});

test('wallet history shares a durable snapshot and reconciles recent blocks incrementally', async () => {
    const db = sqliteDatabase(new Database(':memory:'));
    await db.exec('CREATE TABLE app_meta(key TEXT PRIMARY KEY,value TEXT)');
    try {
        const address = '0x' + '1'.repeat(40);
        const sender = '0x' + '2'.repeat(40);
        const asset = {id:'ethereum:ETH',network:'ethereum'};
        const hash = character => '0x' + character.repeat(64);
        const time = Date.parse('2026-12-03T12:00:00Z');
        let clock = time, tip = 500;
        const reads = [];
        const record = (character, block) => ({
            hash:hash(character), uniqueId:character, category:'external',
            from:sender, to:address, blockNum:'0x' + block.toString(16),
            rawContract:{value:'0x1'}, metadata:{blockTimestamp:new Date(time).toISOString()},
        });
        let transfers = [record('a',500), record('b',300)];
        const options = { db, assignedWallet:async()=>address, now:()=>clock, confirmations:12,
            rpc:async()=>({getBlockNumber:async()=>tip,send:async (_, [filter])=>{
                reads.push(filter.fromBlock);
                return {transfers:transfers.filter(row=>Number(row.blockNum)>=Number(filter.fromBlock))};
            }})
        };
        const first = walletHistory(options), otherInstance = walletHistory(options);
        const initial = await first(asset,'merchant');
        assert.deepEqual(initial.map(row=>row.status),['confirming','confirmed']);
        assert.deepEqual(await otherInstance(asset,'merchant'),initial);
        assert.deepEqual(reads,['0x0']);
        clock += 91_000;
        tip = 520;
        transfers = [record('c',520), record('b',300)];
        const updated = await otherInstance(asset,'merchant');
        assert.deepEqual(reads,['0x0','0x174']);
        assert.deepEqual(updated.map(row=>row.transaction_hash),[hash('c'),hash('b')]);
        assert.deepEqual(updated.map(row=>row.status),['confirming','confirmed']);
    } finally { await db.close(); }
});
