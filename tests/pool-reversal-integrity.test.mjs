import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import test from 'node:test';

function check(code){
 const script=`import assert from 'node:assert/strict';
 import {DatabaseSync} from 'node:sqlite';
 import {prepareLiquidationReturn,liquidationReturnStatements,prepareLiquidationCompletion,liquidationCompletionStatements,prepareLiquidationReversal,liquidationReversalStatements,preparePurchaseCancellation,purchaseCancellationStatements,validateLedgerIntegrity,cashflowSales,cashflowRecordsWithCancellations,cashflowBalanceForSettingRecords} from './src/server.ts';
 const admin={role:'admin',displayName:'Admin'},date='2026-11-08',now=new Date(date+'T14:00:00Z');
 const source=(id,karat,weight,cost)=>({id,batchId:'buy-'+id,date,recordedAt:date+'T10:00:00Z',customerName:'Same seller',metal:'Gold',karat,itemType:'Scrap',status:'Available',inventoryPoolId:'POOL-0001',netWeight:weight,currentWeight:0,payout:cost,cost:0,paymentMethod:id==='a'?'Cash':'Bank'});
 const a=source('a','18K',2,1000),b=source('b','22K',3,2000);
 const pool={id:'POOL-0001',name:'Mixed purity pool',metal:'Gold',karat:'Mixed',itemIds:['a','b'],originalItems:[{itemId:'a',originalWeight:2,originalCost:1000},{itemId:'b',originalWeight:3,originalCost:2000}],originalWeight:5,originalCost:3000,remainingWeight:0,remainingCost:0,onHold:false,status:'FULLY LIQUIDATED'};
 const sale={id:'L-0001',date,metal:'Gold',poolId:pool.id,paymentStatus:'Paid',releasedWeight:5,cost:3000,proceeds:3500,margin:500,lines:[{itemId:'a',sourcePoolId:pool.id,pooledAllocation:true,previousStatus:'Available',weight:2,costPortion:1000},{itemId:'b',sourcePoolId:pool.id,pooledAllocation:true,previousStatus:'Available',weight:3,costPortion:2000}]};
 const state={_revision:3,stock:[a,b],inventoryPools:[pool],liquidations:[sale],customers:[],liquidationBatches:[],refiningBatches:[],retailSales:[],pricingHistory:[],pricing:null};
 const settings={days:{[date]:{balanceBase:10000,cashPaidBaseline:0,setAt:date+'T00:00:00Z',setBy:'Admin',adjustments:[]}}};
 ${code}`;
 const result=spawnSync(process.execPath,['--experimental-strip-types','--input-type=module','--eval',script],{cwd:new URL('..',import.meta.url),encoding:'utf8',env:{...process.env,ZPP_UPSTREAM_URL:'http://unused.invalid'}});
 assert.equal(result.status,0,result.stderr);
}

test('pooled liquidation reversal reconciles weight, cost, purity, identity and paid sales without mutating its input',()=>check(`
 validateLedgerIntegrity(state);const original=JSON.stringify(state);
 assert.equal(cashflowSales(state,date).cashSales,3500);
 const p=prepareLiquidationReversal(state,sale.id,'Buyer cancelled',admin);
 assert.equal(JSON.stringify(state),original);validateLedgerIntegrity(p.state);
 assert.equal(p.state.inventoryPools.length,1);const restored=p.state.inventoryPools[0];
 assert.equal(restored.id,pool.id);assert.equal(restored.karat,'Mixed');assert.equal(restored.remainingWeight,5);assert.equal(restored.remainingCost,3000);assert.equal(restored.status,'ACTIVE');
 assert.deepEqual(restored.itemIds,['a','b']);assert.equal(p.state.stock.reduce((sum,x)=>sum+x.currentWeight,0),5);assert.equal(p.state.stock.reduce((sum,x)=>sum+x.cost,0),3000);
 assert.equal(p.state.liquidations.length,0);assert.equal(cashflowSales(p.state,date).cashSales,0);
 assert.deepEqual(p.audit.record,sale);assert.equal(p.audit.reason,'Buyer cancelled');assert.equal(p.audit.createdBy,'Admin');
 assert.throws(()=>prepareLiquidationReversal(p.state,sale.id,'Again',admin),/already reversed/);
`));

