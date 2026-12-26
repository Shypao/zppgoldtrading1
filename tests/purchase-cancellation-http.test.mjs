import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {mkdtemp,mkdir,copyFile,symlink,rm,realpath} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import path from 'node:path';
import net from 'node:net';
import test from 'node:test';

test('authenticated cancellation API updates inventory, cashflow and audit once in an isolated database',async()=>{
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
  assert.equal((await request('/api/cashflow',{method:'PUT',cookie:staff.cookie,body:{date:'2026-01-01',operation:'add',amount:100}})).status,403,'staff reversal does not grant manual cash adjustment access');
  const seed=admin.json.state;
  const recordedAt=new Date(Date.now()-60000).toISOString();
  const date=new Intl.DateTimeFormat('en-CA',{timeZone:'Asia/Manila',year:'numeric',month:'2-digit',day:'2-digit'}).format(new Date(new Date(recordedAt).getTime()-4*3600000));
  seed.stock=[{id:'test-buy-item',batchId:'test-buy',date,recordedAt,customerName:'Test seller',metal:'Gold',karat:'18K',itemType:'Scrap',status:'Available',netWeight:1,currentWeight:1,rate:500,payout:500,cost:500,paymentMethod:'Cash'}];
  const saved=await request('/api/state',{method:'PUT',cookie:admin.cookie,body:seed});assert.equal(saved.status,200);
  const configured=await request('/api/cashflow',{method:'PUT',cookie:admin.cookie,body:{date,operation:'set',amount:9500,note:'Balance after test buying'}});assert.equal(configured.status,200);
  const ledger=await request('/api/state',{cookie:admin.cookie});
  const body={transactionId:'test-buy',date,revision:ledger.json._revision,reason:'Seller not paid'};
  const stale=await request('/api/cashflow/cancel-purchase',{method:'POST',cookie:admin.cookie,body:{...body,revision:0}});assert.equal(stale.status,409);
  const result=await request('/api/cashflow/cancel-purchase',{method:'POST',cookie:admin.cookie,body});
  assert.equal(result.status,200,JSON.stringify(result.json));assert.equal(result.json.cashReturned,500);assert.equal(result.json.state.stock.length,0);
  const duplicate=await request('/api/cashflow/cancel-purchase',{method:'POST',cookie:admin.cookie,body});assert.equal(duplicate.status,409);
  const cash=await request('/api/cashflow?date='+date,{cookie:admin.cookie});
  assert.equal(cash.json.cashOnHand,10000);assert.equal(cash.json.totalPurchases,0);assert.equal(cash.json.purchaseCount,0);assert.equal(cash.json.cashPurchases,0);
  assert.equal(cash.json.transactions.length,1);assert.equal(cash.json.transactions[0].reverted,true);
  assert.equal(cash.json.adjustments.filter(item=>item.operation==='revert').length,1);
  const add=await request('/api/cashflow',{method:'PUT',cookie:admin.cookie,body:{date,operation:'add',amount:100,note:'After reversal'}});assert.equal(add.status,200);assert.equal(add.json.cashOnHand,10100);
  // The Purchase history path returns a small patch and targets one receipt,
  // even when another purchase has the same seller and calendar date.
  const historyState=(await request('/api/state',{cookie:admin.cookie})).json;
  const historyAt=new Date().toISOString();
  const historyDay=new Intl.DateTimeFormat('en-CA',{timeZone:'Asia/Manila',year:'numeric',month:'2-digit',day:'2-digit'}).format(new Date(Date.parse(historyAt)-4*3600000));
  const historyItem={date:'2026-01-01',recordedAt:historyAt,customerName:'Same seller',metal:'Silver',karat:'925',itemType:'Scrap',status:'Available',netWeight:1,currentWeight:1,rate:200,paymentMethod:'Cash'};
  historyState.stock=[{...historyItem,id:'reverse-a',batchId:'receipt-a',payout:200,cost:200},{...historyItem,id:'keep-b',batchId:'receipt-b',payout:300,cost:300}];
  assert.equal((await request('/api/state',{method:'PUT',cookie:admin.cookie,body:historyState})).status,200);
  const historyLedger=(await request('/api/state',{cookie:admin.cookie})).json;
  const staffHistory=await request('/api/state',{cookie:staff.cookie});assert.equal(staffHistory.status,200);
  assert.deepEqual(staffHistory.json.stock.map(item=>item.batchId),['receipt-a','receipt-b']);
  const historyCash=(await request('/api/cashflow?date='+historyDay,{cookie:admin.cookie})).json;
  const reverseBody={source:'purchase-history',compact:true,transactionId:'receipt-a',date:historyDay,revision:historyLedger._revision,reason:'Seller backed out'};
  const reversed=await request('/api/cashflow/cancel-purchase',{method:'POST',cookie:staff.cookie,body:{...reverseBody,createdBy:'Spoofed administrator'}});
  assert.equal(reversed.status,200,JSON.stringify(reversed.json));assert.equal(reversed.json.state,undefined);
  assert.deepEqual(reversed.json.removedItemIds,['reverse-a']);assert.equal(reversed.json.cashReturned,200);assert.equal(reversed.json.revision,historyLedger._revision+1);
  const remaining=(await request('/api/state',{cookie:admin.cookie})).json;
  assert.deepEqual(remaining.stock.map(item=>item.id),['keep-b']);
  const afterHistoryCash=(await request('/api/cashflow?date='+historyDay,{cookie:admin.cookie})).json;
  assert.equal(afterHistoryCash.cashOnHand,historyCash.cashOnHand+200);
  assert.equal(afterHistoryCash.adjustments.find(item=>item.id==='purchase_cancel:'+historyDay+':receipt-a').createdBy,staff.json.user.displayName,'reversal is attributed to the authenticated staff account');
  const noReason=await request('/api/cashflow/cancel-purchase',{method:'POST',cookie:staff.cookie,body:{...reverseBody,transactionId:'receipt-b',revision:remaining._revision,reason:''}});assert.equal(noReason.status,400);assert.match(noReason.json.error,/reason/);
  assert.equal((await request('/api/cashflow/cancel-purchase',{method:'POST',cookie:staff.cookie,body:reverseBody})).status,409);
  assert.equal((await request('/api/cashflow?date='+historyDay,{cookie:admin.cookie})).json.cashOnHand,afterHistoryCash.cashOnHand);
  // Retrying an old Confirm request cannot replay a receipt that was reversed.
  const retryPurchase={batchId:'retry-reversed',revision:remaining._revision,items:[{...historyItem,id:'retry-item',batchId:'retry-reversed',customerId:'',customerName:'',systemRate:200,payout:200,cost:200}]};
  const created=await request('/api/purchases',{method:'POST',cookie:admin.cookie,body:retryPurchase});assert.equal(created.status,200,JSON.stringify(created.json));
  const reversedRetry=await request('/api/cashflow/cancel-purchase',{method:'POST',cookie:admin.cookie,body:{compact:true,transactionId:'retry-reversed',date:historyDay,revision:created.json.revision,reason:'Incorrect receipt'}});assert.equal(reversedRetry.status,200);
  const replay=await request('/api/purchases',{method:'POST',cookie:admin.cookie,body:retryPurchase});assert.equal(replay.status,409);assert.match(replay.json.error,/reversed/);
  assert.deepEqual((await request('/api/state',{cookie:admin.cookie})).json.stock.map(item=>item.id),['keep-b']);
  const staleStaff=(await request('/api/state',{cookie:staff.cookie})).json;staleStaff.stock.push(created.json.items[0]);
  const reinsert=await request('/api/state',{method:'PUT',cookie:staff.cookie,body:staleStaff});assert.equal(reinsert.status,403);assert.match(reinsert.json.error,/reversed purchase/);
  assert.deepEqual((await request('/api/state',{cookie:admin.cookie})).json.stock.map(item=>item.id),['keep-b']);
  const linkedState=(await request('/api/state',{cookie:admin.cookie})).json;
  linkedState.stock[0].inventoryPoolId='staff-linked';linkedState.inventoryPools=[{id:'staff-linked',metal:'Silver',karat:'925',itemIds:['keep-b'],originalWeight:1,originalCost:300,remainingWeight:1,remainingCost:300,status:'ACTIVE',onHold:false}];
  assert.equal((await request('/api/state',{method:'PUT',cookie:admin.cookie,body:linkedState})).status,200);
  const linkedLedger=(await request('/api/state',{cookie:staff.cookie})).json;
  const linkedReverse=await request('/api/cashflow/cancel-purchase',{method:'POST',cookie:staff.cookie,body:{...reverseBody,transactionId:'receipt-b',revision:linkedLedger._revision}});
  assert.equal(linkedReverse.status,400);assert.match(linkedReverse.json.error,/linked/);
  assert.deepEqual((await request('/api/state',{cookie:admin.cookie})).json.stock.map(item=>item.id),['keep-b']);




 }finally{
  if(child){child.kill('SIGTERM');await new Promise(resolve=>{if(child.exitCode!==null||child.signalCode!==null)resolve();else child.once('exit',resolve);});}
  await rm(dir,{recursive:true,force:true});
 }
});
