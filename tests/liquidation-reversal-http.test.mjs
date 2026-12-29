import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {mkdtemp,mkdir,copyFile,symlink,rm,realpath,readFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import path from 'node:path';
import net from 'node:net';
import test from 'node:test';
import vm from 'node:vm';

test('liquidation reversal API preserves a consolidated pool, rejects replay and reconciles financial totals',async()=>{
 const dir=await realpath(await mkdtemp(path.join(tmpdir(),'zp-cancel-http-')));
 let child,serverLog='';
 try{
  await mkdir(path.join(dir,'src'));await mkdir(path.join(dir,'public'));
  await copyFile(new URL('../src/server.ts',import.meta.url),path.join(dir,'src/server.ts'));
  await symlink(new URL('../node_modules',import.meta.url).pathname,path.join(dir,'node_modules'),'dir');
  const reservation=net.createServer();await new Promise(resolve=>reservation.listen(0,'127.0.0.1',resolve));const port=reservation.address().port;await new Promise(resolve=>reservation.close(resolve));
  child=spawn(process.execPath,['--experimental-strip-types',path.join(dir,'src/server.ts')],{env:{...process.env,ZPP_UPSTREAM_URL:'',TURSO_DATABASE_URL:'',TURSO_AUTH_TOKEN:'',VERCEL:'',ZPP_PORT:String(port),ZPP_ADMIN_PASSWORD:'Testing-cancel-admin',ZPP_STAFF_PASSWORD:'Testing-cancel-staff',ZPP_SESSION_SECRET:'isolated-cancel-test'},stdio:['ignore','pipe','pipe']});
  child.stdout.on('data',chunk=>{serverLog+=chunk;});child.stderr.on('data',chunk=>{serverLog+=chunk;});
  const base='http://127.0.0.1:'+port;
  let ready=false;
  for(let i=0;i<100;i++){try{const response=await fetch(base+'/api/health');if(response.ok){ready=true;break;}}catch{}await new Promise(resolve=>setTimeout(resolve,40));}
  assert.ok(ready,'isolated test server starts: '+serverLog);
  const request=async(route,{method='GET',cookie='',body}={})=>{
   const response=await fetch(base+route,{method,headers:{'Content-Type':'application/json',Cookie:cookie},...(body?{body:JSON.stringify(body)}:{})});
   return {status:response.status,json:await response.json(),cookie:response.headers.get('set-cookie')?.split(';')[0]};
  };
  const admin=await request('/api/login?includeState=1',{method:'POST',body:{username:'admin',password:'Testing-cancel-admin'}});
  const staff=await request('/api/login',{method:'POST',body:{username:'staff',password:'Testing-cancel-staff'}});
  assert.equal((await request('/api/cashflow/cancel-purchase',{method:'POST',body:{}})).status,401);
  assert.equal((await request('/api/cashflow/cancel-purchase',{method:'POST',cookie:staff.cookie,body:{}})).status,403);
  assert.equal((await request('/api/liquidation-reversal',{method:'POST',cookie:staff.cookie,body:{}})).status,403);
  const ledger=admin.json.state,date='2026-11-08';
  const source=(id,karat,weight,cost)=>({id,batchId:'buy-'+id,date,recordedAt:date+'T10:00:00Z',customerName:'Test seller',metal:'Gold',karat,itemType:'Scrap',status:'Available',inventoryPoolId:'POOL-0001',netWeight:weight,currentWeight:0,payout:cost,cost:0,paymentMethod:'Cash'});
  ledger.stock=[source('a','18K',2,1000),source('b','22K',3,2000)];
  ledger.inventoryPools=[{id:'POOL-0001',metal:'Gold',karat:'Mixed',itemIds:['a','b'],originalWeight:5,originalCost:3000,remainingWeight:0,remainingCost:0,status:'FULLY LIQUIDATED',onHold:false}];
  ledger.liquidations=[{id:'L-0001',date,metal:'Gold',poolId:'POOL-0001',paymentStatus:'Paid',releasedWeight:5,cost:3000,proceeds:3500,margin:500,lines:[{itemId:'a',sourcePoolId:'POOL-0001',pooledAllocation:true,weight:2,costPortion:1000},{itemId:'b',sourcePoolId:'POOL-0001',pooledAllocation:true,weight:3,costPortion:2000}]}];
  assert.equal((await request('/api/state',{method:'PUT',cookie:admin.cookie,body:ledger})).status,200);
  const current=(await request('/api/state',{cookie:admin.cookie})).json;
  const before=(await request('/api/cashflow?date='+date,{cookie:admin.cookie})).json;assert.equal(before.cashSales,3500);
  const erase=structuredClone(current);erase.liquidations=[];erase.stock.forEach(item=>{item.currentWeight=item.netWeight;item.cost=item.payout;});Object.assign(erase.inventoryPools[0],{status:'ACTIVE',remainingWeight:5,remainingCost:3000});
  const unsafe=await request('/api/state',{method:'PUT',cookie:admin.cookie,body:erase});assert.equal(unsafe.status,409);assert.match(unsafe.json.error,/Reverse liquidation/);
  const body={id:'L-0001',reason:'Buyer backed out',revision:current._revision};
  assert.equal((await request('/api/liquidation-reversal',{method:'POST',cookie:admin.cookie,body:{...body,revision:0}})).status,409);
  const reversed=await request('/api/liquidation-reversal',{method:'POST',cookie:admin.cookie,body});assert.equal(reversed.status,200,JSON.stringify(reversed.json));
  assert.equal(reversed.json.pools.length,1);assert.equal(reversed.json.pools[0].id,'POOL-0001');assert.equal(reversed.json.pools[0].remainingWeight,5);assert.equal(reversed.json.pools[0].remainingCost,3000);
  assert.equal((await request('/api/liquidation-reversal',{method:'POST',cookie:admin.cookie,body})).status,409);
  const restored=(await request('/api/state',{cookie:admin.cookie})).json;
  assert.equal(restored.liquidations.length,0);assert.deepEqual(restored._reversedLiquidationIds,['L-0001']);
  assert.deepEqual(restored.stock.map(item=>item.inventoryPoolId),['POOL-0001','POOL-0001']);
  // Render the real frontend with the ledger reloaded from SQLite after reversal.
  // Historical source records must remain in storage, but never become separate active rows.
  const clientSource=(await readFile(new URL('../public/app.js',import.meta.url),'utf8')).replace(/initializeAuth\(\);\s*$/,'');
  const context=vm.createContext({console,document:{getElementById(){return null;},querySelectorAll(){return [];}},setTimeout(){return 0;},clearTimeout(){}});
  vm.runInContext(clientSource+`;globalThis.verifyInventory=state=>{
    db=state;currentUser={role:'admin',displayName:'Admin'};inventorySelectedDate='All';inventorySearch='';invFilter={metal:'All',karat:'All',type:'All',status:'All'};
    return {rows:JSON.parse(JSON.stringify(inventoryDisplayRows(db.stock.filter(activeInventoryRecord)))) ,html:renderInventory()};
  };`,context);
  const view=context.verifyInventory(structuredClone(restored));
  assert.equal(restored.stock.length,2,'both original purchases remain traceable');
  assert.equal(view.rows.length,1,'the actual Inventory frontend shows exactly one consolidated pool');
  assert.equal(view.rows[0].id,'POOL-0001');assert.equal(view.rows[0].currentWeight,5);assert.equal(view.rows[0].cost,3000);assert.equal(view.rows[0].karat,'Mixed');
  assert.equal((view.html.match(/data-inventory-pool-id="POOL-0001"/g)||[]).length,1);
  assert.doesNotMatch(view.html,/data-inventory-move-id="[ab]"/,'source items are not separately selectable stock');
  const after=(await request('/api/cashflow?date='+date,{cookie:admin.cookie})).json;assert.equal(after.cashSales,0);assert.equal(after.cashIn,before.cashIn-3500);assert.equal(after.cashOnHand,before.cashOnHand);
  const replay=structuredClone(current);replay._revision=restored._revision;
  const rejected=await request('/api/state',{method:'PUT',cookie:admin.cookie,body:replay});assert.equal(rejected.status,409);assert.match(rejected.json.error,/reversed liquidation/);
  assert.equal((await request('/api/state',{cookie:admin.cookie})).json.inventoryPools[0].remainingWeight,5);
  // Cancelling a receipt from the restored pool only removes that receipt.
  const today=new Intl.DateTimeFormat('en-CA',{timeZone:'Asia/Manila',year:'numeric',month:'2-digit',day:'2-digit'}).format(new Date(Date.now()-4*3600000));
  assert.equal((await request('/api/cashflow',{method:'PUT',cookie:admin.cookie,body:{date:today,operation:'set',amount:10000,note:'Synthetic opening cash'}})).status,200);
  const cancelled=await request('/api/cashflow/cancel-purchase',{method:'POST',cookie:admin.cookie,body:{compact:true,transactionId:'buy-a',date,revision:restored._revision,reason:'Seller cancelled'}});
  assert.equal(cancelled.status,200,JSON.stringify(cancelled.json));assert.equal(cancelled.json.cashReturned,1000);assert.deepEqual(cancelled.json.removedItemIds,['a']);
  assert.deepEqual(cancelled.json.inventoryPools[0].itemIds,['b']);assert.equal(cancelled.json.inventoryPools[0].karat,'22K');assert.equal(cancelled.json.inventoryPools[0].remainingCost,2000);
  const remaining=(await request('/api/state',{cookie:admin.cookie})).json;assert.deepEqual(remaining.stock.map(item=>item.id),['b']);assert.equal(remaining.stock[0].currentWeight,3);assert.equal(remaining.stock[0].cost,2000);
  assert.equal((await request('/api/cashflow?date='+today,{cookie:admin.cookie})).json.cashOnHand,11000);
 }finally{
  if(child){child.kill('SIGTERM');await new Promise(resolve=>{if(child.exitCode!==null||child.signalCode!==null)resolve();else child.once('exit',resolve);});}
  await rm(dir,{recursive:true,force:true});
 }
});