test('pending and partial pooled liquidation reversal restores only allocated balance and retains other sales',()=>check(`
 a.currentWeight=1;a.cost=500;pool.remainingWeight=1;pool.remainingCost=500;pool.status='PARTIALLY LIQUIDATED';
 sale.paymentStatus='Pending';sale.releasedWeight=4;sale.cost=2500;sale.lines[0].weight=1;sale.lines[0].costPortion=500;
 assert.equal(cashflowSales(state,date).cashSales,0);
 const p=prepareLiquidationReversal(state,sale.id,'Unpaid sale',admin);assert.equal(p.pools[0].remainingWeight,5);assert.equal(p.pools[0].remainingCost,3000);assert.equal(cashflowSales(p.state,date).cashSales,0);
 // Reversing one partial sale must not reverse another sale or its financial entry.
 a.currentWeight=0;a.cost=0;pool.remainingWeight=0;pool.remainingCost=0;
 state.liquidations.push({...sale,id:'L-0002',paymentStatus:'Paid',releasedWeight:1,cost:500,proceeds:600,lines:[{...sale.lines[0],weight:1,costPortion:500}]});
 const q=prepareLiquidationReversal(state,sale.id,'One sale only',admin);assert.equal(q.pools[0].remainingWeight,4);assert.equal(q.pools[0].remainingCost,2500);assert.equal(q.state.liquidations.length,1);assert.equal(cashflowSales(q.state,date).cashSales,600);
`));

test('reversal rejects unauthorized users, missing reasons, invalid allocations and downstream changes',()=>check(`
 assert.throws(()=>prepareLiquidationReversal(state,sale.id,'Reason',{...admin,role:'staff'}),/Administrator/);
 assert.throws(()=>prepareLiquidationReversal(state,sale.id,' ',admin),/reason/);
 sale.lines[0].weight=20;assert.throws(()=>prepareLiquidationReversal(state,sale.id,'Reason',admin),/reconcile|exceeds/);sale.lines[0].weight=2;
 state.stock.push({...a,id:'split',inventorySplitFromId:'a'});assert.throws(()=>prepareLiquidationReversal(state,sale.id,'Reason',admin),/downstream/);state.stock.pop();
 a.inventoryPoolId='POOL-OTHER';assert.throws(()=>prepareLiquidationReversal(state,sale.id,'Reason',admin),/pool changes/);
`));

test('purchase cancellation after pool reversal removes only its receipt, preserving the unrelated member and noncash balance',()=>check(`
 assert.throws(()=>preparePurchaseCancellation(state,settings,'buy-a',date,'Backout',admin,now),/Reverse linked liquidation/);
 const restored=prepareLiquidationReversal(state,sale.id,'Undo sale',admin).state;
 const p=preparePurchaseCancellation(restored,settings,'buy-a',date,'Seller backed out',admin,now);validateLedgerIntegrity(p.state);
 assert.deepEqual(p.state.stock.map(x=>x.id),['b']);assert.equal(p.state.stock[0].currentWeight,3);assert.equal(p.state.stock[0].cost,2000);assert.equal(p.state.stock[0].inventoryPoolId,pool.id);
 assert.deepEqual(p.state.inventoryPools[0].itemIds,['b']);assert.equal(p.state.inventoryPools[0].remainingWeight,3);assert.equal(p.state.inventoryPools[0].remainingCost,2000);assert.equal(p.cancellation.cashReturned,1000);assert.deepEqual(p.cancellation.poolSnapshots,[restored.inventoryPools[0]]);
 const records=cashflowRecordsWithCancellations(p.state.stock,[p.cancellation]);assert.equal(cashflowBalanceForSettingRecords(records,date,p.settings.days[date]),10000);
 const bank=preparePurchaseCancellation(p.state,p.settings,'buy-b',date,'Bank transfer cancelled',admin,now,[p.cancellation]);validateLedgerIntegrity(bank.state);assert.equal(bank.cancellation.cashReturned,0);assert.equal(bank.state.inventoryPools.length,0);assert.equal(bank.cancellation.poolSnapshots[0].id,pool.id);
 const after=cashflowRecordsWithCancellations(bank.state.stock,[p.cancellation,bank.cancellation]);assert.equal(cashflowBalanceForSettingRecords(after,date,bank.settings.days[date]),10000);
`));

