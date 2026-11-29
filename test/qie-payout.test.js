import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Wallet, Transaction, id, keccak256, parseEther } from 'ethers';
import { createApp } from '../src/app.js';
import { qiePayout } from '../src/qie-payout.js';
import { totpCode } from '../src/two-factor.js';
import { client } from './helpers/client.js';

// Runtime compiled with the pinned foundry.toml configuration.
const deployedCode = '0x6080604052600436106100295760003560e01c806362ee873b1461002e578063b84e323d14610043575b600080fd5b61004161003c366004610213565b61008f565b005b34801561004f57600080fd5b5061007b61005e366004610243565b600060208181529281526040808220909352908152205460ff1681565b604051901515815260200160405180910390f35b8115806100a357506001600160a01b038116155b806100b657506001600160a01b03811630145b806100bf575034155b156100dd576040516338e04ef560e21b815260040160405180910390fd5b3360009081526020818152604080832085845290915290205460ff161561011757604051630699573160e11b815260040160405180910390fd5b33600090815260208181526040808320858452909152808220805460ff19166001179055516001600160a01b0383169034908381818185875af1925050503d8060008114610181576040519150601f19603f3d011682016040523d82523d6000602084013e610186565b606091505b50509050806101a8576040516312171d8360e31b815260040160405180910390fd5b816001600160a01b0316336001600160a01b0316847f8feb35b16930f0d3557f8698547c1489c5820be841000194d046102a0c0b2b65346040516101ee91815260200190565b60405180910390a4505050565b6001600160a01b038116811461021057600080fd5b50565b6000806040838503121561022657600080fd5b823591506020830135610238816101fb565b809150509250929050565b6000806040838503121561025657600080fd5b8235610261816101fb565b94602093909301359350505056fea164736f6c634300081c000a';

test('a reviewed QIE schedule signs the contract payout once and verifies its exact receipt', async () => {
    const contract = Wallet.createRandom().address, destination = Wallet.createRandom().address;
    const sent = [], receipts = new Map();
    const provider = {
        getNetwork:async()=>({chainId:1990n}), getBlockNumber:async()=>100,
        getBalance:async()=>parseEther('2'), getCode:async address=>address===contract ? deployedCode : '0x',
        getFeeData:async()=>({gasPrice:1000000000n}), estimateGas:async()=>60000n, getTransactionCount:async()=>0,
        getTransaction:async()=>null, getTransactionReceipt:async hash=>receipts.get(hash)??null,
        broadcastTransaction:async raw=>{sent.push(raw);return {hash:keccak256(raw)};}
    };
    let clock = Date.parse('2027-02-01T08:00:00.000Z');
    const { app, db, schedules } = await createApp({
        dbPath:':memory:', masterKey:'ab'.repeat(32), adminToken:'a'.repeat(40), tokens:[],
        providers:{qie:provider}, qiePayoutContract:contract, now:()=>clock
    });
    try {
        const request = client(app), password = 'test payout account passphrase';
        const registration = await request('/api/auth/register','','POST',{email:'payout@example.invalid',password,name:'QIE payout test'},{authorization:'','content-type':'application/json','x-fatropay-client':'dashboard'});
        assert.equal(registration.status,201,JSON.stringify(registration.body));
        const headers = { authorization:'', cookie:registration.headers['set-cookie'][0].split(';')[0], 'x-csrf-token':registration.body.csrf_token };
        const post = (path,body) => request(path,'','POST',body,headers);
        const pin = '482706', schedule = '/api/v1/transfer-schedules';
        assert.equal((await post('/api/v1/account/transaction-pin',{password,pin})).status,200);
        const review = await post(schedule+'/review',{
            asset_id:'qie:QIEV3',destination,amount:'0.25',starts_at:new Date(clock+60000).toISOString(),cadence:'once'
        });
        assert.equal(review.status,200,JSON.stringify(review.body));
        assert.equal(review.body.payout_contract,contract);
        assert.equal((await post(schedule,{review_id:review.body.review_id,pin})).status,201);
        clock += 60000;
        await Promise.all([schedules.tick(),schedules.tick()]);
        await schedules.tick();
        assert.equal(sent.length,1);
        const transaction = Transaction.from(sent[0]);
        const withdrawal = await db.prepare('SELECT id,quote_id FROM withdrawals').get();
        assert.equal(transaction.chainId,1990n);
        assert.equal(transaction.from,review.body.source);
        assert.equal(transaction.to,contract);
        assert.equal(transaction.value,parseEther('0.25'));
        assert.deepEqual([...qiePayout.decodeFunctionData('pay',transaction.data)],[id(withdrawal.quote_id),destination]);
        const logs = [{ address:contract,...qiePayout.encodeEventLog('Payout',[
            id(withdrawal.quote_id),transaction.from,destination,transaction.value
        ]) }];
        receipts.set(transaction.hash,{status:1,blockNumber:80,logs});
        const confirmed = await post('/api/v1/withdrawals/'+withdrawal.id+'/refresh',{});
        assert.equal(confirmed.status,200);
        assert.equal(confirmed.body.status,'confirmed');
    } finally { await db.close(); }
});
