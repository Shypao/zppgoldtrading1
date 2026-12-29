import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import vm from 'node:vm';
import test from 'node:test';

async function harness(){
 const source=(await readFile(new URL('../public/app.js',import.meta.url),'utf8')).replace(/initializeAuth\(\);\s*$/,'');
 const elements={},requests=[],messages=[];let allowSave=false,pause=null,latest;
 const field=value=>({value,disabled:false,hidden:true,textContent:'',focus(){this.focused=true;}});
 for(const [id,value] of Object.entries({complete_batch_date:'2026-12-29',complete_batch_total:'1500',complete_batch_payment:'Paid',complete_batch_notes:'Keep this draft',cashflow_purchase_cancel_reason:'Seller backed out'}))elements[id]=field(value);
 for(const id of ['complete_batch_submit','liquidation_complete_error','liquidation_complete_refresh','purchase_cancel_error','purchase_cancel_refresh','cashflow_purchase_cancel_submit'])elements[id]=field('');
 const document={getElementById:id=>elements[id]||null,querySelectorAll:()=>[],body:{appendChild(el){elements[el.id]=el;}},createElement:()=>({dataset:{},addEventListener(){},querySelector:()=>({focus(){}}),remove(){delete elements[this.id];}})};
 const context=vm.createContext({console:{error(){}},document,location:{protocol:'https:'},fetch:async(url,options={})=>{
  requests.push({url,method:options.method||'GET',body:options.body?JSON.parse(options.body):null});
  if(options.method!=='PUT'&&url==='/api/state')return {ok:true,status:200,json:async()=>structuredClone(latest)};
  if(pause)await pause;
  if(url==='/api/liquidation-return'&&allowSave)return {ok:true,status:200,json:async()=>({ok:true,revision:4,stock:latest.stock.map(item=>({...item,currentWeight:item.netWeight,cost:item.payout,status:'Available'})),pools:latest.inventoryPools.map(pool=>({...pool,remainingWeight:pool.originalWeight,remainingCost:pool.originalCost,status:'ACTIVE'})),batch:null,removedBatchId:'LB-0001'})};
  return {ok:allowSave,status:allowSave?200:409,json:async()=>allowSave?{ok:true,revision:4,record:{id:'L-0001',batchId:'LB-0001'},stock:[],pools:[],removedBatchId:'LB-0001'}:{error:'The ledger changed in another session. Refresh and try again.'}};
 }});
 vm.runInContext(source+`
 seedEmptyLedger();currentUser={role:'admin',displayName:'Test admin'};db._revision=2;
 db.stock=[{id:'a',batchId:'buy-a',date:'2026-12-29',recordedAt:'2026-12-29T07:00:00Z',customerName:'Synthetic',metal:'Gold',karat:'18K',itemType:'Scrap',netWeight:2,currentWeight:0,payout:1000,cost:0,status:'Available',paymentMethod:'Cash',inventoryPoolId:'POOL-0001'}];
 db.inventoryPools=[{id:'POOL-0001',metal:'Gold',karat:'18K',itemIds:['a'],originalWeight:2,originalCost:1000,remainingWeight:0,remainingCost:0,status:'FULLY LIQUIDATED',onHold:false}];
 db.liquidationBatches=[{id:'LB-0001',name:'Synthetic pool',metal:'Gold',poolId:'POOL-0001',buyer:'Buyer',lines:[{itemId:'a',sourcePoolId:'POOL-0001',pooledAllocation:true,weight:2,cost:1000,previousStatus:'Available'}]}];
 render=()=>{};toast=message=>messages.push(message);
 globalThis.api={state:()=>db,pad(){db.pricingHistory=[{id:'unrelated-history',padding:'x'.repeat(5_000_000)}];},submit:()=>submitLiquidationBatch('LB-0001'),returnInventory:()=>returnLiquidationInventory('LB-0001'),open:()=>openCompleteLiquidationBatch('LB-0001'),refresh:()=>refreshTransactionDialog('liquidation_complete'),reverse:()=>openPurchaseHistoryReversal('buy-a'),cancel:submitCashflowPurchaseCancellation};`,Object.assign(context,{messages}));
 latest=structuredClone(context.api.state());latest._revision=3;context.api.open();
 return {api:context.api,elements,requests,messages,allow(){allowSave=true;},hold(){let release;pause=new Promise(resolve=>release=resolve);return release;}};
}