test('SQLite liquidation reversal rolls back all writes on a stale revision, duplicate audit or mid-write failure',()=>check(`
 const p=prepareLiquidationReversal(state,sale.id,'Buyer cancelled',admin);
 const database=new DatabaseSync(':memory:');database.exec('CREATE TABLE settings(key TEXT PRIMARY KEY,value TEXT NOT NULL);CREATE TABLE inventory(id TEXT PRIMARY KEY,data TEXT NOT NULL);CREATE TABLE inventory_pools(id TEXT PRIMARY KEY,data TEXT NOT NULL);CREATE TABLE liquidations(id TEXT PRIMARY KEY,data TEXT NOT NULL)');
 database.prepare('INSERT INTO settings VALUES (?,?)').run('ledger_revision','3');
 for(const item of state.stock)database.prepare('INSERT INTO inventory VALUES (?,?)').run(item.id,JSON.stringify(item));
 database.prepare('INSERT INTO inventory_pools VALUES (?,?)').run(pool.id,JSON.stringify(pool));database.prepare('INSERT INTO liquidations VALUES (?,?)').run(sale.id,JSON.stringify(sale));
 const execute=(statements)=>{database.exec('BEGIN IMMEDIATE');try{for(const st of statements)database.prepare(st.sql).run(...(st.args||[]));database.exec('COMMIT');return true;}catch{database.exec('ROLLBACK');return false;}};
 const statements=liquidationReversalStatements(state,p);
 database.prepare("UPDATE settings SET value='4' WHERE key='ledger_revision'").run();assert.equal(execute(statements),false);
 database.prepare("UPDATE settings SET value='3' WHERE key='ledger_revision'").run();
 assert.equal(execute([...statements.slice(0,3),{sql:'INSERT INTO missing_table VALUES (1)'},...statements.slice(3)]),false);
 assert.equal(database.prepare('SELECT COUNT(*) AS n FROM liquidations').get().n,1);assert.equal(JSON.parse(database.prepare("SELECT data FROM inventory WHERE id='a'").get().data).currentWeight,0);assert.equal(database.prepare("SELECT COUNT(*) AS n FROM settings WHERE key GLOB 'liquidation_reversal:*'").get().n,0);
 assert.equal(execute(statements),true);assert.equal(execute(statements),false);
 assert.equal(database.prepare('SELECT COUNT(*) AS n FROM liquidations').get().n,0);assert.equal(JSON.parse(database.prepare('SELECT data FROM inventory_pools').get().data).remainingCost,3000);
 assert.deepEqual(JSON.parse(database.prepare("SELECT value FROM settings WHERE key='liquidation_reversal:L-0001'").get().value).record,sale);
`));

test('full pooled cost override reversal restores acquisition basis and archives the overridden sale cost',()=>check(`
 sale.cost=4000;sale.lines[0].costPortion=1500;sale.lines[1].costPortion=2500;sale.lines.forEach(line=>line.costBasisOverridden=true);
 const p=prepareLiquidationReversal(state,sale.id,'Revert revalued sale',admin);validateLedgerIntegrity(p.state);
 assert.equal(p.pools[0].remainingCost,3000);assert.deepEqual(p.stock.map(item=>item.cost),[1000,2000]);assert.equal(p.audit.record.cost,4000);
`));

