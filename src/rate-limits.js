import {createHash} from 'node:crypto';
const keyFor = (scope,identity) => createHash('sha256').update(scope+':'+identity).digest('hex');
export async function databaseRateLimit(db,scope,ip,limit,windowMs){
 const key=keyFor(scope,ip);
 const result=await db.pool.query(`INSERT INTO fatropay.rate_limits(key,count,expires_at) VALUES($1,1,floor(extract(epoch FROM clock_timestamp())*1000)::bigint+$2)
 ON CONFLICT(key) DO UPDATE SET count=CASE WHEN fatropay.rate_limits.expires_at<=floor(extract(epoch FROM clock_timestamp())*1000)::bigint THEN 1 ELSE fatropay.rate_limits.count+1 END,
 expires_at=CASE WHEN fatropay.rate_limits.expires_at<=floor(extract(epoch FROM clock_timestamp())*1000)::bigint THEN excluded.expires_at ELSE fatropay.rate_limits.expires_at END RETURNING count`,[key,windowMs]);
 return result.rows[0].count<=limit;
}

export async function resetDatabaseRateLimit(db,scope,identity) {
 await db.pool.query('DELETE FROM fatropay.rate_limits WHERE key=$1',[keyFor(scope,identity)]);
}
