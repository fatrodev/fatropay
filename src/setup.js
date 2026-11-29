import {randomBytes} from 'node:crypto';
import {writeFileSync,mkdirSync} from 'node:fs';
mkdirSync('data',{recursive:true,mode:0o700});
try {writeFileSync('.env',`PORT=3080\nMASTER_KEY=${randomBytes(32).toString('hex')}\nADMIN_TOKEN=${randomBytes(32).toString('hex')}\nRPC_URL=\nCHAIN_ID=1\nCONFIRMATIONS=12\nPLATFORM_FEE_BPS=50\nAUTO_SWEEP=true\nCOINGECKO_API_KEY=\nBSC_RPC_URL=\nPOLYGON_RPC_URL=\nAVALANCHE_RPC_URL=\nQIE_RPC_URL=\nBTC_RPC_URL=\nBTC_RPC_USER=\nBTC_RPC_PASSWORD=\nBTC_CONFIRMATIONS=6\nBCH_RPC_URL=\nSOLANA_RPC_URL=\nTRON_RPC_URL=\nTRON_API_KEY=\n`,{flag:'wx',mode:0o600});console.log('Created .env. Configure mainnet RPC endpoints. Keep MASTER_KEY backed up separately.');} catch(e) {if(e.code==='EEXIST')console.log('.env already exists; preserved.');else throw e;}