test('standalone full cost override and partial allocation reversals preserve their carrying balances',()=>check(`
 state.inventoryPools=[];state.stock=[a];delete a.inventoryPoolId;a.status='Liquidated';
 sale.poolId=null;sale.releasedWeight=2;sale.cost=1500;sale.lines=[{itemId:'a',weight:2,costPortion:1500,costBasisOverridden:true,originalCost:1000}];
 const full=prepareLiquidationReversal(state,sale.id,'Revert override',admin);assert.equal(full.stock[0].cost,1000);
 a.status='Available';a.currentWeight=1;a.cost=500;sale.releasedWeight=1;sale.cost=500;sale.lines=[{itemId:'a',weight:1,costPortion:500,pooledAllocation:true,partialAllocation:true}];
 const partial=prepareLiquidationReversal(state,sale.id,'Revert partial',admin);assert.equal(partial.stock[0].currentWeight,2);assert.equal(partial.stock[0].cost,1000);
`));


test('reversing proportional pool allocations restores component acquisition shares before receipt cancellation',()=>check(`
 sale.lines[0].costPortion=1200;sale.lines[1].costPortion=1800;
 const p=prepareLiquidationReversal(state,sale.id,'Undo pooled sale',admin);assert.deepEqual(p.stock.map(item=>item.cost),[1000,2000]);
 const cancelled=preparePurchaseCancellation(p.state,settings,'buy-a',date,'Seller backout',admin,now);validateLedgerIntegrity(cancelled.state);assert.equal(cancelled.state.inventoryPools[0].remainingCost,2000);assert.equal(cancelled.state.stock[0].cost,2000);
`));


test('compact completion reserves reversed sale IDs and atomically commits or rolls back the entire batch',()=>check(`
 state.liquidations=[];state.liquidationBatches=[{id:'LB-0001',metal:'Gold',poolId:pool.id,buyer:'Buyer',lines:sale.lines.map(line=>({...line,cost:line.costPortion}))}];
 const body={operationId:'complete_atomic_test',batchId:'LB-0001',revision:3,date,totalSold:3500,paymentStatus:'Paid'};
 const p=prepareLiquidationCompletion(state,body,admin,['L-0099']);assert.equal(p.result.record.id,'L-0100');assert.equal(p.result.record.itemCount,1);assert.equal(p.result.record.cost,3000);assert.equal(cashflowSales(p.state,date).cashSales,3500);assert.equal(state.liquidationBatches.length,1);
 const database=new DatabaseSync(':memory:');database.exec('CREATE TABLE settings(key TEXT PRIMARY KEY,value TEXT NOT NULL);CREATE TABLE inventory(id TEXT PRIMARY KEY,data TEXT NOT NULL);CREATE TABLE inventory_pools(id TEXT PRIMARY KEY,data TEXT NOT NULL);CREATE TABLE liquidation_batches(id TEXT PRIMARY KEY,data TEXT NOT NULL);CREATE TABLE liquidations(id TEXT PRIMARY KEY,data TEXT NOT NULL)');
 database.prepare('INSERT INTO settings VALUES (?,?)').run('ledger_revision','3');for(const item of state.stock)database.prepare('INSERT INTO inventory VALUES (?,?)').run(item.id,JSON.stringify(item));database.prepare('INSERT INTO inventory_pools VALUES (?,?)').run(pool.id,JSON.stringify(pool));database.prepare('INSERT INTO liquidation_batches VALUES (?,?)').run('LB-0001',JSON.stringify(state.liquidationBatches[0]));
 const execute=statements=>{database.exec('BEGIN IMMEDIATE');try{for(const st of statements)database.prepare(st.sql).run(...(st.args||[]));database.exec('COMMIT');return true;}catch{database.exec('ROLLBACK');return false;}};
 const statements=liquidationCompletionStatements(state,p);
 assert.equal(execute([...statements,{sql:'INSERT INTO absent_table VALUES (1)'}]),false);assert.equal(database.prepare('SELECT COUNT(*) AS n FROM liquidation_batches').get().n,1);assert.equal(database.prepare('SELECT COUNT(*) AS n FROM liquidations').get().n,0);assert.equal(database.prepare("SELECT COUNT(*) AS n FROM settings WHERE key GLOB 'liquidation_completion:*'").get().n,0);
 database.prepare("UPDATE settings SET value='4' WHERE key='ledger_revision'").run();assert.equal(execute(statements),false);database.prepare("UPDATE settings SET value='3' WHERE key='ledger_revision'").run();assert.equal(execute(statements),true);assert.equal(execute(statements),false);assert.equal(database.prepare('SELECT COUNT(*) AS n FROM liquidation_batches').get().n,0);assert.equal(database.prepare('SELECT COUNT(*) AS n FROM liquidations').get().n,1);assert.equal(JSON.parse(database.prepare("SELECT value FROM settings WHERE key='liquidation_completion:complete_atomic_test'").get().value).sourceBatch.id,'LB-0001');
`));

