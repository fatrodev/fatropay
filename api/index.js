import {getRuntime} from '../src/runtime.js';
export default async function handler(req,res){
 try{const {app}=await getRuntime();return app(req,res);}
 catch(error){console.error('Fatropay initialization failed:',error.code||error.name);res.status(503).json({error:'Fatropay database or configuration is unavailable. Check deployment settings and run the database migration.'});}
}
