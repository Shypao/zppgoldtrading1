import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {mkdtemp,mkdir,copyFile,symlink,rm,realpath,readFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';import path from 'node:path';import net from 'node:net';import test from 'node:test';import vm from 'node:vm';import {gzipSync} from 'node:zlib';

test('Pool and Split use compact atomic writes, including two selected existing pools',async()=>{
 const dir=await realpath(await mkdtemp(path.join(tmpdir(),'zpp-pool-http-')));let child,log='';
 try{
  await mkdir(path.join(dir,'src'));await mkdir(path.join(dir,'public'));
  await copyFile(new URL('../src/server.ts',import.meta.url),path.join(dir,'src/server.ts'));await symlink(new URL('../node_modules',import.meta.url).pathname,path.join(dir,'node_modules'),'dir');
  const reservation=net.createServer();await new Promise(resolve=>reservation.listen(0,'127.0.0.1',resolve));const port=reservation.address().port;await new Promise(resolve=>reservation.close(resolve));
  child=spawn(process.execPath,['--experimental-strip-types',path.join(dir,'src/server.ts')],{env:{...process.env,ZPP_UPSTREAM_URL:'',TURSO_DATABASE_URL:'',TURSO_AUTH_TOKEN:'',VERCEL:'',ZPP_PORT:String(port),ZPP_ADMIN_PASSWORD:'Testing-pool-admin',ZPP_STAFF_PASSWORD:'Testing-pool-staff',ZPP_SESSION_SECRET:'isolated-pool-test'},stdio:['ignore','pipe','pipe']});
  child.stdout.on('data',chunk=>{log+=chunk;});child.stderr.on('data',chunk=>{log+=chunk;});const base='http://127.0.0.1:'+port;
  let ready=false;for(let i=0;i<100;i++){try{if((await fetch(base+'/api/health')).ok){ready=true;break;}}catch{}await new Promise(resolve=>setTimeout(resolve,40));}assert.ok(ready,log);
  const request=async(route,method='GET',body,cookie='')=>{const response=await fetch(base+route,{method,headers:{'Content-Type':'application/json',Cookie:cookie},...(body?{body:JSON.stringify(body)}:{})});return {status:response.status,json:await response.json(),cookie:response.headers.get('set-cookie')?.split(';')[0]};};
  const admin=await request('/api/login?includeState=1','POST',{username:'admin',password:'Testing-pool-admin'}),staff=await request('/api/login','POST',{username:'staff',password:'Testing-pool-staff'});
  const item=(id,weight=1,cost=100)=>({id,metal:'Silver',karat:'925',itemType:'Scrap',status:'Available',netWeight:weight,currentWeight:weight,cost,payout:cost,date:'2026-12-22',remarks:'Purchase history '.repeat(10)});
  const seed=admin.json.state;seed.stock=[...Array.from({length:5000},(_,i)=>item('old-'+i)),item('a',1000,10000),item('b',3000,30000)];seed.customers=[{id:'retained',name:'Retained seller'}];seed.pricingHistory=[{id:'history-rate',value:5432}];
  assert.equal((await request('/api/state','PUT',seed,admin.cookie)).status,200);
  const state=async()=>(await request('/api/state','GET',undefined,admin.cookie)).json;
  const source=(await readFile(new URL('../public/app.js',import.meta.url),'utf8')).replace(/initializeAuth\(\);\s*$/,'');
  const move=async(operation,{ok=true,pause=false}={})=>{
   const snapshot=await state(),sent=[];let release,started;const waiting=new Promise(resolve=>{release=resolve;}),entered=new Promise(resolve=>{started=resolve;});
   const fields={inventory_pool_name:{value:'Silver pool'},inventory_pool_notes:{value:''},inventory_pool_split_modal:{dataset:{poolId:'POOL-0001'},remove(){}},inventory_pool_split_weight:{value:'0.25',dataset:{unit:'kg'}},inventory_pool_split_unit:{value:'kg'},inventory_pool_split_cost:{value:'2500'},inventory_pool_split_remaining_cost:{value:'37500'}};
   const context=vm.createContext({console,confirm:()=>true,location:{protocol:'https:'},document:{querySelectorAll:()=>[],getElementById:id=>fields[id]||null},fetch:async(url,options)=>{
    assert.equal(url,'/api/inventory-pool','must not upload the complete ledger');const body=JSON.parse(options.body);sent.push({body,bytes:Buffer.byteLength(options.body)});started();if(pause)await waiting;
    const response=ok?await request(url,'POST',body,admin.cookie):{status:409,json:{error:'Ledger changed'}};sent.at(-1).status=response.status;return {ok:response.status===200,status:response.status,json:async()=>response.json};
   }});
   vm.runInContext(source+`\n db=${JSON.stringify(snapshot)};currentUser={id:'test-admin',role:'admin',displayName:'Admin'};toast=()=>{};render=()=>{};\nglobalThis.run=async()=>{${operation}};globalThis.state=()=>db;globalThis.openPool=openManualInventoryPoolModal;`,context);
   const pending=context.run();if(pause){await entered;await context.run();release();}await pending;
   return {sent,local:JSON.parse(JSON.stringify(context.state())),after:await state()};
  };
  let result=await move("inventoryMoveSelection.add('a');inventoryMoveSelection.add('b');await createManualInventoryPool();",{pause:true});
  assert.equal(result.sent.length,1,'busy guard blocks repeated confirmation');assert.equal(result.sent[0].status,200);
  assert.equal(result.sent[0].body.changes.stock.length,2);assert.ok(result.sent[0].bytes<4000);
  assert.equal(result.after.inventoryPools.length,1);assert.equal(result.after.inventoryPools[0].remainingWeight,4000);
  assert.deepEqual(result.after.stock.find(x=>x.id==='old-4999'),seed.stock.find(x=>x.id==='old-4999'));
  const beforeFailure=JSON.stringify(result.after);
  result=await move("await confirmInventoryPoolSplit();",{ok:false});assert.equal(JSON.stringify(result.after),beforeFailure);assert.deepEqual(result.local.stock,result.after.stock,'failed split restores local staged balances');
  result=await move("await confirmInventoryPoolSplit();");assert.equal(result.sent[0].status,200,JSON.stringify(result.sent));
  assert.equal(result.sent[0].body.changes.stock.length,4);assert.ok(result.sent[0].bytes<10000);
  assert.equal(result.after.inventoryPools.length,2);assert.equal(result.after.inventoryPools[0].remainingWeight,3750);assert.equal(result.after.inventoryPools[1].remainingWeight,250);
  assert.equal(result.after.stock.filter(x=>x.inventorySplitFromId).reduce((sum,x)=>sum+x.cost,0),2500);
  // A prior pooled sale must retain all financial fields when Pool remaps its trace.
  let current=result.after;current.liquidations.push({id:'old-sale',metal:'Silver',poolId:'POOL-0002',proceeds:999,cost:123,lines:[{itemId:current.inventoryPools[1].itemIds[0],weight:1,cost:123,pooledAllocation:true,sourcePoolId:'POOL-0002'}]});
  assert.equal((await request('/api/state','PUT',current,admin.cookie)).status,200);
  result=await move("inventoryPoolRowSelection.add('POOL-0001');inventoryPoolRowSelection.add('POOL-0002');await createManualInventoryPool();");
  assert.equal(result.sent[0].status,200,JSON.stringify(result.sent));assert.deepEqual(result.sent[0].body.removedPoolIds,['POOL-0002']);
  assert.equal(result.after.inventoryPools.length,1);assert.equal(result.after.inventoryPools[0].remainingWeight,4000);assert.equal(result.after.inventoryPools[0].remainingCost,40000);
  assert.equal(result.after.liquidations[0].poolId,'POOL-0001');assert.equal(result.after.liquidations[0].originalPoolId,'POOL-0002');assert.equal(result.after.liquidations[0].proceeds,999);assert.equal(result.after.liquidations[0].cost,123);
  assert.deepEqual(result.after.customers,seed.customers);assert.deepEqual(result.after.pricingHistory,seed.pricingHistory);
  // The same Pool action accepts existing pools alongside an unpooled record.
  result=await move("inventoryPoolRowSelection.add('POOL-0001');inventoryMoveSelection.add('old-0');await createManualInventoryPool();");assert.equal(result.sent[0].status,200);assert.equal(result.after.inventoryPools[0].remainingWeight,4001);
  current=result.after;
  const body={revision:current._revision,changes:{stock:[{...current.stock.find(x=>x.id==='a')}],inventoryPools:[{...current.inventoryPools[0]}],liquidationBatches:[],liquidations:[]},removedPoolIds:[]};
  const post=(value,cookie=admin.cookie)=>request('/api/inventory-pool','POST',value,cookie);
  assert.equal((await post(body,'')).status,401);assert.equal((await post(body,staff.cookie)).status,403);
  const invalid=structuredClone(body);invalid.changes.stock[0].payout+=1;assert.equal((await post(invalid)).status,400);
  const inflation=structuredClone(body);inflation.changes.stock[0].cost+=100;assert.equal((await post(inflation)).status,400);
  const corruptHistory=structuredClone(body);corruptHistory.changes.liquidations=[{...current.liquidations[0],proceeds:1}];assert.equal((await post(corruptHistory)).status,400);
  const beforeRejected=JSON.stringify(await state());
  assert.equal((await post({...body,removedPoolIds:['missing']})).status,400);
  assert.equal((await post({...body,revision:body.revision-1})).status,409);
  assert.equal((await post({compression:'gzip-base64',data:'not gzip'})).status,400);
  assert.equal(JSON.stringify(await state()),beforeRejected);
  const zipped={compression:'gzip-base64',data:gzipSync(JSON.stringify(body)).toString('base64')};
  const raced=await Promise.all([post(zipped),post(body)]);assert.deepEqual(raced.map(x=>x.status).sort(),[200,409]);
  assert.match(log,/inventory_pool_timing/);
  // Undo metadata survives a new request and exposes no stored inventory snapshots.
  const metadata=async()=>(await request('/api/inventory-pool','GET',undefined,admin.cookie)).json.undo;
  assert.equal((await request('/api/inventory-pool','GET',undefined,staff.cookie)).status,403);
  let undo=await metadata();
  assert.deepEqual(Object.keys(undo).sort(),['createdAt','id','kind']);
  current=await state();
  assert.equal((await post({action:'undo',operationId:undo.id,revision:current._revision})).status,200);
  assert.equal(await metadata(),null);
  // A real Pool followed by unrelated buying data can be undone after refresh.
  result=await move("inventoryMoveSelection.add('old-1');inventoryMoveSelection.add('old-2');await createManualInventoryPool();");
  assert.equal(result.sent[0].status,200);undo=await metadata();assert.equal(undo.kind,'pool');
  current=await state();current.stock.push(item('later-purchase',5,500));
  assert.equal((await request('/api/state','PUT',current,admin.cookie)).status,200);
  result=await move(`acceptInventoryPoolUndo(${JSON.stringify(undo)});await undoLastInventoryPool();`);
  assert.equal(result.sent[0].status,200,JSON.stringify(result.sent));
  assert.equal(result.after.inventoryPools.length,1);
  assert.equal(result.after.stock.find(x=>x.id==='old-1').inventoryPoolId,undefined);
  assert.equal(result.after.stock.find(x=>x.id==='old-2').inventoryPoolId,undefined);
  assert.equal(result.after.stock.find(x=>x.id==='later-purchase').cost,500);
  assert.equal(result.local.inventoryPools.length,1);assert.equal(await metadata(),null);
  assert.equal((await post({action:'undo',operationId:undo.id,revision:result.after._revision})).status,409,'Undo is applied once');
  // Undo Split deletes the new pool AND its synthetic stock rows and restores source balances.
  const beforeSplit=await state();
  result=await move("inventorySplitCostOverridden=false;updateInventoryPoolSplitCostPreview();await confirmInventoryPoolSplit();");
  assert.equal(result.sent[0].status,200);undo=await metadata();assert.equal(undo.kind,'split');
  assert.ok(result.after.stock.length>beforeSplit.stock.length);
  current=await state();current.stock.find(x=>x.id==='old-4999').remarks='Unrelated edit after split';
  assert.equal((await request('/api/state','PUT',current,admin.cookie)).status,200);
  result=await move(`acceptInventoryPoolUndo(${JSON.stringify(undo)});await undoLastInventoryPool();`);
  assert.equal(result.sent[0].status,200,JSON.stringify(result.sent));
  assert.equal(result.after.stock.length,beforeSplit.stock.length);
  assert.equal(result.local.stock.length,beforeSplit.stock.length);
  assert.ok(result.after.stock.every(x=>!x.inventorySplitFromId||beforeSplit.stock.some(old=>old.id===x.id)));
  assert.deepEqual(result.after.inventoryPools,beforeSplit.inventoryPools);
  assert.equal(result.after.stock.find(x=>x.id==='a').currentWeight,beforeSplit.stock.find(x=>x.id==='a').currentWeight);
  assert.equal(result.after.stock.find(x=>x.id==='a').cost,beforeSplit.stock.find(x=>x.id==='a').cost);
  assert.equal(result.after.stock.find(x=>x.id==='old-4999').remarks,'Unrelated edit after split');
  // Undo of a combined pair restores both pool identities and memberships.
  result=await move("inventorySplitCostOverridden=false;updateInventoryPoolSplitCostPreview();await confirmInventoryPoolSplit();");
  const beforeCombine=await state();
  result=await move("inventoryPoolRowSelection.add('POOL-0001');inventoryPoolRowSelection.add('POOL-0002');await createManualInventoryPool();");
  let combinedUndo=await metadata();assert.equal(result.after.inventoryPools.length,1);
  result=await move(`acceptInventoryPoolUndo(${JSON.stringify(combinedUndo)});await undoLastInventoryPool();`);
  assert.equal(result.sent[0].status,200,JSON.stringify(result.sent));
  assert.deepEqual(result.after.inventoryPools,beforeCombine.inventoryPools);
  for(const pool of beforeCombine.inventoryPools)for(const id of pool.itemIds)assert.equal(result.after.stock.find(x=>x.id===id).inventoryPoolId,pool.id);
  // A new transaction that references the pool blocks deletion, even without a balance edit.
  result=await move("inventoryMoveSelection.add('old-5');inventoryMoveSelection.add('old-6');await createManualInventoryPool();");
  const usedUndo=await metadata();current=await state();
  const usedPool=current.inventoryPools.find(x=>x.itemIds.includes('old-5'));
  current.liquidations.push({id:'new-reference',metal:'Silver',lines:[{itemId:'old-5',weight:1,cost:100,pooledAllocation:true,sourcePoolId:usedPool.id}]});
  assert.equal((await request('/api/state','PUT',current,admin.cookie)).status,200);
  current=await state();
  assert.equal((await post({action:'undo',operationId:usedUndo.id,revision:current._revision})).status,409);
  // Changed source records block Undo; a stale operation ID cannot undo a newer Pool.
  result=await move("inventoryMoveSelection.add('old-3');inventoryMoveSelection.add('old-4');await createManualInventoryPool();");
  const latest=await metadata();current=await state();
  assert.equal((await post({action:'undo',operationId:undo.id,revision:current._revision})).status,409);
  current.stock.find(x=>x.id==='old-3').remarks='Edited after pooling';
  assert.equal((await request('/api/state','PUT',current,admin.cookie)).status,200);
  current=await state();const blockedSnapshot=JSON.stringify(current);
  assert.equal((await post({action:'undo',operationId:latest.id,revision:current._revision})).status,409);
  assert.equal(JSON.stringify(await state()),blockedSnapshot);
  result=await move("inventoryMoveSelection.add('old-7');inventoryMoveSelection.add('old-8');await createManualInventoryPool();");
  const concurrentUndo=await metadata();current=await state();
  const undoBody={action:'undo',operationId:concurrentUndo.id,revision:current._revision};
  const undoRaces=await Promise.all([post(undoBody),post(undoBody)]);
  assert.deepEqual(undoRaces.map(x=>x.status).sort(),[200,409]);
  assert.equal(await metadata(),null);


 }finally{child?.kill();if(child)await new Promise(resolve=>child.once('exit',resolve));await rm(dir,{recursive:true,force:true});}
});