test('small sale proceeds are allocated without negative rounding lines',()=>check(`
 state.liquidations=[];state.liquidationBatches=[{id:'LB-0001',metal:'Gold',poolId:pool.id,buyer:'Buyer',lines:sale.lines.map(line=>({...line,cost:line.costPortion}))}];
 const p=prepareLiquidationCompletion(state,{operationId:'complete_rounding_test',batchId:'LB-0001',revision:3,date,totalSold:.01,paymentStatus:'Pending'},admin);
 assert.equal(p.result.record.lines.reduce((sum,line)=>sum+line.proceeds,0),.01);assert.equal(p.result.record.lines.every(line=>line.proceeds>=0),true);
`));


test('open-batch return is atomic, preserves one pool and does not touch sale or cashflow records',()=>check(`
 state.liquidations=[];state.liquidationBatches=[{id:'LB-0001',metal:'Gold',poolId:pool.id,buyer:'Buyer',lines:sale.lines.map(line=>({...line,cost:line.costPortion}))}];
 const p=prepareLiquidationReturn(state,{operationId:'return_atomic_test',batchId:'LB-0001',revision:3},admin);assert.equal(p.result.pools.length,1);assert.equal(p.result.pools[0].id,pool.id);assert.equal(p.result.pools[0].remainingCost,3000);assert.equal(p.result.pools[0].remainingWeight,5);assert.equal(p.state.liquidations.length,0);
 const database=new DatabaseSync(':memory:');database.exec('CREATE TABLE settings(key TEXT PRIMARY KEY,value TEXT NOT NULL);CREATE TABLE inventory(id TEXT PRIMARY KEY,data TEXT NOT NULL);CREATE TABLE inventory_pools(id TEXT PRIMARY KEY,data TEXT NOT NULL);CREATE TABLE liquidation_batches(id TEXT PRIMARY KEY,data TEXT NOT NULL)');
 database.prepare('INSERT INTO settings VALUES (?,?)').run('ledger_revision','3');database.prepare('INSERT INTO settings VALUES (?,?)').run('cashflow','unchanged');for(const item of state.stock)database.prepare('INSERT INTO inventory VALUES (?,?)').run(item.id,JSON.stringify(item));database.prepare('INSERT INTO inventory_pools VALUES (?,?)').run(pool.id,JSON.stringify(pool));database.prepare('INSERT INTO liquidation_batches VALUES (?,?)').run('LB-0001',JSON.stringify(state.liquidationBatches[0]));
 const execute=statements=>{database.exec('BEGIN IMMEDIATE');try{for(const st of statements)database.prepare(st.sql).run(...(st.args||[]));database.exec('COMMIT');return true;}catch{database.exec('ROLLBACK');return false;}};const statements=liquidationReturnStatements(state,p);
 assert.equal(execute([...statements,{sql:'INSERT INTO absent_table VALUES (1)'}]),false);assert.equal(JSON.parse(database.prepare('SELECT data FROM inventory_pools').get().data).remainingWeight,0);assert.equal(database.prepare('SELECT COUNT(*) AS n FROM liquidation_batches').get().n,1);assert.equal(database.prepare("SELECT COUNT(*) AS n FROM settings WHERE key GLOB 'liquidation_return:*'").get().n,0);
 assert.equal(execute(statements),true);assert.equal(execute(statements),false);assert.equal(JSON.parse(database.prepare('SELECT data FROM inventory_pools').get().data).remainingWeight,5);assert.equal(database.prepare("SELECT value FROM settings WHERE key='cashflow'").get().value,'unchanged');
`));


