import assert from 'node:assert/strict';import test from 'node:test';import {readFile} from 'node:fs/promises';import vm from 'node:vm';
async function harness(role='admin',{ok=true,pause=false,dependency=false}={}){
 const source=(await readFile(new URL('../public/app.js',import.meta.url),'utf8')).replace(/initializeAuth\(\);\s*$/,'');const elements={},requests=[],messages=[];let release;
 const waiting=new Promise(resolve=>{release=resolve;});
 const document={getElementById:id=>elements[id]||null,querySelectorAll:()=>[],createElement:()=>({addEventListener(){},querySelector:()=>({focus(){}}),remove(){delete elements[this.id];}}),body:{classList:{remove(){},add(){}},appendChild(element){elements[element.id]=element;}}};
 const context=vm.createContext({console,document,fetch:async(url,options)=>{requests.push({url,body:JSON.parse(options.body)});if(pause)await waiting;return {ok,status:ok?200:409,json:async()=>ok?{ok:true,revision:8,removedItemIds:['a1','a2'],cashReturned:500}:{error:dependency?'Purchase was NOT reversed. Return the linked items from LB-0001 to Inventory first. No cash was returned.':'The ledger changed',...(dependency?{liquidationDependencies:[{id:'LB-0001',type:'open'}]}:{})}};}});
 vm.runInContext(source+`\nseedEmptyLedger();ensureShape();currentUser={id:'viewer',role:${JSON.stringify(role)},displayName:'Staff viewer',permissions:[]};db._revision=7;
 const base={customerName:'Same seller',date:'2026-12-24',recordedAt:'2026-12-23T19:00:00.000Z',metal:'Gold',karat:'18K',itemType:'Scrap',status:'Available',currentWeight:1,netWeight:1,payout:250,cost:250,paymentMethod:'Cash'};
 db.stock=[{...base,id:'a1',batchId:'buy-a'},{...base,id:'a2',batchId:'buy-a',metal:'Silver',karat:'925'},{...base,id:'b',batchId:'buy-b',payout:900},{...base,id:'old',date:'2026-12-01',batchId:'buy-old'}];if(currentUser.role==='staff')db.stock.push({...base,id:'split-copy',batchId:'buy-a',inventorySplitFromId:'a1'});
 syncCashflow=async()=>{};render=()=>{};
 globalThis.api={anonymousTabs(){const previous=currentUser;currentUser=null;try{return allowedTabs();}finally{currentUser=previous;}},legacy(){db.stock[0].recordedAt=null;db.stock[1].recordedAt=null;},tabs:()=>allowedTabs(),history:renderPurchaseHistory,key:()=>purchaseSellerKey(db.stock[0]),seller(action){openPurchaseSellerAction({dataset:{purchaseSellerKey:purchaseSellerKey(db.stock[0])},focus(){}},action);},edit:openInventoryEdit,deleteInventory:deleteInventoryRecord,receipt:openPurchaseReceipt,reverse:openPurchaseHistoryReversal,pending:()=>pendingCashflowPurchaseCancellation,navigateDependency(){const previousGo=goTab,previousOpen=openLiquidationBatchEdit;const navigation={};goTab=id=>navigation.tab=id;openLiquidationBatchEdit=id=>navigation.batch=id;try{openPurchaseReversalDependency();}finally{goTab=previousGo;openLiquidationBatchEdit=previousOpen;}return navigation;},submit:submitCashflowPurchaseCancellation,state:()=>db,scope:()=>purchaseReceiptScope};`,context);
 context.toast=message=>messages.push(message);elements.cashflow_purchase_cancel_reason={value:'Seller backed out before payment'};
 return {api:context.api,elements,requests,messages,release};
}
test('staff can open Purchase history and print an exact receipt without edit or reversal access',async()=>{
 const {api,elements}=await harness('staff');
 assert.equal(api.anonymousTabs().length,0);assert.ok(api.tabs().some(tab=>tab.id==='purchases'));assert.equal(api.tabs().some(tab=>tab.id==='dashboard'),false);
 const html=api.history();assert.match(html,/openPurchaseSellerAction\(this,'receipt'\)/);
 assert.doesNotMatch(html,/openPurchaseSellerAction\(this,'edit'\)|openPurchaseSellerAction\(this,'reverse'\)|Download purchase CSV/);
 api.seller('receipt');const picker=elements.purchase_seller_items_modal.innerHTML;
 assert.match(picker,/Choose receipt to print/);assert.match(picker,/data-purchase-action-id="buy-a"/);assert.match(picker,/data-purchase-action-id="buy-b"/);assert.doesNotMatch(picker,/data-purchase-action-id="buy-old"/);
 api.receipt('buy-a');assert.deepEqual(Array.from(api.scope().itemIds),['a1','a2'],'synthetic split rows and other receipts are excluded');
 assert.match(elements.purchase_receipt_modal.innerHTML,/Direct thermal \(RawBT app\)|Print receipt/);
 api.reverse('buy-a');assert.equal(api.pending(),null,'staff cannot bypass the hidden reversal action');
});
test('Purchase history reversal uses one whole receipt and the original Manila cashflow day',async()=>{
 const {api,elements}=await harness();
 assert.match(api.history(),/openPurchaseSellerAction\(this,'reverse'\)/);
 api.seller('reverse');const picker=elements.purchase_seller_items_modal.innerHTML;
 assert.match(picker,/Choose transaction to reverse/);assert.match(picker,/data-purchase-action-id="buy-a"/);assert.match(picker,/data-purchase-action-id="buy-b"/);
 api.reverse('buy-a');assert.equal(api.pending().transactionId,'buy-a');assert.equal(api.pending().date,'2026-12-23');assert.equal(api.pending().compact,true);
 assert.match(elements.cashflow_purchase_cancel_modal.innerHTML,/Items<\/span><strong>2<\/strong>/);
 assert.match(elements.cashflow_purchase_cancel_modal.innerHTML,/Total purchase<\/span><strong>PHP 500<\/strong>/);
});
test('confirmed history reversal removes only the returned IDs and blocks repeat clicks',async()=>{
 const {api,requests,release}=await harness('admin',{pause:true});api.reverse('buy-a');
 const first=api.submit();await api.submit();assert.equal(requests.length,1);release();await first;
 assert.equal(requests[0].url,'/api/cashflow/cancel-purchase');assert.equal(requests[0].body.transactionId,'buy-a');assert.equal(requests[0].body.compact,true);
 assert.equal(api.state()._revision,8);assert.deepEqual(Array.from(api.state().stock,item=>item.id),['b','old']);
});
test('failed history reversal leaves the purchases and revision intact',async()=>{
 const {api,messages}=await harness('admin',{ok:false});api.reverse('buy-a');await api.submit();
 assert.equal(api.state().stock.length,4);assert.equal(api.state()._revision,7);assert.match(messages.at(-1),/ledger changed/i);
});

