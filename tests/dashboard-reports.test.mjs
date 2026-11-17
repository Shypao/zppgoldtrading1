import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import vm from 'node:vm';

async function loadDashboardReports() {
  const appPath = new URL('../public/app.js', import.meta.url);
  const source = (await readFile(appPath, 'utf8')).replace(/initializeAuth\(\);\s*$/, '');
  const context = vm.createContext({ console });
  vm.runInContext(`${source}\n;globalThis.dashboardReportsTestApi = {
    renderReports,
    renderDashboard,
    renderInventory,
    todayStr,
    shiftDateKey,
    todayPurchaseMetalSummary,
    dailyMetalPurityBreakdownMarkup,
    purchaseTotalsByPurity,
    purchaseSellerGroups,
    setLiquidationDates(from,to){liquidationHistoryFrom=from;liquidationHistoryTo=to;},
    sellerAction(key,action) {
      let html='',opened='',receiptItemIds=[];
      const oldReceipt=openPurchaseReceipt,oldEdit=openInventoryEdit;
      globalThis.document={getElementById:()=>null,createElement:()=>({innerHTML:'',addEventListener(){},querySelector:()=>({focus(){}})}),body:{appendChild:element=>{html=element.innerHTML;}}};
      openPurchaseReceipt=(id,ids=[])=>{opened='receipt:'+id;receiptItemIds=ids;};openInventoryEdit=id=>{opened='edit:'+id;};
      try {openPurchaseSellerAction({dataset:{purchaseSellerKey:key},focus(){}},action);return {html,opened,receiptItemIds};}
      finally {openPurchaseReceipt=oldReceipt;openInventoryEdit=oldEdit;}
    },
    openSellerMetal(key, metal) {
      let html='';
      globalThis.document={getElementById:()=>null,createElement:()=>({innerHTML:'',addEventListener(){},querySelector:()=>({focus(){}})}),body:{appendChild:element=>{html=element.innerHTML;}}};
      openPurchaseSellerMetal({dataset:{purchaseSellerKey:key,purchaseMetal:metal},focus(){}});
      return html;
    },
    setInventoryView(date, metal = 'All') {
      inventoryWeekOffset = 0;
      inventorySelectedDate = date;
      invFilter = { metal, karat: 'All', type: 'All', status: 'All' };
    },
    setState(state) {
      db = state.db;
      currentUser = state.currentUser;
      dashboardReportPanel = state.dashboardReportPanel;
    }
  };`, context);
  return context.dashboardReportsTestApi;
}

function testState(stock, dashboardReportPanel = '') {
  return {
    currentUser: { role: 'admin' },
    dashboardReportPanel,
    db: {
      stock,
      customers: [],
      liquidations: [],
      refiningBatches: [],
      retailSales: [],
      pricingHistory: []
    }
  };
}

test('closed dashboard reports do not format hidden purchase rows', async () => {
  const api = await loadDashboardReports();
  let formattedRows = 0;
  const purchase = {
    id: 'stock-1',
    date: '2026-09-10',
    sourceRefiningBatchId: null,
    currentWeight: 0,
    payout: 100,
    netWeight: 1,
    metal: 'Gold',
    karat: '18K',
    itemType: 'Jewelry',
    status: 'Sold',
    staff: 'Staff',
    batchId: 'batch-1',
    get customerName() {
      formattedRows += 1;
      return 'Example seller';
    }
  };

  api.setState(testState([purchase]));
  api.renderReports();

  assert.equal(formattedRows, 0);
});

test('opening purchase history formats its rows', async () => {
  const api = await loadDashboardReports();
  let formattedRows = 0;
  const purchase = {
    id: 'stock-1',
    date: '2026-09-10',
    sourceRefiningBatchId: null,
    currentWeight: 0,
    payout: 100,
    netWeight: 1,
    metal: 'Gold',
    karat: '18K',
    itemType: 'Jewelry',
    status: 'Sold',
    staff: 'Staff',
    batchId: 'batch-1',
    get customerName() {
      formattedRows += 1;
      return 'Example seller';
    }
  };

  api.setState(testState([purchase], 'purchases'));
  const html = api.renderReports();

  assert.ok(formattedRows > 0);
  assert.match(html, /Example seller/);
});

test('dashboard record labels use Purchase and Liquidation without the history suffix', async () => {
  const api = await loadDashboardReports();
  api.setState(testState([]));

  const html = api.renderReports();
  assert.match(html, /<span>Purchase<\/span>/);
  assert.match(html, /<span>Liquidation<\/span>/);
  assert.doesNotMatch(html, /<span>Purchase history<\/span>/);
  assert.doesNotMatch(html, /<span>Liquidation history<\/span>/);
});