test('Record liquidation displays required-amount validation inside its dialog',async()=>{
 const h=await harness();h.elements.complete_batch_total.value='';await h.api.submit();
 assert.match(h.elements.liquidation_complete_error.textContent,/Enter the total PHP sold/);assert.equal(h.elements.liquidation_complete_error.hidden,false);assert.equal(h.elements.complete_batch_total.focused,true);assert.equal(h.requests.length,0);
});

test('failed Record liquidation exposes the actual conflict, unlocks its button and refreshes without replaying the save',async()=>{
 const h=await harness();await h.api.submit();
 assert.match(h.elements.liquidation_complete_error.textContent,/ledger changed/);assert.equal(h.elements.liquidation_complete_refresh.hidden,false);assert.equal(h.elements.complete_batch_submit.disabled,false);
 assert.equal(h.api.state().liquidations.length,0);assert.equal(h.api.state().liquidationBatches.length,1);assert.equal(h.api.state()._revision,2);
 await h.api.refresh();assert.equal(h.api.state()._revision,3);assert.equal(h.requests.filter(r=>r.method==='POST').length,1,'refresh must never replay a financial write');
 assert.equal(h.elements.complete_batch_total.value,'1500');assert.equal(h.elements.complete_batch_notes.value,'Keep this draft');
 h.allow();await h.api.submit();assert.equal(h.requests.at(-1).body.revision,3);assert.equal(h.api.state().liquidations.length,1);assert.equal(h.api.state().liquidationBatches.length,0);assert.equal(h.api.state()._revision,4);
});

test('Record liquidation accepts only one submit while its request is pending',async()=>{
 const h=await harness();h.allow();const release=h.hold();const first=h.api.submit();await h.api.submit();
 assert.equal(h.requests.length,1);assert.equal(h.elements.complete_batch_submit.disabled,true);release();await first;assert.equal(h.api.state().liquidations.length,1);
});

test('Reverse purchase displays reason validation and server rejection inside its dialog',async()=>{
 const h=await harness();h.api.reverse();h.elements.cashflow_purchase_cancel_reason.value='';await h.api.cancel();
 assert.match(h.elements.purchase_cancel_error.textContent,/Enter a reason/);assert.equal(h.requests.length,0);
 h.elements.cashflow_purchase_cancel_reason.value='Backout';await h.api.cancel();assert.match(h.elements.purchase_cancel_error.textContent,/ledger changed/);assert.equal(h.elements.purchase_cancel_refresh.hidden,false);assert.equal(h.elements.cashflow_purchase_cancel_submit.disabled,false);assert.equal(h.api.state().stock.length,1);
});


test('Record liquidation sends a small batch-only request even with a ledger above the deployment upload limit',async()=>{
 const h=await harness();h.api.pad();h.allow();assert.ok(JSON.stringify(h.api.state()).length>4_500_000);
 await h.api.submit();assert.equal(h.requests.length,1);assert.equal(h.requests[0].url,'/api/liquidation-complete');assert.ok(JSON.stringify(h.requests[0].body).length<1024);assert.equal(h.requests[0].body.stock,undefined);assert.equal(h.requests[0].body.pricingHistory,undefined);assert.equal(h.api.state().pricingHistory[0].padding.length,5_000_000);assert.equal(h.api.state().liquidations.length,1);
});


test('Return to Inventory sends a compact request and never performs a purchase refund',async()=>{
 const h=await harness();h.api.pad();h.allow();await h.api.returnInventory();assert.equal(h.requests.length,1);assert.equal(h.requests[0].url,'/api/liquidation-return');assert.ok(JSON.stringify(h.requests[0].body).length<512);assert.equal(h.api.state().stock[0].currentWeight,2);assert.equal(h.api.state().stock[0].cost,1000);assert.equal(h.api.state().inventoryPools[0].id,'POOL-0001');assert.equal(h.api.state().liquidations.length,0);assert.equal(h.api.state().pricingHistory[0].padding.length,5_000_000);
});