test('legacy receipts without recorded timestamps reverse against their saved purchase date',async()=>{const {api}=await harness();api.legacy();api.reverse('buy-a');assert.equal(api.pending().date,'2026-12-24');});


test('a blocked history reversal opens the linked liquidation without automatically returning stock or refunding cash',async()=>{
 const {api,elements,requests,messages}=await harness('admin',{ok:false,dependency:true});api.reverse('buy-a');elements.purchase_cancel_dependency={hidden:true,textContent:''};
 await api.submit();assert.match(messages.at(-1),/Purchase was NOT reversed/);assert.equal(elements.purchase_cancel_dependency.hidden,false);assert.equal(api.state().stock.length,4);assert.equal(api.state()._revision,7);
 const navigation=api.navigateDependency();assert.equal(navigation.tab,'liquidation');assert.equal(navigation.batch,'LB-0001');assert.equal(requests.length,1,'opening a dependency must never send a return or refund request');
});


test('Delete on an original purchase opens the audited receipt reversal instead of deleting inventory',async()=>{
 const {api,elements,requests}=await harness();api.edit('a1');assert.match(elements.admin_edit_modal.innerHTML,/reverseInventoryPurchase/);assert.match(elements.admin_edit_modal.innerHTML,/Reverse purchase/);
 await api.deleteInventory();assert.equal(elements.admin_edit_modal,undefined);assert.equal(api.pending().transactionId,'buy-a');assert.equal(api.state().stock.length,4);assert.equal(requests.length,0);assert.match(elements.cashflow_purchase_cancel_modal.innerHTML,/whole transaction/);assert.match(elements.cashflow_purchase_cancel_modal.innerHTML,/Items<\/span><strong>2<\/strong>/);
});

test('a recently liquidated Walk-in purchase still opens reversal with its original receipt and preserves the completed sale',async()=>{
 const {api,elements,requests}=await harness();const state=api.state();state.stock[0].customerName='';state.stock[0].status='Liquidated';state.stock[0].currentWeight=0;state.stock[0].cost=0;state.liquidations=[{id:'L-0066',lines:[{itemId:'a1',weight:1,costPortion:250}],cost:250,proceeds:300,paymentStatus:'Paid'}];
 api.edit('a1');await api.deleteInventory();assert.equal(api.pending().transactionId,'buy-a');assert.equal(state.stock.length,4);assert.equal(state.liquidations[0].id,'L-0066');assert.equal(requests.length,0);assert.ok(elements.cashflow_purchase_cancel_modal);
});
