import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import vm from 'node:vm';

async function loadLiquidationFixture() {
  const source = (await readFile(new URL('../public/app.js', import.meta.url), 'utf8'))
    .replace(/initializeAuth\(\);\s*$/, '');
  const context = vm.createContext({ console,document:{getElementById:()=>null} });
  vm.runInContext(`${source}
    currentUser={id:'admin',role:'admin'};
    seedEmptyLedger();ensureShape();
    db.stock=Array.from({length:5000},(_,index)=>({
      id:'stock-'+index,metal:'Gold',karat:index%4<2?'24K':'18K',
      date:'2026-12-15',itemType:'Jewelry',customerName:'Seller '+index
    }));
    const linesFor=index=>Array.from({length:4},(_,line)=>({
      itemId:'stock-'+(index*4+line),sourcePoolId:'pool-'+index,
      pooledAllocation:true,weight:line+1,cost:(line+1)*100
    }));
    db.liquidationBatches=Array.from({length:20},(_,index)=>({
      id:'LB-'+index,name:'Batch '+index,buyer:'Buyer '+index,metal:'Gold',
      createdAt:'2026-12-15T05:00:00Z',lines:linesFor(index)
    }));
    db.liquidations=Array.from({length:80},(_,index)=>({
      id:'L-'+index,date:'2026-12-15',buyer:'Buyer '+index,metal:'Gold',
      paymentStatus:index%2?'Pending':'Partially Paid',releasedWeight:10,
      proceeds:2000,cost:1000,lines:linesFor(index)
    }));
    let stockMapCalls=0;
    const stockMap=db.stock.map;
    db.stock.map=function(...args){stockMapCalls++;return stockMap.apply(this,args);};
    let rendered='';render=()=>{rendered=renderLiquidation();};
    globalThis.api={
      changePage(kind,delta){changeLiquidationPage(kind,delta);return rendered;},
      selectBatch(id,checked){toggleLiquidationBatchMergeSelection(id,checked);return rendered;},
      retainFirstPayment(){db.liquidations=db.liquidations.slice(0,1);},
      retainFirstBatch(){db.liquidationBatches=db.liquidationBatches.slice(0,1);},
      render(){stockMapCalls=0;const html=renderLiquidation();return {html,stockMapCalls};},
      changeFirstWeight(){db.liquidationBatches[0].lines[0].weight=11;}
    };`, context);
  return context.api;
}

test('liquidation rendering shares one stock lookup across batches and pending payments', async () => {
  const api = await loadLiquidationFixture();
  const { html, stockMapCalls } = api.render();
  assert.equal(stockMapCalls, 1);
  assert.equal((html.match(/class="block liquidation-batch-card /g) || []).length, 10);
  assert.equal((html.match(/class="liquidation-pending-payment"/g) || []).length, 10);
  assert.match(html, /Items in transit<\/small><strong>40<\/strong>/);
  assert.match(html, /Total weight<\/small><strong>200\.00 g<\/strong>/);
  assert.match(html, /Total carrying cost<\/small><strong>PHP 20,000<\/strong>/);
  assert.match(html, /Gold total · 10\.00 g/);
  assert.match(html, /24K · 3\.00 g/);
  assert.match(html, /18K · 7\.00 g/);
  assert.equal((html.match(/<span>Items<\/span><strong>2<\/strong>/g) || []).length, 10);
});

test('a new liquidation render recalculates changed allocation weights', async () => {
  const api = await loadLiquidationFixture();
  const first = api.render();
  api.changeFirstWeight();
  const next = api.render();
  assert.equal(next.stockMapCalls, 1);
  assert.match(first.html, /Total weight<\/small><strong>200\.00 g<\/strong>/);
  assert.match(next.html, /Total weight<\/small><strong>210\.00 g<\/strong>/);
  assert.match(next.html, /Gold total · 20\.00 g/);
  assert.match(next.html, /24K · 13\.00 g/);
  assert.match(next.html, /18K · 7\.00 g/);
});


test('liquidation pages keep complete totals, newest order and selections across pages',async()=>{
  const api=await loadLiquidationFixture();
  const first=api.render().html;
  assert.match(first,/Open batches<\/small><strong>20<\/strong>/);
  assert.match(first,/Page 1 of 2 · 20 batches/);
  assert.match(first,/Page 1 of 8 · 80 sales/);
  assert.match(first,/openLiquidationBatchEdit\('LB-0'\)/);
  assert.doesNotMatch(first,/openLiquidationBatchEdit\('LB-10'\)/);
  api.selectBatch('LB-0',true);
  const second=api.changePage('batches',1);
  assert.match(second,/openLiquidationBatchEdit\('LB-10'\)/);
  assert.doesNotMatch(second,/openLiquidationBatchEdit\('LB-0'\)/);
  assert.match(second,/Total carrying cost<\/small><strong>PHP 20,000<\/strong>/);
  api.selectBatch('LB-10',true);
  const returned=api.changePage('batches',-1);
  assert.match(returned,/toggleLiquidationBatchMergeSelection\('LB-0',this.checked\)" checked/);
  assert.match(returned,/onclick="openLiquidationBatchMerge\(\)" >Merge selected/);
  const payments=api.changePage('payments',1);
  assert.match(payments,/openLiquidationDetails\('L-10'\)/);
  assert.doesNotMatch(payments,/openLiquidationDetails\('L-0'\)/);
});

test('liquidation pagination clamps after returns or payments remove the last page',async()=>{
  const api=await loadLiquidationFixture();
  api.changePage('payments',100);api.changePage('batches',100);
  api.retainFirstPayment();api.retainFirstBatch();
  const html=api.render().html;
  assert.equal((html.match(/class="block liquidation-batch-card /g)||[]).length,1);
  assert.equal((html.match(/class="liquidation-pending-payment"/g)||[]).length,1);
  assert.match(html,/openLiquidationDetails\('L-0'\)/);
  assert.match(html,/openLiquidationBatchEdit\('LB-0'\)/);
  assert.doesNotMatch(html,/liquidation-pagination/);
});