test('dashboard groups only today purchases into clickable metal totals', async () => {
  const api = await loadDashboardReports();
  const today = api.todayStr();
  const stock = [
    { id: 'gold-1', date: today, metal: 'Gold', netWeight: 2.5, payout: 12000 },
    { id: 'gold-2', date: today, metal: 'Gold', netWeight: 1.25, payout: 6000 },
    { id: 'silver-1', date: today, metal: 'Silver', netWeight: 10, payout: 1000 },
    { id: 'old-gold', date: '2000-01-01', metal: 'Gold', netWeight: 100, payout: 999999 }
  ];
  api.setState(testState(stock));

  const html = api.renderDashboard();
  const gold = api.todayPurchaseMetalSummary(stock.filter(item => item.date === today), 'Gold');

  assert.equal(gold.count, 2);
  assert.equal(gold.weight, 3.75);
  assert.equal(gold.payout, 18000);
  assert.match(html, /openTodayMetalPurchases\('Gold'\)/);
  assert.match(html, /PHP 18,000/);
  assert.match(html, /PHP 1,000/);
  assert.doesNotMatch(html, /PHP 999,999/);
});

test('dashboard metal details include totals grouped by purity', async () => {
  const api = await loadDashboardReports();
  const html = api.dailyMetalPurityBreakdownMarkup([
    { metal: 'Gold', karat: '18K', netWeight: 2.5, currentWeight: 2, payout: 10000 },
    { metal: 'Gold', karat: '18K', netWeight: 1.5, currentWeight: 0, payout: 6000 },
    { metal: 'Gold', karat: '14K', netWeight: 3, currentWeight: 3, payout: 9000 }
  ], 'Gold');

  assert.match(html, /Gold totals by purity/);
  assert.match(html, /18K/);
  assert.match(html, /14K/);
  assert.match(html, /4\.00 g/);
  assert.match(html, /PHP 16,000/);
});

test('liquidation readiness defaults to two weeks and sorts newest purchases first', async () => {
  const api = await loadDashboardReports();
  const today = api.todayStr();
  const yesterday = api.shiftDateKey(today, -1);
  const older = api.shiftDateKey(today, -20);
  const readyItem = (id, date, metal) => ({ id, date, metal, karat: '999', itemType: 'Scrap', status: 'Available', currentWeight: 1 });
  api.setState(testState([
    readyItem('older', older, 'Platinum'),
    readyItem('yesterday', yesterday, 'Silver'),
    readyItem('today', today, 'Gold')
  ], 'readiness'));

  const html = api.renderReports();

  assert.match(html, /Last 2 weeks/);
  assert.ok(html.indexOf('Gold') < html.indexOf('Silver'));
  assert.doesNotMatch(html, /Platinum/);
  assert.match(html, /2 of 3 eligible items/);
});

