import {AsyncLocalStorage} from 'node:async_hooks';
import {createHash,randomUUID,timingSafeEqual} from 'node:crypto';
const hash=value=>createHash('sha256').update(value).digest();
const nowSql="floor(extract(epoch FROM clock_timestamp())*1000)::bigint";
const leaseContext = new AsyncLocalStorage();
const localLeases=new WeakMap();

export async function withDatabaseLease(db,name,fn,{ttlMs=240000}={}){
 if(db.dialect!=='postgres'){
  let locks=localLeases.get(db);if(!locks){locks=new Set();localLeases.set(db,locks);}
  if(locks.has(name))throw Object.assign(Error('Account is already processing; retry shortly'),{status:409});
  locks.add(name);try{return await fn();}finally{locks.delete(name);}
 }
 const owner=randomUUID();
 const acquired=await db.pool.query(`INSERT INTO fatropay.worker_leases(name,owner,expires_at) VALUES($1,$2,${nowSql}+$3) ON CONFLICT(name) DO UPDATE SET owner=excluded.owner,expires_at=excluded.expires_at WHERE fatropay.worker_leases.expires_at<${nowSql} RETURNING owner`,[name,owner,ttlMs]);
 if(!acquired.rowCount)throw Object.assign(Error('Worker or account is already processing; retry shortly'),{status:409});
 const previous=leaseContext.getStore()||[],leases=[...previous,{db,name,owner}];
 try{return await leaseContext.run(leases,fn);}
 finally{await db.pool.query('DELETE FROM fatropay.worker_leases WHERE name=$1 AND owner=$2',[name,owner]);}
}

export async function assertDatabaseLease(){
 for(const {db,name,owner} of leaseContext.getStore()||[]){
  const alive=await db.pool.query(`SELECT 1 FROM fatropay.worker_leases WHERE name=$1 AND owner=$2 AND expires_at>${nowSql}`,[name,owner]);
  if(!alive.rowCount)throw Object.assign(Error('Processing lease expired; retry safely'),{status:409});
 }
}

export function installWorkerRoutes(app,{db,settlements,webhooks,cronSecret,autoSweep=true,withdrawals,treasury,schedules,alerts,walletDeposits,fiberCheckout,stellarCheckout}){
 const authorized=req=>typeof cronSecret==='string'&&cronSecret.length>=32&&timingSafeEqual(hash(req.headers.authorization||''),hash('Bearer '+cronSecret));
 for(const [name,run] of Object.entries({settlements:async()=>{await withdrawals?.tick({budgetMs:10000});await schedules?.tick({budgetMs:10000});await treasury?.tick({budgetMs:8000});await settlements.tick({budgetMs:30000,autoSweep});},webhooks:async()=>{await Promise.allSettled([fiberCheckout?.tick(),stellarCheckout?.tick()]);await webhooks.tick();await walletDeposits?.tick().catch(()=>{});await alerts?.tick();}})){
  app.get('/api/cron/'+name,async(req,res)=>{
   res.set('Cache-Control','no-store');
   if(!authorized(req))return res.status(401).json({error:'Invalid scheduler credentials'});
   try{await withDatabaseLease(db,'worker:'+name,run);if(db.dialect==='postgres')await db.prepare('DELETE FROM rate_limits WHERE expires_at<?').run(Date.now()-86400000);res.json({ok:true,worker:name});}
   catch(error){if(error.status===409)return res.status(200).json({ok:true,skipped:true});throw error;}
  });
 }
}