test('returning from a mixed batch leaves unrelated stock committed and clears stale pool metadata',()=>check(`
 state.liquidations=[];state.stock.push({id:'unrelated',batchId:'buy-unrelated',metal:'Gold',karat:'18K',itemType:'Scrap',netWeight:1,currentWeight:1,payout:50,cost:50,status:'For Liquidation',liquidationBatchId:'LB-0001'});
 state.liquidationBatches=[{id:'LB-0001',name:'Pool and individual',metal:'Gold',poolId:pool.id,buyer:'Buyer',lines:[...sale.lines.map(line=>({...line,cost:line.costPortion})),{itemId:'unrelated',previousStatus:'Available',weight:1,cost:50}]}];
 const single=prepareLiquidationReturn(state,{operationId:'return_single_mixed',batchId:'LB-0001',itemId:'unrelated',revision:3},admin);assert.deepEqual(single.result.stock.map(item=>item.id),['unrelated']);assert.equal(single.result.batch.lines.length,2);assert.equal(single.state.inventoryPools[0].remainingWeight,0);
 const pooled=prepareLiquidationReturn(state,{operationId:'return_pool_mixed',batchId:'LB-0001',itemId:'a',revision:3},admin);assert.equal(pooled.result.pools[0].remainingWeight,5);assert.deepEqual(pooled.result.batch.lines.map(line=>line.itemId),['unrelated']);assert.equal(pooled.result.batch.poolId,undefined);assert.equal(pooled.result.batch.originalPoolId,pool.id);assert.equal(pooled.state.stock.find(item=>item.id==='unrelated').status,'For Liquidation');
 const cancelled=preparePurchaseCancellation(pooled.state,settings,'buy-a',date,'Backout',admin,now);validateLedgerIntegrity(cancelled.state);assert.equal(cancelled.state.stock.find(item=>item.id==='unrelated').status,'For Liquidation');assert.equal(cancelled.cancellation.cashReturned,1000);
`));


test('a liquidated Walk-in purchase must reverse its sale before its audited cash refund',()=>check(`
 state.inventoryPools=[];state.stock=[a];delete a.inventoryPoolId;a.customerName='';a.status='Liquidated';sale.poolId=null;sale.releasedWeight=2;sale.cost=1000;sale.proceeds=1200;sale.lines=[{itemId:'a',weight:2,costPortion:1000,previousStatus:'Available'}];
 let dependency;try{preparePurchaseCancellation(state,settings,'buy-a',date,'Incorrect Walk-in purchase',admin,now);}catch(error){dependency=error;}
 assert.match(dependency.message,/Reverse linked liquidation L-0001/);assert.equal(dependency.dependencies[0].type,'recorded');assert.equal(state.stock.length,1);assert.equal(cashflowSales(state,date).cashSales,1200);
 const reversed=prepareLiquidationReversal(state,sale.id,'Incorrect Walk-in sale',admin);assert.equal(reversed.stock[0].currentWeight,2);assert.equal(reversed.stock[0].cost,1000);assert.equal(cashflowSales(reversed.state,date).cashSales,0);
 const cancelled=preparePurchaseCancellation(reversed.state,settings,'buy-a',date,'Seller backed out',admin,now);assert.equal(cancelled.state.stock.length,0);assert.equal(cancelled.cancellation.cashReturned,1000);assert.equal(cancelled.cancellation.items[0].customerName,'');assert.equal(cancelled.cancellation.reason,'Seller backed out');const records=cashflowRecordsWithCancellations(cancelled.state.stock,[cancelled.cancellation]);assert.equal(cashflowBalanceForSettingRecords(records,date,cancelled.settings.days[date]),10000);
`));
