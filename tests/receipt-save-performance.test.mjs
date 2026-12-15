import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import vm from 'node:vm';

async function receiptFlow() {
  const source=(await readFile(new URL('../public/app.js',import.meta.url),'utf8')).replace(/initializeAuth\(\);\s*$/,'');
  const events=[],frames=[],timers=[];
  let finishSave;
  const saved=new Promise(resolve=>{finishSave=resolve;});
  const context=vm.createContext({console,events,saved,clearTimeout(){},document:{getElementById(){return {value:''};}},requestAnimationFrame:fn=>frames.push(fn),setTimeout:fn=>timers.push(fn)});
  vm.runInContext(`${source}
    seedEmptyLedger();ensureShape();currentUser={displayName:'Admin',role:'admin'};
    purchaseBatch=[{metal:'Gold',karat:'24K',itemType:'Scrap',netWeight:1,currentWeight:1,payout:8500,rate:8500}];
    captureBuyingDraftForm=()=>{};purchaseCustomer=()=>({id:'',name:''});
    savePurchase=async()=>{events.push('saving');return await saved;};
    closePurchaseSummary=()=>{};clearBuyingDraft=async()=>{};saveBuyingDraft=async()=>{};
    openPurchaseReceipt=()=>events.push('receipt');render=()=>events.push('render');syncCashflow=async()=>events.push('cashflow');toast=()=>{};
    globalThis.commit=commitPurchaseBatch;globalThis.snapshot=()=>({stock:db.stock.length,draft:purchaseBatch.length});`,context);
  return {context,events,finishSave,frames,timers};
}

test('receipt waits for successful persistence, then paints ahead of the form rebuild',async()=>{
  const {context,events,finishSave,frames,timers}=await receiptFlow();
  const trigger={textContent:'Confirm & view receipt'};
  const commit=context.commit(true,trigger);
  assert.equal(trigger.textContent,'Saving purchase…');
  await context.commit(true,trigger);
  assert.deepEqual(events,['saving']);
  finishSave(true);await commit;
  assert.deepEqual(events,['saving','receipt']);
  assert.equal(trigger.textContent,'Confirm & view receipt');
  frames.shift()();timers.shift()();
  assert.deepEqual(events,['saving','receipt','render','cashflow']);
});

test('failed purchase save never opens a receipt and preserves the draft',async()=>{
  const {context,events,finishSave}=await receiptFlow();
  const commit=context.commit(true);finishSave(false);await commit;
  assert.deepEqual(events,['saving']);
  assert.equal(context.snapshot().stock,0);
  assert.equal(context.snapshot().draft,1);
});

test('purchase confirmation uploads only new receipt records even with a large existing ledger',async()=>{
  const source=(await readFile(new URL('../public/app.js',import.meta.url),'utf8')).replace(/initializeAuth\(\);\s*$/,'');
  const requests=[],events=[];
  const context=vm.createContext({console,clearTimeout(){},location:{protocol:'https:'},document:{getElementById(){return {value:''};}},
    requestAnimationFrame:()=>{},setTimeout:()=>{},
    fetch:async(url,options)=>{const body=JSON.parse(options.body);requests.push({url,body,size:options.body.length});
      return {ok:true,status:200,json:async()=>({ok:true,batchId:body.batchId,revision:body.revision+1,items:body.items,customer:body.customer})};}});
  vm.runInContext(`${source}
    seedEmptyLedger();ensureShape();db._revision=7;currentUser={id:'admin-test',displayName:'Admin',role:'admin'};
    db.stock=Array.from({length:5000},(_,i)=>({id:'old-'+i,metal:'Silver',customerName:'Old seller '+i,remarks:'Old history '.repeat(20)}));
    purchaseBatch=[{id:'line-new',metal:'Gold',karat:'24K',itemType:'Scrap',netWeight:1,currentWeight:1,payout:8500,rate:8500,systemRate:8500}];
    captureBuyingDraftForm=()=>{};purchaseCustomer=()=>({id:'',name:'New Seller',isNew:true});
    closePurchaseSummary=()=>{};clearBuyingDraft=async()=>{};saveBuyingDraft=async()=>{};openPurchaseReceipt=()=>{};toast=()=>{};
    globalThis.commit=commitPurchaseBatch;globalThis.snapshot=()=>({stock:db.stock.length,revision:db._revision,customers:db.customers.length});`,context);
  await context.commit(true);
  assert.equal(requests.length,1);assert.equal(requests[0].url,'/api/purchases');
  assert.equal(requests[0].body.items.length,1);assert.equal(requests[0].body.customer.name,'New Seller');
  assert.equal(requests[0].body.revision,7);assert.ok(requests[0].size<3000);
  assert.equal(JSON.stringify(requests).includes('old-4999'),false);
  assert.equal(context.snapshot().stock,5001);assert.equal(context.snapshot().customers,1);assert.equal(context.snapshot().revision,8);
});

test('a recovered payout keeps its receipt and line identities when edited after a lost acknowledgement',async()=>{
  const source=(await readFile(new URL('../public/app.js',import.meta.url),'utf8')).replace(/initializeAuth\(\);\s*$/,'');
  const requests=[];
  const context=vm.createContext({console:{error(){}},clearTimeout(){},location:{protocol:'https:'},document:{getElementById(){return {value:''};}},
    fetch:async(url,options)=>{if(url!=='/api/purchases')return {ok:true,json:async()=>({})};requests.push(JSON.parse(options.body));throw new Error('Acknowledgement lost');}});
  vm.runInContext(`${source}
    seedEmptyLedger();ensureShape();db._revision=0;currentUser={id:'admin',displayName:'Admin',role:'admin'};
    buyingDraftForm={purchaseReceiptId:'buy-persisted-draft'};
    purchaseBatch=['line-first','line-second'].map(id=>({id,metal:'Gold',karat:'24K',itemType:'Scrap',netWeight:1,currentWeight:1,payout:100,rate:100,systemRate:100}));
    captureBuyingDraftForm=()=>{};purchaseCustomer=()=>({id:'',name:'',isNew:false});toast=()=>{};
    globalThis.commit=commitPurchaseBatch;globalThis.recoverAndEdit=()=>{pendingPurchaseCommit=null;db._revision=1;purchaseBatch.shift();};`,context);
  await context.commit(true);context.recoverAndEdit();await context.commit(true);
  assert.equal(requests.length,2);assert.equal(requests[0].batchId,'buy-persisted-draft');
  assert.equal(requests[1].batchId,requests[0].batchId);
  assert.equal(requests[1].items[0].id,requests[0].items[1].id,'removing a line cannot assign a new ID to a saved item');
});
