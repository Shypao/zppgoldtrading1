import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {mkdtemp,mkdir,copyFile,symlink,rm,realpath} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import path from 'node:path';
import net from 'node:net';
import test from 'node:test';

test('batch-only liquidation completion supports custom admins and large ledgers without changing unrelated records',async()=>{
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
    const account=await request('/api/users','POST',{username:'zeph',displayName:'Zeph test admin',role:'admin',password:'Testing-isolated-zeph'},admin.cookie);assert.equal(account.status,201,JSON.stringify(account.json));
    const zeph=await request('/api/login','POST',{username:'zeph',password:'Testing-isolated-zeph'});assert.equal(zeph.json.user.role,'admin');
    const seed=admin.json.state;
    const recordDate='2026-12-29';
    seed.pricingHistory=[{id:'large-history',padding:'x'.repeat(5_000_000)}];
    let weight=0,cost=0;seed.stock=[];const lines=[];
    for(let i=0;i<36;i++){
      const itemWeight=i===35?Math.round((4329.94-weight)*100)/100:120.27,itemCost=i===35?3871829-cost:107550;
      weight=Math.round((weight+itemWeight)*100)/100;cost+=itemCost;
      seed.stock.push({id:'input-'+i,batchId:'buy-'+i,metal:'Gold',karat:'52%',itemType:'Scrap',status:'For Liquidation',liquidationBatchId:'LB-0001',netWeight:itemWeight,currentWeight:itemWeight,payout:itemCost,cost:itemCost,date:recordDate});
      lines.push({itemId:'input-'+i,previousStatus:'Available',weight:itemWeight,cost:itemCost});
    }
    seed.stock.push({id:'pool-a',metal:'Gold',karat:'18K',itemType:'Scrap',inventoryPoolId:'POOL-0001',status:'Available',netWeight:2,currentWeight:0,payout:1000,cost:0},{id:'pool-b',metal:'Gold',karat:'22K',itemType:'Scrap',inventoryPoolId:'POOL-0001',status:'Available',netWeight:3,currentWeight:0,payout:2000,cost:0});
    seed.inventoryPools=[{id:'POOL-0001',metal:'Gold',karat:'Mixed',itemIds:['pool-a','pool-b'],originalWeight:5,originalCost:3000,remainingWeight:0,remainingCost:0,status:'FULLY LIQUIDATED',onHold:false}];
    seed.liquidationBatches=[{id:'LB-0001',name:'Bulk batch',buyer:'AMLI test',metal:'Gold',lines},{id:'LB-0002',name:'Pool batch',buyer:'Test buyer',metal:'Gold',poolId:'POOL-0001',lines:[{itemId:'pool-a',sourcePoolId:'POOL-0001',pooledAllocation:true,previousStatus:'Available',weight:2,cost:1000},{itemId:'pool-b',sourcePoolId:'POOL-0001',pooledAllocation:true,previousStatus:'Available',weight:3,cost:2000}]}];
    assert.ok(JSON.stringify(seed).length>4_500_000,'synthetic ledger exceeds Vercel upload limit');
    const savedFixture=await request('/api/state','PUT',seed,admin.cookie);assert.equal(savedFixture.status,200,JSON.stringify(savedFixture.json)+' '+log);
    const state=async()=>(await request('/api/state','GET',undefined,admin.cookie)).json;
    let current=await state();const before=JSON.stringify(current);
    const post=(body,cookie=zeph.cookie)=>request('/api/liquidation-complete','POST',body,cookie);
    const body={operationId:'complete_bulk_test',batchId:'LB-0001',revision:current._revision,date:recordDate,totalSold:3957824,paymentStatus:'Pending',notes:'Synthetic bulk sale'};
    assert.ok(JSON.stringify(body).length<512);
    assert.equal((await post(body,'')).status,401);assert.equal((await post(body,staff.cookie)).status,403);
    assert.equal((await post({...body,revision:0})).status,409);assert.equal((await post({...body,totalSold:0})).status,400);
    assert.equal(JSON.stringify(await state()),before,'rejected requests preserve the full ledger');
    const result=await post({...body,cost:1,proceeds:1,stock:[]});assert.equal(result.status,200,JSON.stringify(result.json));assert.ok(JSON.stringify(result.json).length<40_000,'response contains only the completed batch and its patches');
    assert.equal(result.json.record.cost,3871829);assert.equal(result.json.record.proceeds,3957824);assert.equal(result.json.record.margin,85995);assert.equal(result.json.record.releasedWeight,4329.94);assert.equal(result.json.record.createdBy,'Zeph test admin');assert.equal(result.json.record.lines.length,36);
    assert.equal(result.json.record.lines.reduce((sum,line)=>sum+Math.round(line.proceeds*100),0),395782400,'allocated cents reconcile exactly');
    const once=await state();assert.equal(once.pricingHistory[0].padding.length,5_000_000);assert.equal(once.liquidationBatches.length,1);assert.equal(once.stock.filter(item=>item.id.startsWith('input-')).every(item=>item.status==='Liquidated'&&item.currentWeight===0&&item.cost===0),true);
    assert.equal((await post(body)).status,409);assert.equal((await post({...body,revision:once._revision})).status,409);assert.equal(JSON.stringify(await state()),JSON.stringify(once),'duplicate requests never write inventory or finance twice');
    assert.equal((await request('/api/cashflow?date='+recordDate,'GET',undefined,zeph.cookie)).json.cashSales,0,'pending sale does not add paid-sale cashflow');
    const pooledBody={...body,operationId:'complete_pool_test',batchId:'LB-0002',revision:once._revision,totalSold:3500,paymentStatus:'Paid'};
    const raced=await Promise.all([post(pooledBody),post(pooledBody)]);assert.deepEqual(raced.map(result=>result.status).sort(),[200,409]);
    current=await state();assert.equal(current.liquidations.length,2);assert.equal(current.stock.find(item=>item.id==='pool-a').currentWeight,0);assert.equal(current.inventoryPools[0].remainingWeight,0);assert.equal(current.liquidations.find(item=>item.batchId==='LB-0002').itemCount,1);
    assert.equal((await request('/api/cashflow?date='+recordDate,'GET',undefined,zeph.cookie)).json.cashSales,3500);
    const sale=current.liquidations.find(item=>item.batchId==='LB-0002');
    const reversed=await request('/api/liquidation-reversal','POST',{id:sale.id,revision:current._revision,reason:'Synthetic reversal'},zeph.cookie);assert.equal(reversed.status,200,JSON.stringify(reversed.json));assert.equal(reversed.json.pools[0].id,'POOL-0001');assert.equal(reversed.json.pools[0].remainingWeight,5);assert.equal(reversed.json.pools[0].remainingCost,3000);
    assert.equal((await request('/api/cashflow?date='+recordDate,'GET',undefined,zeph.cookie)).json.cashSales,0);
  } finally {
    if(child){child.kill('SIGTERM');await new Promise(resolve=>{if(child.exitCode!==null||child.signalCode!==null)resolve();else child.once('exit',resolve);});}
    await rm(dir,{recursive:true,force:true});
  }
});
