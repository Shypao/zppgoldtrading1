import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import test from 'node:test';
import vm from 'node:vm';
async function harness({ok=true}={}){
 const source=(await readFile(new URL('../public/app.js',import.meta.url),'utf8')).replace(/initializeAuth\(\);\s*$/,'');
 const requests=[];
 const context=vm.createContext({console:{error(){}},location:{protocol:'https:'},document:{getElementById:()=>null},
  fetch:async(url,options)=>{requests.push({url,body:JSON.parse(options.body),bytes:options.body.length});return {ok,status:ok?200:409,json:async()=>ok?{ok:true,revision:11}:{error:'The ledger changed'}};}});
 vm.runInContext(source+`\nseedEmptyLedger();ensureShape();currentUser={id:'admin',role:'admin'};db._revision=10;toast=()=>{};
 db.stock=Array.from({length:5000},(_,i)=>({id:'old-'+i,status:'Available',currentWeight:1,cost:100,remarks:'Old history '.repeat(10)}));
 db.pricingHistory=Array.from({length:100},(_,i)=>({id:'rate-'+i,privateHistory:'not part of transfer'}));
 globalThis.api={
 async move(){const before=snapshotLiquidationTransfer(['old-4999'],[],[]);db.stock[4999].status='For Liquidation';db.stock[4999].liquidationBatchId='LB-1';db.liquidationBatches.push({id:'LB-1',name:'New batch',buyer:'Buyer',metal:'Gold',lines:[{itemId:'old-4999',weight:1,cost:100}]});
 const saved=await saveLiquidationTransfer(before);if(!saved)db=before;return saved;},
 state(){return db;},run:withLiquidationTransferSaving};`,context);
 return {api:context.api,requests};
}
test('liquidation transfer sends only affected records instead of 5000-item ledger and pricing history',async()=>{
 const {api,requests}=await harness();assert.equal(await api.move(),true);
 assert.equal(requests.length,1);assert.equal(requests[0].url,'/api/liquidation-transfer');
 assert.equal(requests[0].body.revision,10);assert.equal(requests[0].body.changes.stock.length,1);
 assert.equal(requests[0].body.changes.stock[0].id,'old-4999');assert.equal(requests[0].body.changes.liquidationBatches.length,1);
 assert.ok(requests[0].bytes<2000);assert.equal(JSON.stringify(requests).includes('privateHistory'),false);
 assert.equal(api.state().stock.length,5000);assert.equal(api.state()._revision,11);
});
test('failed transfer rolls back only staged records while preserving unrelated ledger data',async()=>{
 const {api}=await harness({ok:false});assert.equal(await api.move(),false);
 assert.equal(api.state().stock[4999].status,'Available');assert.equal(api.state().liquidationBatches.length,0);
 assert.equal(api.state().pricingHistory.length,100);assert.equal(api.state()._revision,10);
});
test('transfer progress guard prevents double submission while an operation is pending',async()=>{
 const {api}=await harness();let complete,calls=0;
 const work=new Promise(resolve=>{complete=resolve;});const first=api.run(async()=>{calls++;await work;return true;});
 await api.run(async()=>{calls++;});assert.equal(calls,1);complete();assert.equal(await first,true);
});