test('daily inventory totals group every purchase by purity including liquidated items', async () => {
  const api = await loadDashboardReports();
  const today = api.todayStr();
  const stock = [
    { id: 'gold-active', date: today, metal: 'Gold', karat: '18K', itemType: 'Scrap', status: 'Available', netWeight: 2.5, currentWeight: 2.5, payout: 10000, cost: 10000 },
    { id: 'gold-liquidated', date: today, metal: 'Gold', karat: '18K', itemType: 'Jewelry', status: 'Liquidated', netWeight: 1.5, currentWeight: 0, payout: 6000, cost: 6000 },
    { id: 'silver-active', date: today, metal: 'Silver', karat: '925', itemType: 'Scrap', status: 'For Refining', netWeight: 10, currentWeight: 10, payout: 1000, cost: 1000 }
  ];
  api.setState(testState(stock));
  api.setInventoryView(today, 'Gold');

  const totals = api.purchaseTotalsByPurity(stock.filter(item => item.metal === 'Gold'));
  const html = api.renderInventory();

  assert.equal(totals.length, 1);
  assert.equal(totals[0].count, 2);
  assert.equal(totals[0].purchasedWeight, 4);
  assert.equal(totals[0].remainingWeight, 2.5);
  assert.equal(totals[0].payout, 16000);
  assert.match(html, /Purchase totals by purity/);
  assert.doesNotMatch(html, /End-of-day/);
  assert.match(html, /Today's All/);
  assert.match(html, /Today's Gold/);
  assert.match(html, /Today's Silver/);
  assert.match(html, /PHP 16,000/);
  assert.match(html, /4\.00 g/);
});

test('current stock breakdown renders distinct metal section headers', async () => {
  const api = await loadDashboardReports();
  api.setState(testState([
    { id: 'gold', date: '2026-09-10', metal: 'Gold', karat: '18K', itemType: 'Scrap', status: 'Available', currentWeight: 5, cost: 1000 },
    { id: 'silver', date: '2026-09-10', metal: 'Silver', karat: '925', itemType: 'Scrap', status: 'Available', currentWeight: 10, cost: 500 },
    { id: 'platinum', date: '2026-09-10', metal: 'Platinum', karat: '900', itemType: 'Scrap', status: 'Available', currentWeight: 2, cost: 800 }
  ]));
  api.setInventoryView('All');

  const html = api.renderInventory();

  assert.match(html, /class="inventory-breakdown-metal-header inventory-breakdown-metal-header--gold"/);
  assert.match(html, /class="inventory-breakdown-metal-header inventory-breakdown-metal-header--silver"/);
  assert.match(html, /class="inventory-breakdown-metal-header inventory-breakdown-metal-header--platinum"/);
});

test('inventory summary cards align with the full inventory content width', async () => {
  const indexPath = new URL('../public/index.html', import.meta.url);
  const source = await readFile(indexPath, 'utf8');

  assert.match(source, /\.low-karat-card\{[^}]*width:100%/);
  assert.match(source, /\.table-wrap\.inventory-breakdown\{width:100%;max-width:none/);
  assert.match(source, /\.inventory-breakdown-total\{width:100%/);
  assert.doesNotMatch(source, /\.low-karat-card\{[^}]*1080px/);
  assert.doesNotMatch(source, /\.inventory-breakdown-total\{width:min\(100%,1080px\)/);
});

test('inventory summary uses compact refining controls and aligned numeric columns', async () => {
  const indexPath = new URL('../public/index.html', import.meta.url);
  const source = await readFile(indexPath, 'utf8');

  assert.match(source, /\.low-karat-card\{[^}]*padding:10px 14px/);
  assert.match(source, /\.low-karat-card \.btn\{padding:8px 14px/);
  assert.match(source, /\.inventory-breakdown th\.num-head\{text-align:right/);
});

test('inventory breakdown groups its heading, table, and total into one card', async () => {
  const api = await loadDashboardReports();
  api.setState(testState([
    { id: 'gold', date: '2026-09-10', metal: 'Gold', karat: '18K', itemType: 'Scrap', status: 'Available', currentWeight: 5, cost: 1000 }
  ]));
  api.setInventoryView('All');

  const html = api.renderInventory();

  assert.match(html, /<div class="inventory-breakdown-card">/);
  assert.match(html, /inventory-breakdown-intro/);
  assert.match(html, /inventory-breakdown-card[\s\S]*inventory-breakdown[\s\S]*inventory-breakdown-total/);
});

test('stock records content uses the full inventory width', async () => {
  const indexPath = new URL('../public/index.html', import.meta.url);
  const source = await readFile(indexPath, 'utf8');

  assert.match(source, /\.inventory-stock-head\{width:100%;max-width:none/);
  assert.match(source, /\.inventory-action-panel\{width:100%;max-width:none/);
  assert.match(source, /#inventory_stock_list \.table-wrap\{width:100%;max-width:none/);
});

test('stock records table keeps its column headers visible while scrolling', async () => {
  const indexPath = new URL('../public/index.html', import.meta.url);
  const source = await readFile(indexPath, 'utf8');

  assert.match(source, /#inventory_stock_list \.table-wrap thead th\{[^}]*position:sticky/);
  assert.match(source, /#inventory_stock_list \.table-wrap thead th\{[^}]*top:0/);
  assert.match(source, /#inventory_stock_list \.table-wrap\{[^}]*overflow:visible/);
});

test('stock records sticky headers are not blocked by the main overflow container', async () => {
  const indexPath = new URL('../public/index.html', import.meta.url);
  const source = await readFile(indexPath, 'utf8');

  assert.match(source, /main\{\s*flex:1;\s*min-width:0;\s*overflow-x:clip;/);
  assert.doesNotMatch(source, /main\{\s*flex:1;\s*min-width:0;\s*overflow-x:hidden;/);
});

test('stock records table can be dragged horizontally on phone widths', async () => {
  const indexPath = new URL('../public/index.html', import.meta.url);
  const source = await readFile(indexPath, 'utf8');

  assert.match(source, /#inventory_stock_list \.table-wrap\{overflow-x:auto;overflow-y:visible;-webkit-overflow-scrolling:touch;touch-action:pan-x pan-y\}/);
  assert.match(source, /#inventory_stock_list table\{min-width:960px\}/);
});


test('Purchase dashboard groups matching sellers by date and exposes their metals without merging receipts',async()=>{
  const api=await loadDashboardReports();
  const base={date:'2026-11-07',itemType:'Scrap',status:'Available',currentWeight:1,netWeight:1,payout:100,staff:'Staff'};
  const stock=[
    {...base,id:'a',batchId:'buy-a',customerName:'Dalia Felix',metal:'Gold',karat:'8K'},
    {...base,id:'b',batchId:'buy-b',customerName:' dalia  felix ',metal:'Gold',karat:'24K',netWeight:2,payout:200},
    {...base,id:'c',batchId:'buy-c',customerName:'Dalia Felix',metal:'Silver',karat:'925',netWeight:3,payout:300},
    {...base,id:'d',batchId:'buy-d',customerName:'Mad',metal:'Gold',karat:'10K'},
    {...base,id:'e',batchId:'buy-e',customerName:'Dalia Felix',metal:'Gold',karat:'22K',date:'2026-11-06'}
  ];
  const before=JSON.stringify(stock);api.setState(testState(stock,'purchases'));
  const groups=api.purchaseSellerGroups(stock);
  assert.equal(groups.length,3);assert.equal(groups[0].items.length,3);
  assert.equal(groups[0].weight,6);assert.equal(groups[0].payout,600);
  const html=api.renderReports();
  assert.equal((html.match(/data-dashboard-search=/g)||[]).length,3);
  assert.match(html,/Items purchased<\/div><div class="value">5<\/div>/);
  assert.match(html,/data-purchase-metal="Gold"/);assert.match(html,/data-purchase-metal="Silver"/);
  assert.doesNotMatch(html,/24K, 8K/,'karat lists stay inside the metal detail view');
  assert.match(html,/<strong>Gold<\/strong><span class="purchase-metal-count">2<\/span>/);
  assert.match(html,/<strong>Silver<\/strong><span class="purchase-metal-count">1<\/span>/);
  assert.match(html,/3 items · 3 receipts/);
  const gold=api.openSellerMetal(groups[0].key,'Gold');
  assert.match(gold,/8K/);assert.match(gold,/24K/);assert.doesNotMatch(gold,/925|22K|10K/);
  assert.doesNotMatch(gold,/openPurchaseReceipt|openPurchaseItemReceipt|openInventoryEdit|data-purchase-receipt/,'metal view is breakdown only');
  assert.match(gold,/>Karat \/ purity<\/th>/);
  const silver=api.openSellerMetal(groups[0].key,'Silver');assert.match(silver,/925/);assert.doesNotMatch(silver,/24K|8K/);
  assert.equal(JSON.stringify(stock),before,'grouping and detail views must not mutate purchases');
});

test('unnamed sellers remain separate across transactions but group items from the same receipt',async()=>{
  const api=await loadDashboardReports();
  const base={date:'2026-11-07',customerName:'',metal:'Gold',karat:'18K',netWeight:1,payout:100};
  const groups=api.purchaseSellerGroups([{...base,id:'a',batchId:'buy-a'},{...base,id:'b',batchId:'buy-a'},{...base,id:'c',batchId:'buy-c'},{...base,id:'d'}]);
  assert.equal(groups.length,3);assert.equal(groups[0].items.length,2);assert.equal(groups[0].seller,'Walk-in');
});


test('seller Receipt shows separate original transactions and keeps Edit targets',async()=>{
  const api=await loadDashboardReports();
  const base={date:'2026-11-07',customerName:'Seller',metal:'Gold',karat:'18K',itemType:'Scrap',netWeight:1,payout:100,status:'Available'};
  const a={...base,id:'a',batchId:'buy-a'},b={...base,id:'b',batchId:'buy-a'},c={...base,id:'c',batchId:'buy-c'},d={...base,id:'d',batchId:'buy-d'};
  api.setState(testState([a],'purchases'));
  let key=api.purchaseSellerGroups([a])[0].key;
  assert.match(api.renderReports(),/openPurchaseSellerAction\(this,'receipt'\)[^>]*>Receipt/);
  assert.match(api.renderReports(),/openPurchaseSellerAction\(this,'edit'\)[^>]*>Edit/);
  assert.equal(api.sellerAction(key,'receipt').opened,'receipt:buy-a');
  assert.equal(api.sellerAction(key,'edit').opened,'edit:a');
  api.setState(testState([a,b,c,d,{...a,id:'old',date:'2026-11-06',batchId:'buy-old'}],'purchases'));
  const receipts=api.sellerAction(key,'receipt');
  assert.equal(receipts.opened,'','multiple receipts are not combined automatically');
  assert.match(receipts.html,/Choose receipt/);
  assert.equal((receipts.html.match(/data-purchase-action-id=/g)||[]).length,3);
  for(const id of ['buy-a','buy-c','buy-d'])assert.ok(receipts.html.includes('data-purchase-action-id="'+id+'"'));
  assert.match(receipts.html,/data-purchase-item-ids="\[&quot;a&quot;,&quot;b&quot;\]"/);
  assert.doesNotMatch(receipts.html,/buy-old/);
  assert.match(receipts.html,/openPurchaseReceipt\(this.dataset.purchaseActionId,JSON.parse\(this.dataset.purchaseItemIds\)\)/);
  api.setState(testState([a,b],'purchases'));
  const singleReceipt=api.sellerAction(key,'receipt');
  assert.equal(singleReceipt.opened,'receipt:buy-a');
  assert.deepEqual(Array.from(singleReceipt.receiptItemIds),['a','b']);
  api.setState(testState([a,b,c],'purchases'));
  const edits=api.sellerAction(key,'edit');assert.match(edits.html,/Choose item to edit/);
  for(const id of ['a','b','c'])assert.ok(edits.html.includes('data-purchase-action-id="'+id+'"'));
});


test('Purchase list puts latest same-day transaction first and updates seller order using its newest item',async()=>{
  const api=await loadDashboardReports();
  const base={date:'2026-11-10',metal:'Gold',karat:'18K',status:'Available',itemType:'Scrap',netWeight:1,payout:100};
  const stock=[
    {...base,id:'old',batchId:'b-old',customerName:'Early seller',recordedAt:'2026-11-10T01:00:00Z'},
    {...base,id:'mid',batchId:'b-mid',customerName:'Middle seller',recordedAt:'2026-11-10T03:00:00Z'},
    {...base,id:'yesterday',batchId:'b-yesterday',date:'2026-11-09',customerName:'Yesterday seller',recordedAt:'2026-11-09T15:00:00Z'},
    {...base,id:'new',batchId:'b-new',customerName:'Newest seller',recordedAt:'2026-11-10T05:00:00Z'},
    {...base,id:'old-newest',batchId:'b-old-newest',customerName:'Early seller',recordedAt:'2026-11-10T06:00:00Z'},
    {...base,id:'legacy',batchId:'b-legacy',customerName:'Legacy seller',recordedAt:'invalid'}
  ];
  const before=JSON.stringify(stock),groups=api.purchaseSellerGroups(stock);
  assert.deepEqual(Array.from(groups,group=>group.seller),['Early seller','Newest seller','Middle seller','Legacy seller','Yesterday seller']);
  assert.deepEqual(Array.from(groups[0].items,item=>item.id),['old-newest','old']);
  assert.equal(groups[0].payout,200);assert.equal(groups[0].weight,2);
  api.setState(testState(stock,'purchases'));const html=api.renderReports();
  assert.ok(html.indexOf('<strong>Early seller</strong>')<html.indexOf('<strong>Newest seller</strong>'));
  assert.ok(html.indexOf('<strong>Newest seller</strong>')<html.indexOf('<strong>Middle seller</strong>'));
  assert.equal(JSON.stringify(stock),before);
});


test('liquidation profit subnote uses total profit over total cost for the selected dates',async()=>{
  const api=await loadDashboardReports();
  const state=testState([],'liquidations');
  state.db.liquidations=[
    {id:'L-1',date:'2026-11-02',cost:100,proceeds:110,margin:10,lines:[]},
    {id:'L-2',date:'2026-11-17',cost:900,proceeds:1080,margin:180,lines:[]},
    {id:'L-3',date:'2026-10-20',cost:10000,proceeds:20000,margin:10000,lines:[]}
  ];
  api.setState(state);api.setLiquidationDates('2026-11-01','2026-11-18');
  assert.match(api.renderReports(),/Profit on cost: 19\.00%/);
  state.db.liquidations=[{id:'L-4',date:'2026-11-17',cost:200,proceeds:180,margin:-20,lines:[]}];
  assert.match(api.renderReports(),/Profit on cost: -10\.00%/);
  state.db.liquidations=[{id:'L-5',date:'2026-11-17',cost:0,proceeds:100,margin:100,lines:[]}];
  const zero=api.renderReports();
  assert.match(zero,/Profit on cost: —/);assert.doesNotMatch(zero,/Infinity%|NaN%/);
});
