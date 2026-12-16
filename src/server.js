import 'dotenv/config';
import {getRuntime} from './runtime.js';
import {withDatabaseLease} from './workers.js';
process.umask(0o077);
const {app,db,settlements,webhooks,withdrawals,treasury,schedules,alerts,walletDeposits,fiberCheckout,stellarCheckout,networkLabel}=await getRuntime();
{
 const tick=()=>withDatabaseLease(db,'worker:settlements',async()=>{await withdrawals.tick({budgetMs:10000});await schedules.tick({budgetMs:10000});await treasury.tick({budgetMs:8000});await settlements.tick({budgetMs:30000,autoSweep:process.env.AUTO_SWEEP!=='false'});}).catch(error=>{if(error.status!==409)console.error('Settlement scan failed; retrying on next interval');});
 const timer=setInterval(tick,30000);timer.unref();void tick();
}
const webhookTick=()=>withDatabaseLease(db,'worker:webhooks',async()=>{await Promise.allSettled([fiberCheckout?.tick(),stellarCheckout?.tick()]);await webhooks.tick();await walletDeposits?.tick().catch(()=>{});await alerts.tick();}).catch(error=>{if(error.status!==409)console.error('Webhook worker failed; retrying on next interval');});
const webhookTimer=setInterval(webhookTick,10000);webhookTimer.unref();void webhookTick();
app.listen(Number(process.env.PORT||3080),process.env.HOST||'127.0.0.1',()=>console.log(`Fatropay ${networkLabel} listening on port ${process.env.PORT||3080}`));
