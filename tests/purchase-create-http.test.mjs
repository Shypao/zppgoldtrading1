import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {mkdtemp,mkdir,copyFile,symlink,rm,realpath} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import path from 'node:path';
import net from 'node:net';
import test from 'node:test';

test('new purchase API writes only purchase records with atomic revision and retry protection',async()=>{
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
   return {status:response.status,json:await response.json(),cookie:response.headers.get('set-cookie')?.split(';')[0],timing:response.headers.get('server-timing')};
  };
  const admin=await request('/api/login?includeState=1',{method:'POST',body:{username:'admin',password:'Testing-cancel-admin'}});
  const staff=await request('/api/login',{method:'POST',body:{username:'staff',password:'Testing-cancel-staff'}});
  const initial=admin.json.state;
  const originalPricing=JSON.stringify(initial.pricing);
  const makePurchase=(suffix,revision=initial._revision)=>({revision,batchId:'buy-'+suffix,customer:{id:'cust-'+suffix,name:'Seller '+suffix,contact:'',notes:''},items:[{id:'stock-'+suffix,batchId:'buy-'+suffix,date:'2026-12-15',recordedAt:'2026-12-15T01:00:00.000Z',customerId:'cust-'+suffix,customerName:'Seller '+suffix,metal:'Gold',karat:'18K',itemType:'Scrap',status:'Available',netWeight:1,currentWeight:1,rate:1000,systemRate:1000,payout:1000,cost:1000,paymentMethod:'Cash',staff:'forged staff'}]});
  const post=(body,cookie=admin.cookie)=>request('/api/purchases',{method:'POST',cookie,body});
  assert.equal((await post(makePurchase('anonymous'),'')).status,401);
  const first=makePurchase('first');
  const saved=await post(first);assert.equal(saved.status,200,JSON.stringify(saved.json));
  assert.match(saved.timing,/setup;dur=[0-9.]+,body;dur=[0-9.]+,save;dur=[0-9.]+/);
  assert.equal(saved.json.revision,initial._revision+1);assert.equal(saved.json.items.length,1);
  assert.equal(saved.json.items[0].staff,'Administrator');
  assert.equal((await request('/api/state',{method:'PUT',cookie:admin.cookie,body:initial})).status,409,'stale full-ledger save cannot erase compact purchases');
  const replay=await post(first);assert.equal(replay.status,200);assert.deepEqual(replay.json,saved.json);
  assert.equal((await post({...first,items:[{...first.items[0],payout:5,cost:5}]})).status,409,'same batch ID cannot be reused for different purchase');
  assert.equal((await post(makePurchase('stale'))).status,409);
  let state=(await request('/api/state',{cookie:admin.cookie})).json;
  assert.equal(state.stock.length,1);assert.equal(state.customers.length,1);assert.equal(JSON.stringify(state.pricing),originalPricing);
  const invalid=makePurchase('invalid',state._revision);invalid.items[0].currentWeight=2;
  assert.equal((await post(invalid)).status,400);
  const duplicate=makePurchase('collision',state._revision);duplicate.items[0].id=first.items[0].id;
  assert.equal((await post(duplicate)).status,409,'ID collision rolls back new customer and revision');
  state=(await request('/api/state',{cookie:admin.cookie})).json;
  assert.equal(state._revision,saved.json.revision);assert.equal(state.customers.length,1);
  const locked=makePurchase('locked',state._revision);locked.items[0].rate=5;locked.items[0].rateOverridden=true;
  assert.equal((await post(locked,staff.cookie)).status,403);
  const badNumber=makePurchase('bad-number',state._revision);badNumber.items[0].rate=null;
  assert.equal((await post(badNumber)).status,400);
  const staffPurchase=makePurchase('staff',state._revision);
  staffPurchase.items[0].sourceRefiningBatchId='cannot-inject-linked-inventory';
  const staffSaved=await post(staffPurchase,staff.cookie);assert.equal(staffSaved.status,200,JSON.stringify(staffSaved.json));assert.equal(staffSaved.json.items[0].staff,'Sample Staff');assert.equal(staffSaved.json.items[0].sourceRefiningBatchId,undefined);
  const noAccess=await request('/api/users',{method:'POST',cookie:admin.cookie,body:{username:'no-buy',displayName:'No Buying Access',role:'staff',password:'Testing-denied-pass',permissions:[]}});assert.equal(noAccess.status,201);
  const deniedLogin=await request('/api/login',{method:'POST',body:{username:'no-buy',password:'Testing-denied-pass'}});
  assert.equal((await post(makePurchase('denied',staffSaved.json.revision),deniedLogin.cookie)).status,403);
  const simultaneous=await Promise.all([post(makePurchase('parallel-a',staffSaved.json.revision)),post(makePurchase('parallel-b',staffSaved.json.revision))]);
  assert.deepEqual(simultaneous.map(result=>result.status).sort(),[200,409]);
  state=(await request('/api/state',{cookie:admin.cookie})).json;
  assert.equal(state.stock.length,3);assert.equal(state.customers.length,3);assert.equal(state._revision,staffSaved.json.revision+1);
  assert.equal(state.stock.find(item=>item.id===first.items[0].id).payout,1000);
  const existingSeller=makePurchase('existing-seller',state._revision);existingSeller.customer=null;existingSeller.items[0].customerId=first.customer.id;existingSeller.items[0].customerName='user-entered spelling';
  const existingSaved=await post(existingSeller);assert.equal(existingSaved.status,200,JSON.stringify(existingSaved.json));assert.equal(existingSaved.json.items[0].customerName,first.customer.name);
  const existingReplay=await post(existingSeller);assert.deepEqual(existingReplay.json,existingSaved.json);
  state=(await request('/api/state',{cookie:admin.cookie})).json;
  assert.equal(state.customers.length,3);assert.equal(state.stock.length,4);
 }finally{
  if(child){child.kill('SIGTERM');await new Promise(resolve=>{if(child.exitCode!==null||child.signalCode!==null)resolve();else child.once('exit',resolve);});}
  await rm(dir,{recursive:true,force:true});
 }
});
