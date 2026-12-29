import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {mkdtemp,mkdir,copyFile,symlink,rm,realpath} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import path from 'node:path';
import net from 'node:net';
import test from 'node:test';

test('blocked purchase reversal navigates to an atomic inventory return before refunding only the selected receipt',async()=>{
  const dir=await realpath(await mkdtemp(path.join(tmpdir(),'zpp-transfer-')));
  let child,log='';
  try {
    await mkdir(path.join(dir,'src'));await mkdir(path.join(dir,'public'));
    await copyFile(new URL('../src/server.ts',import.meta.url),path.join(dir,'src/server.ts'));
    await symlink(new URL('../node_modules',import.meta.url).pathname,path.join(dir,'node_modules'),'dir');
    const reservation=net.createServer();await new Promise(resolve=>reservation.listen(0,'127.0.0.1',resolve));
    const port=reservation.address().port;await new Promise(resolve=>reservation.close(resolve));
    child=spawn(process.execPath,['--experimental-strip-types',path.join(dir,'src/server.ts')],{env:{...process.env,ZPP_UPSTREAM_URL:'',TURSO_DATABASE_URL:'',TURSO_AUTH_TOKEN:'',VERCEL:'',ZPP_PORT:String(port),ZPP_ADMIN_PASSWORD:'Testing-transfer-admin',ZPP_STAFF_PASSWORD:'Testing-transfer-staff',ZPP_SESSION_SECRET:'isolated-transfer-test'},stdio:['ignore','pipe','pipe']});
    child.stdout.on('data',chunk=>{log+=chunk;});child.stderr.on('data',chunk=>{log+=chunk;});
    const base='http://127.0.0.1:'+port;
    let ready=false;
    for(let i=0;i<100;i++){try{if((await fetch(base+'/api/health')).ok){ready=true;break;}}catch{}await new Promise(resolve=>setTimeout(resolve,40));}
    assert.ok(ready,log);
    const request=async(route,method='GET',body,cookie='')=>{
      const response=await fetch(base+route,{method,headers:{'Content-Type':'application/json',Cookie:cookie},...(body?{body:JSON.stringify(body)}:{})});
      return {status:response.status,json:await response.json(),cookie:response.headers.get('set-cookie')?.split(';')[0]};
    };
    const admin=await request('/api/login?includeState=1','POST',{username:'admin',password:'Testing-transfer-admin'});
    const staff=await request('/api/login','POST',{username:'staff',password:'Testing-transfer-staff'});
    const seed=admin.json.state,now=new Date(),recordedAt=now.toISOString();
    const date=new Intl.DateTimeFormat('en-CA',{timeZone:'Asia/Manila',year:'numeric',month:'2-digit',day:'2-digit'}).format(new Date(now.getTime()-4*3600000));
    const item=(id,weight,cost,paymentMethod='Cash')=>({id,batchId:'buy-'+id,date,recordedAt,customerName:'Same seller',metal:'Gold',karat:'18K',itemType:'Scrap',netWeight:weight,currentWeight:weight,payout:cost,cost,status:'For Liquidation',liquidationBatchId:'LB-0001',paymentMethod});
    seed.stock=[item('a',5,500),item('b',7,700,'Bank'),{...item('c',4,400),inventoryPoolId:'POOL-0001',status:'Available',currentWeight:0,cost:0},{...item('d',6,600,'Bank'),inventoryPoolId:'POOL-0001',status:'Available',currentWeight:0,cost:0}];delete seed.stock[2].liquidationBatchId;delete seed.stock[3].liquidationBatchId;
    seed.inventoryPools=[{id:'POOL-0001',metal:'Gold',karat:'18K',itemIds:['c','d'],originalItems:[{itemId:'c',originalWeight:4,originalCost:400},{itemId:'d',originalWeight:6,originalCost:600}],originalWeight:10,originalCost:1000,remainingWeight:0,remainingCost:0,status:'FULLY LIQUIDATED',onHold:false}];
    seed.liquidationBatches=[{id:'LB-0001',name:'Two receipts',metal:'Gold',buyer:'Buyer',lines:[{itemId:'a',previousStatus:'Available',weight:5,cost:500},{itemId:'b',previousStatus:'Available',weight:7,cost:700}]},{id:'LB-0002',name:'One pool',metal:'Gold',poolId:'POOL-0001',buyer:'Buyer',lines:[{itemId:'c',sourcePoolId:'POOL-0001',pooledAllocation:true,previousStatus:'Available',weight:4,cost:400},{itemId:'d',sourcePoolId:'POOL-0001',pooledAllocation:true,previousStatus:'Available',weight:6,cost:600}]}];
    seed.pricingHistory=[{id:'large-history',padding:'x'.repeat(5_000_000)}];
    assert.equal((await request('/api/state','PUT',seed,admin.cookie)).status,200);
    assert.equal((await request('/api/cashflow','PUT',{date,operation:'set',amount:10000,note:'Synthetic baseline after buying'},admin.cookie)).status,200);
    const state=async()=>(await request('/api/state','GET',undefined,admin.cookie)).json;
    const cash=async()=>(await request('/api/cashflow?date='+date,'GET',undefined,admin.cookie)).json.cashOnHand;
    const cancel=(transactionId,revision)=>request('/api/cashflow/cancel-purchase','POST',{compact:true,transactionId,date,revision,reason:'Seller backed out'},admin.cookie);
    const ret=(body,cookie=admin.cookie)=>request('/api/liquidation-return','POST',body,cookie);
    let current=await state();const before=JSON.stringify(current);
    const blocked=await cancel('buy-a',current._revision);assert.equal(blocked.status,400);assert.match(blocked.json.error,/Purchase was NOT reversed/);assert.match(blocked.json.error,/LB-0001/);assert.match(blocked.json.error,/No cash was returned/);assert.deepEqual(blocked.json.liquidationDependencies,[{id:'LB-0001',type:'open'}]);assert.equal(JSON.stringify(await state()),before);assert.equal(await cash(),10000);
    const body={operationId:'return_receipt_test',batchId:'LB-0001',itemId:'a',revision:current._revision};
    assert.ok(JSON.stringify(body).length<512);assert.equal((await ret(body,'')).status,401);assert.equal((await ret(body,staff.cookie)).status,403);assert.equal((await ret({...body,revision:0})).status,409);
    const returned=await ret(body);assert.equal(returned.status,200,JSON.stringify(returned.json));assert.equal(returned.json.stock[0].status,'Available');assert.equal(returned.json.stock[0].currentWeight,5);assert.equal(returned.json.stock[0].cost,500);assert.deepEqual(returned.json.batch.lines.map(line=>line.itemId),['b']);assert.equal(await cash(),10000,'returning inventory is not a purchase refund');
    current=await state();assert.equal(current.stock.find(item=>item.id==='b').status,'For Liquidation');assert.equal(current.stock.find(item=>item.id==='b').cost,700);assert.equal(current.pricingHistory[0].padding.length,5_000_000);
    assert.equal((await ret(body)).status,409);assert.equal(await cash(),10000);
    const cancelled=await cancel('buy-a',current._revision);assert.equal(cancelled.status,200,JSON.stringify(cancelled.json));assert.equal(cancelled.json.cashReturned,500);assert.equal(await cash(),10500);assert.equal((await cancel('buy-a',cancelled.json.revision)).status,400);assert.equal(await cash(),10500);
    current=await state();const pooledBlocked=await cancel('buy-c',current._revision);assert.equal(pooledBlocked.status,400);assert.match(pooledBlocked.json.error,/LB-0002/);
    const poolReturn=await ret({operationId:'return_pool_test',batchId:'LB-0002',itemId:'c',revision:current._revision});assert.equal(poolReturn.status,200,JSON.stringify(poolReturn.json));assert.equal(poolReturn.json.stock.length,2,'one source in a pool returns its pool allocations together');assert.equal(poolReturn.json.pools[0].id,'POOL-0001');assert.equal(poolReturn.json.pools[0].remainingWeight,10);assert.equal(poolReturn.json.pools[0].remainingCost,1000);assert.equal(poolReturn.json.pools[0].itemIds.length,2);assert.equal(poolReturn.json.batch,null);assert.equal(await cash(),10500);
    const pooledCancelled=await cancel('buy-c',poolReturn.json.revision);assert.equal(pooledCancelled.status,200,JSON.stringify(pooledCancelled.json));assert.equal(pooledCancelled.json.cashReturned,400);assert.deepEqual(pooledCancelled.json.inventoryPools[0].itemIds,['d']);assert.equal(pooledCancelled.json.inventoryPools[0].remainingCost,600);assert.equal(await cash(),10900);
    const entire=await ret({operationId:'return_entire_batch_test',batchId:'LB-0001',revision:pooledCancelled.json.revision});assert.equal(entire.status,200,JSON.stringify(entire.json));assert.equal(entire.json.batch,null);assert.equal(await cash(),10900);current=await state();assert.equal(current.liquidationBatches.length,0);assert.equal(current.liquidations.length,0);assert.equal(current.stock.find(item=>item.id==='d').inventoryPoolId,'POOL-0001');
  } finally {
    if(child){child.kill('SIGTERM');await new Promise(resolve=>{if(child.exitCode!==null||child.signalCode!==null)resolve();else child.once('exit',resolve);});}
    await rm(dir,{recursive:true,force:true});
  }
});
