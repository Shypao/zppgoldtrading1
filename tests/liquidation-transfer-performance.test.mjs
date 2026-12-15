import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import test from 'node:test';
import vm from 'node:vm';
import {gunzipSync} from 'node:zlib';
async function harness({ok=true,slow=false}={}){
 const source=(await readFile(new URL('../public/app.js',import.meta.url),'utf8')).replace(/initializeAuth\(\);\s*$/,'');
 const requests=[];let clock=100;
 const context=vm.createContext({console:{error(){}},Date:class extends Date{static now(){return clock;}},location:{protocol:'https:'},document:{getElementById:()=>null},
  fetch:async(url,options)=>{requests.push({url,body:JSON.parse(options.body),bytes:options.body.length});if(url==='/api/liquidation-transfer'&&slow)clock+=3000;return {ok,status:ok?200:409,json:async()=>ok?{ok:true,revision:11}:{error:'The ledger changed'}};}});
 vm.runInContext(source+`\nseedEmptyLedger();ensureShape();currentUser={id:'admin',role:'admin'};db._revision=10;toast=()=>{};
 db.stock=Array.from({length:5000},(_,i)=>({id:'old-'+i,status:'Available',currentWeight:1,cost:100,remarks:'Old history '.repeat(10)}));
 db.pricingHistory=Array.from({length:100},(_,i)=>({id:'rate-'+i,privateHistory:'not part of transfer'}));
 globalThis.api={
 async move(){const before=snapshotLiquidationTransfer(['old-4999'],[],[]);db.stock[4999].status='For Liquidation';db.stock[4999].liquidationBatchId='LB-1';db.liquidationBatches.push({id:'LB-1',name:'New batch',buyer:'Buyer',metal:'Gold',lines:[{itemId:'old-4999',weight:1,cost:100}]});
 const saved=await saveLiquidationTransfer(before);if(!saved)db=before;return saved;},
 preparePages(){db.liquidationBatches=Array.from({length:25},(_,i)=>({id:'old-batch-'+i,createdAt:'2026-12-15T01:00:00Z',lines:[]}));},
 page(){return liquidationBatchPage;},state(){return db;},run:withLiquidationTransferSaving,encode:encodeLiquidationTransferBody};`,context);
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

test('large transfer payload compression preserves exact UTF-8 JSON and supports older browsers',async()=>{
 const source=(await readFile(new URL('../public/app.js',import.meta.url),'utf8')).replace(/initializeAuth\(\);\s*$/,'');
 const context=vm.createContext({console,Blob,Response,CompressionStream,btoa});
 vm.runInContext(source+'\nglobalThis.encode=encodeLiquidationTransferBody;',context);
 const payload=JSON.stringify({revision:7,changes:{stock:Array.from({length:150},(_,i)=>({id:'stock-'+i,status:'Available',currentWeight:0.5,cost:100,customerName:'Peña 金',remarks:'Historical detail '.repeat(30)})),inventoryPools:[],liquidationBatches:[]}});
 const encoded=await context.encode(payload);assert.equal(encoded.compressed,true);
 const wrapper=JSON.parse(encoded.body);assert.equal(wrapper.compression,'gzip-base64');
 assert.equal(gunzipSync(Buffer.from(wrapper.data,'base64')).toString('utf8'),payload);
 assert.ok(encoded.body.length<payload.length/5);
 context.CompressionStream=undefined;
 const fallback=await context.encode(payload);assert.equal(fallback.body,payload);assert.equal(fallback.compressed,false);
});

test('slow transfer reports only anonymous stage timings after save, without delaying the result',async()=>{
 const {api,requests}=await harness({slow:true});assert.equal(await api.run(()=>api.move()),true);
 const report=requests.find(request=>request.url==='/api/client-timing');assert.ok(report);
 assert.equal(report.body.flow,'liquidation-transfer');assert.equal(report.body.outcome,'completed');
 assert.equal(report.body.requestMs,3000);assert.equal(report.body.totalMs,3000);
 assert.deepEqual(Object.keys(report.body).sort(),['flow','outcome','prepareMs','requestMs','renderMs','totalMs','requestBytes','compressed'].sort());
});


test('successful transfers open the page containing the saved batch',async()=>{
 const {api}=await harness();api.preparePages();
 assert.equal(await api.move(),true);
 assert.equal(api.page(),3,'a saved batch outside the first ten stays visible after navigation');
});
