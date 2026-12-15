import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {mkdtemp,mkdir,copyFile,symlink,rm,realpath,readFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import path from 'node:path';
import net from 'node:net';
import test from 'node:test';
import vm from 'node:vm';
import {gzipSync} from 'node:zlib';

test('compact liquidation transfers validate allocations and preserve unrelated financial records atomically',async()=>{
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
    const item=(id,weight=2,cost=100)=>({id,metal:'Gold',karat:'18K',itemType:'Scrap',status:'Available',netWeight:weight,currentWeight:weight,cost,payout:cost,date:'2026-12-15',staff:'Original buyer',remarks:'preserve history'});
    const seed=admin.json.state;
    seed.customers=[{id:'retained-customer',name:'Retained seller'}];
    seed.pricingHistory=[{id:'retained-rate',rate:5432}];
    seed.stock=[item('a'),item('b'),item('c'),item('d'),{...item('p1',2,80),inventoryPoolId:'pool'},{...item('p2',3,120),inventoryPoolId:'pool'}, {...item('history'),status:'Sold'}];
    seed.retailSales=[{id:'old-sale',itemId:'history',salePrice:200,cost:100}];
    seed.inventoryPools=[{id:'pool',name:'Original pool',metal:'Gold',karat:'18K',itemIds:['p1','p2'],originalItems:[{itemId:'p1',originalWeight:2,originalCost:80},{itemId:'p2',originalWeight:3,originalCost:120}],originalWeight:5,originalCost:200,remainingWeight:5,remainingCost:200,status:'ACTIVE'}];
    assert.equal((await request('/api/state','PUT',seed,admin.cookie)).status,200);
    const state=async()=>(await request('/api/state','GET',undefined,admin.cookie)).json;
    const post=(body,cookie=admin.cookie)=>request('/api/liquidation-transfer','POST',body,cookie);
    const compressed=body=>({compression:'gzip-base64',data:gzipSync(JSON.stringify(body)).toString('base64')});
    const batch=(id,lines)=>({id,name:'Batch '+id,buyer:'Assigned buyer',metal:'Gold',lines,createdAt:'2026-12-15T01:00:00.000Z',createdBy:'Administrator'});
    const line=(id,weight=2,cost=100)=>({itemId:id,previousStatus:'Available',weight,cost});
    const full=(snapshot,id,batchId)=>({revision:snapshot._revision,changes:{stock:[{...snapshot.stock.find(x=>x.id===id),status:'For Liquidation',liquidationBatchId:batchId}],inventoryPools:[],liquidationBatches:[batch(batchId,[line(id)])]}});
    let current=await state();
    const retained={customers:current.customers,pricing:current.pricing,pricingHistory:current.pricingHistory,retailSales:current.retailSales};
    assert.equal((await post(full(current,'a','first'),staff.cookie)).status,403);
    assert.equal((await post(full(current,'a','first'),'')).status,401);
    const override=full(current,'a','first');
    override.changes.stock[0].cost=130;
    override.changes.liquidationBatches[0].lines[0]={...line('a',2,130),costBasisOverridden:true};
    const first=await post(compressed(override));
    assert.equal(first.status,200,JSON.stringify(first.json));
    assert.equal(first.json.revision,current._revision+1);
    const stale=current;
    current=await state();
    const pool=current.inventoryPools[0];
    const partial={revision:current._revision,changes:{stock:current.stock.filter(x=>['p1','p2'].includes(x.id)).map(x=>({...x,currentWeight:x.id==='p1'?1:x.currentWeight,cost:x.id==='p1'?45:135})),inventoryPools:[{...pool,remainingWeight:4,remainingCost:180,status:'PARTIALLY LIQUIDATED',updatedAt:'2026-12-15T02:00:00.000Z'}],liquidationBatches:[batch('pooled',[{...line('p1',1,20),pooledAllocation:true,costBasisOverridden:true,sourcePoolId:'pool'}])]}};
    assert.equal((await post(compressed(partial))).status,200);
    current=await state();
    assert.equal(current.stock.find(x=>x.id==='p1').cost,45);
    assert.equal(current.stock.find(x=>x.id==='p2').cost,135,'unchanged-weight pool member receives its share of remaining cost');
    assert.equal(current.inventoryPools[0].remainingWeight,4);
    assert.deepEqual(current.inventoryPools[0].originalItems,pool.originalItems);
    const append=full(current,'b','first');
    const existing=current.liquidationBatches.find(x=>x.id==='first');
    append.changes.liquidationBatches=[{...existing,lines:[...existing.lines,line('b')]}];
    assert.equal((await post(append)).status,200);
    current=await state();
    const beforeInvalid=JSON.stringify(current);
    for(const envelope of [
      {compression:'gzip-base64',data:'not base64'},
      {compression:'gzip-base64',data:'ZE=='},
      {compression:'gzip-base64',data:Buffer.from('not gzip').toString('base64')},
      {compression:'gzip-base64',data:gzipSync('not json: PRIVATE_RECORD_SENTINEL').toString('base64')},
      {...compressed(full(current,'c','bad-envelope')),private:'PRIVATE_RECORD_SENTINEL'},
      {compression:'gzip-base64',data:gzipSync(Buffer.alloc(10_000_001,32)).toString('base64')}
    ]) {
      const rejected=await post(envelope);
      assert.equal(rejected.status,400);
      assert.deepEqual(rejected.json,{error:'Invalid liquidation transfer'});
    }
    assert.equal(log.includes('PRIVATE_RECORD_SENTINEL'),false,'decode errors never log request content');
    const invalid=full(current,'c','bad');
    invalid.changes.stock[0].payout=999;
    assert.equal((await post(invalid)).status,400,'purchase history is immutable');
    invalid.changes.stock[0].payout=100;invalid.changes.liquidationBatches[0].lines[0].weight=9;
    assert.equal((await post(invalid)).status,400,'allocation cannot exceed source weight');
    invalid.changes.liquidationBatches[0].lines[0].weight=2;invalid.changes.customers=[];
    assert.equal((await post(invalid)).status,400,'unrelated stores cannot be patched');
    const remove=full(current,'c','first');
    assert.equal((await post(remove)).status,400,'existing batch lines cannot be removed');
    const forgedPool=structuredClone(partial);forgedPool.revision=current._revision;forgedPool.changes.inventoryPools[0].itemIds=['p1'];
    assert.equal((await post(forgedPool)).status,400,'pool membership is immutable');
    const unmatched=full(current,'c','unmatched');
    unmatched.changes.stock[0].status='Available';delete unmatched.changes.stock[0].liquidationBatchId;
    unmatched.changes.liquidationBatches[0].lines[0]={...line('c',1,50),pooledAllocation:true};
    assert.equal((await post(unmatched)).status,400,'pooled line requires actual weight and cost removal');
    const wrongSource={revision:current._revision,changes:{stock:current.stock.filter(x=>['p1','p2'].includes(x.id)).map(x=>({...x,currentWeight:x.id==='p1'?1:2,cost:x.id==='p1'?50:110})),inventoryPools:[{...current.inventoryPools[0],remainingWeight:3,remainingCost:160}],liquidationBatches:[batch('wrong-source',[{...line('p1',1,20),pooledAllocation:true,sourcePoolId:'pool'}])]}};
    assert.equal((await post(wrongSource)).status,400,'allocation trace must identify the row whose weight was removed');
    assert.equal(JSON.stringify(await state()),beforeInvalid,'validation failures write nothing');
    assert.equal((await post(full(stale,'c','stale'))).status,409);
    const outcomes=await Promise.all([post(full(current,'c','race-c')),post(full(current,'d','race-d'))]);
    assert.deepEqual(outcomes.map(x=>x.status).sort(),[200,409]);
    assert.equal((await request('/api/state','PUT',current,admin.cookie)).status,409,'legacy full-state writes share revision protection');
    current=await state();
    assert.equal(current.liquidationBatches.length,3);
    for(const [key,value] of Object.entries(retained))assert.deepEqual(current[key],value,key+' is retained');
    assert.deepEqual(current.stock.find(x=>x.id==='history'),seed.stock.find(x=>x.id==='history'));

    // Exercise real browser staging and patch generation against the real HTTP
    // endpoint, including cost-only changes to untouched-weight pool members.
    const source=(await readFile(new URL('../public/app.js',import.meta.url),'utf8')).replace(/initializeAuth\(\);\s*$/,'');
    const frontendMove=async(operation)=>{
      const snapshot=await state();
      let sent,response;
      const context=vm.createContext({console,location:{protocol:'https:'},document:{getElementById:()=>null},fetch:async(url,options)=>{
        sent=JSON.parse(options.body);response=await request(url,'POST',sent,admin.cookie);
        return {status:response.status,ok:response.status===200,json:async()=>response.json};
      }});
      vm.runInContext(source+`\n db=${JSON.stringify(snapshot)};currentUser={role:'admin',displayName:'Administrator'};toast=()=>{};
        globalThis.move=async()=>{${operation}};`,context);
      assert.equal(await context.move(),true,JSON.stringify(response));
      assert.equal(response.status,200,JSON.stringify(response.json));
      return {sent,after:await state()};
    };
    const appended=await frontendMove(`
      const pool=db.inventoryPools[0],batch=db.liquidationBatches.find(x=>x.id==='first');
      const before=snapshotLiquidationTransfer(pool.itemIds,[pool.id],[batch.id]);
      const move=preparePoolMove(pool,1,10);
      if(!appendPoolMovesToLiquidationBatch(batch,[move]))throw new Error('Staging failed');
      return saveLiquidationTransfer(before);
    `);
    assert.equal(appended.sent.changes.stock.length,2);
    assert.equal(appended.after.inventoryPools[0].remainingCost,170);
    assert.equal(appended.after.liquidationBatches.find(x=>x.id==='first').lines.at(-1).sourcePoolId,'pool');
    const entire=await frontendMove(`
      const pool=db.inventoryPools[0],before=snapshotLiquidationTransfer(pool.itemIds,[pool.id],[]);
      const prepared=preparePooledInventoryAllocation(inventoryPoolItems(pool),3,300);
      if(!stagePoolLiquidationBatch(pool,prepared,{name:'Entire pool revaluation',buyer:'Buyer',notes:''}))throw new Error('Staging failed');
      return saveLiquidationTransfer(before);
    `);
    assert.equal(entire.after.inventoryPools[0].remainingWeight,0);
    assert.equal(entire.after.inventoryPools[0].remainingCost,0);
    assert.equal(entire.after.liquidationBatches.find(x=>x.name==='Entire pool revaluation').lines.reduce((sum,x)=>sum+x.cost,0),300);
    const individual=await frontendMove(`
      const item=db.stock.find(x=>['c','d'].includes(x.id)&&x.status==='Available');
      const before=snapshotLiquidationTransfer([item.id],[],[]);
      const batch={id:'partial-individual',name:'Partial individual',buyer:'Buyer',metal:'Gold',lines:[]};
      const allocation=prepareInventoryItemAllocation(item,1,20);
      if(!stageInventoryAllocationsForLiquidation(batch,[allocation]))throw new Error('Staging failed');
      db.liquidationBatches.push(batch);return saveLiquidationTransfer(before);
    `);
    assert.equal(individual.sent.changes.stock[0].currentWeight,1);
    assert.equal(individual.sent.changes.stock[0].cost,80);
    assert.equal(individual.after.liquidationBatches.find(x=>x.id==='partial-individual').lines[0].cost,20);

    const beforeTelemetry=JSON.stringify(await state());
    const timing={flow:'liquidation-transfer',outcome:'completed',prepareMs:12,requestMs:2300,renderMs:20,totalMs:2332,requestBytes:6414,compressed:true};
    const report=(value,cookie=admin.cookie)=>request('/api/client-timing','POST',value,cookie);
    assert.equal((await report(timing,'')).status,401);
    assert.equal((await report(timing,staff.cookie)).status,403);
    for(const value of [
      {...timing,seller:'PRIVATE_TELEMETRY_SENTINEL'}, {...timing,requestMs:-1}, {...timing,totalMs:3_600_001},
      {...timing,prepareMs:'12'}, {...timing,requestBytes:10_000_001}, {...timing,compressed:'true'},
      {...timing,flow:'purchase'}, {...timing,outcome:'unknown'}, {...timing,outcome:['completed']}, {...timing,requestMs:null}, []
    ]) assert.equal((await report(value)).status,400);
    assert.equal((await report(timing)).status,202);
    assert.equal((await report({...timing,outcome:'failed',compressed:false})).status,202);
    assert.equal(JSON.stringify(await state()),beforeTelemetry,'telemetry does not modify any ledger state or revision');
    await new Promise(resolve=>setTimeout(resolve,20));
    const timingLogs=log.split('\n').filter(line=>line.startsWith('client_timing ')).map(line=>JSON.parse(line.slice('client_timing '.length)));
    assert.deepEqual(timingLogs,[timing,{...timing,outcome:'failed',compressed:false}]);
    assert.equal(log.includes('PRIVATE_TELEMETRY_SENTINEL'),false);
  } finally {
    if(child){child.kill('SIGTERM');await new Promise(resolve=>{if(child.exitCode!==null||child.signalCode!==null)resolve();else child.once('exit',resolve);});}
    await rm(dir,{recursive:true,force:true});
  }
});
