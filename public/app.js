// Browser application source.
// The legacy single-page UI is incrementally typed; server and persistence code use strict TypeScript.
// @ts-nocheck
/* ============================= DATA LAYER ============================= */
let db = { rates: [], customers: [], stock: [], inventoryPools: [], liquidationBatches: [], liquidations: [], refiningBatches: [], retailSales: [] };
let currentTab = 'dashboard';
let currentUser = null;
const CENTRAL_CASHFLOW_URL = 'https://centralhub.zpmetals.co/api/cashflow';
let userAccounts = [];
let currentCashflow = null;
let cashflowSyncBusy = false;
let cashflowHistorySnapshot = null;
let cashflowHistoryDate = '';
let cashflowHistoryLoading = false;
const CASHFLOW_PAGE_SIZE = 50;
let cashflowPurchasePage = 1;
let cashflowAdjustmentPage = 1;
let cashflowSearch = '';
let cashflowAdjustmentSearch = '';
const STORE_KEY = 'zpp_gold_db';
const LEDGER_DB_NAME = 'zpp_gold_trading_ph';
const LEDGER_DB_VERSION = 3;
const ARRAY_STORES = ['customers', 'stock', 'inventoryPools', 'liquidationBatches', 'liquidations', 'refiningBatches', 'retailSales', 'pricingHistory'];
let ledgerDB = null;
let storageLocationCleanupNeeded = false;
function uid(p) { return (p || 'id') + '_' + Math.random().toString(36).slice(2, 9); }
function isPurchaseRecord(item) { return !item?.sourceRefiningBatchId && !item?.inventorySplitFromId; }
function todayStr() {
    const parts = new Intl.DateTimeFormat('en-US', { timeZone: 'Asia/Manila', year: 'numeric', month: '2-digit', day: '2-digit' }).formatToParts(new Date());
    const value = Object.fromEntries(parts.map(part => [part.type, part.value]));
    return `${value.year}-${value.month}-${value.day}`;
}
function cashflowDateStr(value = new Date()) {
    const shifted = new Date(value.getTime() - 4 * 60 * 60 * 1000);
    const parts = new Intl.DateTimeFormat('en-US', { timeZone: 'Asia/Manila', year: 'numeric', month: '2-digit', day: '2-digit' }).formatToParts(shifted);
    const date = Object.fromEntries(parts.map(part => [part.type, part.value]));
    return `${date.year}-${date.month}-${date.day}`;
}
function monthStr() { return todayStr().slice(0, 7); }
const moneyNumberFormat = new Intl.NumberFormat('en-PH', { maximumFractionDigits: 0 });
const exactMoneyNumberFormat = new Intl.NumberFormat('en-PH', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
function fmtMoney(n) { n = Number(n) || 0; return 'PHP ' + moneyNumberFormat.format(Math.round(n)); }
function fmtMoneyExact(n) { n = Number(n) || 0; return 'PHP ' + exactMoneyNumberFormat.format(n); }
function fmtWeight(n) { return (Number(n) || 0).toFixed(2) + ' g'; }
function roundMoney(n) { return Math.round((Number(n) + Number.EPSILON) * 100) / 100; }
function roundPeso(n) { return Math.round(Number(n) || 0); }
function roundWeight(n) { return Math.round((Number(n) + Number.EPSILON) * 100) / 100; }
const shortDateFormat = new Intl.DateTimeFormat('en-PH', { year: 'numeric', month: 'short', day: '2-digit' });
const dateTimeFormat = new Intl.DateTimeFormat('en-PH', { dateStyle: 'medium', timeStyle: 'short' });
function fmtDate(d) { if (!d)
    return '—'; const dt = new Date(d + 'T00:00:00'); return Number.isNaN(dt.getTime()) ? 'Invalid Date' : shortDateFormat.format(dt); }
function fmtDateTime(value) { const date = new Date(value); return Number.isNaN(date.getTime()) ? 'Invalid Date' : dateTimeFormat.format(date); }
function esc(s) { return (s == null ? '' : String(s)).replace(/[&<>"']/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c])); }
function parseMoneyEntry(value) { return Number(String(value ?? '').replace(/,/g, '')) || 0; }
function moneyEntryValue(value) {
    const number = parseMoneyEntry(value);
    return number ? number.toLocaleString('en-PH', { maximumFractionDigits: 2 }) : '';
}
function formatMoneyEntry(input) {
    const raw = String(input.value || '').replace(/,/g, '').replace(/[^0-9.]/g, '');
    if (!raw) {
        input.value = '';
        return;
    }
    const hasDecimal = raw.includes('.');
    const parts = raw.split('.');
    const whole = (parts.shift() || '0').replace(/^0+(?=\d)/, '') || '0';
    const decimals = parts.join('').slice(0, 2);
    input.value = Number(whole).toLocaleString('en-PH') + (hasDecimal ? '.' + decimals : '');
    input.setSelectionRange?.(input.value.length, input.value.length);
}
function liquidationDisplayId(id) {
    const match = String(id || '').match(/^L-?0*(\d+)$/);
    return match ? `L${match[1]}` : String(id || '');
}
function nextSequenceId(prefix, records) {
    const reserved = prefix === 'L' ? (db._reversedLiquidationIds || []).map(id => ({ id })) : [];
    const maximum = [...records, ...reserved].reduce((max, record) => {
        const match = String(record.id || '').match(new RegExp(`^${prefix}-(\\d+)$`));
        return match ? Math.max(max, Number(match[1])) : max;
    }, 0);
    return `${prefix}-${String(maximum + 1).padStart(4, '0')}`;
}
function ensureShape() {
    db.customers = db.customers || [];
    db.stock = db.stock || [];
    db.inventoryPools = db.inventoryPools || [];
    db.stock.forEach(item => {
        if (Object.prototype.hasOwnProperty.call(item, 'location')) {
            delete item.location;
            storageLocationCleanupNeeded = true;
        }
        if (item.status === 'For Selling') {
            item.status = 'Available';
            storageLocationCleanupNeeded = true;
        }
    });
    db.liquidationBatches = db.liquidationBatches || [];
    db.liquidationBatches.forEach(batch => {
        if (Object.prototype.hasOwnProperty.call(batch, 'buyerOffer')) {
            delete batch.buyerOffer;
            storageLocationCleanupNeeded = true;
        }
    });
    db.liquidations = db.liquidations || [];
    db.refiningBatches = db.refiningBatches || [];
    db.retailSales = db.retailSales || [];
    syncAllInventoryPools();
    db.pricingHistory = db.pricingHistory || [];
    db.pricingHistory.forEach(h => { if (!h.id)
        h.id = uid('rate'); });
    if (!db.pricing) {
        db.pricing = { effectiveDate: todayStr(), gold: { base: 0, overrides: {} }, silver: { base: 0, overrides: {} }, platinum: { base: 0, overrides: {} }, featured: null };
    }
    db.pricing.gold = db.pricing.gold || { base: 0, overrides: {} };
    db.pricing.gold.overrides = db.pricing.gold.overrides || {};
    db.pricing.silver = db.pricing.silver || { base: 0, overrides: {} };
    db.pricing.silver.overrides = db.pricing.silver.overrides || {};
    db.pricing.platinum = db.pricing.platinum || { base: 0, overrides: {} };
    db.pricing.platinum.overrides = db.pricing.platinum.overrides || {};
    db.pricing.auto = Object.assign({ enabled: false, lastFetchDate: '', lastAppliedDate: '', lastFetchedAt: '', marketPhp: {}, goldSource: '', draft: null }, db.pricing.auto || {});
    db.pricing.auto.enabled = false;
    db.pricing.gradeMultipliers = db.pricing.gradeMultipliers || {};
    db.pricing.dailyFormula = db.pricing.dailyFormula || { effectiveDate: '', baseRates: {} };
    db.pricing.dailyFormula.baseRates = db.pricing.dailyFormula.baseRates || {};
    db.pricing.publicDailyRates = db.pricing.publicDailyRates || null;
    db.pricing.staffRateEditingUnlocked = Boolean(db.pricing.staffRateEditingUnlocked);
}
function openLedgerDB() {
    return new Promise((resolve, reject) => {
        const req = indexedDB.open(LEDGER_DB_NAME, LEDGER_DB_VERSION);
        req.onupgradeneeded = () => {
            const idb = req.result;
            ARRAY_STORES.forEach(name => { if (!idb.objectStoreNames.contains(name))
                idb.createObjectStore(name, { keyPath: 'id' }); });
            if (!idb.objectStoreNames.contains('settings'))
                idb.createObjectStore('settings', { keyPath: 'id' });
        };
        req.onsuccess = () => resolve(req.result);
        req.onerror = () => reject(req.error);
    });
}
function idbRequest(req) { return new Promise((resolve, reject) => { req.onsuccess = () => resolve(req.result); req.onerror = () => reject(req.error); }); }
async function loadFromLedgerDB() {
    const tx = ledgerDB.transaction([...ARRAY_STORES, 'settings'], 'readonly');
    const arrayReads = ARRAY_STORES.map(name => idbRequest(tx.objectStore(name).getAll()));
    const pricingRead = idbRequest(tx.objectStore('settings').get('pricing'));
    const values = await Promise.all([...arrayReads, pricingRead]);
    const loaded = {};
    ARRAY_STORES.forEach((name, i) => loaded[name] = values[i]);
    const pricing = values[values.length - 1];
    if (!pricing && ARRAY_STORES.every(name => !loaded[name].length))
        return false;
    ARRAY_STORES.forEach(name => db[name] = loaded[name]);
    db.pricing = pricing ? pricing.value : null;
    ensureShape();
    return true;
}
let lastLedgerSaveError = '';
async function saveDB() {
    lastLedgerSaveError = '';
    try {
        ensureShape();
        if (location.protocol === 'http:' || location.protocol === 'https:') {
            const response = await fetch('/api/state', { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(db) });
            if (response.status === 401) {
                showLogin();
                throw new Error('Session expired');
            }
            const result = await response.json().catch(() => null);
            if (response.status === 409)
                throw new Error(result?.error || 'The database changed in another session. Refresh and try again.');
            if (!response.ok)
                throw new Error(result?.error || 'Database server returned HTTP ' + response.status);
            if (Number.isInteger(result?.revision))
                db._revision = result.revision;
            storageLocationCleanupNeeded = false;
            return true;
        }
        if (!ledgerDB)
            ledgerDB = await openLedgerDB();
        const snapshot = JSON.parse(JSON.stringify(db));
        await new Promise((resolve, reject) => {
            const tx = ledgerDB.transaction([...ARRAY_STORES, 'settings'], 'readwrite');
            ARRAY_STORES.forEach(name => {
                const store = tx.objectStore(name);
                store.clear();
                (snapshot[name] || []).forEach(item => store.put(item));
            });
            tx.objectStore('settings').put({ id: 'pricing', value: snapshot.pricing });
            tx.oncomplete = resolve;
            tx.onerror = () => reject(tx.error);
            tx.onabort = () => reject(tx.error);
        });
        storageLocationCleanupNeeded = false;
        return true;
    }
    catch (e) {
        lastLedgerSaveError = e?.message || 'Could not save. Check the connection and refresh before retrying.';
        console.error('Save failed', e);
        toast(lastLedgerSaveError);
        return false;
    }
}
async function savePricingDB(includeHistory = false, scope = 'internal') {
    if (!(location.protocol === 'http:' || location.protocol === 'https:'))
        return saveDB();
    try {
        ensureShape();
        const body = { pricing: db.pricing, scope };
        if (includeHistory)
            body.pricingHistory = db.pricingHistory;
        const response = await fetch('/api/pricing', { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
        if (response.status === 401) {
            showLogin();
            throw new Error('Session expired');
        }
        const result = await response.json().catch(() => null);
        if (!response.ok)
            throw new Error(result?.error || 'Pricing server returned HTTP ' + response.status);
        if (Number.isInteger(result?.revision))
            db._revision = result.revision;
        return true;
    }
    catch (error) {
        console.error('Pricing save failed', error);
        toast('Could not save pricing — please try again');
        return false;
    }
}
function seedEmptyLedger() {
    db.customers = [];
    db.pricing = {
        effectiveDate: todayStr(),
        gold: { base: 8500, overrides: {} },
        silver: { base: 105, overrides: {} },
        platinum: { base: 2450, overrides: {} },
        auto: { enabled: false, lastFetchDate: '', lastAppliedDate: '', lastFetchedAt: '', usdPhp: 0, spotUsd: {}, draft: null },
        dailyFormula: { effectiveDate: todayStr(), baseRates: { Gold: 8500, Silver: 105, Platinum: 2450 } },
        staffRateEditingUnlocked: false,
        featured: { metal: 'Gold', key: '18K-BUO', low: 6360, high: 6560 }
    };
    db.pricingHistory = [{ id: uid('rate'), ts: Date.now(), effectiveDate: todayStr(), enteredBy: 'Admin', snapshot: JSON.parse(JSON.stringify(db.pricing)) }];
    db.stock = [];
    db.inventoryPools = [];
    db.liquidationBatches = [];
    db.liquidations = [];
    db.refiningBatches = [];
    db.retailSales = [];
}
async function acceptServerLedger(serverState) {
    if (serverState.pricing) {
        db = serverState;
        ensureShape();
        if (storageLocationCleanupNeeded)
            await saveDB();
    }
    else {
        const revision = serverState._revision;
        seedEmptyLedger();
        db._revision = revision;
        ensureShape();
        await saveDB();
    }
    boot();
}
async function loadDB() {
    try {
        if (location.protocol === 'http:' || location.protocol === 'https:') {
            const response = await fetch('/api/state', { cache: 'no-store' });
            if (response.status === 401) {
                showLogin();
                return;
            }
            if (!response.ok)
                throw new Error('Database server returned HTTP ' + response.status);
            const serverState = await response.json();
            await acceptServerLedger(serverState);
            return;
        }
        ledgerDB = await openLedgerDB();
        const found = await loadFromLedgerDB();
        if (found && storageLocationCleanupNeeded)
            await saveDB();
        if (!found) {
            let legacy = null;
            try {
                if (window.storage && typeof window.storage.get === 'function') {
                    const r = await window.storage.get(STORE_KEY, false);
                    legacy = r && r.value;
                }
                if (!legacy)
                    legacy = localStorage.getItem(STORE_KEY);
            }
            catch (ignore) { }
            if (legacy) {
                db = JSON.parse(legacy);
                ensureShape();
            }
            else
                seedEmptyLedger();
            await saveDB();
        }
    }
    catch (e) {
        console.error('Database load failed', e);
        seedEmptyLedger();
        ensureShape();
    }
    boot();
}
function isAdmin() { return currentUser?.role === 'admin'; }
function staffRateEditingUnlocked() { return db.pricing?.staffRateEditingUnlocked === true; }
function canEditDailyRates() { return isAdmin() || staffRateEditingUnlocked(); }
function canOverrideBuyingRate() { return isAdmin() || staffRateEditingUnlocked(); }
function allowedTabs() { return TABS.filter(tab => isAdmin() || (!tab.permission && tab.staff && currentUser?.role === 'staff') || currentUser?.permissions?.includes(tab.permission)); }
function showLogin() {
    invalidateBuyingDraftRequests();
    currentUser = null;
    inventoryPoolUndo = null;
    document.getElementById('appShell')?.classList.add('is-hidden');
    document.getElementById('loginScreen')?.classList.remove('is-hidden');
}
function showApp() {
    document.getElementById('loginScreen')?.classList.add('is-hidden');
    document.getElementById('appShell')?.classList.remove('is-hidden');
    const userEl = document.getElementById('sessionUser');
    if (userEl)
        userEl.innerHTML = `${esc(currentUser.displayName)}<br><span class="session-role">${esc(currentUser.role)}</span>`;
    const badge = document.getElementById('accessBadge');
    if (badge) {
        badge.className = `access-badge ${currentUser.role}`;
        badge.textContent = `${currentUser.role.toUpperCase()} ACCESS`;
        badge.title = `Signed in as ${currentUser.displayName} (${currentUser.role})`;
    }
}
async function initializeAuth() {
    try {
        const response = await fetch('/api/session?includeState=1', { cache: 'no-store' });
        if (!response.ok) {
            showLogin();
            return;
        }
        const result = await response.json();
        if (!result.authenticated || !result.user) {
            showLogin();
            return;
        }
        currentUser = result.user;
        showApp();
        if (result.state)
            await acceptServerLedger(result.state);
        else
            await loadDB();
    }
    catch (error) {
        console.error('Session check failed', error);
        showLogin();
    }
}
async function signIn(event) {
    event.preventDefault();
    const errorEl = document.getElementById('login_error');
    const username = val('login_username').trim(), password = val('login_password');
    errorEl.textContent = 'Signing in…';
    try {
        const response = await fetch('/api/login?includeState=1', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ username, password }) });
        const result = await response.json();
        if (!response.ok)
            throw new Error(result.error || 'Sign-in failed');
        currentUser = result.user;
        currentTab = 'dashboard';
        errorEl.textContent = '';
        showApp();
        if (result.state)
            await acceptServerLedger(result.state);
        else
            await loadDB();
    }
    catch (error) {
        errorEl.textContent = error.message || 'Sign-in failed';
    }
}
async function signOut() {
    invalidateBuyingDraftRequests();
    try {
        await fetch('/api/logout', { method: 'POST' });
    }
    catch (ignore) { }
    db = { rates: [], customers: [], stock: [], inventoryPools: [], liquidationBatches: [], liquidations: [], refiningBatches: [], retailSales: [] };
    userAccounts = [];
    currentCashflow = null;
    buyingDraftLoaded = false;
    buyingDraftLoading = false;
    showLogin();
}
async function resetDemo() {
    if (!confirm('This clears the ledger and restores the default rates. Continue?'))
        return;
    seedEmptyLedger();
    await saveDB();
    render();
    toast('Sample data restored');
}
function toast(msg) {
    const t = document.createElement('div');
    t.className = 'toast';
    t.textContent = msg;
    document.body.appendChild(t);
    setTimeout(() => t.remove(), 2600);
}
/* ============================= PRICING / RATES ============================= */
const GOLD_GRADES = [
    { key: '24K', label: '24K', mult: 1 },
    { key: '23K', label: '23K', mult: 0.95 },
    { key: '22K', label: '22K', mult: 0.916 },
    { key: '21K', label: '21K', mult: 0.875 },
    { key: '20K', label: '20K', mult: 0.79 },
    { key: '18K', label: '18K', mult: 0.75 },
    { key: '18K-BUO', label: '18K-Buo', mult: 0.75 },
    { key: '17K', label: '17K', mult: 0.7 },
    { key: '16K', label: '16K', mult: 0.645 },
    { key: '14K', label: '14K', mult: 0.585 },
    { key: '12K', label: '12K', mult: 0.4789 },
    { key: '10K', label: '10K', mult: 0.35 },
    { key: '9K', label: '9K', mult: 0.335 },
    { key: '8K', label: '8K', mult: 0.24 },
    { key: '5K', label: '5K', mult: 0.06 },
    { key: '98%', label: '98%', mult: 0.98 },
    { key: '73%', label: '73%', mult: 0.73 },
];
const SILVER_GRADES = [
    { key: '999', label: '999', mult: 1 },
    { key: '925', label: '925', mult: 925 / 999 },
    { key: '900', label: '900', mult: 0.9 },
    { key: '800', label: '800', mult: 0.8 },
    { key: '750', label: '75%', mult: 0.75 },
    { key: '600', label: '60%', mult: 0.6 },
];
const PLATINUM_GRADES = [
    { key: '999', label: '999', mult: 1 },
    { key: '950', label: '950', mult: 950 / 999 },
    { key: '900', label: '900', mult: 900 / 999 },
    { key: '850', label: '850', mult: 850 / 999 },
];
const GRADE_META = { Gold: GOLD_GRADES, Silver: SILVER_GRADES, Platinum: PLATINUM_GRADES };
const GRADES = Object.fromEntries(Object.entries(GRADE_META).map(([metal, grades]) => [metal, grades.map(g => g.key)]));
function gradeMeta(metal, key) {
    return (GRADE_META[metal] || []).find(g => g.key === key) || null;
}
function gradeSortIndex(metal, key) {
    const index = (GRADE_META[metal] || []).findIndex(grade => grade.key === key);
    return index < 0 ? 99 : index;
}
function configuredGradeMultiplier(metal, key) {
    const saved = Number(db.pricing?.gradeMultipliers?.[metal]?.[key]);
    return Number.isFinite(saved) && saved >= 0 ? saved : (Number(gradeMeta(metal, key)?.mult) || 0);
}
function configuredBaseRate(metal) {
    const liveBase = Number(bucketFor(metal).base) || 0;
    const daily = db.pricing?.dailyFormula;
    // A saved daily base remains active until somebody explicitly changes it.
    // Do not fall back to another rate merely because the calendar date changed.
    const configured = Number(daily?.baseRates?.[metal]);
    return Number.isFinite(configured) && configured > 0 ? configured : liveBase;
}
function configuredSilver925Rate(silver999Base = configuredBaseRate('Silver')) {
    const daily = db.pricing?.dailyFormula;
    const configured = Number(daily?.baseRates?.Silver925);
    if (Number.isFinite(configured) && configured > 0)
        return roundPeso(configured);
    const legacyOverride = Number(db.pricing?.silver?.overrides?.['925']);
    if (Number.isFinite(legacyOverride) && legacyOverride > 0)
        return roundPeso(legacyOverride);
    return roundPeso(Math.max(Number(silver999Base || 0) - 10, 0));
}
function calculatedRateFromBase(metal, key, base) {
    const customPurity = customPurityFromKey(key);
    if (!Number.isFinite(base) || base <= 0 || (!gradeMeta(metal, key) && customPurity === null))
        return 0;
    let rate = 0;
    if (customPurity !== null) {
        rate = metal === 'Silver'
            ? configuredSilver925Rate(base) * (customPurity / 92.5)
            : base * (customPurity / 100);
    }
    else if (metal === 'Gold') {
        rate = base * configuredGradeMultiplier(metal, key);
    }
    else if (metal === 'Silver') {
        const sterlingRate = configuredSilver925Rate(base);
        rate = key === '999' ? base : key === '925' ? sterlingRate : sterlingRate * Number(key) / 925;
    }
    else if (metal === 'Platinum') {
        const deductions = { 999: 0, 950: 100, 900: 150, 850: 200 };
        rate = Math.max(base - Number(deductions[key] ?? 0), 0);
    }
    return roundPeso(rate);
}
function computedRate(metal, key) {
    return calculatedRateFromBase(metal, key, configuredBaseRate(metal));
}
function bucketFor(metal) { return metal === 'Gold' ? db.pricing.gold : metal === 'Silver' ? db.pricing.silver : db.pricing.platinum; }
function metalRate(metal, key) {
    const b = bucketFor(metal);
    const ov = b.overrides[key];
    return (ov != null && ov !== '') ? roundPeso(ov) : computedRate(metal, key);
}
function isOverridden(metal, key) {
    const b = bucketFor(metal);
    return b.overrides[key] != null && b.overrides[key] !== '';
}
function customPurityFromKey(key) {
    const match = String(key || '').match(/^(\d+(?:\.\d+)?)%$/);
    if (!match)
        return null;
    const purity = Number(match[1]);
    return Number.isFinite(purity) && purity > 0 && purity <= 100 ? purity : null;
}
function customPurityGradeKey(value) {
    const purity = Number(value);
    if (!Number.isFinite(purity) || purity <= 0 || purity > 100)
        return '';
    return `${Number(purity.toFixed(2))}%`;
}
function gradeLabel(metal, key) {
    const g = gradeMeta(metal, key);
    if (g)
        return g.label;
    const customPurity = customPurityFromKey(key);
    return customPurity === null ? key : `${Number(customPurity.toFixed(2))}% purity`;
}
function distinctKarats(metal) { return GRADES[metal] || []; }
function activeRate(metal, karat) {
    const isCustomPurity = customPurityFromKey(karat) !== null;
    if ((!GRADES[metal] || !GRADES[metal].includes(karat)) && !isCustomPurity)
        return null;
    // Public website rates are published separately from internal buying rates.
    return { rate: metalRate(metal, karat), effectiveDate: db.pricing.effectiveDate };
}
async function setBase(metal, value) {
    const v = roundPeso(parseFloat(value));
    if (!Number.isFinite(v) || v <= 0) {
        toast('Enter a valid PHP base rate');
        render();
        return;
    }
    // Freeze the existing 925 basis before changing the independent 999 rate.
    if (metal === 'Silver')
        db.pricing.dailyFormula.baseRates.Silver925 = configuredSilver925Rate();
    db.pricing.dailyFormula.effectiveDate = todayStr();
    db.pricing.dailyFormula.baseRates[metal] = v;
    if (await savePricingDB()) {
        render();
        toast(`${metal} PHP base rate updated for today`);
    }
}
async function setSilver925Base(value) {
    const rate = roundPeso(parseFloat(value));
    if (!Number.isFinite(rate) || rate <= 0) {
        toast('Enter a valid 925 Silver rate');
        render();
        return;
    }
    db.pricing.dailyFormula.effectiveDate = todayStr();
    db.pricing.dailyFormula.baseRates.Silver925 = rate;
    delete db.pricing.silver.overrides['925'];
    if (await savePricingDB()) {
        render();
        toast('Silver 925 basis rate updated for today');
    }
}
function publicDailyRateValue(metal, key) {
    const saved = Number(db.pricing.publicDailyRates?.rates?.[metal]?.[key]);
    return Number.isFinite(saved) && saved > 0 ? roundPeso(saved) : '';
}
async function savePublicDailyRates() {
    if (!adminEditGuard())
        return;
    const rates = { Gold: {}, Silver: {}, Platinum: {} };
    const goldBaseInput = document.getElementById('public_rate_Gold_24K');
    const goldBase = roundPeso(parseFloat(goldBaseInput?.value || ''));
    if (!Number.isFinite(goldBase) || goldBase <= 0) {
        toast('Enter a valid Gold 24K public rate');
        goldBaseInput?.focus();
        return;
    }
    const silverBaseInput = document.getElementById('public_rate_Silver_999');
    const platinumBaseInput = document.getElementById('public_rate_Platinum_999');
    const silverBase = roundPeso(parseFloat(silverBaseInput?.value || ''));
    const platinumBase = roundPeso(parseFloat(platinumBaseInput?.value || ''));
    if (!Number.isFinite(silverBase) || silverBase <= 0) {
        toast('Enter a valid Silver 999 public rate');
        silverBaseInput?.focus();
        return;
    }
    if (!Number.isFinite(platinumBase) || platinumBase <= 0) {
        toast('Enter a valid Platinum 999 public rate');
        platinumBaseInput?.focus();
        return;
    }
    for (const [metal, grades] of Object.entries(GRADE_META)) {
        for (const grade of grades) {
            const input = document.getElementById(`public_rate_${metal}_${grade.key.replace(/[^a-z0-9]/gi, '_')}`);
            const value = roundPeso(parseFloat(input?.value || ''));
            if (!Number.isFinite(value) || value <= 0) {
                toast(`Enter a valid ${metal} rate for ${grade.label}`);
                input?.focus();
                return;
            }
            rates[metal][grade.key] = value;
        }
    }
    db.pricing.publicDailyRates = { effectiveDate: todayStr(), rates };
    if (await savePricingDB(false, 'public')) {
        closePublicDailyRatesEditor();
        render();
        toast('Public daily buying rates updated');
    }
}
function openPublicDailyRatesEditor() {
    if (!adminEditGuard())
        return;
    closePublicDailyRatesEditor();
    const modal = document.createElement('div');
    modal.id = 'public_daily_rates_modal';
    modal.className = 'modal-backdrop';
    const sections = Object.entries(GRADE_META).map(([metal, grades]) => `<section class="public-rate-modal-section"><h3>${metal}</h3><p class="form-note">These are independent public rates. They do not follow the internal Daily Rate Setup.</p><div class="multiplier-grid public-rate-modal-grid">${grades.map(grade => { const value = publicDailyRateValue(metal, grade.key); return `<label class="field"><span>${esc(grade.label)}</span><div class="base-input"><span>₱</span><input id="public_rate_${metal}_${grade.key.replace(/[^a-z0-9]/gi, '_')}" type="number" min="1" step="1" value="${value}"></div></label>`; }).join('')}</div></section>`).join('');
    modal.innerHTML = `<div class="summary-modal public-rates-modal" role="dialog" aria-modal="true" aria-labelledby="public_daily_rates_title"><div class="summary-modal-head"><div><div class="eyebrow">Public website settings</div><h2 id="public_daily_rates_title">Edit public daily buying rates</h2></div><button type="button" class="modal-close" onclick="closePublicDailyRatesEditor()" aria-label="Close">×</button></div><p class="form-note multiplier-modal-note">Enter the rates customers should see on the public website. These values are separate from the internal Daily Rate Setup.</p>${sections}<div class="form-actions multiplier-modal-actions"><button type="button" class="btn secondary" onclick="closePublicDailyRatesEditor()">Cancel</button><button type="button" class="btn" onclick="savePublicDailyRates()">Save public rates</button></div></div>`;
    modal.addEventListener('click', event => { if (event.target === modal)
        closePublicDailyRatesEditor(); });
    document.body.appendChild(modal);
    modal.querySelector('input')?.focus();
}
function closePublicDailyRatesEditor() { document.getElementById('public_daily_rates_modal')?.remove(); }
let staffRateEditingToggleBusy = false;
async function toggleStaffRateEditing() {
    if (!isAdmin() || staffRateEditingToggleBusy)
        return;
    const wasUnlocked = staffRateEditingUnlocked();
    staffRateEditingToggleBusy = true;
    db.pricing.staffRateEditingUnlocked = !wasUnlocked;
    render();
    try {
        if (await savePricingDB()) {
            toast(!wasUnlocked ? 'Staff can now edit daily buying rates' : 'Staff daily buying-rate editing is locked');
        }
        else {
            db.pricing.staffRateEditingUnlocked = wasUnlocked;
        }
    }
    finally {
        staffRateEditingToggleBusy = false;
        render();
    }
}
async function setOverride(metal, key, value) {
    const b = bucketFor(metal);
    if (value === '') {
        delete b.overrides[key];
    }
    else {
        b.overrides[key] = roundPeso(parseFloat(value));
    }
    await savePricingDB();
    render();
}
async function resetOverride(metal, key) {
    delete bucketFor(metal).overrides[key];
    await savePricingDB();
    render();
}
async function setFeatured(metal, key, low, high, remarks = '') {
    db.pricing.featured = { metal, key, low: parseFloat(low) || 0, high: parseFloat(high) || 0, remarks: String(remarks || '').trim() };
    await savePricingDB();
    render();
}
async function clearFeatured() { db.pricing.featured = null; featuredRemarksDraft = ''; await savePricingDB(); render(); }
const overrideEditors = new Set();
function visiblePricingHistory() {
    const seen = new Set();
    return db.pricingHistory.slice().sort((a, b) => b.ts - a.ts).filter(h => {
        const key = [h.effectiveDate, h.enteredBy, h.snapshot?.gold?.base, h.snapshot?.silver?.base, h.snapshot?.platinum?.base].join('|');
        if (seen.has(key))
            return false;
        seen.add(key);
        return true;
    });
}
function overrideEditorId(metal, key) { return metal + '|' + key; }
function beginOverride(metal, key) {
    const id = overrideEditorId(metal, key);
    overrideEditors.add(id);
    render();
    requestAnimationFrame(() => {
        const input = document.querySelector(`[data-rate-editor="${metal}-${key}"]`);
        if (input) {
            input.focus();
            input.select();
        }
    });
}
function cancelOverride(metal, key) { overrideEditors.delete(overrideEditorId(metal, key)); render(); }
function commitOverride(metal, key, value) {
    const n = parseFloat(value);
    if (!Number.isFinite(n) || n < 0) {
        toast('Enter a valid non-negative price');
        return;
    }
    overrideEditors.delete(overrideEditorId(metal, key));
    setOverride(metal, key, n);
    toast(`${gradeLabel(metal, key)} price overridden`);
}
async function saveGoldMultipliers() {
    if (!adminEditGuard())
        return;
    const values = {};
    for (const grade of GOLD_GRADES) {
        const inputId = `multiplier_gold_${grade.key.replace(/[^a-z0-9]/gi, '_')}`;
        const value = Number(val(inputId));
        if (!Number.isFinite(value) || value < 0 || value > 1.5) {
            toast(`Enter a valid multiplier for ${grade.label}`);
            return;
        }
        values[grade.key] = value;
    }
    db.pricing.gradeMultipliers = db.pricing.gradeMultipliers || {};
    db.pricing.gradeMultipliers.Gold = values;
    closeGoldMultiplierEditor();
    if (await savePricingDB()) {
        render();
        toast('Gold karat multipliers updated');
    }
}
async function resetGoldMultipliers() {
    if (!adminEditGuard() || !confirm('Reset every Gold multiplier to the original rate-sheet values?'))
        return;
    if (db.pricing.gradeMultipliers)
        delete db.pricing.gradeMultipliers.Gold;
    closeGoldMultiplierEditor();
    if (await savePricingDB()) {
        render();
        toast('Gold multipliers reset');
    }
}
function openGoldMultiplierEditor() {
    if (!adminEditGuard())
        return;
    closeGoldMultiplierEditor();
    const modal = document.createElement('div');
    modal.id = 'gold_multiplier_modal';
    modal.className = 'modal-backdrop';
    modal.innerHTML = `<div class="summary-modal multiplier-modal" role="dialog" aria-modal="true" aria-labelledby="gold_multiplier_title">
    <div class="summary-modal-head"><div><div class="eyebrow">Daily rate setup</div><h2 id="gold_multiplier_title">Gold karat multipliers</h2></div><button type="button" class="modal-close" onclick="closeGoldMultiplierEditor()" aria-label="Close">×</button></div>
    <p class="form-note multiplier-modal-note">Change how each Gold grade is calculated from today's 24K PHP base. Example: 0.750 means 75% of the base.</p>
    <div class="multiplier-grid">${GOLD_GRADES.map(grade => `<div class="field"><label>${esc(grade.label)}</label><input id="multiplier_gold_${grade.key.replace(/[^a-z0-9]/gi, '_')}" type="number" min="0" max="1.5" step="0.001" value="${configuredGradeMultiplier('Gold', grade.key)}"></div>`).join('')}</div>
    <div class="form-actions multiplier-modal-actions"><button type="button" class="btn secondary" onclick="resetGoldMultipliers()">Reset multipliers</button><button type="button" class="btn secondary" onclick="closeGoldMultiplierEditor()">Cancel</button><button type="button" class="btn" onclick="saveGoldMultipliers()">Save multipliers</button></div>
  </div>`;
    modal.addEventListener('click', event => { if (event.target === modal)
        closeGoldMultiplierEditor(); });
    document.body.appendChild(modal);
    modal.querySelector('input')?.focus();
}
function closeGoldMultiplierEditor() { document.getElementById('gold_multiplier_modal')?.remove(); }
/* ============================= NAV / BOOT ============================= */
const TABS = [
    { id: 'dashboard', label: 'Dashboard & reports', permission: 'overview.view' },
    { id: 'rates', label: 'Daily rate setup', permission: 'gold.rates' },
    { id: 'buying', label: 'Buying transactions', permission: 'gold.buy' },
    { id: 'purchases', label: 'Purchase history', staff: true },
    { id: 'inventory', label: 'Inventory', permission: 'gold.stock' },
    { id: 'liquidation', label: 'Liquidation', permission: 'gold.liquidate' },
    { id: 'refining', label: 'Refining tracking', permission: 'gold.refine' },
    { id: 'retail', label: 'Limited retail sales', permission: 'gold.retail' },
    { id: 'customers', label: 'Customer management', permission: 'gold.customers' },
    { id: 'users', label: 'User accounts', permission: 'staff.manage' },
];
function boot() {
    const nav = document.getElementById('navTabs');
    if (!allowedTabs().some(tab => tab.id === currentTab))
        currentTab = allowedTabs()[0]?.id || 'buying';
    nav.innerHTML = allowedTabs().map(t => `<button data-tab="${t.id}" class="${t.id === currentTab ? 'active' : ''}" onclick="goTab('${t.id}')"><span class="dot"></span>${t.label}</button>`).join('');
    document.getElementById('pageDate').textContent = fmtDate(todayStr());
    render();
    if (currentTab === 'inventory')
        loadInventoryPoolUndo();
}
function goTab(id) {
    if (!allowedTabs().some(tab => tab.id === id))
        return;
    currentTab = id;
    document.querySelectorAll('nav.tabs button').forEach(b => b.classList.toggle('active', b.dataset.tab === id));
    render();
    if (id === 'buying') {
        syncCashflow();
        loadBuyingDraft();
    }
    if (id === 'users')
        loadUserAccounts();
    if (id === 'inventory')
        loadInventoryPoolUndo();
}
function render() {
    const titles = {
        dashboard: ['Admin overview, records & exports', 'Dashboard & reports'],
        rates: ['Pricing control', 'Daily rate setup'],
        buying: ['Record a purchase', 'Buying transactions'],
        purchases: ['Receipts and transaction history', 'Purchase history'],
        inventory: ['Current stock', 'Inventory'],
        liquidation: ['Off-hand stock assigned to buyers', 'Liquidation'],
        refining: ['Refining batches', 'Refining tracking'],
        retail: ['Walk-in resale', 'Limited retail sales'],
        customers: ['Sellers on file', 'Customer management'],
        users: ['Access control', 'User accounts'],
    };
    document.getElementById('pageEyebrow').textContent = titles[currentTab][0];
    document.getElementById('pageTitle').textContent = titles[currentTab][1];
    const el = document.getElementById('content');
    const fns = { dashboard: renderDashboard, rates: renderRates, buying: renderBuying, purchases: renderPurchaseHistory, inventory: renderInventory,
        liquidation: renderLiquidation, refining: renderRefining, retail: renderRetail, customers: renderCustomers,
        users: renderUsers };
    el.innerHTML = fns[currentTab]();
}
/* ============================= DASHBOARD ============================= */
let dashboardReportPanel = '';
let purchaseHistoryFrom = '';
let purchaseHistoryTo = '';
let liquidationHistoryFrom = '';
let liquidationHistoryTo = '';
function shiftDateKey(dateKey, days) {
    const date = new Date(`${dateKey}T00:00:00Z`);
    date.setUTCDate(date.getUTCDate() + days);
    return date.toISOString().slice(0, 10);
}
let readinessFrom = shiftDateKey(todayStr(), -13);
let readinessTo = todayStr();
function toggleDashboardReport(panel) {
    dashboardReportPanel = dashboardReportPanel === panel ? '' : panel;
    render();
    if (dashboardReportPanel)
        requestAnimationFrame(() => document.getElementById('dashboard_report_content')?.scrollIntoView({ behavior: 'smooth', block: 'start' }));
}
function filterDashboardReport(value) {
    const query = String(value || '').trim().toLowerCase();
    const rows = Array.from(document.querySelectorAll('#dashboard_report_content [data-dashboard-search]'));
    let visible = 0;
    rows.forEach(row => {
        const matches = !query || String(row.dataset.dashboardSearch || '').includes(query);
        row.hidden = !matches;
        if (matches)
            visible += 1;
    });
    const count = document.getElementById('dashboard_search_result_count');
    if (count)
        count.textContent = `Showing ${visible} of ${rows.length}`;
    document.getElementById('dashboard_search_empty')?.classList.toggle('is-hidden', visible > 0 || !rows.length);
}
function dashboardReportSearch(placeholder, total) {
    return `<div class="dashboard-report-search"><div class="field"><label for="dashboard_report_search">Search records</label><input id="dashboard_report_search" type="search" autocomplete="off" placeholder="${esc(placeholder)}" oninput="filterDashboardReport(this.value)"></div><span id="dashboard_search_result_count">Showing ${total} of ${total}</span></div><div id="dashboard_search_empty" class="empty-note is-hidden">No records match your search.</div>`;
}
function dashboardSearchValue(...values) { return esc(values.filter(value => value != null).join(' ').toLowerCase()); }
function purchaseHistoryDateMatch(item) {
    return (!purchaseHistoryFrom || item.date >= purchaseHistoryFrom) && (!purchaseHistoryTo || item.date <= purchaseHistoryTo);
}
function purchaseNewestFirst(a, b) {
    const dateOrder = String(b.date || '').localeCompare(String(a.date || ''));
    if (dateOrder)
        return dateOrder;
    const first = Date.parse(String(a.recordedAt || '')), second = Date.parse(String(b.recordedAt || ''));
    return (Number.isFinite(second) ? second : 0) - (Number.isFinite(first) ? first : 0);
}
function purchaseHistoryRecords() {
    return db.stock.filter(item => isPurchaseRecord(item) && purchaseHistoryDateMatch(item)).slice().sort(purchaseNewestFirst);
}
function applyPurchaseHistoryDates() {
    const from = val('purchase_history_from'), to = val('purchase_history_to');
    if (from && to && from > to) {
        toast('The From date must be before the To date');
        return;
    }
    purchaseHistoryFrom = from;
    purchaseHistoryTo = to;
    render();
    requestAnimationFrame(() => document.getElementById('dashboard_report_content')?.scrollIntoView({ behavior: 'smooth', block: 'start' }));
}
function setPurchaseHistoryDatePreset(preset) {
    if (preset === 'today') {
        purchaseHistoryFrom = todayStr();
        purchaseHistoryTo = todayStr();
    }
    else if (preset === 'month') {
        purchaseHistoryFrom = `${monthStr()}-01`;
        purchaseHistoryTo = todayStr();
    }
    else {
        purchaseHistoryFrom = '';
        purchaseHistoryTo = '';
    }
    render();
    requestAnimationFrame(() => document.getElementById('dashboard_report_content')?.scrollIntoView({ behavior: 'smooth', block: 'start' }));
}
function purchaseHistoryFilterLabel() {
    if (purchaseHistoryFrom && purchaseHistoryTo)
        return purchaseHistoryFrom === purchaseHistoryTo ? fmtDate(purchaseHistoryFrom) : `${fmtDate(purchaseHistoryFrom)} to ${fmtDate(purchaseHistoryTo)}`;
    if (purchaseHistoryFrom)
        return `From ${fmtDate(purchaseHistoryFrom)}`;
    if (purchaseHistoryTo)
        return `Through ${fmtDate(purchaseHistoryTo)}`;
    return 'All purchase dates';
}
function liquidationHistoryDateMatch(item) {
    return (!liquidationHistoryFrom || item.date >= liquidationHistoryFrom) && (!liquidationHistoryTo || item.date <= liquidationHistoryTo);
}
function liquidationHistoryRecords() {
    return db.liquidations.filter(liquidationHistoryDateMatch).slice().sort((a, b) => liquidationDisplayId(b.id).localeCompare(liquidationDisplayId(a.id), 'en', { numeric: true }));
}
function applyLiquidationHistoryDates() {
    const from = val('liquidation_history_from'), to = val('liquidation_history_to');
    if (from && to && from > to) {
        toast('The From date must be before the To date');
        return;
    }
    liquidationHistoryFrom = from;
    liquidationHistoryTo = to;
    render();
    requestAnimationFrame(() => document.getElementById('dashboard_report_content')?.scrollIntoView({ behavior: 'smooth', block: 'start' }));
}
function setLiquidationHistoryDatePreset(preset) {
    if (preset === 'today') {
        liquidationHistoryFrom = todayStr();
        liquidationHistoryTo = todayStr();
    }
    else if (preset === 'month') {
        liquidationHistoryFrom = `${monthStr()}-01`;
        liquidationHistoryTo = todayStr();
    }
    else {
        liquidationHistoryFrom = '';
        liquidationHistoryTo = '';
    }
    render();
    requestAnimationFrame(() => document.getElementById('dashboard_report_content')?.scrollIntoView({ behavior: 'smooth', block: 'start' }));
}
function liquidationHistoryFilterLabel() {
    if (liquidationHistoryFrom && liquidationHistoryTo)
        return liquidationHistoryFrom === liquidationHistoryTo ? fmtDate(liquidationHistoryFrom) : `${fmtDate(liquidationHistoryFrom)} to ${fmtDate(liquidationHistoryTo)}`;
    if (liquidationHistoryFrom)
        return `From ${fmtDate(liquidationHistoryFrom)}`;
    if (liquidationHistoryTo)
        return `Through ${fmtDate(liquidationHistoryTo)}`;
    return 'All liquidation dates';
}
function readinessDateMatch(item) {
    return (!readinessFrom || item.date >= readinessFrom) && (!readinessTo || item.date <= readinessTo);
}
function applyReadinessDates() {
    const from = val('readiness_from'), to = val('readiness_to');
    if (from && to && from > to) {
        toast('The From date must be before the To date');
        return;
    }
    readinessFrom = from;
    readinessTo = to;
    render();
    requestAnimationFrame(() => document.getElementById('dashboard_report_content')?.scrollIntoView({ behavior: 'smooth', block: 'start' }));
}
function setReadinessDatePreset(preset) {
    if (preset === 'today') {
        readinessFrom = todayStr();
        readinessTo = todayStr();
    }
    else if (preset === 'two-weeks') {
        readinessFrom = shiftDateKey(todayStr(), -13);
        readinessTo = todayStr();
    }
    else {
        readinessFrom = '';
        readinessTo = '';
    }
    render();
    requestAnimationFrame(() => document.getElementById('dashboard_report_content')?.scrollIntoView({ behavior: 'smooth', block: 'start' }));
}
function readinessFilterLabel() {
    if (readinessFrom && readinessTo)
        return readinessFrom === readinessTo ? fmtDate(readinessFrom) : `${fmtDate(readinessFrom)} to ${fmtDate(readinessTo)}`;
    if (readinessFrom)
        return `From ${fmtDate(readinessFrom)}`;
    if (readinessTo)
        return `Through ${fmtDate(readinessTo)}`;
    return 'All purchase dates';
}
function todayPurchaseMetalSummary(purchases, metal) {
    const items = purchases.filter(item => item.metal === metal);
    return {
        metal,
        items,
        count: items.length,
        weight: items.reduce((sum, item) => sum + Number(item.netWeight || 0), 0),
        payout: items.reduce((sum, item) => sum + Number(item.payout || 0), 0)
    };
}
function dailyMetalPurityBreakdownMarkup(items, metal) {
    const totals = purchaseTotalsByPurity(items);
    return `<section class="daily-metal-purity-breakdown"><h3>${esc(metal)} totals by purity</h3>
    ${tableOrEmpty(totals, entry => `<tr><td><strong>${esc(gradeLabel(entry.metal, entry.karat))}</strong></td><td class="num">${entry.count}</td><td class="num">${fmtWeight(entry.purchasedWeight)}</td><td class="num">${fmtMoney(entry.payout)}</td><td class="num">${fmtWeight(entry.remainingWeight)}</td></tr>`, ['Karat / purity', 'Purchase lines', 'Purchased net weight', 'Total payout', 'Remaining weight'], 'No ' + metal.toLowerCase() + ' purchases recorded today.')}
  </section>`;
}
function closeTodayMetalPurchases() { document.getElementById('today_metal_purchases_modal')?.remove(); }
function openTodayMetalPurchases(metal) {
    const items = db.stock.filter(item => isPurchaseRecord(item) && item.date === todayStr() && item.metal === metal).slice().sort((a, b) => String(b.recordedAt || '').localeCompare(String(a.recordedAt || '')));
    const summary = todayPurchaseMetalSummary(items, metal);
    closeTodayMetalPurchases();
    const modal = document.createElement('div');
    modal.id = 'today_metal_purchases_modal';
    modal.className = 'modal-backdrop';
    modal.innerHTML = `<div class="summary-modal daily-metal-modal" role="dialog" aria-modal="true" aria-labelledby="today_metal_purchases_title">
    <div class="summary-modal-head"><div><div class="eyebrow">Daily purchase report · ${fmtDate(todayStr())}</div><h2 id="today_metal_purchases_title">${esc(metal)} purchased today</h2></div><button class="modal-close" onclick="closeTodayMetalPurchases()" aria-label="Close">×</button></div>
    <div class="daily-metal-summary"><div><span>Items</span><strong>${summary.count}</strong></div><div><span>Total weight</span><strong>${fmtWeight(summary.weight)}</strong></div><div><span>Total payout</span><strong>${fmtMoney(summary.payout)}</strong></div></div>
    ${dailyMetalPurityBreakdownMarkup(items, metal)}
    <h3 class="daily-metal-transactions-heading">Individual purchases</h3>
    ${tableOrEmpty(items, item => `<tr><td>${esc(item.customerName || 'Walk-in')}</td><td><span class="metal-tag ${metal.toLowerCase()}">${esc(gradeLabel(metal, item.karat))}</span> · ${esc(item.itemType || '—')}</td><td class="num">${fmtWeight(item.netWeight)}</td><td class="num">${fmtMoney(item.payout)}</td><td>${esc(item.paymentMethod || '—')}</td></tr>`, ['Seller', 'Grade / item', 'Net weight', 'Payout', 'Payment'], 'No ' + metal.toLowerCase() + ' purchases recorded today.')}
  </div>`;
    modal.addEventListener('click', event => { if (event.target === modal)
        closeTodayMetalPurchases(); });
    document.body.appendChild(modal);
}
function renderDashboard() {
    const today = todayStr(), mon = monthStr();
    const purchases = db.stock.filter(isPurchaseRecord);
    const pToday = purchases.filter(s => s.date === today);
    const pMonth = purchases.filter(s => s.date.startsWith(mon));
    const payoutToday = pToday.reduce((a, s) => a + Number(s.payout), 0);
    const payoutMonth = pMonth.reduce((a, s) => a + Number(s.payout), 0);
    const monthLabel = new Date(`${mon}-01T00:00:00`).toLocaleDateString('en-PH', { month: 'long', year: 'numeric' });
    const inventoryMonth = db.stock.filter(s => s.date.startsWith(mon) && Number(s.currentWeight) > 0 && !['For Liquidation', 'Liquidated', 'Refined', 'Sold'].includes(s.status));
    const inventoryAmountMonth = inventoryMonth.reduce((a, s) => a + Number(s.cost), 0);
    const inventoryWeightMonth = inventoryMonth.reduce((a, s) => a + Number(s.currentWeight), 0);
    const todayMetalSummaries = ['Gold', 'Silver', 'Platinum'].map(metal => todayPurchaseMetalSummary(pToday, metal));
    const liqMonth = db.liquidations.filter(l => l.date.startsWith(mon));
    const liqMargin = liqMonth.reduce((a, l) => a + Number(l.margin), 0);
    const retailMonth = db.retailSales.filter(r => r.date.startsWith(mon));
    const retailMargin = retailMonth.reduce((a, r) => a + Number(r.margin), 0);
    return `
  <section class="block">
    <h2 class="block-title">Today &amp; this month</h2>
    <div class="stat-row">
      <div class="stat"><div class="label">Purchases today</div><div class="value">${pToday.length}</div><div class="sub">${fmtMoney(payoutToday)} paid out</div></div>
      <div class="stat"><div class="label">${esc(monthLabel)} inventory amount</div><div class="value">${fmtMoney(inventoryAmountMonth)}</div><div class="sub">${inventoryMonth.length} active item${inventoryMonth.length === 1 ? '' : 's'} · ${fmtWeight(inventoryWeightMonth)}</div></div>
      <div class="stat"><div class="label">Purchases this month</div><div class="value">${pMonth.length}</div><div class="sub">${fmtMoney(payoutMonth)} paid out</div></div>
      ${isAdmin() ? `<div class="stat"><div class="label">Liquidation margin (month)</div><div class="value">${fmtMoney(liqMargin)}</div><div class="sub">${liqMonth.length} batch(es) released</div></div>
      <div class="stat"><div class="label">Retail margin (month)</div><div class="value">${fmtMoney(retailMargin)}</div><div class="sub">${retailMonth.length} item(s) sold</div></div>` : ''}
    </div>
  </section>

  <section class="block daily-metal-report">
    <div class="daily-metal-report-head"><div><h2 class="block-title">Today's purchases by metal</h2><p class="form-note">Select a metal to see every purchase recorded on ${fmtDate(today)}.</p></div><strong>${fmtMoney(payoutToday)} total payout</strong></div>
    <div class="daily-metal-grid">
      ${todayMetalSummaries.map(summary => `<button type="button" class="daily-metal-card ${summary.metal.toLowerCase()}" onclick="openTodayMetalPurchases('${summary.metal}')">
        <span class="daily-metal-name"><span class="metal-dot ${summary.metal.toLowerCase()}"></span>${summary.metal}</span>
        <strong>${fmtMoney(summary.payout)}</strong>
        <small>${summary.count} item${summary.count === 1 ? '' : 's'} · ${fmtWeight(summary.weight)}</small>
        <span class="daily-metal-open">View purity breakdown →</span>
      </button>`).join('')}
    </div>
  </section>

  ${isAdmin() ? renderReports() : ''}
  `;
}
function statusPill(status) {
    const map = { 'Available': 'selling', 'For Liquidation': 'liquidation', 'For Refining': 'refining', 'On Hold': 'hold', 'Liquidated': 'liquidated', 'Refined': 'liquidated', 'Sold': 'sold' };
    return `<span class="pill ${map[status] || ''}">${status}</span>`;
}
function tableOrEmpty(rows, rowFn, headers, emptyMsg) {
    if (!rows.length)
        return `<div class="empty-note">${emptyMsg}</div>`;
    const numericHeaders = new Set([
        'Net weight', 'Weight', 'Current weight', 'Weight available', 'Gross weight', 'Available weight', 'Input wt', 'Output weight',
        'Rate', 'Payout', 'Cost', 'Input cost', 'Output value', 'Total cost', 'Total sold', 'Profit', 'Margin', 'Charges',
        'Items', 'Transactions', 'Selling history', 'Total weight sold', 'Total payout', 'Expected yield', 'Actual yield', 'Variance', 'Rank'
    ]);
    return `<div class="table-wrap"><table><thead><tr>${headers.map(h => `<th class="${numericHeaders.has(h) || String(h).startsWith('Monthly ·') || String(h).startsWith('Yearly ·') ? 'num-head' : ''}${h === 'Rank' ? ' customer-sales-rank-head' : ''}">${h}</th>`).join('')}</tr></thead><tbody>${rows.map(rowFn).join('')}</tbody></table></div>`;
}
/* ============================= RATES ============================= */
function renderRates() {
    if (!canEditDailyRates())
        return renderStaffRates();
    const admin = isAdmin(), staffUnlocked = staffRateEditingUnlocked();
    const goldGrid = GOLD_GRADES.filter(g => g.key !== '24K');
    return `
  <section class="auto-panel">
    <div class="auto-panel-head">
      <div>
        <h3>Manual daily buying rates</h3>
        <div class="metal-section-desc" style="margin:0;">${admin ? 'Enter the PHP buying rates manually. Saved rates stay unchanged until you edit them.' : 'An administrator has temporarily unlocked daily buying-rate editing for staff. Changes apply immediately to new purchases.'}</div>
      </div>
      <div class="auto-controls">
        ${admin ? `<button class="btn secondary small" onclick="toggleStaffRateEditing()" ${staffRateEditingToggleBusy ? 'disabled aria-busy="true"' : ''}>${staffRateEditingToggleBusy ? `<span class="spinner"></span>${staffUnlocked ? 'Unlocking…' : 'Locking…'}` : staffUnlocked ? 'Lock staff rate editing' : 'Unlock staff rate editing'}</button>` : ''}
        ${admin ? `
        <button class="btn secondary small" onclick="openDailyBaseEditor('Gold')">Edit today's PHP base</button>
        <button class="btn secondary small" onclick="openPublicDailyRatesEditor()">Edit public website rates</button>
        <button class="btn secondary small" onclick="openGoldMultiplierEditor()">Edit Gold karat multipliers</button>
        ` : ''}
      </div>
    </div>
    <div class="stat-row" style="margin-top:16px">
      <div class="stat"><div class="label">Gold 24K buying rate</div><div class="value">${fmtMoney(configuredBaseRate('Gold'))}/g</div></div>
      <div class="stat"><div class="label">Silver 999 buying rate</div><div class="value">${fmtMoney(configuredBaseRate('Silver'))}/g</div></div>
      <div class="stat"><div class="label">Platinum 999 buying rate</div><div class="value">${fmtMoney(configuredBaseRate('Platinum'))}/g</div></div>
    </div>
    <p class="source-note">Gold grades use the saved karat multipliers. Silver 999 is independent; the 925 basis calculates 900, 800, 75%, and 60%. Public website rates are edited separately.</p>
  </section>
  <section class="block">
    <div class="batch-head"><div><h2 class="block-title">How manual rates work</h2><p class="metal-section-desc">Edit the PHP base rate to recalculate the related grades. Use <strong>Override PHP rate</strong> when one specific grade needs a different exact rate.</p></div></div>
  </section>

  <section class="metal-section">
    <div class="rate-section-title-row"><div class="metal-section-head"><span class="metal-dot gold"></span><h3>Gold</h3><span class="count">${GOLD_GRADES.length} grades</span></div>${renderRateDownloadButton()}</div>
    <div class="base-row">
      <div class="base-box">
        <div class="base-label">24K rate — pure gold</div>
        <div class="base-input"><span>₱</span><input type="text" inputmode="numeric" value="${roundPeso(configuredBaseRate('Gold')) || ''}" onchange="setBase('Gold', this.value)"></div>
      </div>
      ${admin ? renderFeaturedBox() : ''}
    </div>
    <div class="grade-grid">${goldGrid.map(g => renderGradeCard('Gold', g.key, g.label)).join('')}</div>
  </section>

  <section class="metal-section">
    <div class="metal-section-head"><span class="metal-dot silver"></span><h3>Silver</h3><span class="count">${SILVER_GRADES.length} grades</span></div>
    <div class="base-row">
      <div class="base-box">
        <div class="base-label">999 rate — independent silver rate</div>
        <div class="base-input"><span>₱</span><input type="text" inputmode="numeric" value="${roundPeso(configuredBaseRate('Silver')) || ''}" onchange="setBase('Silver', this.value)"></div>
      </div>
      <div class="base-box">
        <div class="base-label">925 basis — calculates 900, 800, 75% and 60%</div>
        <div class="base-input"><span>₱</span><input type="text" inputmode="numeric" value="${configuredSilver925Rate() || ''}" onchange="setSilver925Base(this.value)"></div>
      </div>
    </div>
    <div class="grade-grid">${SILVER_GRADES.filter(g => g.key !== '999' && g.key !== '925').map(g => renderGradeCard('Silver', g.key, g.label)).join('')}</div>
  </section>

  <section class="metal-section">
    <div class="metal-section-head"><span class="metal-dot platinum"></span><h3>Platinum</h3><span class="count">${PLATINUM_GRADES.length} grades</span></div>
    <div class="base-row">
      <div class="base-box">
        <div class="base-label">999 rate — pure platinum</div>
        <div class="base-input"><span>₱</span><input type="text" inputmode="numeric" value="${roundPeso(configuredBaseRate('Platinum')) || ''}" onchange="setBase('Platinum', this.value)"></div>
      </div>
    </div>
    <div class="grade-grid">${PLATINUM_GRADES.map(g => renderGradeCard('Platinum', g.key, g.label)).join('')}</div>
  </section>

  ${admin ? `<section class="block">
    <h2 class="block-title">Today’s rate sheet</h2>
    <div class="form-grid">
      <div class="field"><label>Effective date <span class="hint">(automatic · Manila)</span></label><input id="px_date" type="date" value="${todayStr()}" readonly aria-readonly="true"></div>
    </div>
    <p class="form-note">Rates above apply to new purchases immediately when they are edited.</p>
  </section>` : ''}
  `;
}
function renderStaffRates() {
    return `
  <section class="auto-panel">
    <div class="auto-panel-head"><div><h3>Active buying rates</h3><div class="metal-section-desc" style="margin:0;">Rates are locked by an administrator. Ask an administrator to unlock daily buying-rate editing when a staff update is needed.</div><div class="auto-status">Effective date: ${fmtDate(db.pricing.effectiveDate)}</div></div></div>
  </section>
  <section class="metal-section">
    <div class="rate-section-title-row"><div class="metal-section-head"><span class="metal-dot gold"></span><h3>Gold</h3><span class="count">${GOLD_GRADES.length} grades</span></div>${renderRateDownloadButton()}</div>
    <div class="grade-grid">${GOLD_GRADES.map(g => renderGradeCard('Gold', g.key, g.label)).join('')}</div>
  </section>
  <section class="metal-section">
    <div class="metal-section-head"><span class="metal-dot silver"></span><h3>Silver</h3><span class="count">${SILVER_GRADES.length} grades</span></div>
    <div class="grade-grid">${SILVER_GRADES.map(g => renderGradeCard('Silver', g.key, g.label)).join('')}</div>
  </section>
  <section class="metal-section">
    <div class="metal-section-head"><span class="metal-dot platinum"></span><h3>Platinum</h3><span class="count">${PLATINUM_GRADES.length} grades</span></div>
    <div class="grade-grid">${PLATINUM_GRADES.map(g => renderGradeCard('Platinum', g.key, g.label)).join('')}</div>
  </section>`;
}
function renderRateDownloadButton() {
    const icon = `<svg viewBox="0 0 24 24" fill="none" aria-hidden="true"><path d="M12 3v12m0 0 4-4m-4 4-4-4M5 15v4h14v-4" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"/></svg>`;
    const button = (format) => {
        const formatLabel = format === 'phone' ? 'Phone' : 'Desktop';
        return `<button id="rate_download_${format}" type="button" class="btn secondary rate-download-btn" onclick="openRateSheetDownloadModal('${format}')" title="Choose JPG or PNG for the ${formatLabel.toLowerCase()} layout">${icon}<span class="rate-download-label">${formatLabel} Download</span></button>`;
    };
    return `<div class="rate-sheet-toolbar">${button('desktop')}${button('phone')}</div>`;
}
function closeRateSheetDownloadModal() { document.getElementById('rate_sheet_download_modal')?.remove(); }
function openRateSheetDownloadModal(format) {
    closeRateSheetDownloadModal();
    const formatLabel = format === 'phone' ? 'Phone' : 'Desktop';
    const modal = document.createElement('div');
    modal.id = 'rate_sheet_download_modal';
    modal.className = 'modal-backdrop';
    modal.innerHTML = `<div class="summary-modal" role="dialog" aria-modal="true" aria-labelledby="rate_sheet_download_title">
    <div class="summary-modal-head"><div><div class="eyebrow">${formatLabel} rate sheet</div><h2 id="rate_sheet_download_title">Choose image format</h2></div><button type="button" class="modal-close" onclick="closeRateSheetDownloadModal()" aria-label="Close">×</button></div>
    <p class="form-note">Download the ${format === 'phone' ? 'portrait phone' : 'landscape desktop'} layout as a JPG or PNG image.</p>
    <div class="form-actions"><button type="button" class="btn secondary" onclick="downloadRateSheetFromModal('${format}','jpg')">Download JPG</button><button type="button" class="btn" onclick="downloadRateSheetFromModal('${format}','png')">Download PNG</button></div>
  </div>`;
    modal.addEventListener('click', event => { if (event.target === modal)
        closeRateSheetDownloadModal(); });
    document.body.appendChild(modal);
}
function downloadRateSheetFromModal(format, imageType) {
    closeRateSheetDownloadModal();
    downloadRateSheetImage(format, imageType);
}
function rateSheetGoldGrades() {
    return GOLD_GRADES.filter(grade => grade.key !== '24K' && grade.key !== '18K-BUO' && grade.key !== '73%');
}
function rateSheetSectionMargin(isPhone) {
    return isPhone ? 56 : 30;
}
async function downloadRateSheetImage(format = 'auto', imageType = 'jpg') {
    const resolvedFormat = format === 'auto' ? (window.matchMedia('(max-width: 700px)').matches ? 'phone' : 'desktop') : format;
    const isPhone = resolvedFormat === 'phone';
    // The active rates can intentionally remain fixed across calendar days, but
    // every newly generated sheet must carry its actual Manila generation date.
    const rateSheetDate = todayStr();
    const imageLabel = imageType.toUpperCase(), mimeType = imageType === 'png' ? 'image/png' : 'image/jpeg';
    const button = document.getElementById(`rate_download_${resolvedFormat}`);
    const label = button?.querySelector('.rate-download-label');
    if (button) {
        button.disabled = true;
        button.setAttribute('aria-busy', 'true');
    }
    if (label)
        label.textContent = 'Generating…';
    try {
        await document.fonts?.ready;
        const canvas = document.createElement('canvas');
        const width = isPhone ? 1080 : 1600, height = isPhone ? 2800 : 960, pad = isPhone ? 44 : 28, columnGap = isPhone ? 16 : 7, cardHeight = isPhone ? 118 : 86;
        canvas.width = width;
        canvas.height = height;
        const ctx = canvas.getContext('2d');
        if (!ctx)
            throw new Error('Canvas is unavailable');
        const colors = isPhone
            ? { paper: '#FBF7ED', paper2: '#F2E8D2', card: '#FFFCF5', ink: '#292620', soft: '#514B40', line: '#CDBD93', gold: '#BA8317', goldDeep: '#654812', silver: '#687783', platinum: '#3F6F67', cream: '#FFF9ED', header: '#332E27' }
            : { paper: '#F7F2E6', paper2: '#EFE7D3', card: '#FBF8EF', ink: '#1C1B19', soft: '#655E50', line: '#D8CAA5', gold: '#D19A27', goldDeep: '#7C5A17', silver: '#7C8792', platinum: '#4F7A73', cream: '#F7F2E6', header: '#1C1B19' };
        ctx.fillStyle = colors.paper;
        ctx.fillRect(0, 0, canvas.width, canvas.height);
        ctx.textBaseline = 'alphabetic';
        const roundedRect = (x, y, w, h, r = 5) => {
            ctx.beginPath();
            ctx.moveTo(x + r, y);
            ctx.arcTo(x + w, y, x + w, y + h, r);
            ctx.arcTo(x + w, y + h, x, y + h, r);
            ctx.arcTo(x, y + h, x, y, r);
            ctx.arcTo(x, y, x + w, y, r);
            ctx.closePath();
        };
        const text = (value, x, y, font, color = colors.ink, align = 'left') => {
            ctx.font = font;
            ctx.fillStyle = color;
            ctx.textAlign = align;
            ctx.fillText(String(value), x, y);
        };
        const clippedText = (value, maxWidth, font) => {
            ctx.font = font;
            const source = String(value || '');
            if (ctx.measureText(source).width <= maxWidth)
                return source;
            let clipped = source;
            while (clipped && ctx.measureText(clipped + '…').width > maxWidth)
                clipped = clipped.slice(0, -1);
            return clipped + '…';
        };
        const money = value => Math.round(Number(value) || 0).toLocaleString('en-PH');
        const logo = await new Promise(resolve => {
            const image = new Image();
            image.onload = () => resolve(image);
            image.onerror = () => resolve(null);
            image.src = '/zpp-logo.png';
        });
        const headerHeight = isPhone ? 200 : 132;
        ctx.fillStyle = colors.header;
        ctx.fillRect(0, 0, width, headerHeight);
        ctx.fillStyle = colors.gold;
        ctx.fillRect(0, headerHeight - 3, width, 3);
        if (logo)
            ctx.drawImage(logo, pad, isPhone ? 20 : 10, isPhone ? 154 : 108, isPhone ? 154 : 108);
        text('ZPP GOLD TRADING', isPhone ? 220 : 154, isPhone ? 82 : 57, isPhone ? '700 46px Georgia, serif' : '700 31px Georgia, serif', colors.cream);
        text('DAILY BUYING PRICE GUIDE', isPhone ? 222 : 155, isPhone ? 126 : 87, isPhone ? '700 22px Arial, sans-serif' : '700 12px Arial, sans-serif', colors.gold);
        text('All prices shown in Philippine pesos per gram', isPhone ? 222 : 155, isPhone ? 158 : 108, isPhone ? '20px Arial, sans-serif' : '12px Arial, sans-serif', isPhone ? '#E1D6BE' : '#C9BE9F');
        text(fmtDate(rateSheetDate).toUpperCase(), width - pad, isPhone ? 72 : 59, isPhone ? '700 22px Arial, sans-serif' : '700 13px Arial, sans-serif', colors.cream, 'right');
        text('CURRENT RATE SHEET', width - pad, isPhone ? 108 : 84, isPhone ? '18px Arial, sans-serif' : '11px Arial, sans-serif', isPhone ? '#E1D6BE' : '#C9BE9F', 'right');
        const drawHeading = (metal, count, color, y) => {
            const dotRadius = isPhone ? 9 : 6;
            ctx.beginPath();
            ctx.fillStyle = color;
            ctx.arc(pad + dotRadius, y - (isPhone ? 10 : 6), dotRadius, 0, Math.PI * 2);
            ctx.fill();
            text(metal, pad + (isPhone ? 32 : 22), y, isPhone ? '700 34px Georgia, serif' : '700 21px Georgia, serif');
            const nameWidth = ctx.measureText(metal).width;
            text(`${count} GRADES`, pad + (isPhone ? 48 : 31) + nameWidth, y - (isPhone ? 4 : 2), isPhone ? '700 18px Arial, sans-serif' : '700 10px Arial, sans-serif', colors.soft);
            ctx.beginPath();
            ctx.strokeStyle = colors.line;
            ctx.lineWidth = isPhone ? 2 : 1;
            ctx.moveTo(pad + (isPhone ? 48 : 31) + nameWidth + (isPhone ? 132 : 80), y - (isPhone ? 11 : 7));
            ctx.lineTo(width - pad, y - (isPhone ? 11 : 7));
            ctx.stroke();
        };
        const drawBase = (x, y, label, rate, w = 250) => {
            const boxHeight = isPhone ? 130 : 90;
            roundedRect(x, y, w, boxHeight, isPhone ? 10 : 7);
            ctx.fillStyle = colors.card;
            ctx.fill();
            ctx.strokeStyle = colors.gold;
            ctx.lineWidth = isPhone ? 2 : 1.5;
            ctx.stroke();
            ctx.fillStyle = colors.gold;
            ctx.fillRect(x, y + (isPhone ? 10 : 7), isPhone ? 6 : 4, boxHeight - (isPhone ? 20 : 14));
            text(label.toUpperCase(), x + (isPhone ? 28 : 18), y + (isPhone ? 38 : 25), isPhone ? '700 20px Arial, sans-serif' : '700 10px Arial, sans-serif', colors.soft);
            text('₱', x + (isPhone ? 28 : 18), y + (isPhone ? 94 : 64), isPhone ? '700 28px Georgia, serif' : '700 17px Georgia, serif', colors.goldDeep);
            text(money(rate), x + (isPhone ? 66 : 39), y + (isPhone ? 96 : 65), isPhone ? '700 40px Arial, sans-serif' : '700 25px Arial, sans-serif');
            text('PER GRAM', x + w - (isPhone ? 26 : 16), y + (isPhone ? 93 : 64), isPhone ? '700 17px Arial, sans-serif' : '700 9px Arial, sans-serif', colors.soft, 'right');
        };
        const drawFeatured = (x, y, w) => {
            const boxHeight = isPhone ? 130 : 90;
            roundedRect(x, y, w, boxHeight, isPhone ? 10 : 7);
            ctx.fillStyle = isPhone ? colors.paper2 : colors.ink;
            ctx.fill();
            if (isPhone) {
                ctx.strokeStyle = colors.line;
                ctx.lineWidth = 2;
                ctx.stroke();
            }
            text('FEATURED BUYING RANGE', x + (isPhone ? 28 : 20), y + (isPhone ? 38 : 24), isPhone ? '700 20px Arial, sans-serif' : '700 10px Arial, sans-serif', isPhone ? colors.soft : '#C9BE9F');
            const featured = db.pricing.featured;
            if (featured) {
                const label = gradeLabel(featured.metal, featured.key);
                text(label, x + (isPhone ? 28 : 20), y + (isPhone ? 96 : 64), isPhone ? '700 38px Georgia, serif' : '700 24px Georgia, serif', isPhone ? colors.ink : colors.cream);
                const labelWidth = ctx.measureText(label).width;
                text(`₱${money(featured.low)}–${money(featured.high)}`, x + (isPhone ? 48 : 34) + labelWidth, y + (isPhone ? 96 : 64), isPhone ? '700 38px Arial, sans-serif' : '700 24px Arial, sans-serif', isPhone ? colors.goldDeep : colors.gold);
                if (featured.remarks) {
                    const remarksFont = isPhone ? 'italic 17px Arial, sans-serif' : 'italic 10px Arial, sans-serif';
                    text(clippedText(`Remarks: ${featured.remarks}`, w - (isPhone ? 56 : 40), remarksFont), x + (isPhone ? 28 : 20), y + (isPhone ? 121 : 83), remarksFont, isPhone ? colors.soft : '#C9BE9F');
                }
            }
            else {
                text('Featured buying range not set', x + (isPhone ? 28 : 20), y + (isPhone ? 91 : 61), isPhone ? 'italic 28px Georgia, serif' : 'italic 16px Georgia, serif', isPhone ? colors.soft : '#C9BE9F');
            }
        };
        const drawGradeCard = (grade, metal, index, startY, columns) => {
            const cardWidth = (width - pad * 2 - columnGap * (columns - 1)) / columns;
            const col = index % columns, row = Math.floor(index / columns), x = pad + col * (cardWidth + columnGap), y = startY + row * (cardHeight + columnGap);
            roundedRect(x, y, cardWidth, cardHeight, isPhone ? 10 : 6);
            ctx.fillStyle = colors.card;
            ctx.fill();
            ctx.strokeStyle = colors.line;
            ctx.lineWidth = isPhone ? 2 : 1;
            ctx.stroke();
            text(grade.label, x + (isPhone ? 24 : 15), y + (isPhone ? 34 : 23), isPhone ? '700 23px Arial, sans-serif' : '700 12px Arial, sans-serif', colors.soft);
            if (metal === 'Gold') {
                const pillWidth = isPhone ? 112 : 58, pillHeight = isPhone ? 34 : 20;
                roundedRect(x + cardWidth - pillWidth - (isPhone ? 20 : 14), y + (isPhone ? 14 : 10), pillWidth, pillHeight, pillHeight / 2);
                ctx.fillStyle = colors.paper2;
                ctx.fill();
                text(`×${configuredGradeMultiplier(metal, grade.key).toFixed(3)}`, x + cardWidth - pillWidth / 2 - (isPhone ? 20 : 14), y + (isPhone ? 38 : 24), isPhone ? '700 17px Arial, sans-serif' : '700 9px Arial, sans-serif', colors.soft, 'center');
            }
            text('₱', x + (isPhone ? 24 : 15), y + (isPhone ? 83 : 57), isPhone ? '700 22px Arial, sans-serif' : '700 13px Arial, sans-serif', colors.goldDeep);
            text(money(metalRate(metal, grade.key)), x + (isPhone ? 54 : 34), y + (isPhone ? 85 : 58), isPhone ? '700 34px Arial, sans-serif' : '700 20px Arial, sans-serif');
            const numberWidth = ctx.measureText(money(metalRate(metal, grade.key))).width;
            text('/g', x + (isPhone ? 64 : 40) + numberWidth, y + (isPhone ? 85 : 58), isPhone ? '20px Arial, sans-serif' : '11px Arial, sans-serif', colors.soft);
            text('BUYING RATE', x + (isPhone ? 24 : 15), y + (isPhone ? 108 : 76), isPhone ? '700 16px Arial, sans-serif' : '700 9px Arial, sans-serif', colors.goldDeep);
        };
        const goldGrades = rateSheetGoldGrades();
        let y = isPhone ? 254 : 172;
        drawHeading('Gold', goldGrades.length + 1, colors.gold, y);
        y += 16;
        if (isPhone) {
            y += 14;
            drawBase(pad, y, '24K rate — pure gold', configuredBaseRate('Gold'), width - pad * 2);
            y += 146;
            drawFeatured(pad, y, width - pad * 2);
            y += 146;
        }
        else {
            drawBase(pad, y, '24K rate — pure gold', configuredBaseRate('Gold'));
            drawFeatured(pad + 258, y, 520);
            y += 98;
        }
        const goldColumns = isPhone ? 2 : 6;
        goldGrades.forEach((grade, index) => drawGradeCard(grade, 'Gold', index, y, goldColumns));
        y += Math.ceil(goldGrades.length / goldColumns) * (cardHeight + columnGap) + (isPhone ? 30 : 18);
        y += rateSheetSectionMargin(isPhone);
        drawHeading('Silver', SILVER_GRADES.length, colors.silver, y);
        y += 16;
        if (isPhone) {
            y += 14;
            const halfWidth = (width - pad * 2 - columnGap) / 2;
            drawBase(pad, y, '999 rate', configuredBaseRate('Silver'), halfWidth);
            drawBase(pad + halfWidth + columnGap, y, '925 basis', configuredSilver925Rate(), halfWidth);
            y += 146;
        }
        else {
            drawBase(pad, y, '999 rate', configuredBaseRate('Silver'));
            drawBase(pad + 258, y, '925 basis', configuredSilver925Rate(), 300);
            y += 98;
        }
        const silverGrades = SILVER_GRADES.filter(grade => grade.key !== '999' && grade.key !== '925');
        const otherColumns = isPhone ? 2 : 4;
        silverGrades.forEach((grade, index) => drawGradeCard(grade, 'Silver', index, y, otherColumns));
        y += Math.ceil(silverGrades.length / otherColumns) * (cardHeight + columnGap) + (isPhone ? 30 : 18);
        y += rateSheetSectionMargin(isPhone);
        drawHeading('Platinum', PLATINUM_GRADES.length, colors.platinum, y);
        y += 16;
        if (isPhone) {
            y += 14;
            drawBase(pad, y, '999 rate — pure platinum', configuredBaseRate('Platinum'), width - pad * 2);
            y += 146;
        }
        else {
            drawBase(pad, y, '999 rate — pure platinum', configuredBaseRate('Platinum'));
            y += 98;
        }
        PLATINUM_GRADES.forEach((grade, index) => drawGradeCard(grade, 'Platinum', index, y, otherColumns));
        ctx.beginPath();
        ctx.strokeStyle = colors.line;
        ctx.lineWidth = 1;
        ctx.moveTo(pad, height - 31);
        ctx.lineTo(width - pad, height - 31);
        ctx.stroke();
        text('ZPP GOLD TRADING  ·  DAILY BUYING PRICE GUIDE', pad, height - (isPhone ? 18 : 13), isPhone ? '700 16px Arial, sans-serif' : '700 9px Arial, sans-serif', colors.soft);
        text(`Generated ${new Date().toLocaleString('en-PH', { dateStyle: 'medium', timeStyle: 'short' })}`, width - pad, height - (isPhone ? 18 : 13), isPhone ? '16px Arial, sans-serif' : '10px Arial, sans-serif', colors.soft, 'right');
        const blob = await new Promise(resolve => canvas.toBlob(resolve, mimeType, imageType === 'jpg' ? .94 : undefined));
        if (!blob)
            throw new Error(`${imageLabel} generation failed`);
        const filename = `zpp-price-rates-${rateSheetDate}-${resolvedFormat}.${imageType}`;
        const file = new File([blob], filename, { type: mimeType });
        if (isPhone && navigator.share && navigator.canShare?.({ files: [file] })) {
            try {
                await navigator.share({ files: [file], title: 'ZPP Gold Trading price rates' });
                toast(`Phone ${imageLabel} opened — choose Save Image or Photos`);
                return;
            }
            catch (error) {
                if (error instanceof DOMException && error.name === 'AbortError') {
                    toast(`Phone ${imageLabel} share cancelled`);
                    return;
                }
            }
        }
        const url = URL.createObjectURL(blob), link = document.createElement('a');
        link.href = url;
        link.download = filename;
        document.body.appendChild(link);
        link.click();
        link.remove();
        setTimeout(() => URL.revokeObjectURL(url), 1000);
        toast(`${isPhone ? 'Phone' : 'Desktop'} price rate ${imageLabel} downloaded${isPhone ? ' — open it and choose Save to Photos' : ''}`);
    }
    catch (error) {
        console.error(`Price rate ${imageLabel} download failed`, error);
        toast(`Could not generate the price rate ${imageLabel}`);
    }
    finally {
        if (button) {
            button.disabled = false;
            button.removeAttribute('aria-busy');
        }
        if (label)
            label.textContent = `${isPhone ? 'Phone' : 'Desktop'} Download`;
    }
}
function renderGradeCard(metal, key, label) {
    const ov = isOverridden(metal, key);
    const editing = overrideEditors.has(overrideEditorId(metal, key));
    const rate = metalRate(metal, key);
    const editable = canEditDailyRates();
    const rateControl = editable && (editing || ov)
        ? `<input data-rate-editor="${metal}-${key}" type="text" inputmode="decimal" value="${rate}" onchange="commitOverride('${metal}','${key}', this.value)">`
        : `<span class="gc-value">${rate}</span>`;
    const rateAction = !editable ? '<span class="form-note">Locked by administrator</span>' : ov ? `<span class="ov-tag">overridden</span> · <button onclick="resetOverride('${metal}','${key}')">reset PHP rate</button>` : editing ? `<button onclick="cancelOverride('${metal}','${key}')">cancel override</button>` : `<button onclick="beginOverride('${metal}','${key}')">Override PHP rate</button>`;
    return `<div class="grade-card ${ov ? 'is-override' : ''}">
    <div class="gc-top"><span>${esc(label)}</span>${metal === 'Gold' ? `<span>×${configuredGradeMultiplier(metal, key).toFixed(3)}</span>` : ''}</div>
    <div class="gc-rate"><span class="unit">₱</span>${rateControl}<span class="unit">/g</span></div>
    <div class="gc-foot">${rateAction}</div>
  </div>`;
}
let formulaEditTarget = null;
function openDailyBaseEditor(metal) {
    if (!canEditDailyRates())
        return;
    if (!GRADES[metal])
        return;
    formulaEditTarget = { metal };
    document.getElementById('formula_edit_modal')?.remove();
    const base = configuredBaseRate(metal), silver925 = configuredSilver925Rate();
    const modal = document.createElement('div');
    modal.id = 'formula_edit_modal';
    modal.className = 'modal-backdrop';
    modal.innerHTML = `<form class="summary-modal" onsubmit="saveGradeFormula(event)" role="dialog" aria-modal="true" aria-labelledby="formula_edit_title">
    <div class="summary-modal-head"><div><div class="eyebrow">Daily rate setup</div><h2 id="formula_edit_title">Today's PHP base rate</h2></div><button type="button" class="modal-close" onclick="closeGradeFormulaEditor()" aria-label="Close">×</button></div>
    <p class="form-note" style="margin:16px 0;">${metal === 'Silver' ? 'Set the independent 999 rate and the 925 basis used to calculate 900, 800, 75%, and 60%.' : 'This exact PHP base rate applies to all ' + esc(metal) + ' grades.'} Rates are rounded to whole pesos with no centavos.</p>
    <div class="form-grid">
      <div class="field"><label>Metal</label><select id="formula_metal" onchange="changeFormulaEditorMetal(this.value)">${Object.keys(GRADES).map(name => `<option value="${name}" ${name === metal ? 'selected' : ''}>${name}</option>`).join('')}</select></div>
      <div class="field"><label>Today's ${metal === 'Silver' ? '999' : 'PHP base'} rate</label><input id="formula_base_rate" type="number" min="1" step="1" value="${roundPeso(base)}" oninput="updateGradeFormulaPreview()" required></div>
      ${metal === 'Silver' ? `<div class="field"><label>Today's 925 basis rate</label><input id="formula_silver_925_rate" type="number" min="1" step="1" value="${silver925}" oninput="updateGradeFormulaPreview()" required><span class="hint">900, 800, 75%, and 60% calculate from this rate.</span></div>` : ''}
    </div>
    <div class="stat" style="margin-top:14px"><div class="label">Active rate${metal === 'Silver' ? 's' : ''} for today</div><div class="value" id="formula_preview">${metal === 'Silver' ? `999: ${fmtMoney(base)}/g · 925: ${fmtMoney(silver925)}/g` : fmtMoney(base) + '/g'}</div></div>
    <div class="form-actions"><button type="button" class="btn secondary" onclick="closeGradeFormulaEditor()">Cancel</button><button type="submit" class="btn">Save today's base rate</button></div>
  </form>`;
    modal.addEventListener('click', event => { if (event.target === modal)
        closeGradeFormulaEditor(); });
    document.body.appendChild(modal);
    document.getElementById('formula_base_rate')?.focus();
}
function changeFormulaEditorMetal(metal) { openDailyBaseEditor(metal); }
function updateGradeFormulaPreview() {
    if (!formulaEditTarget)
        return;
    const base = Number(val('formula_base_rate')), preview = document.getElementById('formula_preview');
    const silver925 = Number(val('formula_silver_925_rate'));
    if (preview)
        preview.textContent = Number.isFinite(base) && base > 0 ? (formulaEditTarget.metal === 'Silver' && Number.isFinite(silver925) && silver925 > 0 ? `999: ${fmtMoney(base)}/g · 925: ${fmtMoney(silver925)}/g` : `${fmtMoney(base)}/g`) : 'Enter a valid PHP base rate';
}
function closeGradeFormulaEditor() { document.getElementById('formula_edit_modal')?.remove(); formulaEditTarget = null; }
async function saveGradeFormula(event) {
    event.preventDefault();
    if (!formulaEditTarget || !canEditDailyRates())
        return;
    const baseRate = roundPeso(Number(val('formula_base_rate')));
    if (!Number.isFinite(baseRate) || baseRate <= 0) {
        toast('Enter a valid PHP base rate');
        return;
    }
    const { metal } = formulaEditTarget;
    const silver925 = metal === 'Silver' ? roundPeso(Number(val('formula_silver_925_rate'))) : 0;
    if (metal === 'Silver' && (!Number.isFinite(silver925) || silver925 <= 0)) {
        toast('Enter a valid Silver 925 basis rate');
        return;
    }
    db.pricing.dailyFormula.effectiveDate = todayStr();
    db.pricing.dailyFormula.baseRates[metal] = baseRate;
    if (metal === 'Silver') {
        db.pricing.dailyFormula.baseRates.Silver925 = silver925;
        delete db.pricing.silver.overrides['925'];
    }
    closeGradeFormulaEditor();
    if (await savePricingDB()) {
        render();
        toast(`${metal} PHP base rate updated for today`);
    }
}
let featuredRemarksDraft = '';
function closeFeaturedRemarksEditor() { document.getElementById('featured_remarks_modal')?.remove(); }
function openFeaturedRemarksEditor() {
    if (!isAdmin())
        return;
    closeFeaturedRemarksEditor();
    const remarks = String(db.pricing.featured?.remarks ?? featuredRemarksDraft ?? '');
    const modal = document.createElement('div');
    modal.id = 'featured_remarks_modal';
    modal.className = 'modal-backdrop';
    modal.innerHTML = `<form class="summary-modal" onsubmit="saveFeaturedRemarks(event)" role="dialog" aria-modal="true" aria-labelledby="featured_remarks_title">
    <div class="summary-modal-head"><div><div class="eyebrow">Featured buying range</div><h2 id="featured_remarks_title">Remarks</h2></div><button type="button" class="modal-close" onclick="closeFeaturedRemarksEditor()" aria-label="Close">×</button></div>
    <div class="field" style="margin-top:16px;"><label for="featured_remarks_text">Remark shown with the pinned range</label><textarea id="featured_remarks_text" maxlength="120" placeholder="Example: Clean items only">${esc(remarks)}</textarea><span class="hint">This remark also appears in downloaded JPG and PNG rate sheets.</span></div>
    <div class="form-actions"><button type="button" class="btn secondary" onclick="closeFeaturedRemarksEditor()">Cancel</button><button type="submit" class="btn">Save remarks</button></div>
  </form>`;
    modal.addEventListener('click', event => { if (event.target === modal)
        closeFeaturedRemarksEditor(); });
    document.body.appendChild(modal);
    document.getElementById('featured_remarks_text')?.focus();
}
async function saveFeaturedRemarks(event) {
    event.preventDefault();
    const remarks = val('featured_remarks_text').trim();
    if (db.pricing.featured) {
        db.pricing.featured.remarks = remarks;
        if (!await savePricingDB())
            return;
        closeFeaturedRemarksEditor();
        render();
        toast('Featured remarks saved');
        return;
    }
    featuredRemarksDraft = remarks;
    closeFeaturedRemarksEditor();
    const button = document.getElementById('featured_remarks_button');
    if (button)
        button.textContent = remarks ? 'Remarks ✓' : 'Remarks';
    toast(remarks ? 'Remarks ready to save with the pinned range' : 'Remarks cleared');
}
function renderFeaturedBox() {
    const f = db.pricing.featured;
    if (!f) {
        return `<div class="featured-box">
      <span class="fx-label">Pin a grade to quote a buying range to staff</span>
      <div class="fx-edit">
        <select id="fx_metal" onchange="updateFxKeyOptions()">${['Gold', 'Silver', 'Platinum'].map(m => `<option>${m}</option>`).join('')}</select>
        <select id="fx_key">${GRADES['Gold'].map(k => `<option value="${k}">${gradeLabel('Gold', k)}</option>`).join('')}</select>
        <input id="fx_low" type="text" inputmode="decimal" placeholder="Low">
        <input id="fx_high" type="text" inputmode="decimal" placeholder="High">
        <button id="featured_remarks_button" class="btn small secondary" style="color:var(--cream-text);border-color:#45412F;" onclick="openFeaturedRemarksEditor()">Remarks${featuredRemarksDraft ? ' ✓' : ''}</button>
        <button class="btn small" onclick="saveFeaturedFromForm()">Pin</button>
      </div>
    </div>`;
    }
    return `<div class="featured-box">
    <span class="fx-grade">${esc(gradeLabel(f.metal, f.key))}</span>
    <span class="fx-range">₱${Number(f.low).toLocaleString()}–${Number(f.high).toLocaleString()}</span>
    ${f.remarks ? `<span class="fx-label">${esc(f.remarks)}</span>` : ''}
    <button class="btn small secondary" style="color:var(--cream-text);border-color:#45412F;" onclick="clearFeatured()">Unpin</button>
  </div>`;
}
function updateFxKeyOptions() {
    const m = val('fx_metal');
    const sel = document.getElementById('fx_key');
    if (sel)
        sel.innerHTML = GRADES[m].map(k => `<option value="${k}">${gradeLabel(m, k)}</option>`).join('');
}
async function saveFeaturedFromForm() {
    const metal = val('fx_metal'), key = val('fx_key'), low = val('fx_low'), high = val('fx_high');
    if (low === '' || high === '') {
        toast('Enter both a low and high value');
        return;
    }
    const remarks = featuredRemarksDraft;
    featuredRemarksDraft = '';
    await setFeatured(metal, key, low, high, remarks);
}
function val(id) { const e = document.getElementById(id); return e ? e.value : ''; }
/* ============================= ADMIN EDIT MODALS ============================= */
function openAdminEditModal(title, formMarkup, saveAction, deleteAction = '') {
    if (!isAdmin()) {
        toast('Administrator access required');
        return;
    }
    closeAdminEditModal();
    const modal = document.createElement('div');
    modal.id = 'admin_edit_modal';
    modal.className = 'modal-backdrop';
    modal.innerHTML = `<div class="edit-modal" role="dialog" aria-modal="true" aria-labelledby="admin_edit_title">
    <div class="summary-modal-head"><div><div class="eyebrow">Administrator edit</div><h2 id="admin_edit_title">${esc(title)}</h2></div><button class="modal-close" onclick="closeAdminEditModal()" aria-label="Close">×</button></div>
    ${formMarkup}
    <div class="form-actions">${deleteAction ? `<button class="btn danger" onclick="${deleteAction}()">${deleteAction === 'deleteLiquidationRecord' ? 'Reverse liquidation' : deleteAction === 'reverseInventoryPurchase' ? 'Reverse purchase' : 'Delete record'}</button>` : ''}<button class="btn secondary" onclick="closeAdminEditModal()">Cancel</button><button class="btn" onclick="${saveAction}()">Save changes</button></div>
  </div>`;
    modal.addEventListener('click', event => { if (event.target === modal)
        closeAdminEditModal(); });
    document.body.appendChild(modal);
    modal.querySelector('input, select, textarea')?.focus();
}
function closeAdminEditModal() { document.getElementById('admin_edit_modal')?.remove(); }
function adminEditButton(kind, id) { return isAdmin() ? `<button class="btn secondary small" onclick="open${kind}Edit('${id}')">Edit</button>` : ''; }
function adminEditGuard() { if (!isAdmin()) {
    toast('Administrator access required');
    return false;
} return true; }
let deleteConfirmationResolve = null;
function closeDeleteConfirmation(confirmed = false) {
    document.getElementById('delete_confirmation_modal')?.remove();
    const resolve = deleteConfirmationResolve;
    deleteConfirmationResolve = null;
    if (resolve)
        resolve(confirmed);
}
function confirmDeletion(title, message, details = []) {
    closeDeleteConfirmation(false);
    return new Promise(resolve => {
        deleteConfirmationResolve = resolve;
        const modal = document.createElement('div');
        modal.id = 'delete_confirmation_modal';
        modal.className = 'modal-backdrop delete-confirm-backdrop';
        modal.innerHTML = `<div class="delete-confirm-modal" role="alertdialog" aria-modal="true" aria-labelledby="delete_confirmation_title" aria-describedby="delete_confirmation_message">
      <div class="delete-confirm-icon" aria-hidden="true">!</div>
      <div class="delete-confirm-copy"><div class="eyebrow">Administrator confirmation</div><h2 id="delete_confirmation_title">${esc(title)}</h2><p id="delete_confirmation_message">${esc(message)}</p></div>
      ${details.length ? `<div class="delete-confirm-details">${details.map(detail => `<div><span>${esc(detail.label)}</span><strong>${esc(detail.value)}</strong></div>`).join('')}</div>` : ''}
      <div class="delete-confirm-warning"><strong>This action cannot be undone.</strong><span>Please verify the record before continuing.</span></div>
      <div class="form-actions delete-confirm-actions"><button class="btn secondary" onclick="closeDeleteConfirmation(false)">Cancel</button><button class="btn danger" id="confirm_delete_button" onclick="closeDeleteConfirmation(true)">Delete permanently</button></div>
    </div>`;
        modal.addEventListener('click', event => { if (event.target === modal)
            closeDeleteConfirmation(false); });
        modal.addEventListener('keydown', event => { if (event.key === 'Escape')
            closeDeleteConfirmation(false); });
        document.body.appendChild(modal);
        requestAnimationFrame(() => modal.querySelector('.btn.secondary')?.focus());
    });
}
// Keep validation visible above stacked dialogs, with no automatic financial replay.
function transactionDialogFeedback(kind, message = '', offerRefresh = false) {
    const error = document.getElementById(`${kind}_error`), refresh = document.getElementById(`${kind}_refresh`);
    if (error) {
        error.textContent = message;
        error.hidden = !message;
    }
    if (refresh)
        refresh.hidden = !offerRefresh;
    if (message && !error)
        toast(message);
}
async function refreshTransactionDialog(kind) {
    if (!adminEditGuard() || cashflowPurchaseCancellationBusy || liquidationRecordingBusy)
        return;
    const pending = pendingCashflowPurchaseCancellation ? { ...pendingCashflowPurchaseCancellation } : null;
    const modal = document.getElementById('complete_liquidation_batch_modal'), batchId = modal?.dataset?.batchId;
    const reason = val('cashflow_purchase_cancel_reason');
    const draft = { date: val('complete_batch_date'), total: val('complete_batch_total'), payment: val('complete_batch_payment'), notes: val('complete_batch_notes') };
    const button = document.getElementById(`${kind}_refresh`);
    if (button)
        button.disabled = true;
    try {
        const response = await fetch('/api/state', { cache: 'no-store' }), state = await response.json();
        if (!response.ok)
            throw new Error(state.error || 'Could not refresh the ledger');
        if (!Number.isInteger(state._revision) || !Array.isArray(state.stock) || !Array.isArray(state.liquidationBatches))
            throw new Error('Could not confirm the latest ledger');
        db = state;
        ensureShape();
        render();
        if (kind === 'purchase_cancel' && pending) {
            const records = db.stock.filter(item => isPurchaseRecord(item) && String(item.batchId || item.id) === pending.transactionId);
            if (!records.length)
                throw new Error('This purchase was already reversed or is no longer available. Close this dialog and check Purchase history.');
            openPurchaseHistoryReversal(pending.transactionId);
            const field = document.getElementById('cashflow_purchase_cancel_reason');
            if (field)
                field.value = reason;
            transactionDialogFeedback(kind, 'Ledger refreshed. Review this receipt and press Confirm again.');
        }
        else if (kind === 'liquidation_complete' && batchId) {
            if (!db.liquidationBatches.some(batch => batch.id === batchId))
                throw new Error('This batch was already recorded or changed. Close this dialog and check Liquidation history.');
            closeCompleteLiquidationBatch();
            openCompleteLiquidationBatch(batchId);
            for (const [id, value] of [['complete_batch_date', draft.date], ['complete_batch_total', draft.total], ['complete_batch_payment', draft.payment], ['complete_batch_notes', draft.notes]]) {
                const field = document.getElementById(id);
                if (field)
                    field.value = value;
            }
            const batch = db.liquidationBatches.find(batch => batch.id === batchId);
            updateCompleteLiquidationProfit(batch.lines.reduce((sum, line) => sum + Number(line.cost || 0), 0));
            transactionDialogFeedback(kind, 'Ledger refreshed. Review the latest batch weight and cost before recording.');
        }
    }
    catch (error) {
        transactionDialogFeedback(kind, error.message || 'Refresh failed. Check the connection.', true);
    }
    finally {
        if (button)
            button.disabled = false;
    }
}
/* ============================= CUSTOMERS ============================= */
let custSearch = '', custOpen = null;
let customerSalesMonth = todayStr().slice(0, 7), customerSalesYear = todayStr().slice(0, 4), customerSalesRankBy = 'monthly', customerSalesLeaderboardMinimized = false;
function customerStockHistory(customer) {
    const normalizedName = String(customer?.name || '').trim().toLowerCase();
    return db.stock.filter(item => item.customerId === customer.id || (!item.customerId && normalizedName && String(item.customerName || '').trim().toLowerCase() === normalizedName));
}
function customerSalesTotals(items) {
    const transactionIds = new Set(items.map(item => item.batchId || item.id));
    return {
        transactions: transactionIds.size,
        items: items.length,
        weight: roundWeight(items.reduce((sum, item) => sum + Number(item.netWeight || 0), 0)),
        payout: roundMoney(items.reduce((sum, item) => sum + Number(item.payout ?? item.cost ?? 0), 0))
    };
}
function customerSalesLeaderboard(month = customerSalesMonth, year = customerSalesYear, rankBy = customerSalesRankBy) {
    return db.customers.map(customer => {
        const history = customerStockHistory(customer);
        return { customer, monthly: customerSalesTotals(history.filter(item => String(item.date || '').slice(0, 7) === month)), yearly: customerSalesTotals(history.filter(item => String(item.date || '').slice(0, 4) === year)) };
    }).sort((a, b) => {
        const primary = Number(b[rankBy]?.payout || 0) - Number(a[rankBy]?.payout || 0);
        if (primary)
            return primary;
        const secondary = Number(b[rankBy]?.weight || 0) - Number(a[rankBy]?.weight || 0);
        return secondary || String(a.customer.name).localeCompare(String(b.customer.name));
    });
}
function customerSalesPeriodLabel(month) {
    const [year, value] = String(month || '').split('-').map(Number);
    return Number.isFinite(year) && Number.isFinite(value) ? new Date(Date.UTC(year, value - 1, 1)).toLocaleString('en-PH', { month: 'long', year: 'numeric' }) : month;
}
function customerSalesCell(total) {
    return `<strong>${fmtMoney(total.payout)}</strong><br><span class="form-note">${total.transactions} transaction${total.transactions === 1 ? '' : 's'} · ${fmtWeight(total.weight)}</span>`;
}
function setCustomerSalesMonth(value) { if (/^\d{4}-\d{2}$/.test(value)) {
    customerSalesMonth = value;
    render();
} }
function setCustomerSalesYear(value) { if (/^\d{4}$/.test(value)) {
    customerSalesYear = value;
    render();
} }
function setCustomerSalesRankBy(value) { customerSalesRankBy = value === 'yearly' ? 'yearly' : 'monthly'; render(); }
function toggleCustomerSalesLeaderboard() { customerSalesLeaderboardMinimized = !customerSalesLeaderboardMinimized; render(); }
function renderCustomers() {
    const list = db.customers.filter(c => (c.name + c.contact).toLowerCase().includes(custSearch.toLowerCase()));
    const leaderboard = customerSalesLeaderboard();
    const topSeller = leaderboard[0];
    return `
  <section class="block">
    <div class="batch-head"><div><h2 class="block-title">Customer sales leaderboard</h2><p class="form-note">Compare monthly and yearly purchases from each customer. The highest payout is ranked first.</p></div><button class="btn secondary small" type="button" onclick="toggleCustomerSalesLeaderboard()">${customerSalesLeaderboardMinimized ? 'Expand' : 'Minimize'}</button></div>
    ${customerSalesLeaderboardMinimized ? '<div class="empty-note">Customer sales rankings are minimized.</div>' : `
    <div class="filter-row">
      <div class="field"><label for="customer_sales_month">Month</label><input id="customer_sales_month" type="month" value="${esc(customerSalesMonth)}" onchange="setCustomerSalesMonth(this.value)"></div>
      <div class="field"><label for="customer_sales_year">Year</label><input id="customer_sales_year" type="number" min="2000" max="2100" value="${esc(customerSalesYear)}" onchange="setCustomerSalesYear(this.value)"></div>
      <div class="field"><label for="customer_sales_rank">Rank customers by</label><select id="customer_sales_rank" onchange="setCustomerSalesRankBy(this.value)"><option value="monthly" ${customerSalesRankBy === 'monthly' ? 'selected' : ''}>Monthly payout</option><option value="yearly" ${customerSalesRankBy === 'yearly' ? 'selected' : ''}>Yearly payout</option></select></div>
    </div>
    ${topSeller && topSeller[customerSalesRankBy].payout > 0 ? `<div class="summary-grand"><div><span>Top seller by ${customerSalesRankBy === 'monthly' ? customerSalesPeriodLabel(customerSalesMonth) : customerSalesYear}</span><strong>${esc(topSeller.customer.name)}</strong></div><div>${fmtMoney(topSeller[customerSalesRankBy].payout)}</div></div>` : '<div class="empty-note">No customer purchases were recorded for the selected ranking period.</div>'}
    ${tableOrEmpty(leaderboard, (entry, index) => `<tr><td class="num customer-sales-rank"><strong>${index + 1}</strong></td><td><strong>${esc(entry.customer.name)}</strong><br><span class="form-note">${esc(entry.customer.contact || 'No contact')}</span></td><td class="num">${customerSalesCell(entry.monthly)}</td><td class="num">${customerSalesCell(entry.yearly)}</td></tr>`, ['Rank', 'Customer', `Monthly · ${customerSalesPeriodLabel(customerSalesMonth)}`, `Yearly · ${customerSalesYear}`], 'No customers on file yet.')}
    `}
  </section>

  <section class="block">
    <h2 class="block-title">Add a customer</h2>
    <div class="form-grid">
      <div class="field"><label>Name</label><input id="c_name" placeholder="Full name"></div>
      <div class="field"><label>Contact</label><input id="c_contact" placeholder="Phone / address"></div>
      <div class="field span-2"><label>Notes</label><textarea id="c_notes" placeholder="Optional remarks"></textarea></div>
    </div>
    <div class="form-actions"><button class="btn" onclick="addCustomer()">Save customer</button></div>
  </section>

  <section class="block">
    <h2 class="block-title">Customers on file</h2>
    <div class="filter-row">
      <div class="field"><label>Search</label><input id="customer_search" value="${esc(custSearch)}" oninput="updateCustomerSearch(this.value)" placeholder="Search name or contact"></div>
    </div>
    <div id="customer_results">${renderCustomerTable(list)}</div>
  </section>
  `;
}
function renderCustomerTable(list) {
    return tableOrEmpty(list, c => {
        const history = customerStockHistory(c);
        const totalPayout = history.reduce((a, s) => a + Number(s.payout ?? s.cost ?? 0), 0);
        return `<tr><td>${esc(c.name)}</td><td>${esc(c.contact || '—')}</td><td>${esc(c.notes || '—')}</td>
      <td class="num">${history.length} sale(s) · ${fmtMoney(totalPayout)}</td>
      <td><div class="form-actions"><button class="btn secondary small" onclick="toggleCustHist('${c.id}')">${custOpen === c.id ? 'Hide' : 'View'} history</button>${adminEditButton('Customer', c.id)}</div></td></tr>
      ${custOpen === c.id ? `<tr><td colspan="5"><div class="customer-hist">${history.length ? history.map(s => `${fmtDate(s.date)} — ${s.metal} ${esc(s.karat)} ${esc(s.itemType)}, ${fmtWeight(s.netWeight)}, ${fmtMoney(s.payout)} (${s.status})`).join('<br>') : 'No purchases from this customer yet.'}</div></td></tr>` : ''}`;
    }, ['Name', 'Contact', 'Notes', 'Selling history', ''], custSearch ? 'No customers match your search.' : 'No customers yet.');
}
function updateCustomerSearch(value) {
    custSearch = value;
    const list = db.customers.filter(c => (c.name + c.contact).toLowerCase().includes(custSearch.toLowerCase()));
    const results = document.getElementById('customer_results');
    if (results)
        results.innerHTML = renderCustomerTable(list);
}
function toggleCustHist(id) { custOpen = (custOpen === id ? null : id); render(); }
function addCustomer() {
    const name = val('c_name').trim(), contact = val('c_contact').trim(), notes = val('c_notes').trim();
    if (!name) {
        toast('Enter a customer name');
        return;
    }
    db.customers.push({ id: uid('cust'), name, contact, notes });
    saveDB();
    render();
    toast('Customer added');
}
let editingCustomerId = null;
function openCustomerEdit(id) {
    const customer = db.customers.find(c => c.id === id);
    if (!customer || !adminEditGuard())
        return;
    editingCustomerId = id;
    openAdminEditModal('Edit customer', `<div class="form-grid">
    <div class="field"><label>Name</label><input id="edit_customer_name" value="${esc(customer.name)}"></div>
    <div class="field"><label>Contact</label><input id="edit_customer_contact" value="${esc(customer.contact || '')}"></div>
    <div class="field span-2"><label>Notes</label><textarea id="edit_customer_notes">${esc(customer.notes || '')}</textarea></div>
  </div>`, 'saveCustomerEdit', 'deleteCustomerRecord');
}
async function saveCustomerEdit() {
    if (!adminEditGuard())
        return;
    const customer = db.customers.find(c => c.id === editingCustomerId), name = val('edit_customer_name').trim();
    if (!customer)
        return;
    if (!name) {
        toast('Customer name is required');
        return;
    }
    customer.name = name;
    customer.contact = val('edit_customer_contact').trim();
    customer.notes = val('edit_customer_notes').trim();
    db.stock.filter(s => s.customerId === customer.id).forEach(s => s.customerName = name);
    closeAdminEditModal();
    await saveDB();
    render();
    toast('Customer updated');
}
async function deleteCustomerRecord() {
    if (!adminEditGuard())
        return;
    const customer = db.customers.find(c => c.id === editingCustomerId);
    if (!customer)
        return;
    const history = db.stock.filter(item => item.customerId === customer.id);
    const historyNote = history.length
        ? `${history.length} existing purchase${history.length === 1 ? '' : 's'} will remain in transaction and inventory history under the saved customer name.`
        : 'This customer has no purchase history.';
    if (!await confirmDeletion('Delete customer?', `Permanently remove ${customer.name} from customer management. ${historyNote}`, [
        { label: 'Customer', value: customer.name }, { label: 'Contact', value: customer.contact || 'No contact information' },
        { label: 'Purchase history retained', value: String(history.length) }
    ]))
        return;
    const previousLinks = history.map(item => ({ item, customerId: item.customerId }));
    history.forEach(item => { item.customerName = item.customerName || customer.name; delete item.customerId; });
    db.customers = db.customers.filter(c => c.id !== customer.id);
    closeAdminEditModal();
    if (await saveDB()) {
        render();
        toast(history.length ? 'Customer deleted; purchase history retained' : 'Customer deleted');
    }
    else {
        db.customers.push(customer);
        previousLinks.forEach(({ item, customerId }) => { item.customerId = customerId; });
        render();
    }
}
/* ============================= BUYING ============================= */
let purchaseBatch = [];
let purchaseCommitBusy = false;
let pendingPurchaseCommit = null;
let buyingDraftForm = {};
let buyingDraftSaveTimer = null;
let buyingDraftMutationQueue = Promise.resolve();
let buyingDraftGeneration = 0;
let buyingDraftSessionGeneration = 0;
let buyingDraftSaveVersion = 0;
let buyingDraftSavedDate = '';
let buyingDraftLoaded = false;
let buyingDraftLoading = false;
let cashflowCardMinimized = false;
function toggleCashflowCard() {
    cashflowCardMinimized = !cashflowCardMinimized;
    const card = document.getElementById('buying_cashflow_card');
    if (card)
        card.innerHTML = cashflowCardMarkup();
}
function cashflowCardMarkup() {
    const cashflowDate = cashflowDateStr();
    const snapshot = currentCashflow?.date === cashflowDate ? currentCashflow : null;
    const centralized = Boolean(snapshot?.centralized);
    const configured = Boolean(snapshot?.configured) && snapshot?.cashOnHand !== null && Number.isFinite(Number(snapshot?.cashOnHand));
    const balance = centralized ? 'Central master' : configured ? fmtMoney(snapshot.cashOnHand) : 'Not set';
    const updated = snapshot?.setAt ? new Date(snapshot.setAt).toLocaleString('en-PH', { dateStyle: 'medium', timeStyle: 'short' }) : '';
    return `<section class="cashflow-card ${configured && Number(snapshot.cashOnHand) < 0 ? 'is-negative' : ''} ${cashflowCardMinimized ? 'is-minimized' : ''}">
    <div class="cashflow-main">
      <div class="cashflow-balance"><div class="cashflow-title-row"><span class="cashflow-eyebrow">${centralized ? 'Central cashflow master' : 'Cash on hand'} · ${fmtDate(cashflowDate)}</span><button class="cashflow-toggle" onclick="toggleCashflowCard()" aria-expanded="${!cashflowCardMinimized}">${cashflowCardMinimized ? 'Expand' : 'Minimize'}</button></div><strong>${balance}</strong>${cashflowCardMinimized ? '' : `<small>${centralized ? 'Synced from Central Hub master cashflow' : configured ? `Live balance after cash purchases for this cashflow day${updated ? ` · adjusted ${esc(updated)} by ${esc(snapshot.setBy || 'Admin')}` : ''}` : 'Waiting for an administrator to set the available cash'}</small>`}</div>
      ${cashflowCardMinimized ? '' : `<div class="cashflow-actions"><button class="btn secondary" onclick="openCashflowDetails()">View cash flow</button>${centralized ? '<span class="cashflow-readonly">Central Hub master</span>' : isAdmin() ? `${configured ? '<button class="btn secondary" onclick="openCashflowResetConfirmation()">Reset IN / OUT</button>' : ''}<button class="btn cashflow-edit" onclick="openCashflowEditor()">${configured ? 'Edit cash on hand' : 'Set cash on hand'}</button>` : '<span class="cashflow-readonly">Admin controlled</span>'}</div>`}
    </div>
    <div class="cashflow-flow-strip"><strong>${new Date(cashflowDate + 'T00:00:00').toLocaleDateString('en-PH', { weekday: 'short', month: 'short', day: '2-digit' })}</strong><span class="cashflow-in">IN ${fmtMoney(snapshot?.cashIn || 0)}</span><span class="cashflow-out">OUT ${fmtMoney(snapshot?.cashOut || 0)}</span></div>
    ${cashflowCardMinimized ? '' : `<div class="cashflow-stats">
      <div><span>Bought today</span><strong>${fmtMoney(snapshot?.totalPurchases || 0)}</strong><small>${snapshot?.purchaseCount || 0} item${snapshot?.purchaseCount === 1 ? '' : 's'} · all payment methods</small></div>
      <div><span>Cash paid today</span><strong>${fmtMoney(snapshot?.cashPurchases || 0)}</strong><small>Deducted from cash on hand</small></div>
      <div><span>Non-cash today</span><strong>${fmtMoney(snapshot?.nonCashPurchases || 0)}</strong><small>Bank transfer and GCash</small></div>
    </div>`}
  </section>`;
}
async function syncCashflow() {
    if (cashflowSyncBusy || !currentUser || !(location.protocol === 'http:' || location.protocol === 'https:'))
        return;
    cashflowSyncBusy = true;
    try {
        const requestedDate = cashflowDateStr();
        const previousDate = currentCashflow?.date || '';
        const response = await fetch(`${CENTRAL_CASHFLOW_URL}?date=${encodeURIComponent(requestedDate)}`, { cache: 'no-store' });
        if (response.status === 401) {
            showLogin();
            return;
        }
        const result = await response.json().catch(() => null);
        if (!response.ok)
            throw new Error(result?.error || 'Cashflow sync failed');
        if (!result || result.date !== requestedDate || (result.configured && (result.cashOnHand === null || !Number.isFinite(Number(result.cashOnHand)))))
            throw new Error('Cashflow sync returned an invalid balance');
        currentCashflow = result;
        if (!cashflowHistoryDate || cashflowHistoryDate === previousDate || cashflowHistoryDate === requestedDate) {
            cashflowHistoryDate = requestedDate;
            cashflowHistorySnapshot = result;
        }
        const card = document.getElementById('buying_cashflow_card');
        if (card)
            card.innerHTML = cashflowCardMarkup();
        renderCashflowDetailsContent();
        renderCashflowAdjustmentDetailsContent();
    }
    catch (error) {
        console.error('Cashflow sync failed', error);
    }
    finally {
        cashflowSyncBusy = false;
    }
}
function closeCashflowEditor() { document.getElementById('cashflow_editor_modal')?.remove(); }
function closeCashflowResetConfirmation() { document.getElementById('cashflow_reset_modal')?.remove(); }
function closeCashflowDetails() { document.getElementById('cashflow_details_modal')?.remove(); }
function cashflowDetailSnapshot() { return cashflowHistorySnapshot || currentCashflow || {}; }
function cashflowTime(value) {
    if (!value)
        return 'Time unavailable';
    return new Date(value).toLocaleTimeString('en-PH', { hour: 'numeric', minute: '2-digit' });
}
function cashflowPagination(kind, total, page) {
    const pages = Math.max(1, Math.ceil(total / CASHFLOW_PAGE_SIZE));
    if (pages <= 1)
        return '';
    return `<div class="cashflow-pagination"><span>Page ${page} of ${pages} · ${total} records</span><div><button class="btn secondary small" onclick="changeCashflowPage('${kind}',-1)" ${page <= 1 ? 'disabled' : ''}>Previous</button><button class="btn secondary small" onclick="changeCashflowPage('${kind}',1)" ${page >= pages ? 'disabled' : ''}>Next</button></div></div>`;
}
function changeCashflowPage(kind, direction) {
    const total = kind === 'purchases' ? filteredCashflowTransactions().length : filteredCashflowAdjustments().length;
    const pages = Math.max(1, Math.ceil(total / CASHFLOW_PAGE_SIZE));
    if (kind === 'purchases')
        cashflowPurchasePage = Math.min(Math.max(cashflowPurchasePage + direction, 1), pages);
    else
        cashflowAdjustmentPage = Math.min(Math.max(cashflowAdjustmentPage + direction, 1), pages);
    if (kind === 'purchases')
        renderCashflowDetailsContent();
    else
        renderCashflowAdjustmentDetailsContent();
}
function cashflowMatches(values) {
    const query = cashflowSearch.trim().toLowerCase();
    return !query || values.filter(value => value != null).join(' ').toLowerCase().includes(query);
}
function filteredCashflowTransactions() {
    return (cashflowDetailSnapshot().transactions || []).filter(transaction => cashflowMatches([
        cashflowTime(transaction.recordedAt), transaction.customerName, transaction.paymentMethod, transaction.payout,
        fmtMoney(transaction.payout), transaction.itemCount, ...(transaction.items || []),
        transaction.reverted ? 'reverted cancellation' : String(transaction.paymentMethod).toLowerCase() === 'cash' ? 'cash deduction' : 'no cash effect'
    ]));
}
function filteredCashflowAdjustments() {
    const labels = { set: 'Set balance', add: 'Cash added', deduct: 'Cash deducted', reset: 'IN / OUT reset', revert: 'Purchase reverted' };
    const query = cashflowAdjustmentSearch.trim().toLowerCase();
    return (cashflowDetailSnapshot().adjustments || []).filter(adjustment => !query || [
        cashflowTime(adjustment.createdAt), labels[adjustment.operation], adjustment.operation, adjustment.note,
        adjustment.createdBy, adjustment.amount, fmtMoney(adjustment.amount), adjustment.balanceAfter, fmtMoney(adjustment.balanceAfter)
    ].filter(value => value != null).join(' ').toLowerCase().includes(query));
}
function updateCashflowSearch(value) {
    cashflowSearch = String(value || '');
    cashflowPurchasePage = 1;
    cashflowAdjustmentPage = 1;
    renderCashflowDetailsContent();
    requestAnimationFrame(() => { const input = document.getElementById('cashflow_search'); if (input) {
        input.focus();
        input.setSelectionRange?.(input.value.length, input.value.length);
    } });
}
function updateCashflowAdjustmentSearch(value) {
    cashflowAdjustmentSearch = String(value || '');
    cashflowAdjustmentPage = 1;
    renderCashflowAdjustmentDetailsContent();
    requestAnimationFrame(() => { const input = document.getElementById('cashflow_adjustment_search'); if (input) {
        input.focus();
        input.setSelectionRange?.(input.value.length, input.value.length);
    } });
}
let pendingCashflowPurchaseCancellation = null;
let cashflowPurchaseCancellationBusy = false;
let purchaseCancellationDependencies = [];
function closeCashflowPurchaseCancellation() {
    if (cashflowPurchaseCancellationBusy)
        return;
    document.getElementById('cashflow_purchase_cancel_modal')?.remove();
    pendingCashflowPurchaseCancellation = null;
}
function openCashflowPurchaseCancellation(transactionId) {
    if (!adminEditGuard() || cashflowPurchaseCancellationBusy)
        return;
    const snapshot = cashflowDetailSnapshot(), transaction = (snapshot.transactions || []).find(item => item.id === transactionId);
    if (!transaction || transaction.reverted) {
        toast('This transaction is no longer available to revert');
        return;
    }
    openPurchaseCancellation(transaction, snapshot.date || cashflowHistoryDate || cashflowDate, 'cashflow');
}
function openPurchaseHistoryReversal(transactionId) {
    if (!adminEditGuard() || cashflowPurchaseCancellationBusy)
        return;
    const records = db.stock.filter(item => isPurchaseRecord(item) && String(item.batchId || item.id) === transactionId);
    if (!records.length) {
        toast('This purchase is no longer available to reverse');
        return;
    }
    const first = records[0], recordedAt = Date.parse(String(first.recordedAt ?? '')), date = Number.isFinite(recordedAt) ? cashflowDateStr(new Date(recordedAt)) : first.date;
    openPurchaseCancellation({ id: transactionId, customerName: first.customerName || 'Walk-in', purchaseDate: first.date, itemCount: records.length, payout: records.reduce((sum, item) => sum + Number(item.payout || 0), 0), items: records.map(item => `${item.metal} ${gradeLabel(item.metal, item.karat)}`) }, date, 'purchase-history');
}
function openPurchaseCancellation(transaction, date, source) {
    if (!adminEditGuard() || cashflowPurchaseCancellationBusy)
        return;
    closeCashflowPurchaseCancellation();
    pendingCashflowPurchaseCancellation = { transactionId: transaction.id, date, revision: db._revision, source, compact: true };
    purchaseCancellationDependencies = [];
    const modal = document.createElement('div');
    modal.id = 'cashflow_purchase_cancel_modal';
    modal.className = 'modal-backdrop';
    modal.innerHTML = `<div class="inventory-move-modal" role="dialog" aria-modal="true" aria-labelledby="cashflow_purchase_cancel_title"><div class="summary-modal-head"><div><p class="eyebrow">Cancel recorded buying transaction</p><h2 id="cashflow_purchase_cancel_title">Reverse purchase?</h2></div><button class="modal-close" type="button" onclick="closeCashflowPurchaseCancellation()" aria-label="Close">×</button></div><p>This cancels the whole transaction and removes its items from inventory. Its Cash payment is returned to the current cashflow day; non-cash payments do not change cash on hand.</p><div class="move-confirmation-summary"><div><span>Seller</span><strong>${esc(transaction.customerName)}</strong></div><div><span>Purchase date</span><strong>${fmtDate(transaction.purchaseDate || pendingCashflowPurchaseCancellation.date)}</strong></div><div><span>Items</span><strong>${transaction.itemCount}</strong></div><div><span>Total purchase</span><strong>${fmtMoney(transaction.payout)}</strong></div></div><p class="form-note">${esc(transaction.items.join(' · '))}</p><p class="form-note">Only this receipt is cancelled. Unused pool components are detached without cancelling other purchases. Reverse linked liquidation, refining, or splits first. The cancellation and cash reversal remain in history.</p><div class="field"><label for="cashflow_purchase_cancel_reason">Reason for cancellation</label><textarea id="cashflow_purchase_cancel_reason" maxlength="500" placeholder="Example: Seller was not paid; purchase cancelled"></textarea></div><p id="purchase_cancel_error" class="form-note transaction-dialog-error" role="alert" hidden></p><div class="form-actions"><button id="purchase_cancel_dependency" class="btn secondary transaction-dialog-refresh" type="button" onclick="openPurchaseReversalDependency()" hidden>Open linked Liquidation</button><button id="purchase_cancel_refresh" class="btn secondary transaction-dialog-refresh" type="button" onclick="refreshTransactionDialog('purchase_cancel')" hidden>Refresh ledger</button><button class="btn secondary" type="button" onclick="closeCashflowPurchaseCancellation()">Keep purchase</button><button id="cashflow_purchase_cancel_submit" class="btn danger" type="button" onclick="submitCashflowPurchaseCancellation()">Confirm revert purchase</button></div></div>`;
    modal.addEventListener('click', event => { if (event.target === modal)
        closeCashflowPurchaseCancellation(); });
    document.body.appendChild(modal);
    modal.querySelector('textarea')?.focus();
}
function openPurchaseReversalDependency() {
    if (!adminEditGuard() || cashflowPurchaseCancellationBusy)
        return;
    const dependency = purchaseCancellationDependencies[0];
    if (!dependency)
        return;
    closeCashflowPurchaseCancellation();
    closePurchaseSellerItems();
    goTab('liquidation');
    if (dependency.type === 'open')
        openLiquidationBatchEdit(dependency.id);
    else
        openLiquidationEdit(dependency.id);
}
async function submitCashflowPurchaseCancellation() {
    if (!adminEditGuard() || cashflowPurchaseCancellationBusy || !pendingCashflowPurchaseCancellation)
        return;
    const pending = { ...pendingCashflowPurchaseCancellation }, reason = val('cashflow_purchase_cancel_reason').trim();
    transactionDialogFeedback('purchase_cancel');
    if (!reason) {
        transactionDialogFeedback('purchase_cancel', 'Enter a reason for cancelling this purchase');
        document.getElementById('cashflow_purchase_cancel_reason')?.focus?.();
        return;
    }
    cashflowPurchaseCancellationBusy = true;
    const button = document.getElementById('cashflow_purchase_cancel_submit');
    if (button) {
        button.disabled = true;
        button.textContent = 'Reverting…';
    }
    try {
        const response = await fetch('/api/cashflow/cancel-purchase', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ ...pending, reason }) });
        const result = await response.json().catch(() => null);
        if (!response.ok) {
            purchaseCancellationDependencies = Array.isArray(result?.liquidationDependencies) ? result.liquidationDependencies : [];
            const dependencyButton = document.getElementById('purchase_cancel_dependency');
            if (dependencyButton) {
                dependencyButton.hidden = !purchaseCancellationDependencies.length;
                dependencyButton.textContent = purchaseCancellationDependencies[0]?.type === 'recorded' ? 'Open recorded Liquidation' : 'Open linked Liquidation';
            }
            throw new Error(result?.error || `Purchase reversal failed (HTTP ${response.status}). Refresh the ledger before retrying.`);
        }
        if (!result)
            throw new Error('The server did not confirm the reversal. Refresh the ledger before retrying.');
        if (result.state)
            db = result.state;
        else {
            if (!Number.isInteger(result.revision) || !Array.isArray(result.removedItemIds))
                throw new Error('Could not confirm reversal. Refresh before retrying.');
            const removed = new Set(result.removedItemIds);
            db.stock = db.stock.filter(item => !removed.has(item.id));
            if (Array.isArray(result.inventoryPools))
                db.inventoryPools = result.inventoryPools;
            db._revision = result.revision;
        }
        ensureShape();
        cashflowPurchaseCancellationBusy = false;
        closeCashflowPurchaseCancellation();
        if (pending.source === 'purchase-history')
            closePurchaseSellerItems();
        render();
        if (pending.source === 'purchase-history') {
            void syncCashflow();
            toast(`Purchase reversed; ${fmtMoney(result.cashReturned)} cash returned`);
            return;
        }
        await syncCashflow();
        await changeCashflowHistoryDate(pending.date);
        toast(`Purchase reverted; ${fmtMoney(result.cashReturned)} cash returned`);
    }
    catch (error) {
        transactionDialogFeedback('purchase_cancel', error.message || 'Purchase was not reverted', true);
    }
    finally {
        cashflowPurchaseCancellationBusy = false;
        if (button) {
            button.disabled = false;
            button.textContent = 'Confirm revert purchase';
        }
    }
}
function cashflowDetailRows() {
    const snapshot = cashflowDetailSnapshot();
    const transactions = filteredCashflowTransactions();
    if (!transactions.length)
        return `<div class="empty-note">${cashflowSearch ? 'No cashflow transactions match your search.' : `No cashflow transactions recorded on ${fmtDate(cashflowHistoryDate || cashflowDateStr())}.`}</div>`;
    const matchingIds = new Set(transactions.map(transaction => transaction.id));
    let running = Number(snapshot.cashOnHand);
    const setAt = Date.parse(snapshot.setAt || '');
    const prepared = snapshot.transactions.map(transaction => {
        const isSale = transaction.recordType === 'sale';
        const isCash = isSale ? String(transaction.paymentMethod).toLowerCase() === 'paid' : String(transaction.paymentMethod).toLowerCase() === 'cash';
        const recordedAt = Date.parse(transaction.recordedAt || '');
        const afterLatestSet = !transaction.reverted && isCash && snapshot.configured && Number.isFinite(recordedAt) && Number.isFinite(setAt) && recordedAt > setAt;
        const balanceAfter = afterLatestSet ? running : null;
        if (afterLatestSet)
            running = roundMoney(running + (isSale ? -1 : 1) * Number(transaction.payout));
        return { transaction, isCash, isSale, afterLatestSet, balanceAfter };
    }).filter(entry => matchingIds.has(entry.transaction.id));
    const pages = Math.max(1, Math.ceil(prepared.length / CASHFLOW_PAGE_SIZE));
    cashflowPurchasePage = Math.min(Math.max(cashflowPurchasePage, 1), pages);
    const start = (cashflowPurchasePage - 1) * CASHFLOW_PAGE_SIZE;
    const rows = prepared.slice(start, start + CASHFLOW_PAGE_SIZE).map(({ transaction, isCash, isSale, afterLatestSet, balanceAfter }) => `<tr><td>${esc(cashflowTime(transaction.recordedAt))}</td><td><strong>${esc(isSale ? 'Sale: ' : '')}${esc(transaction.customerName)}</strong><br><span class="hint">${esc((transaction.items || []).join(' · '))} · ${transaction.itemCount} item${transaction.itemCount === 1 ? '' : 's'}</span>${transaction.reverted ? '<br><span class="hint">Reverted · cancellation recorded</span>' : !isSale && isAdmin() ? `<div class="form-actions"><button type="button" class="btn secondary small" data-cashflow-revert-id="${esc(transaction.id)}" onclick="openCashflowPurchaseCancellation(this.dataset.cashflowRevertId)">Revert purchase</button></div>` : ''}</td><td>${esc(transaction.paymentMethod)}</td><td class="num">${fmtMoney(transaction.payout)}</td><td class="num ${isSale && isCash ? 'cashflow-in' : isCash ? 'cashflow-out' : 'cashflow-no-effect'}">${transaction.reverted ? 'Reversal recorded' : isSale && isCash ? `+${fmtMoney(transaction.payout)}` : isCash ? `−${fmtMoney(transaction.payout)}` : 'No cash effect'}</td><td class="num">${transaction.reverted ? '—' : afterLatestSet ? fmtMoney(balanceAfter) : (isCash && snapshot.configured ? 'Included in latest set' : '—')}</td></tr>`).join('');
    return `<div class="table-wrap cashflow-ledger"><table><thead><tr><th>Time</th><th>Cashflow transaction</th><th>Payment</th><th class="num-head">Amount</th><th class="num-head">Cash movement</th><th class="num-head">Cash remaining</th></tr></thead><tbody>${rows}</tbody></table></div>${cashflowPagination('purchases', prepared.length, cashflowPurchasePage)}`;
}
function cashflowAdjustmentRows() {
    const adjustments = filteredCashflowAdjustments();
    if (!adjustments.length)
        return `<div class="empty-note">${cashflowAdjustmentSearch ? 'No Admin cash adjustments match your search.' : `No cash adjustments recorded on ${fmtDate(cashflowHistoryDate || cashflowDateStr())}.`}</div>`;
    const labels = { set: 'Set balance', add: 'Cash added', deduct: 'Cash deducted', reset: 'IN / OUT reset', revert: 'Purchase reverted' };
    const pages = Math.max(1, Math.ceil(adjustments.length / CASHFLOW_PAGE_SIZE));
    cashflowAdjustmentPage = Math.min(Math.max(cashflowAdjustmentPage, 1), pages);
    const start = (cashflowAdjustmentPage - 1) * CASHFLOW_PAGE_SIZE;
    const rows = adjustments.slice(start, start + CASHFLOW_PAGE_SIZE).map(adjustment => `<tr><td>${esc(cashflowTime(adjustment.createdAt))}</td><td><span class="pill ${adjustment.operation === 'deduct' ? 'cashflow-deduct-pill' : (adjustment.operation === 'add' || adjustment.operation === 'revert') ? 'cashflow-add-pill' : ''}">${esc(labels[adjustment.operation] || adjustment.operation)}</span></td><td>${esc(adjustment.note || '—')}</td><td>${esc(adjustment.createdBy || 'Admin')}</td><td class="num ${adjustment.operation === 'deduct' ? 'cashflow-out' : (adjustment.operation === 'add' || adjustment.operation === 'revert') ? 'cashflow-in' : ''}">${(adjustment.operation === 'add' || adjustment.operation === 'revert') ? '+' : adjustment.operation === 'deduct' ? '−' : ''}${fmtMoney(adjustment.amount)}</td><td class="num">${fmtMoney(adjustment.balanceAfter)}</td></tr>`).join('');
    return `<div class="table-wrap cashflow-adjustment-ledger"><table><thead><tr><th>Time</th><th>Action</th><th>Notes</th><th>Admin</th><th class="num-head">Amount</th><th class="num-head">Balance after</th></tr></thead><tbody>${rows}</tbody></table></div>${cashflowPagination('adjustments', adjustments.length, cashflowAdjustmentPage)}`;
}
function renderCashflowDetailsContent() {
    const container = document.getElementById('cashflow_details_content');
    if (!container)
        return;
    const snapshot = cashflowDetailSnapshot(), viewDate = cashflowHistoryDate || cashflowDateStr(), currentDate = cashflowDateStr();
    const title = document.getElementById('cashflow_details_title');
    if (title)
        title.textContent = `Cash movement · ${fmtDate(viewDate)}`;
    const adjustmentTitle = document.getElementById('cashflow_adjustment_details_title');
    if (adjustmentTitle)
        adjustmentTitle.textContent = `Admin cash adjustments · ${fmtDate(viewDate)}`;
    container.innerHTML = `<div class="cashflow-history-picker"><button class="btn secondary small" onclick="changeCashflowHistoryDay(-1)">Previous day</button><div class="field"><label for="cashflow_history_date">Retrieve cashflow date</label><input id="cashflow_history_date" type="date" max="${currentDate}" value="${esc(viewDate)}" onchange="changeCashflowHistoryDate(this.value)"></div><button class="btn secondary small" onclick="changeCashflowHistoryDay(1)" ${viewDate >= currentDate ? 'disabled' : ''}>Next day</button></div>
  ${cashflowHistoryLoading ? '<div class="empty-note">Loading saved cashflow…</div>' : `<div class="stat-row cashflow-modal-stats">
    <div class="stat"><div class="label">Cash on hand</div><div class="value">${snapshot.configured ? fmtMoney(snapshot.cashOnHand) : 'Not set'}</div></div>
    <div class="stat"><div class="label">Bought on this date</div><div class="value">${fmtMoney(snapshot.totalPurchases || 0)}</div><div class="sub">${snapshot.purchaseCount || 0} item${snapshot.purchaseCount === 1 ? '' : 's'}</div></div>
    <div class="stat"><div class="label">Cash paid</div><div class="value">${fmtMoney(snapshot.cashPurchases || 0)}</div></div>
    <div class="stat"><div class="label">Non-cash</div><div class="value">${fmtMoney(snapshot.nonCashPurchases || 0)}</div></div>
  </div>
  <div class="cashflow-modal-flow"><span>Daily physical cash movement</span><div><strong class="cashflow-in">IN ${fmtMoney(snapshot.cashIn || 0)}</strong><strong class="cashflow-out">OUT ${fmtMoney(snapshot.cashOut || 0)}</strong></div><small>IN is Admin-added cash plus purchase reversals. OUT is Cash buying payouts plus manual deductions.</small></div>
  ${snapshot.configured ? `<div class="cashflow-set-note"><strong>Cash-on-hand formula:</strong> ${fmtMoney(snapshot.balanceBase)} latest balance − ${fmtMoney(snapshot.cashPurchasesAfterSetting || 0)} Cash purchases after ${esc(cashflowTime(snapshot.setAt))} = ${fmtMoney(snapshot.cashOnHand)}. Purchases marked “Included in latest set” are not deducted again.</div>` : '<div class="cashflow-set-note"><strong>Cash on hand is not set.</strong> An administrator must enter the current physical cash before a running balance can be shown.</div>'}
  <div class="cashflow-search"><div class="field"><label for="cashflow_search">Search buying transactions</label><input id="cashflow_search" type="search" autocomplete="off" value="${esc(cashflowSearch)}" placeholder="Seller, item, payment, amount, or time" oninput="updateCashflowSearch(this.value)"></div>${cashflowSearch ? '<button class="btn secondary small" onclick="updateCashflowSearch(\'\')">Clear</button>' : ''}</div>
  <h3 class="cashflow-ledger-title">Buying transactions</h3>${cashflowDetailRows()}
  <div class="cashflow-adjustment-launch"><div><strong>Admin cash adjustments</strong><span>Review cash added, deducted, or reconciled separately.</span></div><button class="btn secondary" onclick="openCashflowAdjustmentDetails()">View adjustments <span class="badge-count">${snapshot.adjustments?.length || 0}</span></button></div>`}`;
}
async function changeCashflowHistoryDate(date) {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || date > cashflowDateStr()) {
        toast('Choose the current cashflow day or an earlier date');
        return;
    }
    const previousDate = cashflowHistoryDate, previousSnapshot = cashflowHistorySnapshot;
    cashflowHistoryDate = date;
    cashflowPurchasePage = 1;
    cashflowAdjustmentPage = 1;
    cashflowSearch = '';
    cashflowAdjustmentSearch = '';
    cashflowHistoryLoading = true;
    renderCashflowDetailsContent();
    try {
        const response = await fetch(`${CENTRAL_CASHFLOW_URL}?date=${encodeURIComponent(date)}`, { cache: 'no-store' });
        if (response.status === 401) {
            showLogin();
            return;
        }
        const result = await response.json().catch(() => null);
        if (!response.ok)
            throw new Error(result?.error || 'Could not retrieve cashflow');
        if (!result || result.date !== date)
            throw new Error('Cashflow history returned an invalid date');
        cashflowHistorySnapshot = result;
    }
    catch (error) {
        cashflowHistoryDate = previousDate;
        cashflowHistorySnapshot = previousSnapshot;
        toast(error.message || 'Could not retrieve cashflow');
    }
    finally {
        cashflowHistoryLoading = false;
        renderCashflowDetailsContent();
        renderCashflowAdjustmentDetailsContent();
    }
}
function changeCashflowHistoryDay(offset) {
    const current = cashflowHistoryDate || cashflowDateStr(), next = dateKeyPlusDays(current, offset);
    if (next <= cashflowDateStr())
        changeCashflowHistoryDate(next);
}
async function openCashflowDetails() {
    closeCashflowDetails();
    const cashflowDate = cashflowDateStr();
    cashflowPurchasePage = 1;
    cashflowAdjustmentPage = 1;
    cashflowSearch = '';
    cashflowAdjustmentSearch = '';
    cashflowHistoryDate = cashflowDate;
    cashflowHistorySnapshot = currentCashflow;
    const modal = document.createElement('div');
    modal.id = 'cashflow_details_modal';
    modal.className = 'modal-backdrop';
    modal.innerHTML = `<div class="inventory-move-modal" role="dialog" aria-modal="true" aria-labelledby="cashflow_details_title">
    <div class="summary-modal-head"><div><div class="eyebrow">Buying cashflow history</div><h2 id="cashflow_details_title">Cash movement · ${fmtDate(cashflowDate)}</h2><p class="form-note">Daily totals start a new day at 4:00 AM Manila time. Earlier cashflow days remain available here.</p></div><button class="modal-close" onclick="closeCashflowDetails()" aria-label="Close">×</button></div>
    <div id="cashflow_details_content"></div>
    <div class="form-actions" style="justify-content:flex-end;"><button class="btn secondary" onclick="changeCashflowHistoryDate(cashflowHistoryDate||cashflowDateStr())">Refresh</button><button class="btn" onclick="closeCashflowDetails()">Close</button></div>
  </div>`;
    modal.addEventListener('click', event => { if (event.target === modal)
        closeCashflowDetails(); });
    document.body.appendChild(modal);
    renderCashflowDetailsContent();
    await changeCashflowHistoryDate(cashflowDate);
}
function closeCashflowAdjustmentDetails() { document.getElementById('cashflow_adjustment_details_modal')?.remove(); }
function renderCashflowAdjustmentDetailsContent() {
    const container = document.getElementById('cashflow_adjustment_details_content');
    if (!container)
        return;
    container.innerHTML = `<div class="cashflow-search"><div class="field"><label for="cashflow_adjustment_search">Search adjustments</label><input id="cashflow_adjustment_search" type="search" autocomplete="off" value="${esc(cashflowAdjustmentSearch)}" placeholder="Action, amount, note, Admin, balance, or time" oninput="updateCashflowAdjustmentSearch(this.value)"></div>${cashflowAdjustmentSearch ? '<button class="btn secondary small" onclick="updateCashflowAdjustmentSearch(\'\')">Clear</button>' : ''}</div>${cashflowAdjustmentRows()}`;
}
function openCashflowAdjustmentDetails() {
    closeCashflowAdjustmentDetails();
    cashflowAdjustmentPage = 1;
    cashflowAdjustmentSearch = '';
    const modal = document.createElement('div');
    modal.id = 'cashflow_adjustment_details_modal';
    modal.className = 'modal-backdrop cashflow-adjustment-backdrop';
    modal.innerHTML = `<div class="inventory-move-modal cashflow-adjustment-modal" role="dialog" aria-modal="true" aria-labelledby="cashflow_adjustment_details_title">
    <div class="summary-modal-head"><div><div class="eyebrow">Cashflow history</div><h2 id="cashflow_adjustment_details_title">Admin cash adjustments · ${fmtDate(cashflowHistoryDate || cashflowDateStr())}</h2><p class="form-note">Cash added is green, cash deducted is red, and exact balance reconciliation is neutral.</p></div><button class="modal-close" onclick="closeCashflowAdjustmentDetails()" aria-label="Close">×</button></div>
    <div id="cashflow_adjustment_details_content"></div>
    <div class="form-actions" style="justify-content:flex-end;"><button class="btn secondary" onclick="changeCashflowHistoryDate(cashflowHistoryDate||cashflowDateStr())">Refresh</button><button class="btn" onclick="closeCashflowAdjustmentDetails()">Close</button></div>
  </div>`;
    modal.addEventListener('click', event => { if (event.target === modal)
        closeCashflowAdjustmentDetails(); });
    document.body.appendChild(modal);
    renderCashflowAdjustmentDetailsContent();
}
function openCashflowEditor() {
    if (!isAdmin() || currentCashflow?.centralized)
        return;
    closeCashflowEditor();
    const current = currentCashflow?.configured ? Number(currentCashflow.cashOnHand) : NaN;
    const modal = document.createElement('div');
    modal.id = 'cashflow_editor_modal';
    modal.className = 'modal-backdrop';
    modal.innerHTML = `<form class="summary-modal" onsubmit="saveCashflowOverride(event)" role="dialog" aria-modal="true" aria-labelledby="cashflow_editor_title">
    <div class="summary-modal-head"><div><div class="eyebrow">Admin cash control</div><h2 id="cashflow_editor_title">Edit cash on hand</h2></div><button type="button" class="modal-close" onclick="closeCashflowEditor()" aria-label="Close">×</button></div>
    <p class="form-note" style="margin:16px 0;">Set the exact physical balance, add incoming cash, or record a cash deduction. Buying transactions paid by Cash continue to deduct automatically.</p>
    <div class="form-grid">
      <div class="field"><label>Action</label><select id="cashflow_operation" onchange="updateCashflowEditorFields()"><option value="set">Set exact balance</option><option value="add">Add cash</option>${currentCashflow?.configured ? '<option value="deduct">Deduct cash</option>' : ''}</select></div>
      <div class="field"><label id="cashflow_amount_label">Current cash on hand (PHP)</label><input id="cashflow_amount" type="number" min="0" step="0.01" value="${Number.isFinite(current) ? current : ''}" placeholder="0" required><span class="hint" id="cashflow_action_hint">Replace the current balance with this exact amount.</span></div>
      <div class="field span-2"><label>Notes <span class="hint">(optional)</span></label><textarea id="cashflow_note" maxlength="500" placeholder="Example: Added cash from business reserve, petty cash expense, bank withdrawal"></textarea><span class="hint">The note, amount, time, and Admin name will appear in cashflow history.</span></div>
    </div>
    <div class="cashflow-current-line">Current cash on hand: <strong>${currentCashflow?.configured ? fmtMoney(currentCashflow.cashOnHand) : 'Not set'}</strong></div>
    <div class="form-actions"><button type="button" class="btn secondary" onclick="closeCashflowEditor()">Cancel</button><button type="submit" class="btn">Save cash adjustment</button></div>
  </form>`;
    modal.addEventListener('click', event => { if (event.target === modal)
        closeCashflowEditor(); });
    document.body.appendChild(modal);
    document.getElementById('cashflow_amount')?.focus();
}
function openCashflowResetConfirmation() {
    if (!isAdmin() || !currentCashflow?.configured)
        return;
    closeCashflowResetConfirmation();
    const modal = document.createElement('div');
    modal.id = 'cashflow_reset_modal';
    modal.className = 'modal-backdrop';
    modal.innerHTML = `<div class="summary-modal" role="dialog" aria-modal="true" aria-labelledby="cashflow_reset_title">
    <div class="summary-modal-head"><div><div class="eyebrow">Admin cash control</div><h2 id="cashflow_reset_title">Reset IN and OUT to PHP 0</h2></div><button type="button" class="modal-close" onclick="closeCashflowResetConfirmation()" aria-label="Close">×</button></div>
    <p class="form-note" style="margin:16px 0;">This starts new IN and OUT counters from this moment. It does not delete buying transactions, adjustment history, or inventory, and it does not change Cash on Hand.</p>
    <div class="move-confirmation-summary"><div><span>Cash on hand</span><strong>${fmtMoney(currentCashflow.cashOnHand)}</strong></div><div><span>Current IN</span><strong class="cashflow-in">${fmtMoney(currentCashflow.cashIn || 0)}</strong></div><div><span>Current OUT</span><strong class="cashflow-out">${fmtMoney(currentCashflow.cashOut || 0)}</strong></div></div>
    <div class="form-actions"><button type="button" class="btn secondary" onclick="closeCashflowResetConfirmation()">Cancel</button><button type="button" class="btn" onclick="resetCashflowMovements()">Confirm reset</button></div>
  </div>`;
    modal.addEventListener('click', event => { if (event.target === modal)
        closeCashflowResetConfirmation(); });
    document.body.appendChild(modal);
}
async function resetCashflowMovements() {
    if (!isAdmin())
        return;
    try {
        const cashflowDate = cashflowDateStr();
        const response = await fetch('/api/cashflow', { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ date: cashflowDate, operation: 'reset', amount: 0, note: 'IN and OUT counters reset' }) });
        const result = await response.json().catch(() => null);
        if (!response.ok)
            throw new Error(result?.error || 'Could not reset IN and OUT');
        currentCashflow = result;
        closeCashflowResetConfirmation();
        if (!cashflowHistoryDate || cashflowHistoryDate === cashflowDate) {
            cashflowHistoryDate = cashflowDate;
            cashflowHistorySnapshot = result;
            renderCashflowDetailsContent();
            renderCashflowAdjustmentDetailsContent();
        }
        const card = document.getElementById('buying_cashflow_card');
        if (card)
            card.innerHTML = cashflowCardMarkup();
        toast('IN and OUT reset to PHP 0');
    }
    catch (error) {
        toast(error.message || 'Could not reset IN and OUT');
    }
}
function updateCashflowEditorFields() {
    const operation = val('cashflow_operation'), label = document.getElementById('cashflow_amount_label'), hint = document.getElementById('cashflow_action_hint'), input = document.getElementById('cashflow_amount');
    const copy = { set: ['Exact cash balance (PHP)', 'Replace the current balance with this exact amount.'], add: ['Cash to add (PHP)', 'Increase cash on hand by this amount.'], deduct: ['Cash to deduct (PHP)', 'Decrease cash on hand by this amount.'] };
    if (label)
        label.textContent = copy[operation][0];
    if (hint)
        hint.textContent = copy[operation][1];
    if (input) {
        input.value = operation === 'set' && currentCashflow?.configured ? String(currentCashflow.cashOnHand) : '';
        input.focus();
    }
}
async function saveCashflowOverride(event) {
    event.preventDefault();
    if (!isAdmin())
        return;
    const operation = val('cashflow_operation'), amount = Number(val('cashflow_amount')), note = val('cashflow_note').trim();
    if (!Number.isFinite(amount) || amount < 0) {
        toast('Enter a valid non-negative cash amount');
        return;
    }
    try {
        const cashflowDate = cashflowDateStr();
        const response = await fetch('/api/cashflow', { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ date: cashflowDate, operation, amount, note }) });
        const result = await response.json().catch(() => null);
        if (!response.ok)
            throw new Error(result?.error || 'Could not save cash on hand');
        currentCashflow = result;
        closeCashflowEditor();
        if (!cashflowHistoryDate || cashflowHistoryDate === cashflowDate) {
            cashflowHistoryDate = cashflowDate;
            cashflowHistorySnapshot = result;
            renderCashflowDetailsContent();
            renderCashflowAdjustmentDetailsContent();
        }
        const card = document.getElementById('buying_cashflow_card');
        if (card)
            card.innerHTML = cashflowCardMarkup();
        toast(operation === 'add' ? 'Cash added' : operation === 'deduct' ? 'Cash deducted' : 'Cash on hand updated');
    }
    catch (error) {
        toast(error.message || 'Could not save cash on hand');
    }
}
function buyingDraftValue(key, fallback = '') {
    const element = document.getElementById(key);
    return element ? element.value : String(buyingDraftForm[key] ?? fallback);
}
function captureBuyingDraftForm() {
    ['b_seller_name', 'b_date', 'b_pay', 'b_metal', 'b_itemtype', 'b_karat', 'b_custom_purity', 'b_gross', 'b_ded', 'b_rate', 'b_payout', 'b_staff', 'b_status', 'b_remarks'].forEach(key => {
        const element = document.getElementById(key);
        if (element)
            buyingDraftForm[key] = element.type === 'checkbox' ? (element.checked ? 'true' : 'false') : element.value;
    });
}
async function loadBuyingDraft() {
    if (buyingDraftLoaded || buyingDraftLoading)
        return;
    buyingDraftLoading = true;
    const generation = buyingDraftGeneration, version = buyingDraftSaveVersion;
    const accountId = currentUser?.id, session = buyingDraftSessionGeneration;
    try {
        const response = await fetch('/api/buying-draft', { cache: 'no-store' });
        if (!response.ok)
            return;
        const draft = await response.json();
        if (accountId !== currentUser?.id || session !== buyingDraftSessionGeneration)
            return;
        if (generation !== buyingDraftGeneration || version !== buyingDraftSaveVersion || purchaseCommitBusy) {
            buyingDraftLoaded = true;
            return;
        }
        purchaseBatch = Array.isArray(draft.items) ? draft.items : [];
        buyingDraftForm = draft.form && typeof draft.form === 'object' ? draft.form : {};
        if (purchaseBatch.length && !buyingDraftForm.purchaseReceiptId)
            buyingDraftForm.purchaseReceiptId = 'buy_' + purchaseBatch[0].id;
        buyingDraftSavedDate = String(draft.savedDate || buyingDraftForm.b_date || '');
        rollDefaultBuyingDraftDateForward();
        buyingDraftLoaded = true;
    }
    catch (error) {
        console.error('Buying draft load failed', error);
    }
    finally {
        if (accountId === currentUser?.id && session === buyingDraftSessionGeneration)
            buyingDraftLoading = false;
    }
    if (accountId === currentUser?.id && session === buyingDraftSessionGeneration && currentTab === 'buying')
        render();
}
function rollDefaultBuyingDraftDateForward() {
    const today = todayStr(), draftDate = String(buyingDraftForm.b_date || '');
    if (!draftDate || draftDate !== buyingDraftSavedDate || draftDate === today)
        return false;
    buyingDraftForm.b_date = today;
    buyingDraftSavedDate = today;
    return true;
}
function invalidateBuyingDraftRequests() {
    buyingDraftSessionGeneration++;
    buyingDraftGeneration++;
    buyingDraftSaveVersion++;
    clearTimeout(buyingDraftSaveTimer);
    buyingDraftMutationQueue = Promise.resolve();
    buyingDraftLoaded = false;
    buyingDraftLoading = false;
}
function enqueueBuyingDraftMutation(operation) {
    const pending = buyingDraftMutationQueue.then(operation, operation);
    buyingDraftMutationQueue = pending.catch(() => { });
    return pending;
}
async function saveBuyingDraft() {
    if (purchaseCommitBusy)
        return;
    captureBuyingDraftForm();
    if (purchaseBatch.length && !buyingDraftForm.purchaseReceiptId)
        buyingDraftForm.purchaseReceiptId = 'buy_' + purchaseBatch[0].id;
    const generation = buyingDraftGeneration, version = ++buyingDraftSaveVersion;
    const accountId = currentUser?.id, session = buyingDraftSessionGeneration;
    const body = JSON.stringify({ items: purchaseBatch, form: buyingDraftForm });
    return enqueueBuyingDraftMutation(async () => {
        if (accountId !== currentUser?.id || session !== buyingDraftSessionGeneration || generation !== buyingDraftGeneration || version !== buyingDraftSaveVersion || purchaseCommitBusy)
            return;
        try {
            const response = await fetch('/api/buying-draft', { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body });
            if (!response.ok)
                throw new Error('Draft save failed');
            const result = await response.json().catch(() => null);
            if (generation === buyingDraftGeneration && version === buyingDraftSaveVersion)
                buyingDraftSavedDate = String(result?.savedDate || todayStr());
        }
        catch (error) {
            console.error('Buying draft save failed', error);
            if (generation === buyingDraftGeneration)
                toast('Could not save the current payout draft');
        }
    });
}
function scheduleBuyingDraftSave() {
    captureBuyingDraftForm();
    clearTimeout(buyingDraftSaveTimer);
    if (!purchaseCommitBusy)
        buyingDraftSaveTimer = setTimeout(() => saveBuyingDraft(), 450);
}
async function clearBuyingDraft(receiptTiming = null) {
    clearTimeout(buyingDraftSaveTimer);
    buyingDraftGeneration++;
    buyingDraftSaveVersion++;
    const accountId = currentUser?.id, session = buyingDraftSessionGeneration;
    buyingDraftForm = {};
    buyingDraftSavedDate = '';
    buyingDraftLoaded = true;
    const defaults = { b_seller_name: '', b_date: '', b_pay: 'Cash', b_metal: 'Gold', b_itemtype: 'Scrap', b_karat: '', b_custom_purity: '', b_gross: '', b_ded: '', b_rate: '', b_payout: '', b_staff: '', b_status: 'Available', b_remarks: '' };
    Object.entries(defaults).forEach(([id, value]) => { const input = document.getElementById(id); if (!input)
        return; if (input.type === 'checkbox')
        input.checked = value === 'true';
    else
        input.value = value; });
    return enqueueBuyingDraftMutation(async () => {
        if (accountId !== currentUser?.id || session !== buyingDraftSessionGeneration)
            return;
        try {
            const headers = receiptTiming ? { 'X-Receipt-Client-Timing': JSON.stringify(receiptTiming) } : {};
            await fetch('/api/buying-draft', { method: 'DELETE', headers });
        }
        catch (error) {
            console.error('Buying draft clear failed', error);
        }
    });
}
function renderBuying() {
    rollDefaultBuyingDraftDateForward();
    const sellerName = buyingDraftValue('b_seller_name');
    const savedCustomer = db.customers.find(customer => String(customer.name).trim().toLowerCase() === sellerName.trim().toLowerCase());
    const customerStatus = !sellerName ? 'Leave blank for a walk-in seller.' : savedCustomer ? `Using saved customer: ${savedCustomer.name}` : `No exact match — “${sellerName}” will be saved as a new customer.`;
    const metal = buyingDraftValue('b_metal', 'Gold') || 'Gold';
    const karats = distinctKarats(metal);
    const requestedKarat = buyingDraftValue('b_karat');
    const customPurityValue = buyingDraftValue('b_custom_purity');
    const customSelected = requestedKarat === '__custom__';
    const karatSelection = customSelected ? '__custom__' : (karats.includes(requestedKarat) ? requestedKarat : karats[0]) || '';
    const karat = customSelected ? customPurityGradeKey(customPurityValue) : karatSelection;
    const rateObj = karat ? activeRate(metal, karat) : null;
    const grossValue = buyingDraftValue('b_gross'), deductionValue = buyingDraftValue('b_ded');
    const gross = parseFloat(grossValue) || 0, ded = parseFloat(deductionValue) || 0;
    const net = Math.max(roundWeight(gross - ded), 0);
    const systemRate = rateObj ? roundPeso(rateObj.rate) : 0;
    const enteredRate = buyingDraftValue('b_rate');
    const parsedRate = Number(enteredRate);
    const rateOverrideAllowed = canOverrideBuyingRate();
    const savedRateOverride = rateOverrideAllowed && buyingDraftForm.b_rate_overridden === 'true';
    const rate = savedRateOverride && enteredRate !== '' && Number.isFinite(parsedRate) ? roundPeso(parsedRate) : systemRate;
    const rateOverridden = Boolean(rateObj && savedRateOverride && rate !== systemRate);
    const suggested = roundPeso(net * rate);
    return `
  <div id="buying_cashflow_card" hidden>${cashflowCardMarkup()}</div>
  <section class="block buying-workflow">
    <div class="buying-step" id="buying_customer_step">
      <div class="step-number">1</div>
      <div class="step-content">
        <h2>Customer Information</h2>
        <p>Start typing a name. Matching saved customers will appear automatically.</p>
        <div class="form-grid buying-customer-grid">
          <div class="field customer-combobox"><label for="b_seller_name">Customer name <span class="hint">(optional)</span></label><input id="b_seller_name" value="${esc(sellerName)}" placeholder="Type a customer name" autocomplete="off" role="combobox" aria-autocomplete="list" aria-controls="b_customer_suggestions" aria-expanded="false" oninput="updateBuyingCustomerSuggestions(this.value);scheduleBuyingDraftSave()" onfocus="updateBuyingCustomerSuggestions(this.value)" onblur="closeBuyingCustomerSuggestionsSoon()"><div id="b_customer_suggestions" class="customer-suggestions is-hidden" role="listbox"></div><span id="b_customer_match_status" class="customer-match-status ${savedCustomer ? 'is-existing' : sellerName ? 'is-new' : ''}">${esc(customerStatus)}</span></div>
          <div class="field"><label>Purchase date</label><input id="b_date" type="date" value="${esc(buyingDraftValue('b_date', todayStr()) || todayStr())}" onchange="scheduleBuyingDraftSave()"></div>
          <div class="field"><label>Payment method</label><select id="b_pay" onchange="scheduleBuyingDraftSave()">${['Cash', 'Bank transfer', 'GCash'].map(method => `<option ${buyingDraftValue('b_pay', 'Cash') === method ? 'selected' : ''}>${method}</option>`).join('')}</select></div>
        </div>
      </div>
    </div>

    <div class="buying-step buying-item-step">
      <div class="step-number">2</div>
      <div class="step-content">
        <h2>Add an item</h2>
        <p>Choose the grade and enter its weight. The amount calculates automatically.</p>
        <div class="form-grid buying-item-grid">
      <div class="field"><label>Metal</label>
        <select id="b_metal" onchange="updateBuyingGrades();scheduleBuyingDraftSave()">
          <option value="Gold" ${metal === 'Gold' ? 'selected' : ''}>Gold</option>
          <option value="Silver" ${metal === 'Silver' ? 'selected' : ''}>Silver</option>
          <option value="Platinum" ${metal === 'Platinum' ? 'selected' : ''}>Platinum</option>
        </select>
      </div>
      <div class="field"><label>Item type</label>
        <select id="b_itemtype" onchange="scheduleBuyingDraftSave()">${['Scrap', 'Jewelry'].map(type => `<option ${buyingDraftValue('b_itemtype', 'Scrap') === type ? 'selected' : ''}>${type}</option>`).join('')}</select>
      </div>
      <div class="field buying-karat-field"><label>Karat / purity</label>
        <select id="b_karat" onchange="handleBuyingGradeChange();scheduleBuyingDraftSave()">
          ${karats.length ? karats.map(k => `<option value="${k}" ${k === karatSelection ? 'selected' : ''}>${esc(gradeLabel(metal, k))}</option>`).join('') : `<option value="">No rate set</option>`}
          <option value="__custom__" ${customSelected ? 'selected' : ''}>Custom purity (%)</option>
        </select>
        <div id="b_custom_purity_field" class="custom-purity-field ${customSelected ? '' : 'is-hidden'}">
          <label for="b_custom_purity">Custom ${esc(metal)} purity (%)</label>
          <div class="custom-purity-input"><input id="b_custom_purity" type="number" min="0.01" max="100" step="0.01" value="${esc(customPurityValue)}" placeholder="Example: 89" oninput="resetBuyingRate();scheduleBuyingDraftSave()"><span>%</span></div>
          <span class="hint">Example: 89% uses 0.89 × today's ${esc(metal)} base rate.</span>
        </div>
        ${!karats.length ? `<span class="hint">Add a buying rate for ${metal} first.</span>` : ''}
      </div>
      <div class="field"><label>Gross weight (g)</label><input id="b_gross" type="number" min="0" step="0.01" value="${esc(grossValue)}" oninput="recalcBuying();scheduleBuyingDraftSave()"></div>
      <div class="field"><label>Deductions (g)</label><input id="b_ded" type="number" min="0" step="0.01" value="${esc(deductionValue)}" oninput="recalcBuying();scheduleBuyingDraftSave()"></div>
        </div>

        <div class="payout-calculator">
          <div><span>Net weight</span><strong id="b_net_display">${fmtWeight(net)}</strong></div>
          <div class="buying-rate ${rateOverridden ? 'is-overridden' : ''}" id="b_rate_panel"><label id="b_rate_label" for="b_rate">${rateOverridden ? 'Buying rate override (this item only)' : rateOverrideAllowed ? 'Buying rate (uses Daily Rate Setup)' : 'Buying rate (Daily Rate Setup · locked)'}</label><div><span>₱</span><input id="b_rate" type="number" min="1" step="1" value="${rateObj ? rate : ''}" placeholder="0" ${rateOverrideAllowed ? 'onfocus="selectBuyingOverrideValue(this)" oninput="markBuyingRateOverride();recalcBuying();scheduleBuyingDraftSave()"' : 'readonly aria-readonly="true"'}><span>/g</span></div>${rateOverrideAllowed ? `<span id="b_daily_rate_reference" class="daily-rate-reference ${rateOverridden ? '' : 'is-hidden'}">Daily rate: ${fmtMoney(systemRate)}/g</span><button type="button" id="b_rate_reset" class="rate-reset ${rateOverridden ? '' : 'is-hidden'}" onclick="resetBuyingRate();scheduleBuyingDraftSave()">Use daily rate</button>` : '<span class="form-note">Rate override is locked by administrator</span>'}</div>
          <div class="suggested"><span>Calculated amount</span><strong id="b_suggested_display">${fmtMoney(suggested)}</strong></div>
          <div class="final-payout"><label for="b_payout">Final payout</label><div><span>₱</span><input id="b_payout" type="number" min="0" step="1" value="${esc(buyingDraftValue('b_payout'))}" placeholder="${suggested}" onfocus="selectBuyingOverrideValue(this)" oninput="scheduleBuyingDraftSave()"></div></div>
        </div>

        <details class="buying-more">
          <summary>More details <span>optional</span></summary>
          <div class="form-grid buying-more-grid">
            <div class="field"><label>Recorded by</label><input id="b_staff" value="${esc(currentUser?.displayName || 'Signed-in staff')}" readonly aria-readonly="true"><span class="hint">Assigned automatically from the signed-in account.</span></div>
            <div class="field"><label>Initial status</label><select id="b_status" onchange="scheduleBuyingDraftSave()">${['Available', 'For Refining', 'On Hold'].map(status => `<option ${buyingDraftValue('b_status', 'Available') === status ? 'selected' : ''}>${status}</option>`).join('')}</select></div>
            <div class="field"><label>Remarks</label><textarea id="b_remarks" placeholder="Optional notes" oninput="scheduleBuyingDraftSave()">${esc(buyingDraftValue('b_remarks'))}</textarea></div>
          </div>
        </details>

        <div class="form-actions buying-add-action">
          <button class="btn" onclick="addPurchaseItem()">Add this item</button>
          <span class="form-note">You can add more items before paying.</span>
        </div>
      </div>
    </div>

  </section>

  <section class="block" id="purchase_batch_panel">${renderPurchaseBatchPanelMarkup()}</section>

  `;
}
function matchingBuyingCustomers(query) {
    const normalized = String(query || '').trim().toLowerCase();
    if (!normalized)
        return [];
    return db.customers.filter(customer => String(customer.name || '').toLowerCase().includes(normalized)).sort((a, b) => String(a.name).localeCompare(String(b.name))).slice(0, 6);
}
function updateBuyingCustomerSuggestions(value) {
    const query = String(value || '').trim(), matches = matchingBuyingCustomers(query), suggestions = document.getElementById('b_customer_suggestions'), input = document.getElementById('b_seller_name'), status = document.getElementById('b_customer_match_status');
    const exact = db.customers.find(customer => String(customer.name).trim().toLowerCase() === query.toLowerCase());
    if (status) {
        status.textContent = !query ? 'Leave blank for a walk-in seller.' : exact ? `Using saved customer: ${exact.name}` : `No exact match — “${query}” will be saved as a new customer.`;
        status.className = `customer-match-status ${exact ? 'is-existing' : query ? 'is-new' : ''}`;
    }
    if (!suggestions || !input)
        return;
    suggestions.innerHTML = query && matches.length ? matches.map(customer => `<button type="button" role="option" onclick="selectBuyingCustomer('${esc(customer.id)}')"><strong>${esc(customer.name)}</strong><span>Saved customer</span></button>`).join('') : query ? '<div class="customer-no-match">No saved customer matches. Continue typing to create a new customer.</div>' : '';
    const visible = Boolean(query);
    suggestions.classList.toggle('is-hidden', !visible);
    input.setAttribute('aria-expanded', String(visible));
}
function selectBuyingCustomer(customerId) {
    const customer = db.customers.find(item => item.id === customerId), input = document.getElementById('b_seller_name');
    if (!customer || !input)
        return;
    input.value = customer.name;
    updateBuyingCustomerSuggestions(customer.name);
    closeBuyingCustomerSuggestions();
    scheduleBuyingDraftSave();
}
function closeBuyingCustomerSuggestions() {
    document.getElementById('b_customer_suggestions')?.classList.add('is-hidden');
    document.getElementById('b_seller_name')?.setAttribute('aria-expanded', 'false');
}
function closeBuyingCustomerSuggestionsSoon() { setTimeout(closeBuyingCustomerSuggestions, 160); }
function updateBuyingGrades() {
    const metal = val('b_metal'), select = document.getElementById('b_karat'), grades = distinctKarats(metal);
    select.innerHTML = grades.map(k => `<option value="${k}">${esc(gradeLabel(metal, k))}</option>`).join('') + '<option value="__custom__">Custom purity (%)</option>';
    document.getElementById('b_custom_purity_field')?.classList.add('is-hidden');
    resetBuyingRate();
}
function handleBuyingGradeChange() {
    const custom = val('b_karat') === '__custom__';
    document.getElementById('b_custom_purity_field')?.classList.toggle('is-hidden', !custom);
    resetBuyingRate();
    if (custom)
        document.getElementById('b_custom_purity')?.focus();
}
function selectedBuyingGrade() {
    if (val('b_karat') === '__custom__')
        return customPurityGradeKey(val('b_custom_purity'));
    return val('b_karat');
}
function markBuyingRateOverride() {
    if (!canOverrideBuyingRate()) {
        resetBuyingRate();
        toast('Buying-rate overrides are locked by administrator');
        return;
    }
    buyingDraftForm.b_rate_overridden = 'true';
}
function selectBuyingOverrideValue(input) { if (input?.value)
    input.select(); }
function resetBuyingRate() {
    const metal = val('b_metal'), karat = selectedBuyingGrade(), active = karat ? activeRate(metal, karat) : null, input = document.getElementById('b_rate');
    if (input)
        input.value = active ? String(roundPeso(active.rate)) : '';
    buyingDraftForm.b_rate_overridden = 'false';
    recalcBuying();
}
function recalcBuying() {
    const metal = val('b_metal'), karat = selectedBuyingGrade(), gross = parseFloat(val('b_gross')) || 0, ded = parseFloat(val('b_ded')) || 0;
    const net = Math.max(roundWeight(gross - ded), 0), rateObj = karat ? activeRate(metal, karat) : null, systemRate = rateObj ? roundPeso(rateObj.rate) : 0;
    const rateOverrideAllowed = canOverrideBuyingRate(), rateInput = document.getElementById('b_rate');
    if (!rateOverrideAllowed && rateInput)
        rateInput.value = systemRate ? String(systemRate) : '';
    const enteredRate = Number(rateInput?.value), rate = rateInput?.value !== '' && Number.isFinite(enteredRate) ? roundPeso(enteredRate) : 0;
    const rateOverridden = Boolean(rateOverrideAllowed && rateObj && Number.isFinite(rate) && rate !== systemRate);
    buyingDraftForm.b_rate_overridden = rateOverridden ? 'true' : 'false';
    const netEl = document.getElementById('b_net_display'), rateLabel = document.getElementById('b_rate_label'), ratePanel = document.getElementById('b_rate_panel'), dailyRateReference = document.getElementById('b_daily_rate_reference'), rateReset = document.getElementById('b_rate_reset'), suggestedEl = document.getElementById('b_suggested_display'), payoutEl = document.getElementById('b_payout');
    if (netEl)
        netEl.textContent = fmtWeight(net);
    if (rateLabel)
        rateLabel.textContent = rateOverridden ? 'Buying rate override (this item only)' : !rateOverrideAllowed ? 'Buying rate (Daily Rate Setup · locked)' : karat && customPurityFromKey(karat) !== null ? (metal === 'Silver' ? 'Buying rate (Silver 925 basis × purity ÷ 92.5%)' : `Buying rate (${gradeLabel(metal, karat)} × ${metal} base)`) : 'Buying rate (uses Daily Rate Setup)';
    ratePanel?.classList.toggle('is-overridden', rateOverridden);
    if (dailyRateReference)
        dailyRateReference.textContent = `Daily rate: ${fmtMoney(systemRate)}/g`;
    dailyRateReference?.classList.toggle('is-hidden', !rateOverridden);
    rateReset?.classList.toggle('is-hidden', !rateOverridden);
    const suggested = roundPeso(net * rate);
    if (suggestedEl)
        suggestedEl.textContent = fmtMoney(suggested);
    if (payoutEl)
        payoutEl.placeholder = String(suggested);
}
function purchaseItemFromForm() {
    const metal = val('b_metal'), karat = selectedBuyingGrade();
    if (val('b_karat') === '__custom__' && !karat) {
        toast(`Enter a custom ${metal} purity between 0.01% and 100%`);
        return null;
    }
    if (!karat) {
        toast('Add a buying rate for this metal first');
        return null;
    }
    const gross = parseFloat(val('b_gross')) || 0, ded = parseFloat(val('b_ded')) || 0;
    const net = Math.max(roundWeight(gross - ded), 0);
    if (net <= 0) {
        toast('Enter a valid gross weight');
        return null;
    }
    const rateObj = activeRate(metal, karat);
    const systemRate = rateObj ? roundPeso(rateObj.rate) : 0;
    const rate = canOverrideBuyingRate() ? roundPeso(Number(val('b_rate'))) : systemRate;
    if (!Number.isFinite(rate) || rate <= 0) {
        toast('Enter a valid buying rate');
        return null;
    }
    const rateOverridden = Boolean(canOverrideBuyingRate() && rateObj && rate !== systemRate);
    const suggested = roundPeso(net * rate);
    const payoutInput = val('b_payout');
    const payout = payoutInput ? roundPeso(parseFloat(payoutInput)) : suggested;
    const payoutOverridden = payout !== suggested;
    if (!Number.isFinite(payout) || payout < 0) {
        toast('Enter a valid final payout');
        return null;
    }
    return { id: uid('line'), metal, itemType: val('b_itemtype'), karat, grossWeight: gross, deductions: ded,
        netWeight: net, currentWeight: net, rate, systemRate, rateOverridden, payoutOverridden, suggestedAmount: suggested, payout, remarks: val('b_remarks').trim(), overrideReason: '' };
}
async function addPurchaseItem() {
    const item = purchaseItemFromForm();
    if (!item)
        return;
    captureBuyingDraftForm();
    if (!buyingDraftForm.purchaseReceiptId)
        buyingDraftForm.purchaseReceiptId = uid('buy');
    purchaseBatch.push(item);
    ['b_gross', 'b_ded', 'b_payout', 'b_remarks'].forEach(id => { const e = document.getElementById(id); if (e)
        e.value = ''; });
    buyingDraftForm.b_gross = '';
    buyingDraftForm.b_ded = '';
    buyingDraftForm.b_payout = '';
    buyingDraftForm.b_remarks = '';
    resetBuyingRate();
    renderPurchaseBatchPanel();
    await saveBuyingDraft();
    toast(`${item.metal} ${gradeLabel(item.metal, item.karat)} added to current payout`);
}
function continueAddingPurchaseItems() {
    document.querySelector('.buying-item-step')?.scrollIntoView({ behavior: 'smooth', block: 'start' });
    requestAnimationFrame(() => document.getElementById('b_gross')?.focus());
}
async function requestPurchaseItemRemoval(id) {
    const item = purchaseBatch.find(line => line.id === id);
    if (!item)
        return;
    purchaseBatch = purchaseBatch.filter(line => line.id !== id);
    renderPurchaseBatchPanel();
    await saveBuyingDraft();
    toast(`${item.metal} ${gradeLabel(item.metal, item.karat)} removed from the current payout`);
}
function renderPurchaseBatchPanel() {
    const panel = document.getElementById('purchase_batch_panel');
    if (panel)
        panel.innerHTML = renderPurchaseBatchPanelMarkup();
}
function updatePurchaseBatchItemRemarks(id, value) {
    const item = purchaseBatch.find(line => line.id === id);
    if (!item)
        return;
    // Keep this on the queued item rather than the shared buying form so every
    // stock record receives only the note entered for that item.
    item.remarks = String(value ?? '');
    scheduleBuyingDraftSave();
}
function renderPurchaseBatchPanelMarkup() {
    const total = roundMoney(purchaseBatch.reduce((sum, item) => sum + Number(item.payout), 0));
    if (!purchaseBatch.length)
        return `<h2 class="block-title">Current payout</h2><div class="empty-note">Add the first item above. Every added item will remain visible here.</div>`;
    return `<section class="current-payout-card"><div class="current-payout-compact"><div><span>Current payout · ${purchaseBatch.length} item${purchaseBatch.length === 1 ? '' : 's'}</span><strong>${fmtMoney(total)}</strong></div></div>
    <div class="purchase-batch-list"><h3>Items in this payout</h3><div class="table-wrap"><table class="purchase-batch-table"><thead><tr><th>Item</th><th>Metal / grade</th><th class="num-col">Net weight</th><th class="num-col">Rate</th><th class="num-col">Payout</th><th></th></tr></thead><tbody>
    ${purchaseBatch.map((item, index) => `<tr><td>${index + 1}</td><td><span class="metal-tag ${item.metal.toLowerCase()}">${item.metal}</span> ${esc(gradeLabel(item.metal, item.karat))} · ${esc(item.itemType)}<label class="purchase-item-remarks" for="purchase_item_remarks_${esc(item.id)}"><span>Remarks for this item</span><textarea id="purchase_item_remarks_${esc(item.id)}" rows="2" placeholder="Optional item remarks" oninput="updatePurchaseBatchItemRemarks('${item.id}',this.value)">${esc(item.remarks || '')}</textarea></label></td><td class="num">${fmtWeight(item.netWeight)}</td><td class="num">${fmtMoney(item.rate)}/g${item.rateOverridden ? '<br><span class="override-note">Overridden</span>' : ''}</td><td class="num">${fmtMoney(item.payout)}</td><td><button class="btn secondary small" onclick="requestPurchaseItemRemoval('${item.id}')">Remove</button></td></tr>`).join('')}
    </tbody></table></div></div>
    <div class="form-actions purchase-batch-actions"><button class="btn secondary" onclick="continueAddingPurchaseItems()">Add another item</button><button class="btn" onclick="openPurchaseSummary()">Proceed to payout</button></div></section>`;
}
function purchaseCustomer() {
    const name = val('b_seller_name').trim();
    if (!name)
        return { id: '', name: '', isNew: false };
    const existing = db.customers.find(customer => customer.name.trim().toLowerCase() === name.toLowerCase());
    if (existing)
        return { id: existing.id, name, isNew: false };
    return { id: '', name, isNew: true };
}
function focusPurchaseSeller() {
    closePurchaseSummary();
    document.getElementById('buying_customer_step')?.scrollIntoView({ behavior: 'smooth', block: 'center' });
    requestAnimationFrame(() => document.getElementById('b_seller_name')?.focus());
}
function openPurchaseSummary() {
    if (!purchaseBatch.length) {
        toast('Add at least one item');
        return;
    }
    const customer = purchaseCustomer();
    closePurchaseSummary();
    const total = roundMoney(purchaseBatch.reduce((sum, item) => sum + Number(item.payout), 0));
    const totalWeight = purchaseBatch.reduce((sum, item) => sum + Number(item.netWeight), 0);
    const modal = document.createElement('div');
    modal.id = 'purchase_summary_modal';
    modal.className = 'modal-backdrop';
    modal.innerHTML = `<div class="summary-modal" role="dialog" aria-modal="true" aria-labelledby="purchase_summary_title">
    <div class="summary-modal-head"><div><div class="eyebrow">Combined payout</div><h2 id="purchase_summary_title">${customer.name ? esc(customer.name) : 'Walk-in seller'}</h2></div><button class="modal-close" onclick="closePurchaseSummary()" aria-label="Close">×</button></div>
    <div class="summary-lines">${purchaseBatch.map((item, index) => `<div class="summary-line"><div><strong>${index + 1}. ${esc(item.metal)} ${esc(gradeLabel(item.metal, item.karat))}</strong><span>${esc(item.itemType)} · ${fmtWeight(item.netWeight)} × ${fmtMoney(item.rate)}/g</span></div><strong>${fmtMoney(item.payout)}</strong></div>`).join('')}</div>
    <div class="summary-grand"><div><span>${purchaseBatch.length} item${purchaseBatch.length === 1 ? '' : 's'} · ${fmtWeight(totalWeight)}</span><strong>Grand total</strong></div><div>${fmtMoney(total)}</div></div>
    <div class="summary-meta">Seller: ${customer.name ? esc(customer.name) : '<strong>Not provided</strong>'} · ${fmtDate(val('b_date') || todayStr())} · ${esc(val('b_pay'))} · Staff: ${esc(currentUser?.displayName || 'Signed-in staff')}</div>
    <div class="form-actions"><button class="btn secondary" onclick="closePurchaseSummary()">Back to items</button><button class="btn secondary" onclick="commitPurchaseBatch(false,this)">Record only</button><button class="btn" onclick="commitPurchaseBatch(true,this)">Confirm &amp; view receipt</button></div>
  </div>`;
    modal.addEventListener('click', event => { if (event.target === modal)
        closePurchaseSummary(); });
    document.body.appendChild(modal);
}
function closePurchaseSummary() { document.getElementById('purchase_summary_modal')?.remove(); }
async function savePurchase(purchase) {
    if (!(location.protocol === 'http:' || location.protocol === 'https:')) {
        const stockCount = db.stock.length, customerCount = db.customers.length;
        if (purchase.customer)
            db.customers.push(purchase.customer);
        db.stock.push(...purchase.items);
        if (await saveDB())
            return true;
        db.stock.splice(stockCount);
        db.customers.splice(customerCount);
        return false;
    }
    try {
        const response = await fetch('/api/purchases', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(purchase) });
        if (response.status === 401) {
            showLogin();
            throw new Error('Sign in again. Your payout draft is retained.');
        }
        const result = await response.json().catch(() => null);
        if (!response.ok)
            throw new Error(result?.error || 'Purchase save failed. Check transaction history before retrying.');
        if (!Number.isInteger(result?.revision) || !Array.isArray(result.items) || result.batchId !== purchase.batchId)
            throw new Error('Could not confirm the save. Check transaction history before retrying.');
        const knownIds = new Set(db.stock.map(item => item.id));
        for (const item of result.items)
            if (!knownIds.has(item.id)) {
                db.stock.push(item);
                knownIds.add(item.id);
            }
        if (result.customer && !db.customers.some(customer => customer.id === result.customer.id))
            db.customers.push(result.customer);
        db._revision = Math.max(Number(db._revision || 0), result.revision);
        return true;
    }
    catch (error) {
        console.error('Purchase save failed', error);
        toast(error.message || 'Could not save the purchase. Your payout draft is retained.');
        return false;
    }
}
async function commitPurchaseBatch(printAfter = false, trigger = null) {
    if (!purchaseBatch.length || purchaseCommitBusy)
        return;
    purchaseCommitBusy = true;
    const startedAt = Date.now(), originalLabel = trigger?.textContent;
    let purchaseSaved = false;
    clearTimeout(buyingDraftSaveTimer);
    buyingDraftSaveVersion++;
    if (trigger)
        trigger.textContent = 'Saving purchase…';
    const buttons = document.getElementById('purchase_summary_modal')?.querySelectorAll?.('button') || [];
    buttons.forEach(button => { button.disabled = true; });
    try {
        captureBuyingDraftForm();
        const customer = purchaseCustomer();
        const form = { date: val('b_date') || todayStr(), customerId: customer.id, customerName: customer.name, paymentMethod: val('b_pay'),
            staff: currentUser?.displayName || 'Signed-in staff', status: val('b_status'), remarks: val('b_remarks') };
        const signature = JSON.stringify({ user: currentUser?.id, customer, form, items: purchaseBatch });
        if (!pendingPurchaseCommit || pendingPurchaseCommit.signature !== signature) {
            const customerId = customer.isNew ? uid('cust') : customer.id;
            // Persist receipt identity with the draft, independent of line edits.
            // Stable line IDs also prevent recovered drafts from duplicating stock.
            const batchId = buyingDraftForm.purchaseReceiptId || ('buy_' + (purchaseBatch[0].id || uid('line')));
            buyingDraftForm.purchaseReceiptId = batchId;
            const shared = { ...form, recordedAt: new Date().toISOString(), customerId, batchId };
            delete shared.remarks;
            const items = purchaseBatch.map((item, index) => ({ ...item, ...shared, id: 'stk_' + (item.id || batchId + '_' + index), cost: item.payout, remarks: String(item.remarks ?? form.remarks).trim() }));
            pendingPurchaseCommit = { signature, payload: { revision: Number(db._revision || 0), batchId,
                    customer: customer.isNew ? { id: customerId, name: customer.name, contact: '', notes: '' } : null, items } };
        }
        const purchase = pendingPurchaseCommit.payload;
        const count = purchase.items.length, total = roundMoney(purchase.items.reduce((sum, item) => sum + Number(item.payout), 0));
        const saveStartedAt = Date.now();
        if (!await savePurchase(purchase))
            return;
        purchaseSaved = true;
        const receiptTiming = { saveMs: Date.now() - saveStartedAt, receiptInsertMs: 0, totalMs: 0 };
        pendingPurchaseCommit = null;
        purchaseBatch = [];
        closePurchaseSummary();
        void clearBuyingDraft(receiptTiming);
        const refreshBuying = () => { render(); void syncCashflow(); };
        if (printAfter) {
            const receiptStartedAt = Date.now();
            openPurchaseReceipt(purchase.batchId);
            receiptTiming.receiptInsertMs = Date.now() - receiptStartedAt;
            // Paint the confirmed receipt before rebuilding the buying form.
            if (typeof requestAnimationFrame === 'function')
                requestAnimationFrame(() => setTimeout(refreshBuying, 0));
            else
                refreshBuying();
        }
        else
            refreshBuying();
        receiptTiming.totalMs = Date.now() - startedAt;
        toast(`${count} items recorded · ${fmtMoney(total)}`);
    }
    finally {
        purchaseCommitBusy = false;
        buttons.forEach(button => { button.disabled = false; });
        if (trigger)
            trigger.textContent = originalLabel;
        if (!purchaseSaved)
            void saveBuyingDraft();
    }
}
function receiptWeightNumber(value) { return receiptWeightNumberFormat.format(Number(value || 0)); }
const receiptWeightNumberFormat = new Intl.NumberFormat('en-PH', { minimumFractionDigits: 0, maximumFractionDigits: 2 });
const receiptMoneyNumberFormat = new Intl.NumberFormat('en-PH', { maximumFractionDigits: 0 });
function receiptMoneyNumber(value) { return receiptMoneyNumberFormat.format(Math.round(Number(value) || 0)); }
function receiptStaffName(first) {
    const signedIn = typeof currentUser !== 'undefined' ? (currentUser?.displayName || currentUser?.username || '') : '';
    return signedIn || first?.staff || 'Not recorded';
}
function purchaseReceiptTransactionNumber(items) { return [...new Set(items.map(item => item.batchId || item.id))].join(', '); }
function purchaseReceiptMarkup(items) {
    const first = items[0], total = roundMoney(items.reduce((sum, item) => sum + Number(item.payout), 0));
    const transactionNumber = purchaseReceiptTransactionNumber(items);
    const itemLines = items.map(item => `<tr class="receipt-item"><td class="receipt-description"><span class="receipt-item-title">${esc(item.metal)} ${esc(gradeLabel(item.metal, item.karat))}</span><small class="receipt-item-detail">${esc(item.itemType)}</small><small class="receipt-item-rate">Rate: PHP ${receiptMoneyNumber(item.rate)}/g</small></td><td class="receipt-weight">${receiptWeightNumber(item.netWeight)}g</td><td class="receipt-amount">${receiptMoneyNumber(item.payout)}</td></tr>`).join('');
    return `<header class="receipt-header"><div class="receipt-shop">ZP GOLD &amp; SILVER</div><div class="receipt-address">Barcelona St, Zone II<br>Zamboanga City</div></header><div class="receipt-rule"></div>
    <div class="receipt-meta"><span>Date:</span><strong>${esc(fmtDate(first.date))}</strong><span>Customer:</span><strong>${esc(first.customerName || 'Walk-in')}</strong><span>Transaction No.:</span><strong>${esc(transactionNumber)}</strong><span>Staff name:</span><strong>${esc(receiptStaffName(first))}</strong></div><div class="receipt-rule"></div>
    <table class="receipt-items"><colgroup><col class="receipt-col-description"><col class="receipt-col-weight"><col class="receipt-col-amount"></colgroup><thead><tr><th>ITEM</th><th>WT</th><th>AMT</th></tr></thead><tbody>${itemLines}</tbody></table>
    <div class="receipt-rule receipt-rule-strong"></div><div class="receipt-total"><span>TOTAL</span><span>PHP ${receiptMoneyNumber(total)}</span></div><div class="receipt-rule"></div>
    <div class="receipt-payment"><span>PAID:</span><strong>PHP ${receiptMoneyNumber(total)}</strong><span>METHOD:</span><strong>${esc(first.paymentMethod || '—')}</strong></div>
    <section class="receipt-signature" aria-label="Staff signature"><div class="receipt-signature-line"></div><div>Staff signature</div></section>
    <div class="receipt-thanks">Thank you!</div><div class="receipt-quote">“Because gold is honest money it is disliked by dishonest men.”</div>`;
}
function cleanupThermalPrintState() {
    document.body.classList.remove('printing-thermal-receipt');
    document.getElementById('thermal_print_page_style')?.remove();
}
let purchaseReceiptScope = null;
function closePurchaseReceipt() { cleanupThermalPrintState(); document.getElementById('purchase_receipt_modal')?.remove(); purchaseReceiptScope = null; }
function setReceiptPaperSize(value) {
    const receipt = document.getElementById('receipt_preview_paper');
    receipt?.classList.toggle('paper-80', String(value) === '80');
    try {
        localStorage.setItem('thermalReceiptPaperWidth', String(value) === '80' ? '80' : '58');
    }
    catch { }
}
function receiptPrintMethod() {
    try {
        return localStorage.getItem('thermalReceiptPrintMethod') === 'rawbt' ? 'rawbt' : 'browser';
    }
    catch {
        return 'browser';
    }
}
function setReceiptPrintMethod(value) {
    const method = value === 'rawbt' ? 'rawbt' : 'browser';
    try {
        localStorage.setItem('thermalReceiptPrintMethod', method);
    }
    catch { }
    document.getElementById('receipt_direct_help')?.classList.toggle('is-hidden', method !== 'rawbt');
}
// RawBT receives raw bytes, not HTML/PDF pages. Only our own ESC/POS commands
// may enter the stream; receipt fields cannot inject control codes or line feeds.
function thermalReceiptText(value) {
    return String(value ?? '').normalize('NFKD').replace(/[\u0300-\u036f]/g, '').replace(/[^\x20-\x7e]/g, ' ').replace(/\s+/g, ' ').trim();
}
function thermalReceiptLines(value, columns) {
    const text = thermalReceiptText(value), lines = [];
    let remaining = text;
    while (remaining.length > columns) {
        const space = remaining.lastIndexOf(' ', columns), end = space > 0 ? space : columns;
        lines.push(remaining.slice(0, end));
        remaining = remaining.slice(end).trimStart();
    }
    if (remaining)
        lines.push(remaining);
    return lines.length ? lines : [''];
}
function purchaseReceiptEscPos(items, paperWidth = 58) {
    if (!items.length)
        return '';
    const columns = paperWidth === 80 ? 48 : 32, first = items[0], rule = '-'.repeat(columns);
    const total = roundMoney(items.reduce((sum, item) => sum + Number(item.payout), 0));
    const ESC = '\x1b', GS = '\x1d';
    // Font A, normal size, standard line spacing. No fixed page length, cash-drawer
    // command or cutter command: portable printers may have neither peripheral.
    let bytes = ESC + '@' + ESC + 'M\x00' + GS + '!\x00' + ESC + '2';
    const line = text => { bytes += text + '\n'; };
    const wrap = text => thermalReceiptLines(text, columns).forEach(line);
    const pair = (label, value) => {
        const left = thermalReceiptText(label), right = thermalReceiptText(value);
        if (left.length + right.length + 1 <= columns)
            line(left + ' '.repeat(columns - left.length - right.length) + right);
        else {
            wrap(left);
            thermalReceiptLines(right, columns).forEach(part => line(part.padStart(columns)));
        }
    };
    bytes += ESC + 'a\x01' + ESC + 'E\x01' + GS + '!\x10';
    line('ZP GOLD & SILVER');
    bytes += GS + '!\x00' + ESC + 'E\x00';
    line('Barcelona St, Zone II');
    line('Zamboanga City');
    bytes += ESC + 'a\x00';
    line(rule);
    wrap('Date: ' + fmtDate(first.date));
    wrap('Customer: ' + (first.customerName || 'Walk-in'));
    wrap('Transaction No.: ' + purchaseReceiptTransactionNumber(items));
    wrap('Staff name: ' + receiptStaffName(first));
    line(rule);
    bytes += ESC + 'E\x01';
    pair('ITEM', 'WT / AMT');
    bytes += ESC + 'E\x00';
    items.forEach(item => {
        bytes += ESC + 'E\x01';
        wrap(item.metal + ' ' + gradeLabel(item.metal, item.karat));
        pair(receiptWeightNumber(item.netWeight) + ' g', 'PHP ' + receiptMoneyNumber(item.payout));
        bytes += ESC + 'E\x00';
        if (item.itemType)
            wrap(item.itemType);
        wrap('Rate: PHP ' + receiptMoneyNumber(item.rate) + '/g');
        line(rule);
    });
    bytes += ESC + 'E\x01';
    pair('TOTAL', 'PHP ' + receiptMoneyNumber(total));
    bytes += ESC + 'E\x00';
    pair('PAID', 'PHP ' + receiptMoneyNumber(total));
    pair('METHOD', first.paymentMethod || '-');
    line(rule);
    bytes += ESC + 'a\x01';
    line('');
    line('');
    line('_'.repeat(Math.min(24, columns)));
    line('Staff signature');
    line('');
    line('Thank you!');
    wrap('"Because gold is honest money it is disliked by dishonest men."');
    // Two extra lines to tear the receipt; never feed an entire browser page.
    bytes += '\n\n' + ESC + 'a\x00';
    return bytes;
}
function sendDirectThermalReceipt(items, paperWidth) {
    try {
        const data = btoa(purchaseReceiptEscPos(items, paperWidth));
        // Official RawBT intent format. Printing is a deliberate user click; no
        // automatic browser fallback/retry because the bridge gives no delivery ACK.
        window.location.href = 'intent:base64,' + data + '#Intent;scheme=rawbt;package=ru.a402d.rawbtprinter;end;';
        toast('Sent to RawBT. If nothing prints, check RawBT and the printer before retrying, or use Browser print.');
    }
    catch {
        toast('Could not open RawBT. Check that it is installed, or use Browser print.');
    }
}
function printThermalTestReceipt() {
    const width = Number(val('receipt_paper_size')) === 80 ? 80 : 58;
    sendDirectThermalReceipt([{ id: 'TEST-ONLY', date: todayStr(), customerName: 'Printer test - no transaction', metal: 'Gold', karat: '24K', itemType: 'TEST ONLY', netWeight: 1, rate: 1000, payout: 1000, paymentMethod: 'TEST ONLY' }], width);
}
function purchaseReceiptRecords(batchId, itemIds = null) {
    const ids = Array.isArray(itemIds) ? new Set(itemIds) : null;
    return db.stock.filter(item => isPurchaseRecord(item) && (ids ? ids.has(item.id) : (item.batchId || item.id) === batchId));
}
function openPurchaseItemReceipt(itemId) {
    const item = db.stock.find(record => record.id === itemId);
    if (!item) {
        toast('Receipt record not found');
        return;
    }
    openPurchaseReceipt(item.batchId || item.id, [item.id]);
}
function openPurchaseReceipt(batchId, itemIds = null) {
    const items = purchaseReceiptRecords(batchId, itemIds);
    if (!items.length) {
        toast('Receipt record not found');
        return;
    }
    closePurchaseReceipt();
    purchaseReceiptScope = { batchId, itemIds: items.map(item => item.id) };
    let savedPaperWidth = '58';
    try {
        savedPaperWidth = localStorage.getItem('thermalReceiptPaperWidth') === '80' ? '80' : '58';
    }
    catch { }
    const modal = document.createElement('div');
    modal.id = 'purchase_receipt_modal';
    modal.className = 'modal-backdrop';
    modal.innerHTML = `<div class="receipt-preview-modal" role="dialog" aria-modal="true" aria-labelledby="receipt_preview_title">
    <div class="summary-modal-head"><div><div class="eyebrow">Thermal receipt preview</div><h2 id="receipt_preview_title">Buying receipt</h2></div><button class="modal-close" onclick="closePurchaseReceipt()" aria-label="Close">×</button></div>
    <div class="receipt-preview-stage"><div class="thermal-receipt ${savedPaperWidth === '80' ? 'paper-80' : ''}" id="receipt_preview_paper">${purchaseReceiptMarkup(items)}</div></div>
    <div class="receipt-preview-controls"><div class="field"><label for="receipt_paper_size">Thermal paper width</label><select id="receipt_paper_size" onchange="setReceiptPaperSize(this.value)"><option value="58" ${savedPaperWidth === '58' ? 'selected' : ''}>58 mm</option><option value="80" ${savedPaperWidth === '80' ? 'selected' : ''}>80 mm</option></select><span class="form-note">Choose the same paper width in the printer settings.</span></div>
    <div class="field"><label for="receipt_print_method">Print method on this device</label><select id="receipt_print_method" onchange="setReceiptPrintMethod(this.value)"><option value="browser" ${receiptPrintMethod() === 'browser' ? 'selected' : ''}>Browser print</option><option value="rawbt" ${receiptPrintMethod() === 'rawbt' ? 'selected' : ''}>Direct thermal (RawBT app)</option></select></div><div id="receipt_direct_help" class="form-note ${receiptPrintMethod() === 'rawbt' ? '' : 'is-hidden'}"><p>Requires Android with the RawBT app installed. Set up RawBT once: select your printer connection and matching 58/80 mm paper. Turn off its preview for direct printing. The selected RawBT printer receives this receipt.</p><p><a href="https://play.google.com/store/apps/details?id=ru.a402d.rawbtprinter" target="_blank" rel="noopener noreferrer">Get RawBT from Google Play</a> · <button type="button" class="btn secondary small" onclick="printThermalTestReceipt()">Test printer</button></p><p>If nothing prints, check RawBT before retrying. Use Browser print below as a fallback.</p></div>
    <div class="form-actions"><button class="btn secondary" onclick="closePurchaseReceipt()">Close</button><button class="btn secondary" onclick="printPurchaseReceipt('${batchId}','browser')">Browser print</button><button class="btn" onclick="printPurchaseReceipt('${batchId}')">Print receipt</button></div></div>
  </div>`;
    modal.addEventListener('click', event => { if (event.target === modal)
        closePurchaseReceipt(); });
    document.body.appendChild(modal);
}
function thermalReceiptPrintDocument(markup, paperWidth, receiptHeight) {
    const receiptWidth = paperWidth === 80 ? 72 : 48, paperPadding = paperWidth === 80 ? 2 : 1;
    return `<!doctype html><html><head><meta charset="UTF-8"><meta name="viewport" content="width=${Math.round(paperWidth * 96 / 25.4)},initial-scale=1"><title>ZP Gold &amp; Silver receipt</title><style>
    @page{size:${paperWidth}mm ${receiptHeight}mm;margin:0;@top-left{content:none}@top-center{content:none}@top-right{content:none}@bottom-left{content:none}@bottom-center{content:none}@bottom-right{content:none}}
    *{box-sizing:border-box}
    html,body{width:${paperWidth}mm;height:auto;min-height:0;margin:0!important;padding:0!important;background:#fff;color:#000}
    body{font-family:Arial,Helvetica,sans-serif;font-size:${paperWidth === 80 ? 11.5 : 10.5}px;font-weight:900;font-synthesis:weight;text-rendering:optimizeLegibility;line-height:1.22;-webkit-text-stroke:.24px #000;-webkit-print-color-adjust:exact;print-color-adjust:exact}
    .thermal-receipt{width:${receiptWidth}mm;height:auto;min-height:0;margin:0!important;padding:${paperPadding}mm!important;background:#fff;color:#000;transform:none!important;rotate:none!important;writing-mode:horizontal-tb!important;direction:ltr!important}
    .thermal-receipt,.thermal-receipt *{font-weight:900}
    .receipt-header,.receipt-meta,.receipt-total,.receipt-payment,.receipt-signature,.receipt-thanks,.receipt-quote,.receipt-item{break-inside:avoid;page-break-inside:avoid}
    .receipt-shop{text-align:center;font-size:${paperWidth === 80 ? 17 : 15}px;font-weight:900;letter-spacing:.1px;line-height:1.08}
    .receipt-address{text-align:center;font-size:${paperWidth === 80 ? 10.5 : 9.5}px;line-height:1.2;margin-top:1px}
    .receipt-rule{border-top:1px dashed #000;margin:4px 0}.receipt-rule-strong{border-top-style:solid}
    .receipt-meta,.receipt-payment{display:grid;grid-template-columns:42% minmax(0,1fr);column-gap:4px;row-gap:2px;align-items:start}
    .receipt-meta span,.receipt-payment span{white-space:normal;font-size:${paperWidth === 80 ? 10 : 9}px}.receipt-meta strong{min-width:0;overflow-wrap:anywhere}.receipt-payment strong{text-align:right;white-space:nowrap;font-variant-numeric:tabular-nums}
    .receipt-items{width:100%;border-collapse:collapse;table-layout:fixed;font-size:${paperWidth === 80 ? 10 : 9}px;font-weight:900;line-height:1.16;font-variant-numeric:tabular-nums}
    .receipt-col-description{width:50%}.receipt-col-weight{width:20%}.receipt-col-amount{width:30%}
    .receipt-items th{padding:0 1px 5px;text-align:right;vertical-align:middle;font-family:Arial,Helvetica,sans-serif;font-size:${paperWidth === 80 ? 10 : 9.5}px;font-weight:900;line-height:1;letter-spacing:0;white-space:nowrap;-webkit-text-stroke:.18px #000}.receipt-items th:first-child{text-align:left}
    .receipt-items td{padding:4px 1px;vertical-align:top;border-bottom:1px dotted #000}.receipt-description{text-align:left;overflow-wrap:anywhere;word-break:normal}
    .receipt-item-title,.receipt-item-detail,.receipt-item-rate{display:block}.receipt-item-title,.receipt-weight,.receipt-amount{font-family:Arial,Helvetica,sans-serif;font-size:${paperWidth === 80 ? 11 : 10}px;font-weight:900;line-height:1.1;-webkit-text-stroke:.16px #000}.receipt-item-detail{margin-top:1px}.receipt-item-rate{margin-top:1px;font-family:Arial,Helvetica,sans-serif;font-size:${paperWidth === 80 ? 10 : 9}px;font-weight:900;line-height:1.1;-webkit-text-stroke:.12px #000;white-space:normal}
    .receipt-weight,.receipt-amount{text-align:right;white-space:nowrap}
    .receipt-total{display:flex;justify-content:space-between;align-items:baseline;gap:3px;font-size:${paperWidth === 80 ? 14 : 13}px;font-weight:900}.receipt-total span:last-child{margin-left:auto;text-align:right;white-space:nowrap;font-variant-numeric:tabular-nums}
    .receipt-signature{margin-top:6px;text-align:center;font-size:10px;line-height:1.3}.receipt-signature-line{height:9mm;border-bottom:1px solid #000;margin:0 4mm 2px}
    .receipt-thanks{text-align:center;font-weight:900;margin-top:6px}.receipt-quote{margin-top:5px;padding-top:4px;border-top:1px dashed #000;text-align:center;font-size:${paperWidth === 80 ? 9 : 8}px;font-style:italic;line-height:1.2}
    .receipt-print-tools{display:none}
    @media screen{.receipt-print-tools{display:block;padding:10px;font:12px/1.4 Arial,Helvetica,sans-serif;font-weight:400;-webkit-text-stroke:0;border-top:1px solid #ccc;margin-top:12px}.receipt-print-tools button{width:100%;padding:10px;border:1px solid #222;background:#222;color:#fff;font:700 14px Arial,Helvetica,sans-serif;cursor:pointer}.receipt-print-tools p{margin:8px 0 0}.receipt-print-tools button:focus-visible{outline:3px solid #956800;outline-offset:2px}}
    @media print{.receipt-print-tools{display:none!important}}
  </style></head><body><main class="thermal-receipt">${markup}</main><aside class="receipt-print-tools" aria-label="Receipt printing"><button type="button" onclick="window.print()">Print receipt</button><p>Chrome print settings: choose ${paperWidth} mm paper, Margins: None, Scale: 100%, and turn Headers and footers OFF. This removes the browser date, title, URL, and page number.</p><p>If no print dialog appears on Android, use Chrome menu (⋮) → Share → Print and select your printer.</p></aside></body></html>`;
}
function openThermalReceiptPrintPage(items, paperWidth) {
    const markup = purchaseReceiptMarkup(items);
    // A new same-origin tab receives a copy of sessionStorage. Receipt data stays
    // in the browser session, never in a public URL or on the server.
    const key = 'zp_thermal_receipt_print';
    try {
        // The receipt page measures its final layout after fonts load. Do not use
        // the modal preview height or a fixed minimum roll length for Android.
        sessionStorage.setItem(key, JSON.stringify({ createdAt: Date.now(), paperWidth, html: thermalReceiptPrintDocument(markup, paperWidth, 35) }));
        const printWindow = window.open('/receipt-print.html', '_blank');
        if (!printWindow)
            toast('Allow pop-ups for this site, then tap Print receipt again.');
    }
    catch {
        toast('Receipt printing needs browser session storage. Open this site in Chrome and try again.');
    }
    finally {
        try {
            sessionStorage.removeItem(key);
        }
        catch { }
    }
}
function printPurchaseReceipt(batchId, method = null) {
    const items = purchaseReceiptRecords(batchId, purchaseReceiptScope?.batchId === batchId ? purchaseReceiptScope.itemIds : null);
    if (!items.length) {
        toast('Receipt record not found');
        return;
    }
    const paperWidth = Number(val('receipt_paper_size')) === 80 ? 80 : 58;
    const selectedMethod = method || val('receipt_print_method') || receiptPrintMethod();
    if (selectedMethod === 'rawbt')
        return sendDirectThermalReceipt(items, paperWidth);
    return openThermalReceiptPrintPage(items, paperWidth);
}
/* ============================= INVENTORY ============================= */
let invFilter = { metal: 'All', karat: 'All', type: 'All', status: 'All' };
let inventoryBulkStatus = 'Available';
let inventoryWeekOffset = 0;
let inventorySelectedDate = 'All';
let inventorySearch = '';
let inventorySort = 'newest';
const inventoryMoveSelection = new Set();
const inventoryPoolRowSelection = new Set();
let inventoryPoolMergeSaving = false;
let pendingInventoryMove = null;
let pendingLiquidationBatchSetup = null;
let combineLiquidationMetal = '';
const combineLiquidationDates = new Set();
const POOLED_LIQUIDATION_METALS = ['Gold', 'Silver'];
const LOW_KARAT_GOLD_KEYS = new Set(['17K', '16K', '14K', '12K', '10K', '9K', '8K', '5K', '73%']);
function inventoryWeekRange(offset = inventoryWeekOffset) {
    const today = new Date(todayStr() + 'T00:00:00');
    const mondayIndex = (today.getDay() + 6) % 7;
    const start = new Date(today);
    start.setDate(today.getDate() - mondayIndex + (offset * 7));
    const end = new Date(start);
    end.setDate(start.getDate() + 6);
    const asKey = date => { const local = new Date(date.getTime() - date.getTimezoneOffset() * 60000); return local.toISOString().slice(0, 10); };
    return { start: asKey(start), end: asKey(end) };
}
function clearInventoryLiquidationSelection() { inventoryMoveSelection.clear(); }
function dateKeyPlusDays(dateKey, days) {
    const date = new Date(dateKey + 'T00:00:00');
    date.setDate(date.getDate() + days);
    const local = new Date(date.getTime() - date.getTimezoneOffset() * 60000);
    return local.toISOString().slice(0, 10);
}
function changeInventoryWeek(delta) {
    inventoryWeekOffset += delta;
    inventorySelectedDate = inventoryWeekRange().start;
    render();
}
function selectInventoryDate(date) {
    inventorySelectedDate = date;
    render();
    requestAnimationFrame(() => openInventoryFilterModal());
}
function selectAllInventoryDates() {
    inventorySelectedDate = 'All';
    inventoryMoveSelection.clear();
    render();
    requestAnimationFrame(() => document.getElementById('inventory_stock_list')?.scrollIntoView({ behavior: 'smooth', block: 'start' }));
}
function inventoryDateScope(item) { return inventorySelectedDate === 'All' || item.date === inventorySelectedDate; }
function inventoryDateLabel() { return inventorySelectedDate === 'All' ? 'all purchase dates' : fmtDate(inventorySelectedDate); }
function inventorySearchText(item) {
    return [item.date, fmtDate(item.date), item.customerName, item.metal, item.karat, gradeLabel(item.metal, item.karat), item.itemType, item.status, item.remarks, item.staff]
        .filter(Boolean).join(' ').toLowerCase();
}
function inventorySearchMatch(item) { const query = inventorySearch.trim().toLowerCase(); return !query || inventorySearchText(item).includes(query); }
function updateInventorySearch(value) {
    inventorySearch = String(value || '');
    render();
    requestAnimationFrame(() => {
        const input = document.getElementById('inventory_stock_search');
        if (input) {
            input.focus();
            input.setSelectionRange?.(input.value.length, input.value.length);
        }
    });
}
function updateInventorySort(value) {
    inventorySort = value === 'oldest' ? 'oldest' : 'newest';
    render();
}
function closeInventoryFilterModal() { document.getElementById('inventory_filter_modal')?.remove(); }
function activeInventoryRecord(item) { return Number(item.currentWeight) > 0 && !['For Liquidation', 'Liquidated', 'Refined', 'Sold'].includes(item.status) && !item.refiningBatchId; }
function inventoryFilterGradesForDate(metal) {
    const order = ['Gold', 'Silver', 'Platinum'];
    const current = db.stock.filter(item => inventoryDateScope(item) && activeInventoryRecord(item));
    // Match the stock table: a pool exposes its current combined grade, not hidden source grades.
    const rows = inventoryDisplayRows(current).filter(item => metal === 'All' || item.metal === metal).map(item => ({ metal: item.metal, karat: item.karat }));
    const unique = new Map(rows.map(row => [`${row.metal}|${row.karat}`, row]));
    return Array.from(unique.values()).sort((a, b) => (order.indexOf(a.metal) - order.indexOf(b.metal)) || (gradeSortIndex(a.metal, a.karat) - gradeSortIndex(b.metal, b.karat)) || String(a.karat).localeCompare(String(b.karat)));
}
function inventoryFilterKaratsForDate(metal) {
    return Array.from(new Set(inventoryFilterGradesForDate(metal).map(row => row.karat)));
}
function updateInventoryFilterModalKarats() {
    const metal = val('modal_inv_metal'), select = document.getElementById('modal_inv_karat');
    if (!select)
        return;
    const current = select.value, grades = inventoryFilterGradesForDate(metal), groups = Array.from(new Set(grades.map(row => row.metal))), allMetals = metal === 'All';
    select.innerHTML = `<option value="All">All purities</option>${groups.map(group => `<optgroup label="${esc(group)}">${grades.filter(row => row.metal === group).map(row => { const value = allMetals ? `${row.metal}::${row.karat}` : row.karat; return `<option value="${esc(value)}">${esc(gradeLabel(row.metal, row.karat))}</option>`; }).join('')}</optgroup>`).join('')}`;
    select.value = Array.from(select.options || []).some(option => option.value === current) ? current : 'All';
}
function openInventoryFilterModal() {
    closeInventoryFilterModal();
    const dayStock = db.stock.filter(item => inventoryDateScope(item) && activeInventoryRecord(item));
    const available = dayStock.filter(selectableInventory);
    const grades = inventoryFilterGradesForDate(invFilter.metal), groups = Array.from(new Set(grades.map(row => row.metal)));
    const modal = document.createElement('div');
    modal.id = 'inventory_filter_modal';
    modal.className = 'modal-backdrop';
    modal.innerHTML = `<div class="summary-modal inventory-filter-modal" role="dialog" aria-modal="true" aria-labelledby="inventory_filter_title">
    <div class="summary-modal-head"><div><div class="eyebrow">${inventorySelectedDate === 'All' ? 'Complete current inventory' : `${new Date(inventorySelectedDate + 'T00:00:00').toLocaleDateString('en-PH', { weekday: 'long' })} · ${fmtDate(inventorySelectedDate)}`}</div><h2 id="inventory_filter_title">Filter ${inventorySelectedDate === 'All' ? 'all stock' : "this day's stock"}</h2></div><button class="modal-close" onclick="closeInventoryFilterModal()" aria-label="Close">×</button></div>
    <p class="move-confirmation-intro">This view has <strong>${dayStock.length} stock record${dayStock.length === 1 ? '' : 's'}</strong>, with <strong>${available.length} currently available</strong>. Choose what you want to see.</p>
    <div class="form-grid inventory-filter-modal-grid">
      <div class="field"><label for="modal_inv_metal">Metal</label><select id="modal_inv_metal" onchange="updateInventoryFilterModalKarats()">${['All', 'Gold', 'Silver', 'Platinum'].map(metal => `<option value="${metal}" ${invFilter.metal === metal ? 'selected' : ''}>${metal === 'All' ? 'All metals' : metal}</option>`).join('')}</select></div>
      <div class="field"><label for="modal_inv_karat">Karat / purity</label><select id="modal_inv_karat"><option value="All">All purities</option>${groups.map(group => `<optgroup label="${esc(group)}">${grades.filter(row => row.metal === group).map(row => { const value = invFilter.metal === 'All' ? `${row.metal}::${row.karat}` : row.karat, selected = invFilter.metal === 'All' ? invFilter.karat === row.karat && invFilter.metal === row.metal : invFilter.karat === row.karat; return `<option value="${esc(value)}" ${selected ? 'selected' : ''}>${esc(gradeLabel(row.metal, row.karat))}</option>`; }).join('')}</optgroup>`).join('')}</select></div>
      <div class="field"><label for="modal_inv_type">Item type</label><select id="modal_inv_type">${['All', 'Jewelry', 'Scrap'].map(type => `<option value="${type}" ${invFilter.type === type ? 'selected' : ''}>${type === 'All' ? 'All item types' : type}</option>`).join('')}</select></div>
      <div class="field"><label for="modal_inv_status">Status</label><select id="modal_inv_status">${['All', 'Available', 'For Refining', 'On Hold'].map(status => `<option value="${status}" ${invFilter.status === status ? 'selected' : ''}>${status === 'All' ? 'All statuses' : status}</option>`).join('')}</select></div>
    </div>
    <div class="inventory-filter-help"><strong>Tip:</strong> Choose “All” to include every current record from ${inventoryDateLabel()}.</div>
    <div class="form-actions inventory-filter-modal-actions"><button class="btn secondary" onclick="showAllInventoryForSelectedDate()">Show all stock</button><button class="btn" onclick="applyInventoryDateFilters()">Apply filters</button></div>
  </div>`;
    modal.addEventListener('click', event => { if (event.target === modal)
        closeInventoryFilterModal(); });
    document.body.appendChild(modal);
}
function finishInventoryDateFilter() {
    closeInventoryFilterModal();
    render();
    requestAnimationFrame(() => document.getElementById('inventory_stock_list')?.scrollIntoView({ behavior: 'smooth', block: 'start' }));
}
function showAllInventoryForSelectedDate() {
    invFilter = { metal: 'All', karat: 'All', type: 'All', status: 'All' };
    finishInventoryDateFilter();
}
function applyInventoryDateFilters() {
    const selectedMetal = val('modal_inv_metal'), selectedPurity = val('modal_inv_karat');
    const [purityMetal, purity] = selectedMetal === 'All' && selectedPurity.includes('::') ? selectedPurity.split('::') : ['', selectedPurity];
    invFilter = { metal: purityMetal || selectedMetal, karat: purityMetal ? purity : selectedPurity, type: val('modal_inv_type'), status: val('modal_inv_status') };
    finishInventoryDateFilter();
}
function selectInventoryMetalCategory(metal) {
    invFilter.metal = metal;
    invFilter.karat = 'All';
    inventoryMoveSelection.clear();
    render();
}
function showTodayInventoryTotals(metal) {
    inventoryWeekOffset = 0;
    inventorySelectedDate = todayStr();
    invFilter = { metal, karat: 'All', type: 'All', status: 'All' };
    inventorySearch = '';
    inventoryMoveSelection.clear();
    render();
    requestAnimationFrame(() => document.getElementById('inventory_daily_totals')?.scrollIntoView({ behavior: 'smooth', block: 'start' }));
}
function purchaseTotalsByPurity(records) {
    const groups = new Map();
    records.forEach(item => {
        const key = `${item.metal}|${item.karat}`;
        const entry = groups.get(key) || { metal: item.metal, karat: item.karat, count: 0, purchasedWeight: 0, payout: 0, remainingWeight: 0 };
        entry.count += 1;
        entry.purchasedWeight += Number(item.netWeight || 0);
        entry.payout += Number(item.payout || 0);
        entry.remainingWeight += Number(item.currentWeight || 0);
        groups.set(key, entry);
    });
    return Array.from(groups.values()).sort((a, b) => a.metal.localeCompare(b.metal) || gradeSortIndex(a.metal, a.karat) - gradeSortIndex(b.metal, b.karat));
}
function selectableInventory(item) { return Number(item.currentWeight) > 0 && !item.inventoryPoolId && !item.refiningBatchId && (item.status === 'Available' || item.status === 'For Refining'); }
function movableInventory(item) { return selectableInventory(item); }
function categorizableInventory(item) { return activeInventoryRecord(item) && !item.inventoryPoolId; }
function lowKaratGoldInventory(item) { return item.metal === 'Gold' && LOW_KARAT_GOLD_KEYS.has(item.karat) && activeInventoryRecord(item); }
function selectedInventoryForCategory() { return db.stock.filter(item => inventoryMoveSelection.has(item.id) && categorizableInventory(item)); }
function selectedInventoryForMove() { return db.stock.filter(item => inventoryMoveSelection.has(item.id) && movableInventory(item)); }
function inventoryPercentagePool() {
    return db.stock.filter(item => inventoryDateScope(item) && movableInventory(item) &&
        (invFilter.metal === 'All' || item.metal === invFilter.metal) &&
        (invFilter.karat === 'All' || item.karat === invFilter.karat) &&
        (invFilter.type === 'All' || item.itemType === invFilter.type) &&
        (invFilter.status === 'All' || item.status === invFilter.status));
}
function percentageStockCount(percentage, total) { return total ? Math.max(1, Math.ceil(total * (Number(percentage) / 100))) : 0; }
function toggleInventoryForLiquidation(id, checked) {
    const item = db.stock.find(stock => stock.id === id);
    if (!item || !categorizableInventory(item))
        return;
    if (checked)
        inventoryMoveSelection.add(id);
    else
        inventoryMoveSelection.delete(id);
    syncInventoryMoveCheckboxes();
}
function syncInventoryMoveCheckboxes() {
    document.querySelectorAll('[data-inventory-move-id]').forEach(input => {
        input.checked = inventoryMoveSelection.has(input.dataset.inventoryMoveId);
    });
    document.querySelectorAll('[data-inventory-pool-id]').forEach(input => {
        input.checked = inventoryPoolRowSelection.has(input.dataset.inventoryPoolId);
    });
    const count = document.getElementById('inventory_liq_count');
    const selected = selectedInventoryForCategory();
    document.querySelectorAll('[data-inventory-selection-required]').forEach(button => { button.disabled = !selected.length; });
    const categoryButton = document.getElementById('inventory_apply_category');
    if (categoryButton)
        categoryButton.disabled = !selected.length && !selectedExistingPoolsForPooling().length;
    const moveButton = document.getElementById('inventory_move_selected');
    if (moveButton)
        moveButton.disabled = !inventoryPoolRowSelection.size && (!selected.length || selected.some(record => !movableInventory(record)));
    const poolButton = document.getElementById('inventory_pool_selected');
    if (poolButton)
        poolButton.disabled = !inventoryPoolingSelection().valid;
    const clearButton = document.getElementById('inventory_clear_selected');
    if (clearButton)
        clearButton.disabled = !selected.length && !inventoryPoolRowSelection.size;
    const splitButton = document.getElementById('inventory_split_pool');
    if (splitButton)
        splitButton.disabled = !inventoryPoolSplitSelection();
    const poolCount = document.getElementById('inventory_selected_pool_count');
    if (poolCount)
        poolCount.textContent = inventoryPoolRowSelection.size ? ` · ${inventoryPoolRowSelection.size} pool${inventoryPoolRowSelection.size === 1 ? '' : 's'} selected` : '';
    if (count)
        count.textContent = String(selected.length);
}
function syncVisibleInventorySelections() {
    // Mobile browsers can preserve a checked checkbox while a preceding row is
    // re-rendered. Capture the visible checked state immediately before opening
    // the review so the selected pool cannot be dropped from the move.
    if (typeof document.querySelectorAll !== 'function')
        return;
    document.querySelectorAll('[data-inventory-move-id]:checked').forEach(input => {
        if (!input.disabled && input.dataset.inventoryMoveId)
            inventoryMoveSelection.add(input.dataset.inventoryMoveId);
    });
    document.querySelectorAll('[data-inventory-pool-id]:checked').forEach(input => {
        if (input.dataset.inventoryPoolId)
            inventoryPoolRowSelection.add(input.dataset.inventoryPoolId);
    });
}
function visibleInventoryRecords() {
    return db.stock.filter(item => inventoryDateScope(item) && activeInventoryRecord(item) &&
        (invFilter.metal === 'All' || item.metal === invFilter.metal) &&
        (invFilter.karat === 'All' || item.karat === invFilter.karat) &&
        (invFilter.type === 'All' || item.itemType === invFilter.type) &&
        (invFilter.status === 'All' || item.status === invFilter.status) && inventorySearchMatch(item));
}
function selectAllVisibleInventory() {
    const active = db.stock.filter(item => inventoryDateScope(item) && activeInventoryRecord(item) && (inventorySelectedDate === 'All' || isPurchaseRecord(item)));
    inventoryDisplayRows(active).filter(item => (invFilter.metal === 'All' || item.metal === invFilter.metal) &&
        (invFilter.karat === 'All' || item.karat === invFilter.karat) &&
        (invFilter.type === 'All' || item.itemType === invFilter.type) &&
        (invFilter.status === 'All' || item.status === invFilter.status) && inventorySearchMatch(item)).forEach(item => {
        if (item.isInventoryPool)
            inventoryPoolRowSelection.add(item.inventoryPoolId);
        else if (categorizableInventory(item))
            inventoryMoveSelection.add(item.id);
    });
    render();
}
function selectAllLowKaratGold() {
    if (!adminEditGuard())
        return;
    const records = db.stock.filter(item => lowKaratGoldInventory(item) && categorizableInventory(item));
    if (!records.length) {
        toast('There are no available low-karat Gold items to select');
        return;
    }
    inventoryMoveSelection.clear();
    records.forEach(item => inventoryMoveSelection.add(item.id));
    inventoryBulkStatus = 'For Refining';
    inventorySelectedDate = 'All';
    invFilter = { ...invFilter, metal: 'Gold', karat: 'All', status: 'All' };
    render();
    requestAnimationFrame(() => document.getElementById('inventory_stock_list')?.scrollIntoView({ behavior: 'smooth', block: 'start' }));
    toast(`${records.length} low-karat Gold ${records.length === 1 ? 'item' : 'items'} selected across all dates`);
}
function clearInventorySelection() { inventoryMoveSelection.clear(); inventoryPoolRowSelection.clear(); render(); }
async function categorizeCheckedInventory() {
    if (!adminEditGuard())
        return;
    syncVisibleInventorySelections();
    const selected = selectedInventoryForCategory(), pools = selectedExistingPoolsForPooling(), status = val('inventory_bulk_status');
    const count = selected.length + pools.length;
    if (!count) {
        toast('Select at least one inventory record or pool');
        return;
    }
    if (!['Available', 'For Refining', 'On Hold'].includes(status)) {
        toast('Choose a valid category');
        return;
    }
    if (!confirm(`Change ${count} selected inventory ${count === 1 ? 'item' : 'items'} to “${status}”?`))
        return;
    const beforeState = JSON.parse(JSON.stringify(db));
    selected.forEach(item => { item.status = status; });
    pools.forEach(pool => setInventoryPoolClassification(pool, status));
    if (!await saveDB()) {
        db = beforeState;
        render();
        toast('The selected inventory category was not updated');
        return;
    }
    inventoryMoveSelection.clear();
    inventoryPoolRowSelection.clear();
    render();
    toast(`${count} inventory ${count === 1 ? 'item' : 'items'} changed to ${status}`);
}
function closeInventoryMoveConfirmation() {
    document.getElementById('inventory_move_confirmation')?.remove();
    pendingInventoryMove = null;
}
function moveInventorySelectionToLiquidation(percentage) {
    const portion = Number(percentage);
    if (![50, 100].includes(portion)) {
        toast('Choose Move 50% or Move 100%');
        return;
    }
    const pool = inventoryPercentagePool();
    const required = percentageStockCount(portion, pool.length);
    if (!pool.length) {
        toast('There are no eligible stock records for this date and filter');
        return;
    }
    inventoryMoveSelection.clear();
    pool.slice(0, required).forEach(item => inventoryMoveSelection.add(item.id));
    const selected = selectedInventoryForMove();
    if (selected.length !== required) {
        toast('The requested stock records are no longer available. Refresh Inventory and try again.');
        return;
    }
    if (selected.some(item => !pool.some(poolItem => poolItem.id === item.id))) {
        toast('All selected records must belong to the displayed date and filter');
        return;
    }
    syncInventoryMoveCheckboxes();
    requestAnimationFrame(() => requestAnimationFrame(() => openInventoryMoveReview(selected, { percentage: portion, total: pool.length, automatic: true })));
}
function moveCheckedInventoryToLiquidation() {
    syncVisibleInventorySelections();
    const checked = selectedInventoryForCategory();
    const pools = selectedExistingPoolsForPooling();
    if (!checked.length && !pools.length) {
        toast('Check at least one inventory record or pool first');
        return;
    }
    if (checked.some(item => !movableInventory(item))) {
        toast('On Hold records must be categorized as Available or For Refining before liquidation');
        return;
    }
    const poolRows = pools.map(pool => inventoryPoolReviewRow(pool)).filter(Boolean);
    const selected = [...checked, ...poolRows];
    openInventoryMoveReview(selected, { total: selected.length, automatic: false, itemIds: checked.map(item => item.id), poolIds: pools.map(pool => pool.id) });
}
function availableCombineDates(metal) {
    const groups = new Map();
    db.stock.filter(item => movableInventory(item) && item.metal === metal).forEach(item => {
        const group = groups.get(item.date) || { date: item.date, count: 0, weight: 0, cost: 0 };
        group.count += 1;
        group.weight += Number(item.currentWeight);
        group.cost += Number(item.cost);
        groups.set(item.date, group);
    });
    return Array.from(groups.values()).sort((a, b) => b.date.localeCompare(a.date));
}
function closeCombineLiquidationDateSelection() {
    document.getElementById('combine_liquidation_dates')?.remove();
    combineLiquidationDates.clear();
}
function toggleCombineLiquidationDate(date, checked) {
    if (checked)
        combineLiquidationDates.add(date);
    else
        combineLiquidationDates.delete(date);
    renderCombineLiquidationDateChoices();
}
function changeCombineLiquidationMetal(metal) {
    combineLiquidationMetal = metal;
    combineLiquidationDates.clear();
    const choices = availableCombineDates(metal);
    if (choices.some(choice => choice.date === inventorySelectedDate))
        combineLiquidationDates.add(inventorySelectedDate);
    renderCombineLiquidationDateChoices();
}
function renderCombineLiquidationDateChoices() {
    const container = document.getElementById('combine_liquidation_date_choices');
    if (!container)
        return;
    const choices = availableCombineDates(combineLiquidationMetal);
    const chosen = choices.filter(choice => combineLiquidationDates.has(choice.date));
    const count = chosen.reduce((sum, choice) => sum + choice.count, 0);
    const weight = chosen.reduce((sum, choice) => sum + choice.weight, 0);
    container.innerHTML = `
    <div class="combine-date-list">
      ${choices.map(choice => `<label class="combine-date-option ${combineLiquidationDates.has(choice.date) ? 'selected' : ''}">
        <input type="checkbox" ${combineLiquidationDates.has(choice.date) ? 'checked' : ''} onchange="toggleCombineLiquidationDate('${choice.date}',this.checked)">
        <span><strong>${new Date(choice.date + 'T00:00:00').toLocaleDateString('en-PH', { weekday: 'long' })}</strong><small>${fmtDate(choice.date)}</small></span>
        <span class="num"><strong>${choice.count} record${choice.count === 1 ? '' : 's'}</strong><small>${fmtWeight(choice.weight)} · ${fmtMoney(choice.cost)}</small></span>
      </label>`).join('') || '<div class="empty-note">No eligible inventory dates are available for this metal.</div>'}
    </div>
    <div class="move-confirmation-summary combine-date-summary">
      <div><span>Dates selected</span><strong>${chosen.length}</strong></div>
      <div><span>Stock records</span><strong>${count}</strong></div>
      <div><span>Total weight</span><strong>${fmtWeight(weight)}</strong></div>
    </div>`;
    const button = document.getElementById('confirm_combine_dates');
    if (button)
        button.disabled = !chosen.length;
}
function openCombineLiquidationDateSelection() {
    const available = db.stock.filter(movableInventory);
    if (!available.length) {
        toast('There are no eligible inventory records to combine');
        return;
    }
    const selected = selectedInventoryForMove();
    const selectedMetals = Array.from(new Set(selected.map(item => item.metal)));
    const metals = Array.from(new Set(available.map(item => item.metal)));
    combineLiquidationMetal = selectedMetals.length === 1 ? selectedMetals[0] : (invFilter.metal !== 'All' && metals.includes(invFilter.metal) ? invFilter.metal : metals[0]);
    combineLiquidationDates.clear();
    selected.filter(item => item.metal === combineLiquidationMetal).forEach(item => combineLiquidationDates.add(item.date));
    const choices = availableCombineDates(combineLiquidationMetal);
    if (!combineLiquidationDates.size) {
        if (choices.some(choice => choice.date === inventorySelectedDate))
            combineLiquidationDates.add(inventorySelectedDate);
        else if (choices[0])
            combineLiquidationDates.add(choices[0].date);
    }
    const modal = document.createElement('div');
    modal.id = 'combine_liquidation_dates';
    modal.className = 'modal-backdrop';
    modal.innerHTML = `<div class="inventory-move-modal combine-date-modal" role="dialog" aria-modal="true" aria-labelledby="combine_liquidation_title">
    <div class="summary-modal-head"><div><div class="eyebrow">Combine for liquidation</div><h2 id="combine_liquidation_title">Select purchase dates</h2></div><button class="modal-close" onclick="closeCombineLiquidationDateSelection()" aria-label="Close">×</button></div>
    <p class="move-confirmation-intro">Choose one or more dates. The system will automatically select every available stock record for the chosen metal on those dates and combine them into one liquidation batch.</p>
    <div class="field combine-metal-field"><label for="combine_liquidation_metal">Metal</label><select id="combine_liquidation_metal" onchange="changeCombineLiquidationMetal(this.value)">${metals.map(metal => `<option value="${esc(metal)}" ${metal === combineLiquidationMetal ? 'selected' : ''}>${esc(metal)}</option>`).join('')}</select></div>
    <div id="combine_liquidation_date_choices"></div>
    <div class="move-confirmation-note"><strong>Nothing is sold yet.</strong><span>You can review every automatically selected item before creating the Liquidation batch.</span></div>
    <div class="form-actions"><button class="btn secondary" onclick="closeCombineLiquidationDateSelection()">Cancel</button><button class="btn" id="confirm_combine_dates" onclick="confirmCombineLiquidationDates()">Review selected dates</button></div>
  </div>`;
    modal.addEventListener('click', event => { if (event.target === modal)
        closeCombineLiquidationDateSelection(); });
    document.body.appendChild(modal);
    renderCombineLiquidationDateChoices();
}
function confirmCombineLiquidationDates() {
    const dates = new Set(combineLiquidationDates);
    if (!dates.size) {
        toast('Select at least one purchase date');
        return;
    }
    const selected = db.stock.filter(item => movableInventory(item) && item.metal === combineLiquidationMetal && dates.has(item.date));
    if (!selected.length) {
        toast('The chosen dates no longer have eligible stock records');
        return;
    }
    inventoryMoveSelection.clear();
    selected.forEach(item => inventoryMoveSelection.add(item.id));
    closeCombineLiquidationDateSelection();
    openInventoryMoveReview(selected, { total: selected.length, automatic: true, combineDates: true });
}
function inventoryPoolItems(pool) {
    const ids = new Set(pool?.itemIds || []);
    return db.stock.filter(item => ids.has(item.id));
}
function inventoryPoolSnapshot(pool) {
    const items = inventoryPoolItems(pool);
    const weight = roundWeight(items.reduce((sum, item) => sum + Number(item.currentWeight || 0), 0));
    const cost = roundMoney(items.reduce((sum, item) => sum + Number(item.cost || 0), 0));
    return { items, weight, cost, averageCost: weight ? cost / weight : 0 };
}
function inventoryPoolReviewRow(pool) {
    const snapshot = inventoryPoolSnapshot(pool);
    if (snapshot.weight <= 0)
        return null;
    const composition = inventoryPoolComposition(snapshot.items);
    const types = Array.from(new Set(snapshot.items.map(item => item.itemType).filter(Boolean)));
    const dates = snapshot.items.map(item => item.date).filter(Boolean).sort();
    return {
        id: pool.id,
        date: dates.at(-1) || String(pool.createdAt || '').slice(0, 10) || todayStr(),
        customerName: pool.name || pool.id,
        metal: composition.metal,
        karat: composition.karat,
        itemType: types.length === 1 ? types[0] : 'Mixed',
        status: poolInventoryClassification(pool, snapshot),
        currentWeight: snapshot.weight,
        cost: snapshot.cost,
        remarks: pool.notes || '',
        inventoryPoolId: pool.id,
        isInventoryPool: true
    };
}
function inventoryPoolStatus(pool, snapshot = inventoryPoolSnapshot(pool)) {
    if (snapshot.weight <= 0)
        return 'FULLY LIQUIDATED';
    if (pool.onHold)
        return 'ON HOLD';
    const effectiveOriginal = Number(pool.originalWeight || snapshot.weight) + Number(pool.weightAdjustment || 0);
    if (snapshot.weight < effectiveOriginal - 0.005)
        return 'PARTIALLY LIQUIDATED';
    return 'ACTIVE';
}
function poolInventoryClassification(pool, snapshot = inventoryPoolSnapshot(pool)) {
    if (pool.onHold)
        return 'On Hold';
    if (pool.inventoryStatus === 'For Refining')
        return 'For Refining';
    const activeItems = snapshot.items.filter(item => Number(item.currentWeight || 0) > 0);
    return activeItems.length && activeItems.every(item => item.status === 'For Refining') ? 'For Refining' : 'Available';
}
function setInventoryPoolClassification(pool, status) {
    if (!pool || !['Available', 'For Refining', 'On Hold'].includes(status))
        return false;
    pool.onHold = status === 'On Hold';
    pool.inventoryStatus = status === 'For Refining' ? 'For Refining' : 'Available';
    inventoryPoolItems(pool).forEach(item => {
        if (Number(item.currentWeight || 0) > 0)
            item.status = status;
    });
    pool.updatedAt = new Date().toISOString();
    syncInventoryPool(pool);
    return true;
}
function syncInventoryPool(pool) {
    const snapshot = inventoryPoolSnapshot(pool);
    pool.remainingWeight = snapshot.weight;
    pool.remainingCost = snapshot.cost;
    pool.status = inventoryPoolStatus(pool, snapshot);
    pool.updatedAt = pool.updatedAt || pool.createdAt || new Date().toISOString();
    return snapshot;
}
function syncAllInventoryPools() {
    (db.inventoryPools || []).forEach(pool => syncInventoryPool(pool));
}
function inventoryDisplayRows(records) {
    const rows = [], seenPools = new Set();
    records.forEach(item => {
        if (!item.inventoryPoolId) {
            rows.push({ ...item, isInventoryPool: false });
            return;
        }
        if (seenPools.has(item.inventoryPoolId))
            return;
        seenPools.add(item.inventoryPoolId);
        const pool = db.inventoryPools.find(candidate => candidate.id === item.inventoryPoolId);
        if (!pool) {
            rows.push({ ...item, isInventoryPool: false });
            return;
        }
        const snapshot = inventoryPoolSnapshot(pool);
        if (snapshot.weight <= 0)
            return;
        const composition = inventoryPoolComposition(snapshot.items);
        const types = Array.from(new Set(snapshot.items.map(source => source.itemType).filter(Boolean)));
        const dates = snapshot.items.map(source => source.date).filter(Boolean).sort();
        const recordedAt = snapshot.items.map(source => String(source.recordedAt || source.date || '')).filter(Boolean).sort().at(-1) || '';
        rows.push({
            id: pool.id,
            date: dates.at(-1) || String(pool.createdAt || '').slice(0, 10) || todayStr(),
            customerName: pool.name || pool.id,
            metal: composition.metal,
            karat: composition.karat,
            itemType: types.length === 1 ? types[0] : 'Mixed',
            status: poolInventoryClassification(pool, snapshot),
            currentWeight: snapshot.weight,
            cost: snapshot.cost,
            remarks: pool.notes || '',
            recordedAt,
            inventoryPoolId: pool.id,
            isInventoryPool: true
        });
    });
    return rows;
}
function inventoryTransactionSortKey(record) { return String(record?.recordedAt || record?.date || ''); }
function poolableInventoryItem(item) {
    return activeInventoryRecord(item) && !item.inventoryPoolId && !item.liquidationBatchId;
}
function selectedInventoryForPool() { return db.stock.filter(item => inventoryMoveSelection.has(item.id) && poolableInventoryItem(item)); }
function selectedExistingPoolsForPooling() {
    return (db.inventoryPools || []).filter(pool => inventoryPoolRowSelection.has(pool.id) && inventoryPoolSnapshot(pool).weight > 0);
}
function inventoryPoolingSelection() {
    const items = selectedInventoryForPool(), pools = selectedExistingPoolsForPooling();
    return { items, pools, valid: pools.length >= 2 || (pools.length === 1 ? items.length >= 1 : items.length >= 2) };
}
function inventoryPoolSplitSelection() {
    const pools = selectedExistingPoolsForPooling();
    return pools.length === 1 && !inventoryMoveSelection.size && inventoryPoolSnapshot(pools[0]).weight > 0.01 ? pools[0] : null;
}
function openSelectedInventoryPoolSplit() {
    const pool = inventoryPoolSplitSelection();
    if (!pool) {
        toast('Select one pool to split');
        return;
    }
    openInventoryPoolSplitModal(pool.id);
}
function inventoryPoolMergeSelection() {
    const pools = Array.from(inventoryPoolRowSelection, id => db.inventoryPools.find(pool => pool.id === id)).filter(pool => pool && inventoryPoolSnapshot(pool).weight > 0);
    return { pools, valid: pools.length >= 2 };
}
function toggleInventoryPoolSelection(id, checked) {
    const pool = db.inventoryPools.find(item => item.id === id);
    if (!pool || inventoryPoolSnapshot(pool).weight <= 0)
        return;
    if (checked)
        inventoryPoolRowSelection.add(id);
    else
        inventoryPoolRowSelection.delete(id);
    syncInventoryMoveCheckboxes();
}
function closeInventoryPoolMergeModal() { document.getElementById('inventory_pool_merge_modal')?.remove(); }
function remapMergedPoolReferences(sourcePoolIds, targetPoolId) {
    const sources = new Set(sourcePoolIds.filter(id => id && id !== targetPoolId));
    const remapRecord = record => {
        if (!record)
            return;
        if (sources.has(record.poolId)) {
            record.originalPoolId = record.originalPoolId || record.poolId;
            record.poolId = targetPoolId;
        }
        if (Array.isArray(record.poolIds))
            record.poolIds = Array.from(new Set(record.poolIds.map(id => sources.has(id) ? targetPoolId : id)));
        (record.lines || []).forEach(line => {
            if (!sources.has(line.sourcePoolId))
                return;
            line.originalSourcePoolId = line.originalSourcePoolId || line.sourcePoolId;
            line.sourcePoolId = targetPoolId;
        });
    };
    (db.liquidationBatches || []).forEach(remapRecord);
    (db.liquidations || []).forEach(remapRecord);
}
function mergeInventoryPoolRecords(pools, name = '') {
    const selected = Array.from(new Map((pools || []).filter(Boolean).map(pool => [pool.id, pool])).values());
    if (selected.length < 2 || selected.some(pool => !db.inventoryPools.includes(pool) || inventoryPoolSnapshot(pool).weight <= 0))
        return null;
    const target = selected[0], selectedIds = selected.map(pool => pool.id), selectedIdSet = new Set(selectedIds);
    const items = Array.from(new Map(selected.flatMap(pool => inventoryPoolItems(pool)).map(item => [item.id, item])).values());
    if (!items.length)
        return null;
    const originalItems = Array.from(new Map(selected.flatMap(pool => {
        if (pool.originalItems?.length)
            return pool.originalItems;
        return inventoryPoolItems(pool).map(item => ({ itemId: item.id, originalWeight: roundWeight(Number(item.netWeight || item.currentWeight || 0)), originalCost: roundMoney(Number(item.payout ?? item.cost ?? 0)), statusAtPooling: item.status }));
    }).map(item => [item.itemId, item])).values());
    const originalWeight = roundWeight(selected.reduce((sum, pool) => {
        const recorded = Number(pool.originalWeight);
        return sum + (Number.isFinite(recorded) && recorded > 0 ? recorded : (pool.originalItems || []).reduce((total, item) => total + Number(item.originalWeight || 0), 0) || inventoryPoolSnapshot(pool).weight);
    }, 0));
    const weightAdjustment = roundWeight(selected.reduce((sum, pool) => sum + Number(pool.weightAdjustment || 0), 0));
    const originalCost = roundMoney(selected.reduce((sum, pool) => {
        const recorded = Number(pool.originalCost);
        return sum + (Number.isFinite(recorded) && recorded >= 0 ? recorded : (pool.originalItems || []).reduce((total, item) => total + Number(item.originalCost || 0), 0) || inventoryPoolSnapshot(pool).cost);
    }, 0));
    const composition = inventoryPoolComposition(items), mergedFromPoolIds = Array.from(new Set(selected.flatMap(pool => [...(pool.mergedFromPoolIds || []), pool.id])));
    const mergedPoolHistory = selected.flatMap(pool => [
        ...(pool.mergedPoolHistory || []),
        { id: pool.id, name: pool.name || '', metal: pool.metal || '', karat: pool.karat || '', itemIds: [...(pool.itemIds || [])], originalItems: JSON.parse(JSON.stringify(pool.originalItems || [])), originalWeight: Number(pool.originalWeight || 0), originalCost: Number(pool.originalCost || 0), remainingWeight: inventoryPoolSnapshot(pool).weight, remainingCost: inventoryPoolSnapshot(pool).cost, status: inventoryPoolStatus(pool), onHold: pool.onHold === true, notes: pool.notes || '', createdAt: pool.createdAt || '', createdBy: pool.createdBy || '', mergedAt: new Date().toISOString() }
    ]);
    target.name = String(name || '').trim() || target.name || `${composition.label} pool`;
    target.metal = composition.metal;
    target.karat = composition.karat;
    target.itemIds = items.map(item => item.id);
    target.originalItems = originalItems;
    target.originalWeight = originalWeight;
    target.weightAdjustment = weightAdjustment;
    target.originalCost = originalCost;
    target.mergedFromPoolIds = mergedFromPoolIds;
    target.mergedPoolHistory = mergedPoolHistory;
    target.onHold = false;
    target.inventoryStatus = 'Available';
    target.updatedAt = new Date().toISOString();
    items.forEach(item => { item.inventoryPoolId = target.id; if (Number(item.currentWeight || 0) > 0)
        item.status = 'Available'; });
    remapMergedPoolReferences(selectedIds, target.id);
    db.inventoryPools = db.inventoryPools.filter(pool => !selectedIdSet.has(pool.id) || pool.id === target.id);
    syncInventoryPool(target);
    return target;
}
function openInventoryPoolMergeModal() {
    if (!adminEditGuard())
        return;
    const selection = inventoryPoolMergeSelection();
    if (!selection.valid) {
        toast('Select at least two inventory pools to merge');
        return;
    }
    const snapshots = selection.pools.map(pool => ({ pool, snapshot: inventoryPoolSnapshot(pool) }));
    const totalWeight = roundWeight(snapshots.reduce((sum, entry) => sum + entry.snapshot.weight, 0)), totalCost = roundMoney(snapshots.reduce((sum, entry) => sum + entry.snapshot.cost, 0));
    const modal = document.createElement('div');
    modal.id = 'inventory_pool_merge_modal';
    modal.className = 'modal-backdrop';
    modal.innerHTML = `<div class="inventory-move-modal" role="dialog" aria-modal="true" aria-labelledby="inventory_pool_merge_title"><div class="summary-modal-head"><div><div class="eyebrow">Combine pooled inventory</div><h2 id="inventory_pool_merge_title">Merge ${selection.pools.length} selected pools</h2></div><button class="modal-close" onclick="closeInventoryPoolMergeModal()" aria-label="Close">×</button></div><p class="move-confirmation-intro">The selected pools will become one Available pool in Stock Records. Original inventory records and liquidation history remain traceable.</p><div class="field"><label for="inventory_pool_merge_name">Merged pool name</label><input id="inventory_pool_merge_name" value="${esc(selection.pools[0].name || '')}" placeholder="Combined inventory pool"></div><div class="move-confirmation-summary"><div><span>Selected pools</span><strong>${selection.pools.length}</strong></div><div><span>Total weight</span><strong>${fmtWeight(totalWeight)}</strong></div><div><span>Total cost</span><strong>${fmtMoney(totalCost)}</strong></div><div><span>Status after merge</span><strong>Available</strong></div></div><div class="table-wrap move-confirmation-items"><table><thead><tr><th>Pool</th><th>Contents</th><th class="num-head">Weight</th><th class="num-head">Cost</th></tr></thead><tbody>${snapshots.map(({ pool, snapshot }) => `<tr><td><strong>${esc(pool.name || pool.id)}</strong><br><span class="form-note">${esc(pool.id)}</span></td><td>${snapshot.items.length} item${snapshot.items.length === 1 ? '' : 's'}</td><td class="num">${fmtWeight(snapshot.weight)}</td><td class="num">${fmtMoney(snapshot.cost)}</td></tr>`).join('')}</tbody></table></div><div class="move-confirmation-note"><strong>Confirm merge</strong><span>${esc(selection.pools[0].id)} will remain as the pool ID. The other selected pool IDs will be retained in trace history.</span></div><div class="form-actions"><button class="btn secondary" onclick="closeInventoryPoolMergeModal()">Cancel</button><button class="btn" id="confirm_inventory_pool_merge" onclick="confirmInventoryPoolMerge()">Confirm merge</button></div></div>`;
    modal.addEventListener('click', event => { if (event.target === modal)
        closeInventoryPoolMergeModal(); });
    document.body.appendChild(modal);
}
async function confirmInventoryPoolMerge() {
    if (inventoryPoolMergeSaving)
        return;
    const selection = inventoryPoolMergeSelection();
    if (!selection.valid) {
        closeInventoryPoolMergeModal();
        toast('The pool selection changed. Select at least two pools again.');
        return;
    }
    const button = document.getElementById('confirm_inventory_pool_merge');
    inventoryPoolMergeSaving = true;
    if (button) {
        button.disabled = true;
        button.setAttribute('aria-busy', 'true');
    }
    const beforeState = JSON.parse(JSON.stringify(db));
    try {
        const target = mergeInventoryPoolRecords(selection.pools, val('inventory_pool_merge_name'));
        if (!target) {
            db = beforeState;
            toast('The selected pools could not be merged');
            return;
        }
        if (!await saveDB()) {
            db = beforeState;
            render();
            toast('The selected pools were not merged');
            return;
        }
        inventoryMoveSelection.clear();
        inventoryPoolRowSelection.clear();
        closeInventoryPoolMergeModal();
        render();
        toast(`${selection.pools.length} pools merged into ${target.id}`);
    }
    finally {
        inventoryPoolMergeSaving = false;
        const currentButton = document.getElementById('confirm_inventory_pool_merge');
        if (currentButton) {
            currentButton.disabled = false;
            currentButton.removeAttribute('aria-busy');
        }
    }
}
function inventoryPoolComposition(items) {
    const metals = Array.from(new Set(items.map(item => String(item.metal || ''))));
    const grades = Array.from(new Set(items.map(item => String(item.karat || ''))));
    const mixedMetals = metals.length !== 1, mixedPurities = grades.length !== 1;
    const metal = mixedMetals ? 'Mixed' : metals[0] || 'Mixed';
    const karat = mixedMetals || mixedPurities ? 'Mixed' : grades[0] || 'Mixed';
    const label = mixedMetals ? 'Mixed metals / purities' : mixedPurities ? `${metal} · Mixed purities` : `${metal} ${gradeLabel(metal, karat)}`;
    return { metal, karat, label };
}
function preparePooledInventoryAllocation(items, requestedWeight, costBasisOverride = null) {
    const weight = roundWeight(Number(requestedWeight));
    const totalWeight = roundWeight(items.reduce((sum, item) => sum + Number(item.currentWeight || 0), 0));
    const totalCost = roundMoney(items.reduce((sum, item) => sum + Number(item.cost || 0), 0));
    if (!weight || weight < 0.01 || weight > totalWeight)
        return null;
    const full = weight >= totalWeight - 0.005;
    const automaticCost = roundMoney(totalCost * (weight / totalWeight));
    const hasCostBasisOverride = costBasisOverride !== null && costBasisOverride !== '' && costBasisOverride !== undefined;
    const requestedCost = Number(costBasisOverride);
    if (hasCostBasisOverride && (!Number.isFinite(requestedCost) || requestedCost < 0 || (!full && requestedCost > totalCost + 0.01)))
        return null;
    const cost = hasCostBasisOverride ? roundMoney(full ? requestedCost : Math.min(requestedCost, totalCost)) : automaticCost;
    const averageCost = totalCost / totalWeight;
    let weightLeft = weight, costAssigned = 0;
    const allocations = [];
    for (const item of items) {
        if (weightLeft <= 0)
            break;
        const portion = roundWeight(Math.min(Number(item.currentWeight || 0), weightLeft));
        if (portion <= 0)
            continue;
        weightLeft = roundWeight(weightLeft - portion);
        const portionCost = weightLeft <= 0 ? roundMoney(cost - costAssigned) : roundMoney(cost * (portion / weight));
        costAssigned = roundMoney(costAssigned + portionCost);
        allocations.push({ itemId: item.id, previousStatus: item.status, weight: portion, cost: portionCost, automaticCost: roundMoney(automaticCost * (portion / weight)), costBasisOverridden: hasCostBasisOverride, pooledAllocation: true });
    }
    if (weightLeft > 0.005)
        return null;
    return { weight, cost, automaticCost, costBasisOverridden: hasCostBasisOverride, totalWeight, totalCost, averageCost, remainingWeight: roundWeight(totalWeight - weight), remainingCost: full ? 0 : roundMoney(totalCost - cost), allocations };
}
function applyPooledInventoryAllocation(prepared) {
    if (!prepared)
        return false;
    const resolved = prepared.allocations.map(line => ({ line, item: db.stock.find(stock => stock.id === line.itemId) }));
    if (resolved.some(({ line, item }) => !item || Number(item.currentWeight) + 0.005 < Number(line.weight)))
        return false;
    for (const { line, item } of resolved) {
        item.currentWeight = roundWeight(Number(item.currentWeight) - Number(line.weight));
    }
    const pooledIds = new Set(prepared.allocations.map(line => line.itemId));
    const sourceItems = db.stock.filter(item => pooledIds.has(item.id) || prepared.sourceIds?.includes(item.id));
    const poolItems = prepared.poolItems || sourceItems;
    const remainingItems = poolItems.filter(item => Number(item.currentWeight) > 0);
    let assignedCost = 0;
    poolItems.filter(item => Number(item.currentWeight) <= 0).forEach(item => { item.cost = 0; });
    remainingItems.forEach((item, index) => {
        const cost = index === remainingItems.length - 1 ? roundMoney(prepared.remainingCost - assignedCost) : roundMoney(prepared.remainingCost * (Number(item.currentWeight) / prepared.remainingWeight));
        item.cost = Math.max(0, cost);
        assignedCost = roundMoney(assignedCost + item.cost);
    });
    return true;
}
function restorePooledLiquidationLine(line) {
    const item = db.stock.find(stock => stock.id === line.itemId);
    if (!item)
        return false;
    item.currentWeight = roundWeight(Number(item.currentWeight) + Number(line.weight || 0));
    item.cost = roundMoney(Number(item.cost) + Number(line.cost ?? line.costPortion ?? 0));
    if (item.currentWeight > 0 && ['Liquidated', 'Refined', 'Sold'].includes(item.status))
        item.status = line.previousStatus || 'Available';
    return true;
}
let inventoryPoolSaving = false;
let inventoryPoolUndo = null;
let inventoryPoolUndoRequest = 0;
function inventoryPoolUndoLabel() { return inventoryPoolUndo ? `Undo last ${inventoryPoolUndo.kind === 'split' ? 'Split' : 'Pool'}` : 'Undo last Pool / Split'; }
function syncInventoryPoolUndoButton() {
    const button = document.getElementById('inventory_pool_undo');
    if (button) {
        button.disabled = inventoryPoolSaving || !inventoryPoolUndo;
        button.textContent = inventoryPoolUndoLabel();
    }
}
function acceptInventoryPoolUndo(undo) {
    inventoryPoolUndoRequest++;
    inventoryPoolUndo = undo && typeof undo.id === 'string' && ['pool', 'split'].includes(undo.kind) ? undo : null;
    syncInventoryPoolUndoButton();
}
async function loadInventoryPoolUndo() {
    acceptInventoryPoolUndo(null);
    if (!isAdmin() || typeof fetch !== 'function' || typeof location === 'undefined' || !['http:', 'https:'].includes(location.protocol))
        return;
    const accountId = currentUser?.id, requestId = inventoryPoolUndoRequest;
    try {
        const response = await fetch('/api/inventory-pool');
        const result = await response.json();
        if (response.ok && accountId === currentUser?.id && requestId === inventoryPoolUndoRequest)
            acceptInventoryPoolUndo(result.undo);
    }
    catch { }
}
async function undoLastInventoryPool() {
    if (!adminEditGuard() || !inventoryPoolUndo || inventoryPoolSaving)
        return;
    const undo = inventoryPoolUndo, accountId = currentUser?.id, when = undo.createdAt ? ` (${fmtDateTime(undo.createdAt)})` : '';
    if (!confirm(undo.kind === 'split' ? `Undo the last Split${when}? Restore the original pool weight and cost and remove the new split pool.` : `Undo the last Pool${when}? Restore the records and pools as they were before pooling.`))
        return;
    return withInventoryPoolSaving(async () => {
        try {
            const response = await fetch('/api/inventory-pool', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ action: 'undo', operationId: undo.id, revision: db._revision }) });
            const result = await response.json().catch(() => null);
            if (!response.ok || !Number.isInteger(result?.revision) || !result?.changes)
                throw new Error(result?.error || 'Could not confirm Undo. Refresh before retrying.');
            if (accountId !== currentUser?.id)
                return;
            for (const key of ['stock', 'inventoryPools', 'liquidationBatches', 'liquidations']) {
                const removed = new Set(key === 'stock' ? result.removedStockIds : key === 'inventoryPools' ? result.removedPoolIds : []);
                const patches = new Map(result.changes[key].map(record => [record.id, record]));
                db[key] = db[key].filter(record => !removed.has(record.id)).map(record => { const replacement = patches.get(record.id); patches.delete(record.id); return replacement || record; }).concat(Array.from(patches.values()));
            }
            db._revision = result.revision;
            acceptInventoryPoolUndo(null);
            inventoryMoveSelection.clear();
            inventoryPoolRowSelection.clear();
            render();
            toast(undo.kind === 'split' ? 'Split undone; the original pool balance is restored' : 'Pool undone; the previous records are restored');
        }
        catch (error) {
            toast(error.message || 'Could not undo the pool change');
        }
    });
}
async function withInventoryPoolSaving(operation) {
    if (inventoryPoolSaving)
        return false;
    inventoryPoolSaving = true;
    syncInventoryPoolUndoButton();
    const states = Array.from(document.querySelectorAll?.('#inventory_pool_modal button,#inventory_pool_split_modal button') || [], button => ({ button, disabled: button.disabled, text: button.textContent }));
    states.forEach(({ button }) => { button.disabled = true; if (button.type === 'submit' || /createManualInventoryPool/.test(button.getAttribute?.('onclick') || ''))
        button.textContent = 'Saving pool…'; });
    try {
        return await operation();
    }
    finally {
        inventoryPoolSaving = false;
        states.forEach(({ button, disabled, text }) => { button.disabled = disabled; button.textContent = text; });
        syncInventoryPoolUndoButton();
    }
}
function snapshotInventoryPoolOperation(itemIds = [], poolIds = []) {
    const pools = new Set(poolIds), items = new Set(itemIds);
    db.inventoryPools.filter(pool => pools.has(pool.id)).forEach(pool => (pool.itemIds || []).forEach(id => items.add(id)));
    const clone = record => JSON.parse(JSON.stringify(record));
    const history = records => (records || []).map(record => pools.has(record.poolId) || Array.isArray(record.poolIds) || (record.lines || []).some(line => pools.has(line.sourcePoolId)) ? clone(record) : record);
    return { ...db, stock: db.stock.map(item => items.has(item.id) ? clone(item) : item), inventoryPools: db.inventoryPools.map(pool => pools.has(pool.id) ? clone(pool) : pool), liquidationBatches: history(db.liquidationBatches), liquidations: history(db.liquidations) };
}
async function saveInventoryPoolChanges(before) {
    if (typeof location === 'undefined' || !['http:', 'https:'].includes(location.protocol))
        return saveDB();
    const accountId = currentUser?.id;
    try {
        const changes = { stock: [], inventoryPools: [], liquidationBatches: [], liquidations: [] };
        let removedPoolIds = [];
        for (const key of Object.keys(changes)) {
            const original = new Map((before[key] || []).map(record => [record.id, record]));
            for (const record of db[key] || []) {
                const previous = original.get(record.id);
                if (previous !== record && (!previous || JSON.stringify(previous) !== JSON.stringify(record)))
                    changes[key].push(record);
                original.delete(record.id);
            }
            if (key === 'inventoryPools')
                removedPoolIds = Array.from(original.keys());
            else if (original.size)
                throw new Error('Pool changes cannot delete stock or transaction history');
        }
        const encoded = await encodeLiquidationTransferBody(JSON.stringify({ revision: before._revision, changes, removedPoolIds }));
        if (accountId !== currentUser?.id)
            return false;
        const response = await fetch('/api/inventory-pool', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: encoded.body });
        const result = await response.json().catch(() => null);
        if (!response.ok || !Number.isInteger(result?.revision))
            throw new Error(result?.error || 'Could not confirm the pool change. Refresh before retrying.');
        db._revision = Math.max(Number(db._revision || 0), result.revision);
        acceptInventoryPoolUndo(result.undo);
        return true;
    }
    catch (error) {
        toast(error.message || 'Could not save the pool change');
        return false;
    }
}
function closeInventoryPoolModal() { document.getElementById('inventory_pool_modal')?.remove(); }
function openManualInventoryPoolModal() {
    if (!adminEditGuard())
        return;
    const selection = inventoryPoolingSelection(), existingPool = selection.pools[0] || null;
    if (!selection.valid) {
        toast(existingPool ? 'Select at least one unpooled item to add to this pool' : 'Select at least two unpooled items, or select one pool and more inventory');
        return;
    }
    const items = [...selection.pools.flatMap(inventoryPoolItems), ...selection.items];
    const weight = items.reduce((sum, item) => sum + Number(item.currentWeight || 0), 0), cost = items.reduce((sum, item) => sum + Number(item.cost || 0), 0);
    const nextId = existingPool?.id || nextSequenceId('POOL', db.inventoryPools), composition = inventoryPoolComposition(items);
    const modal = document.createElement('div');
    modal.id = 'inventory_pool_modal';
    modal.className = 'modal-backdrop';
    modal.innerHTML = `<div class="inventory-move-modal" role="dialog" aria-modal="true" aria-labelledby="inventory_pool_title"><div class="summary-modal-head"><div><div class="eyebrow">Manual inventory grouping</div><h2 id="inventory_pool_title">${existingPool ? 'Add inventory to' : 'Create'} ${esc(nextId)}</h2></div><button class="modal-close" onclick="closeInventoryPoolModal()" aria-label="Close">×</button></div><p class="move-confirmation-intro">${existingPool ? 'The selected records will be added to this pool, which remains one row in Stock Records.' : 'The selected records will become one Available pool in Stock Records.'} Their original purchase history remains traceable.</p><div class="form-grid"><div class="field"><label>Pool name (optional)</label><input id="inventory_pool_name" value="${esc(existingPool?.name || '')}" placeholder="${esc(composition.label)} pool"></div><div class="field"><label>Status after pooling</label><input value="${existingPool?.onHold ? 'On Hold' : 'Available'}" disabled></div><div class="field span-2"><label>Notes</label><input id="inventory_pool_notes" value="${esc(existingPool?.notes || '')}" placeholder="Optional"></div></div><div class="move-confirmation-summary"><div><span>Selected rows</span><strong>${selection.items.length + selection.pools.length}</strong></div><div><span>Pool contents</span><strong>${esc(composition.label)}</strong></div><div><span>Total weight</span><strong>${fmtWeight(weight)}</strong></div><div><span>Total cost</span><strong>${fmtMoneyExact(cost)}</strong></div></div><div class="table-wrap move-confirmation-items"><table><thead><tr><th>Item</th><th>Seller</th><th>Date</th><th class="num-head">Weight</th><th class="num-head">Cost</th></tr></thead><tbody>${items.map(item => `<tr><td>${esc(item.metal)} ${esc(gradeLabel(item.metal, item.karat))}</td><td>${esc(item.customerName || '—')}</td><td>${fmtDate(item.date)}</td><td class="num">${fmtWeight(item.currentWeight)}</td><td class="num">${fmtMoneyExact(item.cost)}</td></tr>`).join('')}</tbody></table></div><div class="form-actions"><button class="btn secondary" onclick="closeInventoryPoolModal()">Cancel</button><button class="btn" onclick="createManualInventoryPool()">${existingPool ? 'Add to Pool' : 'Create Available Pool'}</button></div></div>`;
    modal.addEventListener('click', event => { if (event.target === modal && !inventoryPoolSaving)
        closeInventoryPoolModal(); });
    document.body.appendChild(modal);
}
async function createManualInventoryPool() { return withInventoryPoolSaving(() => createManualInventoryPoolNow()); }
async function createManualInventoryPoolNow() {
    const selection = inventoryPoolingSelection();
    let existingPool = selection.pools[0] || null;
    if (!selection.valid) {
        closeInventoryPoolModal();
        toast('The pooling selection changed. Select the pool and inventory again.');
        return;
    }
    const items = selection.items, beforeState = snapshotInventoryPoolOperation(items.map(item => item.id), selection.pools.map(pool => pool.id));
    if (selection.pools.length > 1) {
        existingPool = mergeInventoryPoolRecords(selection.pools, val('inventory_pool_name'));
        if (!existingPool) {
            db = beforeState;
            toast('The selected pools changed. Review the selection again.');
            return;
        }
    }
    const id = existingPool?.id || nextSequenceId('POOL', db.inventoryPools);
    const combinedItems = [...(existingPool ? inventoryPoolItems(existingPool) : []), ...items], composition = inventoryPoolComposition(combinedItems);
    const addedOriginalItems = items.map(item => ({ itemId: item.id, originalWeight: roundWeight(item.currentWeight), originalCost: roundMoney(item.cost), statusAtPooling: item.status }));
    const addedWeight = roundWeight(addedOriginalItems.reduce((sum, item) => sum + item.originalWeight, 0)), addedCost = roundMoney(addedOriginalItems.reduce((sum, item) => sum + item.originalCost, 0));
    const onHold = existingPool?.onHold || false;
    const pool = existingPool || { id, itemIds: [], originalItems: [], originalWeight: 0, originalCost: 0, onHold, createdAt: new Date().toISOString(), createdBy: currentUser?.displayName || '' };
    pool.name = val('inventory_pool_name').trim() || pool.name || `${composition.label} pool`;
    pool.metal = composition.metal;
    pool.karat = composition.karat;
    pool.itemIds = [...(pool.itemIds || []), ...items.map(item => item.id)];
    pool.originalItems = [...(pool.originalItems || []), ...addedOriginalItems];
    pool.originalWeight = roundWeight(Number(pool.originalWeight || 0) + addedWeight);
    pool.originalCost = roundMoney(Number(pool.originalCost || 0) + addedCost);
    pool.notes = val('inventory_pool_notes').trim();
    pool.updatedAt = new Date().toISOString();
    items.forEach(item => { item.inventoryPoolId = id; item.status = onHold ? 'On Hold' : 'Available'; });
    if (!existingPool)
        db.inventoryPools.push(pool);
    syncInventoryPool(pool);
    if (!await saveInventoryPoolChanges(beforeState)) {
        db = beforeState;
        render();
        toast('The inventory pool was not created');
        return;
    }
    inventoryMoveSelection.clear();
    inventoryPoolRowSelection.clear();
    closeInventoryPoolModal();
    render();
    toast(selection.pools.length > 1 ? `${selection.pools.length} pools combined into ${id}` : existingPool ? `${items.length} ${items.length === 1 ? 'item' : 'items'} added to ${id}` : `${id} created from ${items.length} selected items`);
}
async function toggleInventoryPoolHold(id) {
    const pool = db.inventoryPools.find(item => item.id === id);
    if (!pool || inventoryPoolStatus(pool) === 'FULLY LIQUIDATED' || !adminEditGuard())
        return;
    const before = pool.onHold, items = inventoryPoolItems(pool), previousStatuses = new Map(items.map(item => [item.id, item.status]));
    pool.onHold = !pool.onHold;
    items.forEach(item => { item.status = pool.onHold ? 'On Hold' : 'Available'; });
    pool.updatedAt = new Date().toISOString();
    syncInventoryPool(pool);
    if (!await saveDB()) {
        pool.onHold = before;
        items.forEach(item => { item.status = previousStatuses.get(item.id) || item.status; });
        syncInventoryPool(pool);
        render();
        return;
    }
    render();
    toast(`${pool.id} is now ${pool.onHold ? 'ON HOLD' : 'AVAILABLE'}`);
}
let liquidationTransferSaving = false;
function snapshotLiquidationTransfer(itemIds = [], poolIds = [], batchIds = []) {
    const cloneSelected = (records, ids) => { const selected = new Set(ids); return (records || []).map(record => selected.has(record.id) ? JSON.parse(JSON.stringify(record)) : record); };
    return { ...db, stock: cloneSelected(db.stock, itemIds), inventoryPools: cloneSelected(db.inventoryPools, poolIds), liquidationBatches: cloneSelected(db.liquidationBatches, batchIds) };
}
let liquidationTransferProgress = null;
function setLiquidationTransferPhase(text) {
    liquidationTransferProgress?.states.forEach(({ button, moving }) => { if (moving)
        button.textContent = text; });
}
async function encodeLiquidationTransferBody(json) {
    const plain = { body: json, compressed: false };
    if (json.length < 8192 || typeof CompressionStream !== 'function' || typeof Blob !== 'function' || typeof Response !== 'function' || typeof btoa !== 'function')
        return plain;
    try {
        const stream = new Blob([json]).stream().pipeThrough(new CompressionStream('gzip'));
        const bytes = new Uint8Array(await new Response(stream).arrayBuffer());
        const chunks = [];
        for (let offset = 0; offset < bytes.length; offset += 32768)
            chunks.push(String.fromCharCode(...bytes.subarray(offset, offset + 32768)));
        const body = JSON.stringify({ compression: 'gzip-base64', data: btoa(chunks.join('')) });
        return body.length < json.length * .9 ? { body, compressed: true } : plain;
    }
    catch {
        return plain;
    }
}
async function saveLiquidationTransfer(before) {
    if (!(location.protocol === 'http:' || location.protocol === 'https:'))
        return saveDB();
    const progress = liquidationTransferProgress, accountId = currentUser?.id;
    let requestStarted = 0;
    try {
        const changes = { stock: [], inventoryPools: [], liquidationBatches: [] };
        for (const key of Object.keys(changes)) {
            const original = new Map((before[key] || []).map(record => [record.id, record]));
            for (const record of db[key] || []) {
                const previous = original.get(record.id);
                if (previous !== record && (!previous || JSON.stringify(previous) !== JSON.stringify(record)))
                    changes[key].push(record);
                original.delete(record.id);
            }
            if (original.size)
                throw new Error('A liquidation transfer cannot remove inventory or batches. Refresh and try again.');
        }
        const encoded = await encodeLiquidationTransferBody(JSON.stringify({ revision: before._revision, changes }));
        if (accountId !== currentUser?.id)
            return false;
        if (progress) {
            progress.metrics.prepareMs = Math.max(0, Date.now() - progress.startedAt);
            progress.metrics.compressed = encoded.compressed;
            progress.metrics.requestBytes = typeof TextEncoder === 'function' ? new TextEncoder().encode(encoded.body).byteLength : encoded.body.length;
        }
        setLiquidationTransferPhase('Saving transfer…');
        requestStarted = Date.now();
        const response = await fetch('/api/liquidation-transfer', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: encoded.body });
        if (response.status === 401) {
            showLogin();
            throw new Error('Sign in again before moving inventory.');
        }
        const result = await response.json().catch(() => null);
        if (!response.ok)
            throw new Error(result?.error || 'Could not confirm the transfer. Refresh before trying again.');
        if (!Number.isInteger(result?.revision))
            throw new Error('Could not confirm the transfer. Refresh before trying again.');
        db._revision = Math.max(Number(db._revision || 0), result.revision);
        // Open the page containing the saved batch, including additions to older batches.
        const targetId = changes.liquidationBatches[0]?.id;
        const batchIndex = db.liquidationBatches.slice().sort((a, b) => String(b.createdAt || '').localeCompare(String(a.createdAt || ''))).findIndex(batch => batch.id === targetId);
        liquidationBatchPage = Math.max(1, Math.floor(batchIndex / LIQUIDATION_PAGE_SIZE) + 1);
        if (progress) {
            progress.confirmedAt = Date.now();
            progress.metrics.outcome = 'completed';
        }
        setLiquidationTransferPhase('Opening Liquidation…');
        return true;
    }
    catch (error) {
        console.error('Liquidation transfer save failed', error);
        toast(error.message || 'Could not save the transfer.');
        return false;
    }
    finally {
        if (progress && requestStarted)
            progress.metrics.requestMs = Math.max(0, Date.now() - requestStarted);
    }
}
async function withLiquidationTransferSaving(operation) {
    if (liquidationTransferSaving)
        return false;
    liquidationTransferSaving = true;
    const buttons = typeof document !== 'undefined' ? (document.querySelectorAll?.('#pool_liquidation_modal button,#inventory_move_confirmation button,#liquidation_batch_setup button,#open_liquidation_batch_modal button') || []) : [];
    const states = Array.from(buttons, button => ({ button, disabled: button.disabled, text: button.textContent, moving: /confirmPoolLiquidation|confirmInventoryMoveToLiquidation|createLiquidationBatch|addItemsToOpenLiquidationBatch/.test(button.getAttribute?.('onclick') || '') }));
    const progress = { states, startedAt: Date.now(), confirmedAt: 0, metrics: { flow: 'liquidation-transfer', outcome: 'failed', prepareMs: 0, requestMs: 0, renderMs: 0, totalMs: 0, requestBytes: 0, compressed: false } };
    liquidationTransferProgress = progress;
    states.forEach(({ button }) => { button.disabled = true; });
    setLiquidationTransferPhase('Preparing transfer…');
    try {
        return await operation();
    }
    finally {
        progress.metrics.totalMs = Math.max(0, Date.now() - progress.startedAt);
        if (progress.confirmedAt)
            progress.metrics.renderMs = Math.max(0, Date.now() - progress.confirmedAt);
        if (!progress.metrics.requestBytes)
            progress.metrics.prepareMs = progress.metrics.totalMs;
        liquidationTransferProgress = null;
        liquidationTransferSaving = false;
        states.forEach(({ button, disabled, text }) => { button.disabled = disabled; button.textContent = text; });
        if (progress.metrics.totalMs >= 2000 && typeof fetch === 'function') {
            // Anonymous stage durations only, sent after the operation without
            // delaying navigation. Never include inventory, buyer, IDs or amounts.
            void fetch('/api/client-timing', { method: 'POST', headers: { 'Content-Type': 'application/json' }, keepalive: true, body: JSON.stringify(progress.metrics) }).catch(() => { });
        }
    }
}
function closePoolLiquidationModal() { document.getElementById('pool_liquidation_modal')?.remove(); }
function inventoryLiquidationFormSource(id, individual = false) {
    if (!individual)
        return db.inventoryPools.find(pool => pool.id === id);
    const item = db.stock.find(record => record.id === id);
    if (!item || !movableInventory(item))
        return null;
    return { id: item.id, name: `${item.metal} ${gradeLabel(item.metal, item.karat)}`, metal: item.metal, karat: item.karat, itemIds: [item.id], individualItemId: item.id };
}
function currentInventoryLiquidationFormSource() {
    return inventoryLiquidationFormSource(val('pool_liquidation_id'), Boolean(val('pool_liquidation_item_id')));
}
function prepareInventoryLiquidationFormAllocation(source, weight, costBasis = null) {
    return source.individualItemId ? prepareInventoryItemAllocation(db.stock.find(item => item.id === source.individualItemId), weight, costBasis) : preparePooledInventoryAllocation(inventoryPoolItems(source), weight, costBasis);
}
function poolLiquidationRequestedWeight(pool) {
    const snapshot = inventoryPoolSnapshot(pool), type = document.querySelector('input[name="pool_liquidation_type"]:checked')?.value || 'entire';
    return type === 'entire' ? snapshot.weight : roundWeight(Number(val('pool_liquidation_weight')) || 0);
}
function poolLiquidationCostBasis() {
    const input = document.getElementById('pool_liquidation_cost');
    if (!input || input.dataset.automatic === 'true' || !String(input.value || '').trim())
        return null;
    return Number(input.value);
}
function markPoolLiquidationCostOverride() {
    const input = document.getElementById('pool_liquidation_cost');
    if (input)
        input.dataset.automatic = 'false';
    updatePoolLiquidationPreview();
}
function resetPoolLiquidationCostBasis() {
    const input = document.getElementById('pool_liquidation_cost');
    if (input) {
        input.dataset.automatic = 'true';
        input.value = '';
    }
    updatePoolLiquidationPreview();
}
function updatePoolLiquidationPreview() {
    const pool = currentInventoryLiquidationFormSource();
    if (!pool)
        return;
    const snapshot = inventoryPoolSnapshot(pool), entire = document.querySelector('input[name="pool_liquidation_type"]:checked')?.value !== 'partial';
    const input = document.getElementById('pool_liquidation_weight');
    if (input) {
        input.disabled = entire;
        if (entire)
            input.value = String(snapshot.weight);
    }
    const costInput = document.getElementById('pool_liquidation_cost');
    const requested = poolLiquidationRequestedWeight(pool), automatic = prepareInventoryLiquidationFormAllocation(pool, requested);
    if (costInput && (costInput.dataset.automatic === 'true' || !String(costInput.value || '').trim())) {
        costInput.value = automatic ? String(automatic.cost) : '';
        costInput.dataset.automatic = 'true';
    }
    const prepared = prepareInventoryLiquidationFormAllocation(pool, requested, poolLiquidationCostBasis());
    const fullWeight = automatic && Math.abs(Number(automatic.weight) - Number(snapshot.weight)) < 0.005;
    if (costInput)
        costInput.setCustomValidity(prepared ? '' : fullWeight ? 'Enter a non-negative cost basis.' : 'Enter a cost basis from PHP 0 to the total pool cost.');
    const values = {
        pool_liquidation_available: fmtWeight(snapshot.weight), pool_liquidation_average: snapshot.weight ? `${fmtMoneyExact(snapshot.averageCost)}/g` : '—', pool_liquidation_automatic_cost: automatic ? fmtMoneyExact(automatic.cost) : '—', pool_liquidation_remaining: prepared ? `${fmtWeight(prepared.remainingWeight)} · ${fmtMoneyExact(prepared.remainingCost)}` : `${fmtWeight(snapshot.weight)} · ${fmtMoneyExact(snapshot.cost)}`
    };
    Object.entries(values).forEach(([id, value]) => { const element = document.getElementById(id); if (element)
        element.textContent = value; });
    const button = document.getElementById('confirm_pool_liquidation');
    if (button)
        button.disabled = !prepared || !val('pool_liquidation_destination');
}
function changePoolLiquidationDestination(value) {
    const creating = value === 'new';
    const details = document.getElementById('pool_liquidation_new_batch_fields');
    if (details)
        details.classList.toggle('is-hidden', !creating);
    const button = document.getElementById('confirm_pool_liquidation'), batch = !creating ? db.liquidationBatches.find(item => item.id === value) : null;
    if (button)
        button.textContent = batch ? `Add to ${batch.id}` : 'Move to Liquidation';
    updatePoolLiquidationPreview();
}
function openPoolLiquidationModal(id, individual = false) {
    const pool = inventoryLiquidationFormSource(id, individual);
    if (!pool || !adminEditGuard())
        return;
    const snapshot = inventoryPoolSnapshot(pool);
    if (!snapshot.weight) {
        toast('This inventory is fully liquidated');
        return;
    }
    const openBatches = db.liquidationBatches || [];
    closePoolLiquidationModal();
    const modal = document.createElement('div');
    modal.id = 'pool_liquidation_modal';
    modal.className = 'modal-backdrop';
    const defaultDestination = openBatches.length ? '' : 'new';
    modal.innerHTML = `<div class="summary-modal" role="dialog" aria-modal="true" aria-labelledby="pool_liquidation_title"><div class="summary-modal-head"><div><div class="eyebrow">${esc(pool.id)} · Available</div><h2 id="pool_liquidation_title">Move ${esc(pool.name)} to Liquidation</h2></div><button class="modal-close" onclick="closePoolLiquidationModal()" aria-label="Close">×</button></div><p class="move-confirmation-intro">Choose the entire ${individual ? 'item' : 'pool'} or a partial weight, then create a new batch or add it to an existing open batch.</p><input id="pool_liquidation_id" type="hidden" value="${esc(pool.id)}"><input id="pool_liquidation_item_id" type="hidden" value="${individual ? esc(pool.id) : ''}"><div class="field"><label for="pool_liquidation_destination">Liquidation destination</label><select id="pool_liquidation_destination" required onchange="changePoolLiquidationDestination(this.value)"><option value="" ${defaultDestination ? '' : 'selected'} disabled>Select a liquidation destination</option><option value="new" ${defaultDestination === 'new' ? 'selected' : ''}>Create new liquidation batch</option>${openBatches.map(batch => `<option value="${esc(batch.id)}">Add to existing open batch · ${esc(batch.id)} · ${esc(batch.name)}</option>`).join('')}</select>${openBatches.length ? '' : '<span class="form-note">No open batch is currently available. “Create new liquidation batch” is selected automatically.</span>'}</div><div class="field"><label>Liquidation type</label><div class="pool-liquidation-types"><label><input type="radio" name="pool_liquidation_type" value="entire" onchange="updatePoolLiquidationPreview()" checked> Entire ${individual ? 'item' : 'pool'}</label><label><input type="radio" name="pool_liquidation_type" value="partial" onchange="updatePoolLiquidationPreview()"> Partial</label></div></div><div class="form-grid"><div class="field"><label>Weight for liquidation (g)</label><input id="pool_liquidation_weight" type="number" min="0.01" max="${snapshot.weight}" step="0.01" value="${snapshot.weight}" disabled oninput="updatePoolLiquidationPreview()"></div><div class="field"><label>Cost basis (PHP)</label><input id="pool_liquidation_cost" type="number" min="0" step="0.01" data-automatic="true" value="${snapshot.cost}" oninput="markPoolLiquidationCostOverride()"><span class="form-note">Automatic from the ${individual ? 'item' : 'pool mean'} cost. You may override it.</span><button class="link-button" type="button" onclick="resetPoolLiquidationCostBasis()">Reset automatic cost</button></div></div><div id="pool_liquidation_new_batch_fields" class="form-grid"><div class="field"><label>Assigned buyer</label><input id="pool_liquidation_buyer" placeholder="Buyer name"></div><div class="field"><label>Batch name</label><input id="pool_liquidation_name" value="${esc(pool.name)} liquidation"></div><div class="field span-2"><label>Notes</label><textarea id="pool_liquidation_notes"></textarea></div></div><div class="move-confirmation-summary"><div><span>${individual ? 'Available weight' : 'Available in pool'}</span><strong id="pool_liquidation_available">${fmtWeight(snapshot.weight)}</strong></div><div><span>Mean cost / g</span><strong id="pool_liquidation_average">${fmtMoneyExact(snapshot.averageCost)}/g</strong></div><div><span>Automatic cost</span><strong id="pool_liquidation_automatic_cost">—</strong></div><div><span>Remaining in inventory</span><strong id="pool_liquidation_remaining">—</strong></div></div><div class="form-actions"><button class="btn secondary" onclick="closePoolLiquidationModal()">Cancel</button><button class="btn" id="confirm_pool_liquidation" onclick="confirmPoolLiquidation()" disabled>Move to Liquidation</button></div></div>`;
    modal.addEventListener('click', event => { if (event.target === modal)
        closePoolLiquidationModal(); });
    document.body.appendChild(modal);
    changePoolLiquidationDestination(defaultDestination);
}
function stagePoolLiquidationBatch(pool, prepared, details) {
    prepared.poolItems = inventoryPoolItems(pool);
    if (!applyPooledInventoryAllocation(prepared))
        return null;
    const id = nextSequenceId('LB', db.liquidationBatches), createdAt = new Date().toISOString();
    const lines = prepared.allocations.map(line => {
        const source = db.stock.find(item => item.id === line.itemId);
        return { ...line, metal: source?.metal || pool.metal, assay: source?.karat || pool.karat, cost: line.cost };
    });
    const batch = { id, name: details.name, buyer: details.buyer, metal: pool.metal, poolId: pool.id, poolName: pool.name, lines, notes: details.notes, createdAt, createdBy: currentUser?.displayName || '' };
    db.liquidationBatches.push(batch);
    const remaining = syncInventoryPool(pool);
    pool.updatedAt = createdAt;
    return { batch, remaining };
}
function prepareEntirePoolMove(pool) {
    return preparePoolMove(pool, inventoryPoolSnapshot(pool).weight);
}
function preparePoolMove(pool, requestedWeight, costBasisOverride = null) {
    const snapshot = inventoryPoolSnapshot(pool), prepared = preparePooledInventoryAllocation(snapshot.items, requestedWeight, costBasisOverride);
    if (!prepared)
        return null;
    return { poolId: pool.id, prepared, allocations: prepared.allocations.map(line => ({ ...line, sourcePoolId: pool.id })) };
}
function refreshLiquidationBatchMetal(batch) {
    const metals = Array.from(new Set((batch.lines || []).map(line => db.stock.find(item => item.id === line.itemId)?.metal).filter(Boolean)));
    batch.metal = metals.length === 1 ? metals[0] : 'Mixed';
}
function appendPoolMovesToLiquidationBatch(batch, poolMoves) {
    for (const move of poolMoves || []) {
        const pool = db.inventoryPools.find(item => item.id === move.poolId);
        if (!pool)
            return false;
        move.prepared.poolItems = inventoryPoolItems(pool);
        if (!applyPooledInventoryAllocation(move.prepared))
            return false;
        batch.lines.push(...move.allocations.map(line => ({ ...line })));
        syncInventoryPool(pool);
        pool.updatedAt = new Date().toISOString();
    }
    refreshLiquidationBatchMetal(batch);
    return true;
}
function syncPoolsForLiquidationLines(lines, extraPoolId = '') {
    const ids = new Set([extraPoolId, ...(lines || []).map(line => line.sourcePoolId)].filter(Boolean));
    ids.forEach(id => { const pool = db.inventoryPools.find(item => item.id === id); if (pool)
        syncInventoryPool(pool); });
    return Array.from(ids);
}
async function confirmPoolLiquidation() { return withLiquidationTransferSaving(() => confirmPoolLiquidationNow()); }
async function confirmPoolLiquidationNow() {
    const pool = currentInventoryLiquidationFormSource();
    if (!pool)
        return;
    const snapshot = inventoryPoolSnapshot(pool), requested = poolLiquidationRequestedWeight(pool), costBasisOverride = poolLiquidationCostBasis(), prepared = prepareInventoryLiquidationFormAllocation(pool, requested, costBasisOverride);
    const destination = val('pool_liquidation_destination') || 'new';
    const buyer = val('pool_liquidation_buyer').trim(), name = val('pool_liquidation_name').trim(), notes = val('pool_liquidation_notes').trim();
    if (!val('pool_liquidation_destination')) {
        toast('Select a liquidation destination');
        document.getElementById('pool_liquidation_destination')?.focus();
        return;
    }
    if (!prepared) {
        toast(`Enter a valid weight and a cost basis from PHP 0 to ${fmtMoneyExact(snapshot.cost)}`);
        return;
    }
    snapshot.items.forEach(ensureInventoryWeightAdjustment);
    if (pool.individualItemId) {
        if (destination === 'new' && (!buyer || !name)) {
            toast('Enter a batch name and assigned buyer');
            return;
        }
        const beforeState = snapshotLiquidationTransfer(snapshot.items.map(item => item.id), pool.individualItemId ? [] : [pool.id], destination === 'new' ? [] : [destination]);
        const batch = destination === 'new' ? { id: nextSequenceId('LB', db.liquidationBatches), name, buyer, metal: pool.metal, lines: [], notes, createdAt: new Date().toISOString(), createdBy: currentUser?.displayName || '' } : db.liquidationBatches.find(record => record.id === destination);
        if (!batch) {
            toast('The selected liquidation batch is no longer available');
            return;
        }
        if (!appendInventoryMoveGroupToBatch(batch, { metal: pool.metal, ids: [pool.individualItemId], allocations: [prepared] })) {
            db = beforeState;
            toast('The inventory balance changed. Review it and try again.');
            return;
        }
        if (destination === 'new')
            db.liquidationBatches.push(batch);
        if (!await saveLiquidationTransfer(beforeState)) {
            db = beforeState;
            render();
            toast('The item was not moved to Liquidation');
            return;
        }
        inventoryMoveSelection.clear();
        closePoolLiquidationModal();
        goTab('liquidation');
        toast(`${fmtWeight(prepared.weight)} moved to ${batch.id} at ${fmtMoneyExact(prepared.cost)} cost`);
        return;
    }
    if (destination !== 'new') {
        const batch = db.liquidationBatches.find(record => record.id === destination);
        if (!batch) {
            toast('The selected liquidation batch is no longer available');
            return;
        }
        const beforeState = snapshotLiquidationTransfer(snapshot.items.map(item => item.id), [pool.id], [destination]), move = preparePoolMove(pool, requested, costBasisOverride);
        if (!move || !appendPoolMovesToLiquidationBatch(batch, [move])) {
            db = beforeState;
            toast('The pool could not be added to this liquidation batch');
            return;
        }
        delete batch.buyerOffer;
        refreshLiquidationBatchMetal(batch);
        if (!await saveLiquidationTransfer(beforeState)) {
            db = beforeState;
            render();
            toast('The pool was not added to the liquidation batch');
            return;
        }
        closePoolLiquidationModal();
        goTab('liquidation');
        toast(`${fmtWeight(prepared.weight)} added to ${batch.id} at ${fmtMoneyExact(prepared.cost)} cost`);
        return;
    }
    if (!buyer || !name) {
        toast('Enter a batch name and assigned buyer');
        return;
    }
    const beforeState = snapshotLiquidationTransfer(snapshot.items.map(item => item.id), [pool.id], []), result = stagePoolLiquidationBatch(pool, prepared, { buyer, name, notes });
    if (!result) {
        toast('The pool balance changed. Review it and try again.');
        return;
    }
    if (!await saveLiquidationTransfer(beforeState)) {
        db = beforeState;
        render();
        toast('The pool was not moved to Liquidation');
        return;
    }
    closePoolLiquidationModal();
    goTab('liquidation');
    toast(`${fmtWeight(prepared.weight)} moved to ${result.batch.id} at ${fmtMoneyExact(prepared.cost)} cost`);
}
function liquidateInventoryItem(id) {
    const item = db.stock.find(stock => stock.id === id);
    if (!item || !movableInventory(item)) {
        toast('This inventory item is no longer available');
        return;
    }
    inventoryMoveSelection.clear();
    inventoryMoveSelection.add(id);
    openPoolLiquidationModal(id, true);
}
function prepareInventoryItemAllocation(item, requestedWeight, costBasisOverride = null) {
    const availableWeight = roundWeight(Number(item?.currentWeight || 0)), availableCost = roundMoney(Number(item?.cost || 0));
    const weight = roundWeight(Number(requestedWeight));
    if (!item || weight < 0.01 || weight > availableWeight + 0.005)
        return null;
    const full = weight >= availableWeight - 0.005;
    const allocatedWeight = full ? availableWeight : weight;
    const automaticCost = full ? availableCost : roundMoney(availableCost * (allocatedWeight / availableWeight));
    const hasCostBasisOverride = costBasisOverride !== null && costBasisOverride !== '' && costBasisOverride !== undefined;
    const requestedCost = Number(costBasisOverride);
    // A full move can be revalued before it enters liquidation. A partial move
    // must still leave a non-negative carrying cost in Inventory.
    if (hasCostBasisOverride && (!Number.isFinite(requestedCost) || requestedCost < 0 || (!full && requestedCost > availableCost + 0.01)))
        return null;
    const cost = hasCostBasisOverride ? roundMoney(full ? requestedCost : Math.min(requestedCost, availableCost)) : automaticCost;
    return { itemId: item.id, previousStatus: item.status, weight: allocatedWeight, cost, automaticCost, originalCost: availableCost, costBasisOverridden: hasCostBasisOverride, pooledAllocation: !full, partialAllocation: !full, remainingWeight: roundWeight(availableWeight - allocatedWeight), remainingCost: full ? 0 : roundMoney(availableCost - cost) };
}
function ensureInventoryWeightAdjustment(item) {
    if (!item)
        return;
    const netWeight = Number(item.netWeight), currentWeight = Number(item.currentWeight);
    if (Number.isFinite(netWeight) && Number.isFinite(currentWeight) && currentWeight > netWeight) {
        item.inventoryWeightAdjustment = Math.max(Number(item.inventoryWeightAdjustment || 0), roundWeight(currentWeight - netWeight));
    }
}
function inventoryMoveCostBasis(id) {
    const input = document.getElementById(`inventory_move_cost_${id}`);
    if (!input || input.dataset.automatic === 'true' || !String(input.value || '').trim())
        return null;
    return Number(input.value);
}
function markInventoryMoveCostOverride(id) {
    const input = document.getElementById(`inventory_move_cost_${id}`);
    if (input)
        input.dataset.automatic = 'false';
    updateInventoryMovePartialPreview(id);
}
function resetInventoryMoveCostBasis(id) {
    const input = document.getElementById(`inventory_move_cost_${id}`);
    if (input) {
        input.dataset.automatic = 'true';
        input.value = '';
    }
    updateInventoryMovePartialPreview(id);
}
function updateInventoryMovePartialPreview(id) {
    const item = db.stock.find(stock => stock.id === id), costInput = document.getElementById(`inventory_move_cost_${id}`), automatic = prepareInventoryItemAllocation(item, val(`inventory_move_weight_${id}`));
    if (costInput && (costInput.dataset.automatic === 'true' || !String(costInput.value || '').trim())) {
        costInput.value = automatic ? String(automatic.cost) : '';
        costInput.dataset.automatic = 'true';
    }
    const allocation = prepareInventoryItemAllocation(item, val(`inventory_move_weight_${id}`), inventoryMoveCostBasis(id));
    const fullWeight = automatic && Math.abs(Number(automatic.weight) - Number(item?.currentWeight || 0)) < 0.005;
    if (costInput)
        costInput.setCustomValidity?.(allocation ? '' : fullWeight ? 'Enter a non-negative cost basis.' : 'Enter a cost basis from PHP 0 to the item’s current cost.');
    const automaticCost = document.getElementById(`inventory_move_automatic_cost_${id}`), weightTotal = document.getElementById('inventory_move_total_weight'), costTotal = document.getElementById('inventory_move_total_cost');
    if (automaticCost)
        automaticCost.textContent = automatic ? fmtMoney(automatic.cost) : '—';
    if (weightTotal)
        weightTotal.textContent = allocation ? fmtWeight(allocation.weight) : '—';
    if (costTotal)
        costTotal.textContent = allocation ? fmtMoney(allocation.cost) : '—';
    updateInventoryMoveContinueState();
}
function updateInventoryMovePoolPreview(id) {
    const pending = pendingInventoryMove, pool = db.inventoryPools.find(item => item.id === id);
    if (!pending || !pool)
        return;
    const requested = val(`inventory_move_pool_weight_${id}`);
    pending.poolWeights[id] = requested;
    const move = preparePoolMove(pool, requested), cost = document.getElementById(`inventory_move_cost_${id}`);
    if (cost)
        cost.textContent = move ? fmtMoney(move.prepared.cost) : '—';
    const itemWeight = (pending.ids || []).reduce((sum, itemId) => sum + Number(db.stock.find(item => item.id === itemId)?.currentWeight || 0), 0);
    const itemCost = (pending.ids || []).reduce((sum, itemId) => sum + Number(db.stock.find(item => item.id === itemId)?.cost || 0), 0);
    const poolMoves = (pending.poolIds || []).map(poolId => {
        const source = db.inventoryPools.find(item => item.id === poolId);
        return source ? preparePoolMove(source, pending.poolWeights[poolId]) : null;
    });
    const valid = poolMoves.every(Boolean), weightTotal = document.getElementById('inventory_move_total_weight'), costTotal = document.getElementById('inventory_move_total_cost');
    if (weightTotal)
        weightTotal.textContent = valid ? fmtWeight(itemWeight + poolMoves.reduce((sum, item) => sum + Number(item.prepared.weight), 0)) : '—';
    if (costTotal)
        costTotal.textContent = valid ? fmtMoney(itemCost + poolMoves.reduce((sum, item) => sum + Number(item.prepared.cost), 0)) : '—';
    updateInventoryMoveContinueState();
}
function updateInventoryMoveContinueState() {
    const pending = pendingInventoryMove, button = document.getElementById('inventory_move_continue');
    if (!pending || !button)
        return;
    const destination = val('inventory_move_destination');
    const itemValid = pending.mode !== 'individual' || (pending.ids || []).every(id => prepareInventoryItemAllocation(db.stock.find(item => item.id === id), val(`inventory_move_weight_${id}`), inventoryMoveCostBasis(id)));
    const poolsValid = (pending.poolIds || []).every(id => { const pool = db.inventoryPools.find(item => item.id === id); return pool && preparePoolMove(pool, val(`inventory_move_pool_weight_${id}`) || pending.poolWeights?.[id]); });
    button.disabled = !destination || !itemValid || !poolsValid;
    const batch = destination && destination !== 'new' ? db.liquidationBatches.find(item => item.id === destination) : null;
    button.textContent = batch ? `Add to ${batch.id}` : 'Continue to batch details';
}
function changeInventoryMoveDestination(value) { if (pendingInventoryMove)
    pendingInventoryMove.destination = value || ''; updateInventoryMoveContinueState(); }
function openInventoryMoveReview(selected, context) {
    const metals = Array.from(new Set(selected.map(item => item.metal)));
    const dates = Array.from(new Set(selected.map(item => item.date))).sort();
    const dateLabel = dates.length === 1 ? fmtDate(dates[0]) : `${fmtDate(dates[0])} – ${fmtDate(dates[dates.length - 1])}`;
    const selectionLabel = context.individual ? 'Individual item' : context.automatic ? `${context.percentage}% · ${selected.length} of ${context.total}` : `${selected.length} selected record${selected.length === 1 ? '' : 's'}`;
    const mode = context.individual ? 'individual' : dates.length > 1 ? 'combined' : 'selected';
    const poolIds = context.poolIds || [];
    const openBatches = db.liquidationBatches || [];
    pendingInventoryMove = { percentage: context.percentage ?? null, total: context.total, ids: context.itemIds || selected.map(item => item.id), poolIds, poolWeights: Object.fromEntries(poolIds.map(id => [id, inventoryPoolSnapshot(db.inventoryPools.find(pool => pool.id === id)).weight])), dates, metals, mode, destination: openBatches.length ? '' : 'new' };
    const totalWeight = selected.reduce((sum, item) => sum + Number(item.currentWeight), 0);
    const totalCost = selected.reduce((sum, item) => sum + Number(item.cost), 0);
    const modal = document.createElement('div');
    modal.id = 'inventory_move_confirmation';
    modal.className = 'modal-backdrop';
    modal.innerHTML = `<div class="inventory-move-modal" role="dialog" aria-modal="true" aria-labelledby="inventory_move_title">
    <div class="summary-modal-head"><div><div class="eyebrow">Review inventory movement</div><h2 id="inventory_move_title">Move ${selected.length} stock record${selected.length === 1 ? '' : 's'}?</h2></div><button class="modal-close" onclick="closeInventoryMoveConfirmation()" aria-label="Close">×</button></div>
    <p class="move-confirmation-intro">${metals.length > 1 ? `The selected ${metals.map(esc).join(' and ')} records will stay together in one mixed-metal batch.` : context.combineDates ? `The system automatically selected every eligible ${esc(metals[0])} stock record from the ${dates.length} chosen purchase date${dates.length === 1 ? '' : 's'}.` : context.automatic ? `The system automatically selected ${selected.length} eligible stock record${selected.length === 1 ? '' : 's'} for this percentage.` : context.individual ? 'This item will be prepared as an individual liquidation.' : dates.length > 1 ? 'Items from different purchase dates will be combined into one liquidation batch.' : 'The checked records will be combined into one liquidation batch.'} Review the items below before confirming. This step does not sell the stock or deduct its weight.</p>
    <div class="move-confirmation-summary">
      <div><span>Purchase date${dates.length === 1 ? '' : 's'}</span><strong>${dateLabel}</strong></div>
      <div><span>Selection</span><strong>${selectionLabel}</strong></div>
      <div><span>Total weight</span><strong id="inventory_move_total_weight">${fmtWeight(totalWeight)}</strong></div>
      <div><span>Inventory cost</span><strong id="inventory_move_total_cost">${fmtMoney(totalCost)}</strong></div>
    </div>
    <div class="field"><label for="inventory_move_destination">Liquidation destination</label><select id="inventory_move_destination" required onchange="changeInventoryMoveDestination(this.value)"><option value="" ${pendingInventoryMove.destination ? '' : 'selected'} disabled>Select a liquidation destination</option><option value="new" ${pendingInventoryMove.destination === 'new' ? 'selected' : ''}>Create new liquidation batch</option>${openBatches.map(batch => `<option value="${esc(batch.id)}" ${pendingInventoryMove.destination === batch.id ? 'selected' : ''}>Add to existing open batch · ${esc(batch.id)} · ${esc(batch.name)}</option>`).join('')}</select>${openBatches.length ? '' : '<span class="form-note">No open batch is currently available. “Create new liquidation batch” is selected automatically.</span>'}</div>
    <div class="table-wrap move-confirmation-items"><table><thead><tr><th>Inventory item</th><th>Customer</th><th>Status</th><th class="num-head">Weight moving</th><th class="num-head">Cost</th></tr></thead><tbody>
      ${selected.map(item => `<tr><td><strong>${esc(item.metal)} ${esc(item.karat)}</strong><br><span class="form-note">${esc(item.itemType)}${item.remarks ? ' · ' + esc(item.remarks) : ''}</span></td><td>${esc(item.customerName || '—')}</td><td>${statusPill(item.status)}</td><td class="num">${item.isInventoryPool ? `<label class="field"><span class="form-note">Enter pool weight</span><input id="inventory_move_pool_weight_${item.inventoryPoolId}" type="number" min="0.01" max="${Number(item.currentWeight)}" step="0.01" value="${Number(item.currentWeight)}" oninput="updateInventoryMovePoolPreview('${item.inventoryPoolId}')"></label><span class="form-note">of ${fmtWeight(item.currentWeight)} in pool</span>` : context.individual ? `<label class="field"><span class="form-note">Enter weight</span><input id="inventory_move_weight_${item.id}" type="number" min="0.01" max="${Number(item.currentWeight)}" step="0.01" value="${Number(item.currentWeight)}" oninput="updateInventoryMovePartialPreview('${item.id}')"></label><span class="form-note">of ${fmtWeight(item.currentWeight)} available</span>` : `<strong>${fmtWeight(item.currentWeight)}</strong><br><span class="form-note">full available weight</span>`}</td><td class="num">${context.individual ? `<label class="field"><span class="form-note">Cost basis (PHP)</span><input id="inventory_move_cost_${item.id}" type="number" min="0" step="0.01" data-automatic="true" oninput="markInventoryMoveCostOverride('${item.id}')"><span class="form-note">Automatic: <strong id="inventory_move_automatic_cost_${item.id}">—</strong></span><button class="link-button" type="button" onclick="resetInventoryMoveCostBasis('${item.id}')">Reset automatic cost</button></label>` : `<span id="inventory_move_cost_${item.id}">${fmtMoney(item.cost)}</span>`}</td></tr>`).join('')}
    </tbody></table></div>
    <div class="move-confirmation-note"><strong>What happens next?</strong><span>${context.individual ? 'Enter the exact weight to move, then use the automatic cost or enter a cost-basis override. The remaining weight and cost stay in Inventory.' : poolIds.length ? 'Enter the exact weight to move. Its cost is calculated automatically; remaining pool weight and cost stay in Inventory.' : 'Assign a name and buyer to the batch. Gold, Silver, and Platinum items may remain together. The records will then become For Liquidation and leave Current Inventory until sold or returned.'}</span></div>
    <div class="form-actions"><button class="btn secondary" onclick="closeInventoryMoveConfirmation()">Cancel</button><button class="btn" id="inventory_move_continue" onclick="confirmInventoryMoveToLiquidation()" disabled>Continue to batch details</button></div>
  </div>`;
    modal.addEventListener('click', event => { if (event.target === modal)
        closeInventoryMoveConfirmation(); });
    document.body.appendChild(modal);
    if (context.individual)
        selected.forEach(item => updateInventoryMovePartialPreview(item.id));
    updateInventoryMoveContinueState();
    modal.querySelector('.btn:last-child')?.focus();
}
async function confirmInventoryMoveToLiquidation() { return withLiquidationTransferSaving(() => confirmInventoryMoveToLiquidationNow()); }
async function confirmInventoryMoveToLiquidationNow() {
    const pending = pendingInventoryMove;
    if (!pending) {
        closeInventoryMoveConfirmation();
        return;
    }
    const destination = document.getElementById('inventory_move_destination')?.value || pending.destination || '';
    if (!destination) {
        toast('Select a liquidation destination');
        document.getElementById('inventory_move_destination')?.focus();
        return;
    }
    const selected = pending.ids.map(id => db.stock.find(item => item.id === id)).filter(item => item && selectableInventory(item));
    if (selected.length !== pending.ids.length) {
        closeInventoryMoveConfirmation();
        toast('One or more selected records are no longer available. Review the inventory again.');
        render();
        return;
    }
    selected.forEach(ensureInventoryWeightAdjustment);
    const pools = (pending.poolIds || []).map(id => db.inventoryPools.find(pool => pool.id === id)).filter(Boolean);
    if (pools.length !== (pending.poolIds || []).length || pools.some(pool => inventoryPoolSnapshot(pool).weight <= 0)) {
        closeInventoryMoveConfirmation();
        toast('One or more selected pools changed. Review the inventory again.');
        render();
        return;
    }
    pools.flatMap(inventoryPoolItems).forEach(ensureInventoryWeightAdjustment);
    const allocations = pending.mode === 'individual' ? selected.map(item => prepareInventoryItemAllocation(item, val(`inventory_move_weight_${item.id}`), inventoryMoveCostBasis(item.id))) : null;
    if (allocations?.some(allocation => !allocation)) {
        toast(`Enter a valid weight and cost basis from PHP 0 to ${fmtMoney(selected[0]?.cost || 0)}`);
        return;
    }
    const poolMoves = pools.map(pool => { const input = document.getElementById(`inventory_move_pool_weight_${pool.id}`), requested = input ? input.value : pending.poolWeights?.[pool.id]; return preparePoolMove(pool, requested); });
    if (poolMoves.some(move => !move)) {
        toast('Enter a valid weight for every selected pool');
        return;
    }
    const poolItems = pools.flatMap(inventoryPoolItems), allItems = [...selected, ...poolItems];
    const metals = Array.from(new Set(allItems.map(item => item.metal)));
    const group = { metal: metals.length === 1 ? metals[0] : 'Mixed', ids: Array.from(new Set(allItems.map(item => item.id))) };
    if (allocations)
        group.allocations = allocations;
    if (poolMoves.length) {
        group.poolMoves = poolMoves;
        group.allocations = [...(allocations || liquidationLinesForItems(selected)), ...poolMoves.flatMap(move => move.allocations)];
    }
    const groups = [group];
    pendingLiquidationBatchSetup = { groups, destination };
    closeInventoryMoveConfirmation();
    if (destination !== 'new') {
        await addPendingInventoryMoveToExistingBatch(pendingLiquidationBatchSetup);
        return;
    }
    openLiquidationBatchSetup();
}
function closeLiquidationBatchSetup() { document.getElementById('liquidation_batch_setup')?.remove(); pendingLiquidationBatchSetup = null; }
function suggestedLiquidationBatchName(items) {
    const metals = Array.from(new Set(items.map(item => item.metal)));
    const grades = Array.from(new Set(items.map(item => gradeLabel(item.metal, item.karat))));
    return `${metals.length > 1 ? 'Mixed' : grades.length === 1 ? grades[0] : items[0]?.metal || 'Liquidation'} batch`;
}
function liquidationLinesForItems(items) {
    return items.map(item => ({ itemId: item.id, previousStatus: item.status, weight: roundWeight(item.currentWeight), cost: roundMoney(item.cost) }));
}
function appendItemsToLiquidationBatch(batch, items) {
    const existingIds = new Set((batch.lines || []).map(line => line.itemId));
    const appendedItems = [];
    items.forEach(item => {
        if (!item?.id || existingIds.has(item.id))
            return;
        existingIds.add(item.id);
        appendedItems.push(item);
    });
    batch.lines = [...(batch.lines || []), ...liquidationLinesForItems(appendedItems)];
    appendedItems.forEach(item => { item.status = 'For Liquidation'; item.liquidationBatchId = batch.id; });
    const batchMetals = Array.from(new Set((batch.lines || []).map(line => db.stock.find(stock => stock.id === line.itemId)?.metal).filter(Boolean)));
    if (batchMetals.length)
        batch.metal = batchMetals.length === 1 ? batchMetals[0] : 'Mixed';
    return appendedItems;
}
function stageInventoryAllocationsForLiquidation(batch, allocations) {
    const resolved = allocations.map(line => ({ line, item: db.stock.find(stock => stock.id === line.itemId) }));
    if (resolved.some(({ line, item }) => {
        const fullOverride = line?.costBasisOverridden === true && line?.pooledAllocation !== true && Number(line.weight) >= Number(item?.currentWeight || 0) - 0.005;
        return !line || !item || !selectableInventory(item) || Number(line.weight) <= 0 || Number(line.weight) > Number(item.currentWeight) + 0.005 || Number(line.cost) < 0 || (!fullOverride && Number(line.cost) > Number(item.cost) + 0.01);
    }))
        return false;
    batch.lines = [];
    for (const { line, item } of resolved) {
        const full = !line.pooledAllocation;
        batch.lines.push({ ...line });
        if (full) {
            if (line.costBasisOverridden)
                item.cost = roundMoney(line.cost);
            item.status = 'For Liquidation';
            item.liquidationBatchId = batch.id;
        }
        else {
            item.currentWeight = roundWeight(Number(item.currentWeight) - Number(line.weight));
            item.cost = roundMoney(Number(item.cost) - Number(line.cost));
        }
    }
    return true;
}
function appendInventoryMoveGroupToBatch(batch, group) {
    if (!batch || !group)
        return false;
    const poolItemIds = new Set((group.poolMoves || []).flatMap(move => inventoryPoolItems(db.inventoryPools.find(pool => pool.id === move.poolId)).map(item => item.id)));
    const items = group.ids.map(id => db.stock.find(item => item.id === id)).filter(item => item && (selectableInventory(item) || poolItemIds.has(item.id)));
    if (items.length !== group.ids.length)
        return false;
    const staged = { id: batch.id, name: batch.name, buyer: batch.buyer, metal: group.metal, lines: [] };
    const allocations = (group.allocations || liquidationLinesForItems(items)).filter(line => !line.sourcePoolId);
    if (allocations.length && !stageInventoryAllocationsForLiquidation(staged, allocations))
        return false;
    if ((group.poolMoves || []).length && !appendPoolMovesToLiquidationBatch(staged, group.poolMoves))
        return false;
    batch.lines = [...(batch.lines || []), ...staged.lines];
    delete batch.buyerOffer;
    refreshLiquidationBatchMetal(batch);
    return true;
}
function openLiquidationBatchSetup() {
    const pending = pendingLiquidationBatchSetup;
    if (!pending)
        return;
    const groups = pending.groups.map(group => ({ ...group, items: group.ids.map(id => db.stock.find(item => item.id === id)).filter(Boolean) }));
    if (groups.some(group => group.items.length !== group.ids.length)) {
        closeLiquidationBatchSetup();
        toast('One or more selected records are no longer available');
        render();
        return;
    }
    const modal = document.createElement('div');
    modal.id = 'liquidation_batch_setup';
    modal.className = 'modal-backdrop';
    modal.innerHTML = `<div class="inventory-move-modal" role="dialog" aria-modal="true" aria-labelledby="liquidation_batch_setup_title">
    <div class="summary-modal-head"><div><div class="eyebrow">Send inventory to Liquidation</div><h2 id="liquidation_batch_setup_title">New batch details</h2></div><button class="modal-close" onclick="closeLiquidationBatchSetup()" aria-label="Close">×</button></div>
    <p class="move-confirmation-intro">Enter the name and assigned buyer for the new liquidation batch.</p>
    ${groups.map((group, index) => {
        const allocations = group.allocations || liquidationLinesForItems(group.items);
        const displayCount = liquidationItemCount({ lines: allocations, metal: group.metal });
        const totalWeight = allocations.reduce((sum, line) => sum + Number(line.weight), 0), totalCost = allocations.reduce((sum, line) => sum + Number(line.cost), 0);
        const metals = Array.from(new Set(group.items.map(item => item.metal)));
        return `<section class="move-confirmation-note"><strong>${esc(metals.join(' / '))} batch · ${displayCount} item${displayCount === 1 ? '' : 's'}</strong><div class="form-grid" style="margin-top:12px;"><div class="field"><label>Batch name</label><input id="new_liquidation_batch_name_${index}" value="${esc(suggestedLiquidationBatchName(group.items))}" required></div><div class="field"><label>Assigned buyer</label><input id="new_liquidation_batch_buyer_${index}" placeholder="Buyer name" required></div><div class="field span-2"><label>Notes</label><input id="new_liquidation_batch_notes_${index}" placeholder="Optional"></div></div><div class="move-confirmation-summary"><div><span>Metal${metals.length === 1 ? '' : 's'}</span><strong>${esc(metals.join(' / '))}</strong></div><div><span>Items</span><strong>${displayCount}</strong></div><div><span>Total weight</span><strong>${fmtWeight(totalWeight)}</strong></div><div><span>Carrying cost</span><strong>${fmtMoney(totalCost)}</strong></div></div></section>`;
    }).join('')}
    <div class="form-actions"><button class="btn secondary" onclick="closeLiquidationBatchSetup()">Cancel</button><button class="btn" onclick="createLiquidationBatch()">Move inventory</button></div>
  </div>`;
    modal.addEventListener('click', event => { if (event.target === modal)
        closeLiquidationBatchSetup(); });
    document.body.appendChild(modal);
    document.getElementById('new_liquidation_batch_buyer_0')?.focus();
}
async function addPendingInventoryMoveToExistingBatch(pending) {
    const destination = pending?.destination || '';
    const batch = db.liquidationBatches.find(record => record.id === destination);
    if (!batch) {
        toast('The selected liquidation batch is no longer available');
        return false;
    }
    const beforeState = snapshotLiquidationTransfer(pending.groups.flatMap(group => group.ids), pending.groups.flatMap(group => (group.poolMoves || []).map(move => move.poolId)), destination === 'new' ? [] : [destination]);
    if (pending.groups.length !== 1 || !appendInventoryMoveGroupToBatch(batch, pending.groups[0])) {
        db = beforeState;
        toast('The selected inventory could not be added to this batch');
        return false;
    }
    if (!await saveLiquidationTransfer(beforeState)) {
        db = beforeState;
        render();
        toast('Inventory was not added to the liquidation batch');
        return false;
    }
    inventoryMoveSelection.clear();
    inventoryPoolRowSelection.clear();
    closeLiquidationBatchSetup();
    goTab('liquidation');
    toast(`Inventory added to ${batch.id}`);
    return true;
}
async function createLiquidationBatch() { return withLiquidationTransferSaving(() => createLiquidationBatchNow()); }
async function createLiquidationBatchNow() {
    const pending = pendingLiquidationBatchSetup;
    if (!pending)
        return;
    const destination = pending.destination || 'new';
    if (destination !== 'new') {
        await addPendingInventoryMoveToExistingBatch(pending);
        return;
    }
    const prepared = pending.groups.map((group, index) => {
        return { metal: group.metal, name: val(`new_liquidation_batch_name_${index}`).trim(), buyer: val(`new_liquidation_batch_buyer_${index}`).trim(), notes: val(`new_liquidation_batch_notes_${index}`).trim() };
    });
    if (prepared.some(group => !group.name || !group.buyer)) {
        toast('Enter a batch name and assigned buyer');
        return;
    }
    const beforeState = snapshotLiquidationTransfer(pending.groups.flatMap(group => group.ids), pending.groups.flatMap(group => (group.poolMoves || []).map(move => move.poolId)), destination === 'new' ? [] : [destination]);
    let stagingFailed = false;
    prepared.forEach((group, index) => {
        const id = nextSequenceId('LB', db.liquidationBatches);
        const batch = { id, name: group.name, buyer: group.buyer, metal: group.metal, lines: [], notes: group.notes, createdAt: new Date().toISOString(), createdBy: currentUser?.displayName || '' };
        if (!appendInventoryMoveGroupToBatch(batch, pending.groups[index])) {
            stagingFailed = true;
            return;
        }
        db.liquidationBatches.push(batch);
    });
    if (stagingFailed) {
        db = beforeState;
        closeLiquidationBatchSetup();
        render();
        toast('One or more inventory balances changed. Review the movement again.');
        return;
    }
    const saved = await saveLiquidationTransfer(beforeState);
    if (!saved) {
        db = beforeState;
        render();
        toast(`Liquidation ${prepared.length === 1 ? 'batch was' : 'batches were'} not created`);
        return;
    }
    inventoryMoveSelection.clear();
    closeLiquidationBatchSetup();
    goTab('liquidation');
    toast(`${prepared.length} liquidation ${prepared.length === 1 ? 'batch' : 'batches'} created`);
}
function renderInventory() {
    const week = inventoryWeekRange();
    if (inventorySelectedDate !== 'All' && (inventorySelectedDate < week.start || inventorySelectedDate > week.end))
        inventorySelectedDate = week.start;
    const dates = Array.from({ length: 7 }, (_, index) => dateKeyPlusDays(week.start, index));
    const dailyRows = dates.map(date => {
        const purchases = db.stock.filter(item => item.date === date && isPurchaseRecord(item));
        const stock = purchases.filter(activeInventoryRecord), available = stock.filter(selectableInventory);
        return { date, purchases, stock, available, weight: available.reduce((sum, item) => sum + Number(item.currentWeight), 0), cost: available.reduce((sum, item) => sum + Number(item.cost), 0) };
    });
    const allActiveStock = db.stock.filter(activeInventoryRecord);
    const allAvailableStock = allActiveStock.filter(selectableInventory);
    const selectedDay = inventorySelectedDate === 'All'
        ? { date: 'All', stock: allActiveStock, available: allAvailableStock, weight: allAvailableStock.reduce((sum, item) => sum + Number(item.currentWeight), 0), cost: allAvailableStock.reduce((sum, item) => sum + Number(item.cost), 0) }
        : dailyRows.find(day => day.date === inventorySelectedDate) || dailyRows[0];
    const percentagePool = inventoryPercentagePool();
    const selectedMoveCount = selectedInventoryForCategory().length;
    const selectedRecords = selectedInventoryForCategory();
    const selectedMovableCount = selectedInventoryForMove().length;
    const hasMovableStock = db.stock.some(movableInventory);
    const poolingSelection = inventoryPoolingSelection();
    const canPoolSelected = poolingSelection.valid;
    const selectedPoolCount = poolingSelection.pools.length;
    const canSplitSelectedPool = Boolean(inventoryPoolSplitSelection());
    const canMoveSelected = selectedPoolCount > 0 || (selectedMoveCount > 0 && selectedMovableCount === selectedMoveCount);
    const activeFilterLabels = [invFilter.metal, invFilter.karat, invFilter.type, invFilter.status].filter(value => value !== 'All');
    const displayStock = inventoryDisplayRows(selectedDay.stock);
    const displayAvailable = displayStock.filter(item => item.status === 'Available' || item.status === 'For Refining');
    const rows = displayStock.filter(s => (invFilter.metal === 'All' || s.metal === invFilter.metal) &&
        (invFilter.karat === 'All' || s.karat === invFilter.karat) &&
        (invFilter.type === 'All' || s.itemType === invFilter.type) &&
        (invFilter.status === 'All' || s.status === invFilter.status) &&
        inventorySearchMatch(s)).sort((a, b) => {
        const comparison = inventoryTransactionSortKey(a).localeCompare(inventoryTransactionSortKey(b)) || a.date.localeCompare(b.date);
        return inventorySort === 'oldest' ? comparison : -comparison;
    });
    const dailyPurchaseSource = inventorySelectedDate === 'All' ? [] : selectedDay.purchases.filter(item => invFilter.metal === 'All' || item.metal === invFilter.metal);
    const dailyPurchaseTotals = purchaseTotalsByPurity(dailyPurchaseSource);
    const currentStock = inventoryDisplayRows(allActiveStock);
    const breakdownSource = currentStock.filter(item => invFilter.metal === 'All' || item.metal === invFilter.metal);
    const breakdownMap = new Map();
    breakdownSource.forEach(item => {
        const key = `${item.metal}|${item.karat}`, entry = breakdownMap.get(key) || { metal: item.metal, karat: item.karat, count: 0, weight: 0, cost: 0 };
        entry.count += 1;
        entry.weight += Number(item.currentWeight);
        entry.cost += Number(item.cost);
        breakdownMap.set(key, entry);
    });
    const metalOrder = ['Gold', 'Silver', 'Platinum'];
    const breakdown = Array.from(breakdownMap.values()).sort((a, b) => (metalOrder.indexOf(a.metal) - metalOrder.indexOf(b.metal)) || (gradeSortIndex(a.metal, a.karat) - gradeSortIndex(b.metal, b.karat)) || String(a.karat).localeCompare(String(b.karat)));
    const breakdownRows = invFilter.metal === 'All'
        ? metalOrder.flatMap(metal => { const entries = breakdown.filter(entry => entry.metal === metal); return entries.length ? [`<tr class="inventory-breakdown-metal-header inventory-breakdown-metal-header--${metal.toLowerCase()}"><th colspan="5">${metal}</th></tr>`, ...entries.map(entry => `<tr><td><span class="metal-tag ${entry.metal.toLowerCase()}">${entry.metal}</span></td><td>${esc(gradeLabel(entry.metal, entry.karat))}</td><td class="num">${entry.count}</td><td class="num">${fmtWeight(entry.weight)}</td><td class="num">${fmtMoney(entry.cost)}</td></tr>`)] : []; }).join('')
        : breakdown.map(entry => `<tr><td><span class="metal-tag ${entry.metal.toLowerCase()}">${entry.metal}</span></td><td>${esc(gradeLabel(entry.metal, entry.karat))}</td><td class="num">${entry.count}</td><td class="num">${fmtWeight(entry.weight)}</td><td class="num">${fmtMoney(entry.cost)}</td></tr>`).join('');
    const breakdownWeight = breakdownSource.reduce((sum, item) => sum + Number(item.currentWeight), 0);
    const breakdownCost = breakdownSource.reduce((sum, item) => sum + Number(item.cost), 0);
    const inRefiningIds = new Set(db.refiningBatches.filter(batch => batch.status === 'Open').flatMap(batch => batch.itemIds || []));
    const inRefiningCost = db.stock.filter(item => inRefiningIds.has(item.id) && Number(item.currentWeight) > 0 &&
        (invFilter.metal === 'All' || item.metal === invFilter.metal)).reduce((sum, item) => sum + Number(item.cost || 0), 0);
    const lowKaratGold = currentStock.filter(lowKaratGoldInventory);
    const lowKaratEligible = lowKaratGold.filter(categorizableInventory);
    const lowKaratWeight = lowKaratGold.reduce((sum, item) => sum + Number(item.currentWeight), 0);
    const selectedGradeCounts = new Map();
    selectedRecords.forEach(item => { const key = `${item.metal} ${gradeLabel(item.metal, item.karat)}`; selectedGradeCounts.set(key, (selectedGradeCounts.get(key) || 0) + 1); });
    return `
  <section class="block">
    <div class="page-head inventory-overview-head"><div><p class="eyebrow">Across all purchase dates</p><h2 class="block-title">Current Stock Overview</h2><p class="form-note">See the complete available inventory before opening the daily records.</p></div></div>
    <div class="inventory-metal-tabs"><strong>View inventory</strong>${['All', 'Gold', 'Silver', 'Platinum'].map(metal => `<button class="${invFilter.metal === metal ? 'active' : ''}" onclick="selectInventoryMetalCategory('${metal}')">${metal}</button>`).join('')}</div>
    <div class="stat-row inventory-overview-stats">
      <div class="stat"><div class="label">Current items</div><div class="value">${breakdownSource.length}</div><div class="sub">active records across all dates</div></div>
      <div class="stat"><div class="label">Total weight</div><div class="value">${fmtWeight(breakdownWeight)}</div><div class="sub">remaining current stock</div></div>
      <div class="stat"><div class="label">Total inventory cost</div><div class="value">${fmtMoney(breakdownCost)}</div><div class="sub">combined carrying cost</div><div class="sub inventory-refining-subtotal" title="Current cost of inputs in open refining batches">In Refining: <strong>${fmtMoney(inRefiningCost)}</strong></div></div>
      <div class="stat"><div class="label">Karat / purity groups</div><div class="value">${breakdown.length}</div><div class="sub">shown in the breakdown below</div></div>
    </div>
    ${(invFilter.metal === 'All' || invFilter.metal === 'Gold') && isAdmin() ? `<div class="low-karat-card"><div><span class="low-karat-label">Quick refining selection</span><strong>Low-karat Gold</strong><small>Below 18K · ${lowKaratGold.length} item${lowKaratGold.length === 1 ? '' : 's'} · ${fmtWeight(lowKaratWeight)} across all dates</small></div><button class="btn" onclick="selectAllLowKaratGold()" ${lowKaratEligible.length ? '' : 'disabled'}>Select all for refining (${lowKaratEligible.length})</button></div>` : ''}
    <div class="inventory-breakdown-card">
      <div class="inventory-breakdown-intro"><h2 class="block-title inventory-breakdown-heading">${invFilter.metal === 'All' ? 'All current stock by grade' : `${invFilter.metal} inventory by ${invFilter.metal === 'Gold' ? 'karat' : 'purity'}`}</h2><p class="form-note inventory-breakdown-caption">Totals below combine every active purchase date.</p></div>
      ${breakdown.length ? `<div class="table-wrap inventory-breakdown"><table><thead><tr><th>Metal</th><th>Karat / purity</th><th class="num-head">Items</th><th class="num-head">Total weight</th><th class="num-head">Total cost</th></tr></thead><tbody>${breakdownRows}</tbody></table></div><div class="inventory-breakdown-total"><span>${invFilter.metal === 'All' ? 'All current stock' : `${invFilter.metal} total`} · ${breakdownSource.length} item${breakdownSource.length === 1 ? '' : 's'} · ${fmtWeight(breakdownWeight)}</span><strong>${fmtMoney(breakdownCost)}</strong></div>`
        : `<div class="empty-note">No active ${invFilter.metal === 'All' ? 'inventory' : esc(invFilter.metal) + ' inventory'} remains.</div>`}
    </div>
    <p class="form-note inventory-history-note">For Liquidation items are shown only in the Liquidation view. Liquidated, refined, and sold items remain in reports and transaction history.</p>
  </section>

  <section class="block">
    <div class="page-head" style="margin-bottom:14px;"><div><p class="eyebrow">Complete stock or daily view</p><h2 class="block-title" style="margin:0;">Inventory records</h2><p class="form-note">Use All dates to see everything together, or choose a day for a focused view.</p></div><div class="form-actions" style="margin:0;"><button class="btn secondary small" onclick="changeInventoryWeek(-1)">Previous Monday–Sunday</button><button class="btn secondary small" onclick="changeInventoryWeek(1)">Next Monday–Sunday</button></div></div>
    <div class="inventory-today-totals"><div>${['All', 'Gold', 'Silver'].map(metal => `<button class="btn secondary small" onclick="showTodayInventoryTotals('${metal}')">Today's ${metal}</button>`).join('')}</div></div>
    <div class="inventory-days">
      <button class="inventory-day inventory-all-dates ${inventorySelectedDate === 'All' ? 'active' : ''}" onclick="selectAllInventoryDates()"><strong>All dates</strong><span>Complete current stock</span><small>${inventoryDisplayRows(allActiveStock).length} record${inventoryDisplayRows(allActiveStock).length === 1 ? '' : 's'}<br>${fmtWeight(inventoryDisplayRows(allActiveStock).filter(item => item.status === 'Available' || item.status === 'For Refining').reduce((sum, item) => sum + Number(item.currentWeight), 0))} available</small></button>
      ${dailyRows.map(day => `<button class="inventory-day ${day.date === inventorySelectedDate ? 'active' : ''}" onclick="selectInventoryDate('${day.date}')"><strong>${new Date(day.date + 'T00:00:00').toLocaleDateString('en-PH', { weekday: 'long' })}</strong><span>${fmtDate(day.date)}</span><small>${day.purchases.length} purchase${day.purchases.length === 1 ? '' : 's'}<br>${fmtWeight(day.purchases.reduce((sum, item) => sum + Number(item.netWeight || 0), 0))} bought</small></button>`).join('')}
    </div>
    ${inventorySelectedDate === 'All' ? `<div class="inventory-daily-prompt">Choose a day above, or use <strong>Today's totals</strong>, to view totals for every purity.</div>` : `<div id="inventory_daily_totals" class="inventory-daily-totals">
      <div class="inventory-daily-totals-head"><div><h2 class="block-title">Purchase totals by purity · ${fmtDate(selectedDay.date)}</h2><p class="form-note">${invFilter.metal === 'All' ? 'All metals' : esc(invFilter.metal)} purchased on this date.</p></div></div>
      ${dailyPurchaseTotals.length ? `<div class="table-wrap inventory-daily-purity-table"><table><thead><tr><th>Metal</th><th>Karat / purity</th><th class="num-head">Purchase lines</th><th class="num-head">Purchased weight</th><th class="num-head">Total payout</th><th class="num-head">Remaining weight</th></tr></thead><tbody>${dailyPurchaseTotals.map(entry => `<tr><td><span class="metal-tag ${entry.metal.toLowerCase()}">${entry.metal}</span></td><td><strong>${esc(gradeLabel(entry.metal, entry.karat))}</strong></td><td class="num">${entry.count}</td><td class="num">${fmtWeight(entry.purchasedWeight)}</td><td class="num">${fmtMoney(entry.payout)}</td><td class="num">${fmtWeight(entry.remainingWeight)}</td></tr>`).join('')}</tbody></table></div>` : `<div class="empty-note">No ${invFilter.metal === 'All' ? 'purchases' : esc(invFilter.metal) + ' purchases'} were recorded on this date.</div>`}
    </div>`}
    <h2 class="block-title">${inventorySelectedDate === 'All' ? 'All purchase dates' : `${new Date(selectedDay.date + 'T00:00:00').toLocaleDateString('en-PH', { weekday: 'long' })}, ${fmtDate(selectedDay.date)}`}</h2>
    <div class="stat-row">
      <div class="stat"><div class="label">Current stock records</div><div class="value">${displayStock.length}</div><div class="sub">pooled inventory is counted as one item</div></div>
      <div class="stat"><div class="label">Available stock lines</div><div class="value">${displayAvailable.length}</div><div class="sub">eligible for liquidation or refining</div></div>
      <div class="stat"><div class="label">Available weight</div><div class="value">${fmtWeight(displayAvailable.reduce((sum, item) => sum + Number(item.currentWeight), 0))}</div><div class="sub">remaining from ${inventorySelectedDate === 'All' ? 'all purchases' : "this date's purchases"}</div></div>
      <div class="stat"><div class="label">Remaining cost</div><div class="value">${fmtMoney(displayStock.reduce((sum, item) => sum + Number(item.cost), 0))}</div><div class="sub">carrying cost ${inventorySelectedDate === 'All' ? 'across all dates' : 'for this purchase date'}</div></div>
    </div>
  </section>

  <section class="block" id="inventory_stock_list">
    <div class="inventory-stock-head"><div><h2 class="block-title">Stock records</h2><p class="form-note">${inventorySearch ? `${rows.length} matching record${rows.length === 1 ? '' : 's'}` : activeFilterLabels.length ? `Showing: ${activeFilterLabels.map(esc).join(' · ')}` : 'Showing all records'} across ${inventoryDateLabel()}.</p></div><div class="inventory-stock-tools"><div class="field inventory-stock-search"><label for="inventory_stock_search">Search stock records</label><input id="inventory_stock_search" type="search" autocomplete="off" value="${esc(inventorySearch)}" placeholder="Customer, date, metal, karat, or status" oninput="updateInventorySearch(this.value)"></div><div class="field inventory-stock-sort"><label for="inventory_stock_sort">Transaction date</label><select id="inventory_stock_sort" onchange="updateInventorySort(this.value)"><option value="newest" ${inventorySort === 'newest' ? 'selected' : ''}>Newest to oldest</option><option value="oldest" ${inventorySort === 'oldest' ? 'selected' : ''}>Oldest to newest</option></select></div><button class="btn secondary small" onclick="openInventoryFilterModal()">Change filters</button></div></div>
    ${isAdmin() ? `<div class="inventory-action-panel"><div class="inventory-action-status"><strong>${percentagePool.length} eligible ${inventorySelectedDate === 'All' ? 'across all dates' : 'on this date'}</strong><span><span id="inventory_liq_count">${selectedMoveCount}</span> inventory item${selectedMoveCount === 1 ? '' : 's'} selected<span id="inventory_selected_pool_count">${selectedPoolCount ? ` · ${selectedPoolCount} pool${selectedPoolCount === 1 ? '' : 's'} selected` : ''}</span>${percentagePool.length ? '' : ' · change the filters'}</span>${selectedGradeCounts.size ? `<div class="inventory-selection-chips">${Array.from(selectedGradeCounts.entries()).map(([grade, count]) => `<span>${esc(grade)} · ${count}</span>`).join('')}</div>` : ''}</div><div class="inventory-action-buttons"><div class="inventory-selection-actions" role="group" aria-label="Select inventory"><button class="btn secondary small" onclick="selectAllVisibleInventory()">Select all shown</button><button class="btn secondary small" onclick="selectAllLowKaratGold()">Select low-karat Gold</button><button class="btn secondary small" id="inventory_clear_selected" onclick="clearInventorySelection()" ${selectedMoveCount || selectedPoolCount ? '' : 'disabled'}>Clear</button></div><div class="inventory-bulk-category" role="group" aria-label="Change category"><select id="inventory_bulk_status" aria-label="Category for selected inventory" onchange="inventoryBulkStatus=this.value">${['Available', 'For Refining', 'On Hold'].map(status => `<option ${inventoryBulkStatus === status ? 'selected' : ''}>${status}</option>`).join('')}</select><button class="btn secondary small" id="inventory_apply_category" onclick="categorizeCheckedInventory()" ${selectedMoveCount || selectedPoolCount ? '' : 'disabled'}>Apply category</button></div><div class="inventory-operation-actions" role="group" aria-label="Inventory actions"><button class="btn small" id="inventory_pool_selected" onclick="openManualInventoryPoolModal()" ${canPoolSelected ? '' : 'disabled'}>Pool</button><button class="btn secondary small" id="inventory_move_selected" onclick="moveCheckedInventoryToLiquidation()" ${canMoveSelected ? '' : 'disabled'}>Move selected to liquidation</button><button class="btn secondary small" onclick="openCombineLiquidationDateSelection()" ${hasMovableStock ? '' : 'disabled'}>Combine dates</button><button class="btn secondary small" data-inventory-selection-required onclick="prepareInventoryForRefining()" ${selectedMoveCount ? '' : 'disabled'}>Refine selected</button><button class="btn secondary small" id="inventory_split_pool" onclick="openSelectedInventoryPoolSplit()" ${canSplitSelectedPool ? '' : 'disabled'}>Split Pool</button><button class="btn secondary small" id="inventory_pool_undo" onclick="undoLastInventoryPool()" ${inventoryPoolSaving || !inventoryPoolUndo ? 'disabled' : ''}>${inventoryPoolUndoLabel()}</button></div></div></div>` : ''}
    ${tableOrEmpty(rows, s => `<tr>${isAdmin() ? `<td>${s.isInventoryPool ? `<input type="checkbox" data-inventory-pool-id="${s.inventoryPoolId}" aria-label="Select pooled inventory" onchange="toggleInventoryPoolSelection('${s.inventoryPoolId}',this.checked)" ${inventoryPoolRowSelection.has(s.inventoryPoolId) ? 'checked' : ''}>` : `<input type="checkbox" data-inventory-move-id="${s.id}" aria-label="Select ${esc(s.metal)} ${esc(s.karat)} from ${esc(s.customerName)}" onchange="toggleInventoryForLiquidation('${s.id}',this.checked)" ${inventoryMoveSelection.has(s.id) ? 'checked' : ''} ${categorizableInventory(s) ? '' : 'disabled'}>`}</td>` : ''}<td>${fmtDate(s.date)}</td><td>${s.isInventoryPool ? '' : esc(s.customerName)}</td><td><span class="metal-tag ${s.metal.toLowerCase()}">${s.metal}</span> ${esc(s.karat)}</td>
      <td>${esc(s.itemType)}</td><td class="num">${fmtWeight(s.currentWeight)}</td><td class="num">${fmtMoney(s.cost)}</td><td>${statusPill(s.status)}${s.isInventoryPool ? `<br><span class="form-note">${esc(s.inventoryPoolId)}</span>` : ''}</td><td>${s.isInventoryPool ? esc(s.remarks || '') : esc(s.remarks || '—')}</td>${isAdmin() ? `<td><div class="form-actions">${s.isInventoryPool ? `<button class="btn small" onclick="openPoolLiquidationModal('${s.inventoryPoolId}')">Liquidate</button><button class="btn secondary small" onclick="openInventoryPoolEdit('${s.inventoryPoolId}')">Edit</button>` : `${movableInventory(s) ? `<button class="btn secondary small" onclick="liquidateInventoryItem('${s.id}')">Liquidate</button>` : ''}${adminEditButton('Inventory', s.id)}`}</div></td>` : ''}</tr>`, [...(isAdmin() ? ['Select'] : []), 'Date', 'Customer', 'Metal / karat', 'Type', 'Current weight', 'Cost', 'Status', 'Remarks', ...(isAdmin() ? ['Actions'] : [])], `No stock matches this filter ${inventorySelectedDate === 'All' ? 'across all purchase dates' : `on ${fmtDate(selectedDay.date)}`}.`)}
  </section>
  `;
}
let editingInventoryPoolId = null;
function sharedPoolItemValue(items, key) {
    const values = Array.from(new Set(items.map(item => String(item[key] || ''))));
    return values.length === 1 ? values[0] : '';
}
function openInventoryPoolEdit(id) {
    const pool = db.inventoryPools.find(item => item.id === id);
    if (!pool || !adminEditGuard())
        return;
    const snapshot = inventoryPoolSnapshot(pool);
    if (!snapshot.items.length)
        return;
    editingInventoryPoolId = id;
    const composition = inventoryPoolComposition(snapshot.items), dates = snapshot.items.map(item => item.date).filter(Boolean).sort();
    const date = dates.at(-1) || String(pool.createdAt || '').slice(0, 10) || todayStr();
    const gradeKeys = composition.metal === 'Mixed' ? [] : Array.from(new Set([...(GRADES[composition.metal] || []), ...snapshot.items.map(item => item.karat).filter(Boolean)]));
    const mixedPurities = composition.metal !== 'Mixed' && composition.karat === 'Mixed';
    const customSelected = composition.metal !== 'Mixed' && customPurityFromKey(composition.karat) !== null && !(GRADES[composition.metal] || []).includes(composition.karat);
    const itemType = sharedPoolItemValue(snapshot.items, 'itemType') || 'Mixed';
    openAdminEditModal('Edit pooled inventory', `<div class="form-grid">
    <div class="field"><label>Date</label><input id="edit_pool_date" type="date" value="${esc(date)}"></div>
    <div class="field"><label>Classification</label><select id="edit_pool_status">${['Available', 'For Refining', 'On Hold'].map(status => `<option ${poolInventoryClassification(pool, snapshot) === status ? 'selected' : ''}>${status}</option>`).join('')}</select></div>
    <div class="field"><label for="edit_pool_karat">Karat / purity</label><select id="edit_pool_karat" onchange="togglePoolEditCustomPurity()" ${composition.metal === 'Mixed' ? 'disabled' : ''}>${composition.metal === 'Mixed' ? '<option value="Mixed" selected>Mixed metals / purities</option>' : `${mixedPurities ? '<option value="Mixed" selected>Mixed purities</option>' : ''}${gradeKeys.filter(key => (GRADES[composition.metal] || []).includes(key) || customPurityFromKey(key) === null).map(key => `<option value="${esc(key)}" ${!customSelected && key === composition.karat ? 'selected' : ''}>${esc(gradeLabel(composition.metal, key))}</option>`).join('')}<option value="__custom__" ${customSelected ? 'selected' : ''}>Custom purity (%)</option>`}</select></div>
    ${composition.metal === 'Mixed' ? '' : `<div class="field ${customSelected ? '' : 'is-hidden'}" id="edit_pool_custom_purity_field"><label for="edit_pool_custom_purity">Custom ${esc(composition.metal)} purity (%)</label><div class="custom-purity-input"><input id="edit_pool_custom_purity" type="number" min="0.01" max="100" step="0.01" value="${customSelected ? esc(customPurityFromKey(composition.karat)) : ''}" placeholder="Example: 38.5"><span>%</span></div><span class="form-note">Applies to the current purity of all items in this pool.</span></div>`}
    <div class="field"><label>Current weight (g)</label><input id="edit_pool_weight" type="number" min="0.01" step="0.01" value="${snapshot.weight}"><span class="hint">May be corrected upward or downward. Original purchase weights and costs stay unchanged.</span></div>
    <div class="field"><label>Remaining cost (PHP)</label><input id="edit_pool_cost" type="number" min="0" step="0.01" value="${snapshot.cost}"></div>
    <div class="field"><label>Payment method</label><input id="edit_pool_payment" value="${esc(sharedPoolItemValue(snapshot.items, 'paymentMethod'))}"></div>
    <div class="field"><label>Staff member</label><input id="edit_pool_staff" value="${esc(sharedPoolItemValue(snapshot.items, 'staff') || currentUser?.displayName || '')}"></div>
    <div class="field"><label>Item type</label><select id="edit_pool_type"><option ${itemType === 'Jewelry' ? 'selected' : ''}>Jewelry</option><option ${itemType === 'Scrap' ? 'selected' : ''}>Scrap</option>${itemType === 'Mixed' ? '<option selected>Mixed</option>' : ''}</select></div>
    <div class="field span-2"><label>Remarks</label><textarea id="edit_pool_remarks">${esc(pool.notes || '')}</textarea></div>
  </div><div class="form-actions" style="justify-content:flex-start;margin-top:10px;"><button type="button" class="btn secondary small" onclick="openInventoryPoolSplitModal('${esc(pool.id)}')">Split Pool</button><span class="form-note">Separate part of the pooled balance into a new pool.</span></div><p class="form-note">Changes apply to the pooled balance while every original inventory record remains traceable.</p>
  <section style="margin-top:20px;padding-top:16px;border-top:2px solid var(--line);">${composition.metal !== 'Mixed' && composition.karat !== 'Mixed' ? `<h3>Pool item</h3><div class="move-confirmation-summary"><div><span>Item</span><strong>${esc(composition.metal)} ${esc(gradeLabel(composition.metal, composition.karat))}</strong></div><div><span>Items</span><strong>1</strong></div><div><span>Weight</span><strong>${fmtWeight(snapshot.weight)}</strong></div><div><span>Cost</span><strong>${fmtMoney(snapshot.cost)}</strong></div></div>` : ''}<details><summary>Original component items · ${snapshot.items.length}</summary><div class="table-wrap"><table><thead><tr><th>Purchase item</th><th>Purity</th><th>Current weight</th><th>Cost</th></tr></thead><tbody>${snapshot.items.map(item => `<tr><td>${esc(item.id)}</td><td>${esc(gradeLabel(item.metal, item.karat))}</td><td>${fmtWeight(item.currentWeight)}</td><td>${fmtMoneyExact(item.cost)}</td></tr>`).join('')}</tbody></table></div></details></section>`, 'saveInventoryPoolEdit');
}
function togglePoolEditCustomPurity() {
    const custom = val('edit_pool_karat') === '__custom__';
    document.getElementById('edit_pool_custom_purity_field')?.classList.toggle('is-hidden', !custom);
    if (custom)
        document.getElementById('edit_pool_custom_purity')?.focus();
}
function preserveDissolvedPoolReferences(pool) {
    const poolId = pool.id;
    const preserve = record => {
        if (record.poolId === poolId) {
            record.originalPoolId = record.originalPoolId || poolId;
            record.originalPoolName = record.originalPoolName || pool.name || '';
            delete record.poolId;
        }
        if (Array.isArray(record.poolIds)) {
            record.poolIds = record.poolIds.filter(id => id !== poolId);
            if (!record.poolIds.length)
                delete record.poolIds;
        }
        (record.lines || []).forEach(line => { if (line.sourcePoolId === poolId) {
            line.originalSourcePoolId = line.originalSourcePoolId || poolId;
            delete line.sourcePoolId;
        } });
    };
    (db.liquidationBatches || []).forEach(preserve);
    (db.liquidations || []).forEach(preserve);
}
function detachInventoryPoolItems(pool, itemIds) {
    const selectedIds = new Set(itemIds || []), poolIds = new Set(pool?.itemIds || []);
    if (!pool || !selectedIds.size || Array.from(selectedIds).some(id => !poolIds.has(id)))
        return false;
    const remainingIds = (pool.itemIds || []).filter(id => !selectedIds.has(id));
    const selectedItems = inventoryPoolItems(pool).filter(item => selectedIds.has(item.id));
    if (selectedItems.length !== selectedIds.size)
        return false;
    selectedItems.forEach(item => { delete item.inventoryPoolId; delete item.liquidationBatchId; if (Number(item.currentWeight) > 0)
        item.status = 'Available'; });
    if (!remainingIds.length) {
        preserveDissolvedPoolReferences(pool);
        db.inventoryPools = db.inventoryPools.filter(record => record.id !== pool.id);
        return true;
    }
    pool.itemIds = remainingIds;
    const originalById = new Map((pool.originalItems || []).map(item => [item.itemId, item]));
    pool.originalItems = (pool.originalItems || []).filter(item => !selectedIds.has(item.itemId));
    const remainingItems = inventoryPoolItems(pool);
    pool.originalWeight = roundWeight(remainingItems.reduce((sum, item) => sum + Number(originalById.get(item.id)?.originalWeight ?? item.netWeight ?? item.currentWeight), 0));
    pool.originalCost = roundMoney(remainingItems.reduce((sum, item) => sum + Number(originalById.get(item.id)?.originalCost ?? item.payout ?? item.cost), 0));
    const composition = inventoryPoolComposition(remainingItems);
    pool.metal = composition.metal;
    pool.karat = composition.karat;
    pool.updatedAt = new Date().toISOString();
    syncInventoryPool(pool);
    return true;
}
async function returnSelectedPoolItemsToInventory(entirePool = false) {
    if (!adminEditGuard())
        return;
    const pool = db.inventoryPools.find(item => item.id === editingInventoryPoolId);
    if (!pool)
        return;
    if (entirePool) {
        const beforeState = JSON.parse(JSON.stringify(db));
        setInventoryPoolClassification(pool, 'Available');
        if (!await saveDB()) {
            db = beforeState;
            render();
            toast('The pool was not returned to Inventory');
            return;
        }
        editingInventoryPoolId = null;
        closeAdminEditModal();
        render();
        toast(`${pool.id} returned as one pooled inventory record`);
        return;
    }
    const ids = Array.from(document.querySelectorAll?.('[data-pool-return-item-id]:checked') || []).map(input => input.dataset.poolReturnItemId).filter(Boolean);
    if (!ids.length) {
        toast('Select at least one pool item to return');
        return;
    }
    const beforeState = JSON.parse(JSON.stringify(db));
    if (!detachInventoryPoolItems(pool, ids)) {
        toast('The selected pool items could not be returned');
        return;
    }
    const poolDeleted = !db.inventoryPools.some(record => record.id === pool.id);
    if (!await saveDB()) {
        db = beforeState;
        render();
        toast('The selected items were not returned to Inventory');
        return;
    }
    editingInventoryPoolId = null;
    closeAdminEditModal();
    render();
    toast(poolDeleted ? `${pool.id} deleted; ${ids.length} ${ids.length === 1 ? 'item' : 'items'} returned to Inventory` : `${ids.length} ${ids.length === 1 ? 'item' : 'items'} returned to Available Inventory`);
}
function distributePoolWeight(items, targetWeight) {
    const currentTotal = items.reduce((sum, item) => sum + Number(item.currentWeight || 0), 0);
    if (targetWeight <= currentTotal && currentTotal > 0) {
        let assigned = 0;
        const positive = items.filter(item => Number(item.currentWeight || 0) > 0);
        positive.forEach((item, index) => { item.currentWeight = index === positive.length - 1 ? roundWeight(targetWeight - assigned) : roundWeight(targetWeight * (Number(item.currentWeight) / currentTotal)); assigned = roundWeight(assigned + item.currentWeight); });
        items.filter(item => !positive.includes(item)).forEach(item => { item.currentWeight = 0; });
        return;
    }
    const increase = roundWeight(targetWeight - currentTotal), eligible = items.filter(item => Number(item.currentWeight || 0) > 0);
    const recipients = eligible.length ? eligible : items;
    let assigned = 0;
    recipients.forEach((item, index) => { const basis = eligible.length ? Number(item.currentWeight || 0) : Number(item.netWeight || 0); const totalBasis = recipients.reduce((sum, entry) => sum + (eligible.length ? Number(entry.currentWeight || 0) : Number(entry.netWeight || 0)), 0); const addition = index === recipients.length - 1 ? roundWeight(increase - assigned) : roundWeight(totalBasis ? increase * (basis / totalBasis) : increase / recipients.length); item.currentWeight = roundWeight(Number(item.currentWeight || 0) + addition); assigned = roundWeight(assigned + addition); });
}
function distributePoolCost(items, targetCost) {
    const positive = items.filter(item => Number(item.currentWeight || 0) > 0), currentCost = positive.reduce((sum, item) => sum + Number(item.cost || 0), 0), weight = positive.reduce((sum, item) => sum + Number(item.currentWeight || 0), 0);
    let assigned = 0;
    items.filter(item => !positive.includes(item)).forEach(item => { item.cost = 0; });
    positive.forEach((item, index) => { const share = currentCost > 0 ? Number(item.cost || 0) / currentCost : Number(item.currentWeight || 0) / weight; item.cost = index === positive.length - 1 ? roundMoney(targetCost - assigned) : roundMoney(targetCost * share); assigned = roundMoney(assigned + item.cost); });
}
function applyInventoryPoolCostEdit(pool, targetCost) {
    const normalizedCost = roundMoney(targetCost);
    distributePoolCost(inventoryPoolItems(pool), normalizedCost);
    pool.originalCost = Math.max(Number(pool.originalCost || 0), normalizedCost);
}
async function saveInventoryPoolEdit() {
    if (!adminEditGuard())
        return;
    const pool = db.inventoryPools.find(item => item.id === editingInventoryPoolId);
    if (!pool)
        return;
    const items = inventoryPoolItems(pool), targetWeight = Number(val('edit_pool_weight')), targetCost = Number(val('edit_pool_cost'));
    if (!val('edit_pool_date')) {
        toast('Date is required');
        return;
    }
    if (!Number.isFinite(targetWeight) || targetWeight <= 0) {
        toast('Enter a valid positive current weight');
        return;
    }
    if (!Number.isFinite(targetCost) || targetCost < 0) {
        toast('Enter a valid remaining cost');
        return;
    }
    const currentComposition = inventoryPoolComposition(items), selectedKarat = val('edit_pool_karat');
    const customPercentage = Number(val('edit_pool_custom_purity'));
    const karat = selectedKarat === '__custom__' ? customPurityGradeKey(customPercentage) : selectedKarat;
    if (currentComposition.metal === 'Mixed' && selectedKarat !== 'Mixed') {
        toast('Edit purity only within a single-metal pool');
        return;
    }
    if (selectedKarat === '__custom__' && (!Number.isFinite(customPercentage) || customPercentage < 0.01 || customPercentage > 100)) {
        toast('Enter a custom purity between 0.01% and 100%');
        return;
    }
    const validKarat = karat === 'Mixed' ? currentComposition.karat === 'Mixed' : (GRADES[currentComposition.metal] || []).includes(karat) || customPurityFromKey(karat) !== null || items.some(item => item.karat === karat);
    if (!karat || !validKarat) {
        toast('Choose a valid karat or custom purity');
        return;
    }
    const beforeState = JSON.parse(JSON.stringify(db)), status = val('edit_pool_status'), itemType = val('edit_pool_type');
    distributePoolWeight(items, roundWeight(targetWeight));
    pool.weightAdjustment = Math.max(Number(pool.weightAdjustment || 0), roundWeight(Math.max(0, targetWeight - Number(pool.originalWeight || 0))));
    items.forEach(item => { item.inventoryWeightAdjustment = Math.max(Number(item.inventoryWeightAdjustment || 0), roundWeight(Math.max(0, Number(item.currentWeight || 0) - Number(item.netWeight || 0)))); });
    applyInventoryPoolCostEdit(pool, targetCost);
    items.forEach(item => { item.date = val('edit_pool_date'); item.paymentMethod = val('edit_pool_payment').trim(); item.staff = val('edit_pool_staff').trim(); if (itemType !== 'Mixed')
        item.itemType = itemType; if (karat && karat !== 'Mixed')
        item.karat = karat; });
    if (!setInventoryPoolClassification(pool, status)) {
        toast('Choose a valid classification');
        return;
    }
    pool.notes = val('edit_pool_remarks').trim();
    pool.updatedAt = new Date().toISOString();
    const composition = inventoryPoolComposition(items);
    pool.metal = composition.metal;
    pool.karat = composition.karat;
    syncInventoryPool(pool);
    if (!await saveDB()) {
        db = beforeState;
        render();
        toast('The pooled inventory was not updated');
        return;
    }
    editingInventoryPoolId = null;
    closeAdminEditModal();
    render();
    toast('Pooled inventory updated');
}
function openInventoryPoolSplitModal(id) {
    if (!adminEditGuard())
        return;
    const pool = db.inventoryPools.find(record => record.id === id), snapshot = pool && inventoryPoolSnapshot(pool);
    if (!pool || !snapshot?.weight) {
        toast('Only a pool with a remaining balance can be split');
        return;
    }
    if (snapshot.weight <= 0.01) {
        toast('The pool is too small to split');
        return;
    }
    inventorySplitCostOverridden = false;
    document.getElementById('inventory_pool_split_modal')?.remove();
    const modal = document.createElement('div');
    modal.id = 'inventory_pool_split_modal';
    modal.dataset.poolId = id;
    modal.className = 'modal-backdrop';
    modal.innerHTML = `<form class="summary-modal" onsubmit="confirmInventoryPoolSplit(event)" role="dialog" aria-modal="true" aria-labelledby="inventory_pool_split_title">
    <div class="summary-modal-head"><div><div class="eyebrow">Administrator pool action</div><h2 id="inventory_pool_split_title">Split pool</h2></div><button type="button" class="modal-close" onclick="closeInventoryPoolSplitModal()" aria-label="Close">×</button></div>
    <p class="form-note" style="margin:16px 0;">Separate part of the current pool into a new pool. The original purchase history stays unchanged.</p>
    <div class="move-confirmation-summary"><div><span>Current pool weight</span><strong>${fmtWeight(snapshot.weight)}</strong></div><div><span>Remaining cost</span><strong>${fmtMoneyExact(snapshot.cost)}</strong></div></div>
    <div class="form-grid"><div class="field"><label for="inventory_pool_split_weight">Quantity to split</label><input id="inventory_pool_split_weight" data-unit="g" type="number" inputmode="decimal" min="0.01" max="${roundWeight(Number(snapshot.weight) - 0.01)}" step="0.01" required value="${roundWeight(Number(snapshot.weight) / 2)}" oninput="updateInventoryPoolSplitCostPreview()"><span class="hint">The original pool keeps the remaining weight.</span></div><div class="field"><label for="inventory_pool_split_unit">Unit</label><select id="inventory_pool_split_unit" onchange="changeInventoryPoolSplitUnit()"><option value="g">g</option><option value="kg">kg</option></select></div><div class="field"><label for="inventory_pool_split_cost">Cost of split pool (PHP)</label><input id="inventory_pool_split_cost" type="text" inputmode="decimal" required value="${formatSplitMoneyInput(Number(snapshot.cost || 0) * 0.5)}" oninput="updateSplitCostPair(this)" onblur="formatSplitMoneyInputElement(this)"></div><div class="field"><label for="inventory_pool_split_remaining_cost">Cost kept on original pool (PHP)</label><input id="inventory_pool_split_remaining_cost" type="text" inputmode="decimal" required value="${formatSplitMoneyInput(Number(snapshot.cost || 0) * 0.5)}" oninput="updateSplitCostPair(this)" onblur="formatSplitMoneyInputElement(this)"></div></div><span class="hint">Edit either cost and the other one will auto-fill so both costs always equal ${fmtMoneyExact(snapshot.cost)}.</span>
    <div class="form-actions"><button type="button" class="btn secondary" onclick="closeInventoryPoolSplitModal()">Cancel</button><button type="submit" class="btn">Split Pool</button></div>
  </form>`;
    modal.addEventListener('click', event => { if (event.target === modal && !inventoryPoolSaving)
        closeInventoryPoolSplitModal(); });
    document.body.appendChild(modal);
    document.getElementById('inventory_pool_split_weight')?.focus();
}
function inventoryPoolSplitWeight() {
    const unit = document.getElementById('inventory_pool_split_unit')?.value || 'g';
    if (unit !== 'g' && unit !== 'kg')
        return NaN;
    return roundWeight(Number(document.getElementById('inventory_pool_split_weight')?.value) * (unit === 'kg' ? 1000 : 1));
}
function changeInventoryPoolSplitUnit() {
    const input = document.getElementById('inventory_pool_split_weight'), unit = document.getElementById('inventory_pool_split_unit')?.value;
    if (!input || !['g', 'kg'].includes(unit))
        return;
    const grams = Number(input.value) * (input.dataset.unit === 'kg' ? 1000 : 1), scale = unit === 'kg' ? 1000 : 1;
    const poolId = document.getElementById('inventory_pool_split_modal')?.dataset?.poolId || editingInventoryPoolId;
    const pool = db.inventoryPools.find(record => record.id === poolId);
    if (input.value !== '' && Number.isFinite(grams))
        input.value = String(Number((grams / scale).toFixed(unit === 'kg' ? 5 : 2)));
    input.dataset.unit = unit;
    input.step = unit === 'kg' ? '0.00001' : '0.01';
    input.min = input.step;
    if (pool)
        input.max = String(roundWeight(inventoryPoolSnapshot(pool).weight - 0.01) / scale);
    updateInventoryPoolSplitCostPreview();
}
function closeInventoryPoolSplitModal() { document.getElementById('inventory_pool_split_modal')?.remove(); }
function splitInventoryPool(pool, splitWeight, customSplitCost, customRemainderCost) {
    const snapshot = inventoryPoolSnapshot(pool), current = roundWeight(snapshot.weight), amount = roundWeight(splitWeight);
    if (!pool || !Number.isFinite(amount) || amount <= 0 || amount >= current)
        return null;
    const originalCost = roundMoney(Number(snapshot.cost || 0)), automaticSplitCost = roundMoney(originalCost * (amount / current));
    const splitCost = customSplitCost === undefined ? automaticSplitCost : roundMoney(Number(customSplitCost));
    const remainderCost = customRemainderCost === undefined ? roundMoney(originalCost - splitCost) : roundMoney(Number(customRemainderCost));
    if (!Number.isFinite(splitCost) || !Number.isFinite(remainderCost) || splitCost < 0 || remainderCost < 0 || Math.abs(splitCost + remainderCost - originalCost) > 0.01)
        return null;
    const newPoolId = nextSequenceId('POOL', db.inventoryPools);
    let assignedWeight = 0, assignedCost = 0;
    const splitItems = [];
    const positive = snapshot.items.filter(item => Number(item.currentWeight || 0) > 0);
    const sourceCost = positive.reduce((sum, item) => sum + Number(item.cost || 0), 0);
    positive.forEach((item, index) => {
        const itemWeight = Number(item.currentWeight || 0), portion = index === positive.length - 1 ? roundWeight(amount - assignedWeight) : roundWeight(amount * (itemWeight / current));
        if (portion <= 0)
            return;
        const itemCost = index === positive.length - 1 ? roundMoney(splitCost - assignedCost) : roundMoney(sourceCost > 0 ? splitCost * (Number(item.cost || 0) / sourceCost) : splitCost * (portion / current));
        assignedWeight = roundWeight(assignedWeight + portion);
        assignedCost = roundMoney(assignedCost + itemCost);
        const sourceAdjustment = Number(item.inventoryWeightAdjustment || 0), splitAdjustment = itemWeight > 0 ? roundWeight(sourceAdjustment * (portion / itemWeight)) : 0;
        item.currentWeight = roundWeight(itemWeight - portion);
        item.cost = roundMoney(Number(item.cost || 0) - itemCost);
        item.inventoryWeightAdjustment = roundWeight(Math.max(0, sourceAdjustment - splitAdjustment));
        splitItems.push({ ...item, id: uid('stk'), netWeight: portion, currentWeight: portion, inventoryWeightAdjustment: splitAdjustment, cost: itemCost, payout: itemCost, inventorySplitFromId: item.id, inventorySplitAt: new Date().toISOString(), inventoryPoolId: newPoolId, remarks: item.remarks ? `${item.remarks} · Split pool` : 'Split pool' });
    });
    if (!splitItems.length || assignedWeight !== amount)
        return null;
    const composition = inventoryPoolComposition(splitItems), poolStatus = poolInventoryClassification(pool, snapshot), createdAt = new Date().toISOString();
    const splitAdjustment = roundWeight(splitItems.reduce((sum, item) => sum + Number(item.inventoryWeightAdjustment || 0), 0));
    const newPool = { id: newPoolId, name: `${pool.name || composition.label + ' pool'} split`, metal: composition.metal, karat: composition.karat, itemIds: splitItems.map(item => item.id), originalItems: splitItems.map(item => ({ itemId: item.id, originalWeight: item.netWeight, originalCost: item.cost, statusAtPooling: item.status })), originalWeight: amount, weightAdjustment: splitAdjustment, originalCost: splitCost, remainingWeight: amount, remainingCost: splitCost, onHold: poolStatus === 'On Hold', inventoryStatus: poolStatus === 'For Refining' ? 'For Refining' : 'Available', notes: pool.notes || '', createdAt, createdBy: currentUser?.displayName || '' };
    splitItems.forEach(item => { item.status = poolStatus === 'On Hold' ? 'On Hold' : poolStatus === 'For Refining' ? 'For Refining' : 'Available'; });
    db.stock.push(...splitItems);
    db.inventoryPools.push(newPool);
    syncInventoryPool(pool);
    syncInventoryPool(newPool);
    return { pool: newPool, items: splitItems };
}
async function confirmInventoryPoolSplit(event) { event?.preventDefault(); return withInventoryPoolSaving(() => confirmInventoryPoolSplitNow()); }
async function confirmInventoryPoolSplitNow(event) {
    event?.preventDefault();
    if (!adminEditGuard())
        return;
    const poolId = document.getElementById('inventory_pool_split_modal')?.dataset?.poolId || editingInventoryPoolId;
    const pool = db.inventoryPools.find(record => record.id === poolId);
    if (!pool) {
        closeInventoryPoolSplitModal();
        return;
    }
    const splitCost = Number(String(document.getElementById('inventory_pool_split_cost')?.value || '').replace(/,/g, '')), remainingCost = Number(String(document.getElementById('inventory_pool_split_remaining_cost')?.value || '').replace(/,/g, ''));
    const beforeState = snapshotInventoryPoolOperation([], [pool.id]), result = splitInventoryPool(pool, inventoryPoolSplitWeight(), splitCost, remainingCost);
    if (!result) {
        db = beforeState;
        toast('Enter a valid weight and make sure both costs add up to the original pool cost');
        return;
    }
    if (!await saveInventoryPoolChanges(beforeState)) {
        db = beforeState;
        render();
        toast('The pool was not split');
        return;
    }
    closeInventoryPoolSplitModal();
    closeAdminEditModal();
    editingInventoryPoolId = null;
    render();
    toast(`${fmtWeight(result.pool.remainingWeight)} kept in the new split pool`);
}
let editingInventoryId = null;
function openInventoryEdit(id) {
    const item = db.stock.find(s => s.id === id);
    if (!item || !adminEditGuard())
        return;
    if (item.inventoryPoolId)
        return;
    editingInventoryId = id;
    const statuses = ['Available', 'For Refining', 'On Hold', 'Liquidated', 'Refined', 'Sold'];
    const gradeKeys = Array.from(new Set([...(GRADES[item.metal] || []), item.karat].filter(Boolean)));
    const customSelected = customPurityFromKey(item.karat) !== null;
    openAdminEditModal('Edit purchase / inventory record', `<div class="form-grid">
    <div class="field"><label>Date</label><input id="edit_inventory_date" type="date" value="${esc(item.date || todayStr())}"></div>
    <div class="field"><label>Classification</label><select id="edit_inventory_status">${statuses.map(status => `<option ${item.status === status ? 'selected' : ''}>${status}</option>`).join('')}</select></div>
    <div class="field"><label>Karat / purity</label><select id="edit_inventory_karat" onchange="toggleInventoryEditCustomPurity()">${gradeKeys.filter(key => customPurityFromKey(key) === null).map(key => `<option value="${esc(key)}" ${!customSelected && item.karat === key ? 'selected' : ''}>${esc(gradeLabel(item.metal, key))}</option>`).join('')}<option value="__custom__" ${customSelected ? 'selected' : ''}>Custom purity (%)</option></select></div>
    <div class="field ${customSelected ? '' : 'is-hidden'}" id="edit_inventory_custom_purity_field"><label for="edit_inventory_custom_purity">Custom ${esc(item.metal)} purity (%)</label><div class="custom-purity-input"><input id="edit_inventory_custom_purity" type="number" min="0.01" max="100" step="0.01" value="${customSelected ? esc(customPurityFromKey(item.karat)) : ''}" placeholder="Example: 90"><span>%</span></div></div>
    <div class="field"><label>Current weight (g)</label><input id="edit_inventory_weight" type="number" min="0" step="0.01" value="${Number(item.currentWeight)}"><span class="hint">May be corrected upward or downward. The original purchase weight and price stay unchanged.</span></div>
    <div class="field"><label>Remaining cost (PHP)</label><input id="edit_inventory_cost" type="number" min="0" step="0.01" value="${Number(item.cost)}"></div>
    <div class="field"><label>Payment method</label><input id="edit_inventory_payment" value="${esc(item.paymentMethod || '')}"></div>
    <div class="field"><label>Staff member</label><input id="edit_inventory_staff" value="${esc(item.staff || '')}"></div>
    <div class="field"><label>Item type</label><select id="edit_inventory_type"><option ${item.itemType === 'Jewelry' ? 'selected' : ''}>Jewelry</option><option ${item.itemType === 'Scrap' ? 'selected' : ''}>Scrap</option></select></div>
    <div class="field span-2"><label>Remarks</label><textarea id="edit_inventory_remarks">${esc(item.remarks || '')}</textarea></div>
    <div class="form-actions" style="justify-content:flex-start;margin-top:10px;"><button type="button" class="btn secondary small" onclick="openInventorySplitModal('${esc(item.id)}')">Split inventory</button><span class="form-note">Separate part of the current weight into a new inventory record.</span></div>
  </div><p class="form-note">An Administrator can correct the current inventory weight in either direction. Original metal, purchase weight, rate, and payout remain locked; the existing remaining cost is not recalculated from the weight.</p>`, 'saveInventoryEdit', isPurchaseRecord(item) ? 'reverseInventoryPurchase' : 'deleteInventoryRecord');
}
function toggleInventoryEditCustomPurity() {
    const custom = val('edit_inventory_karat') === '__custom__';
    document.getElementById('edit_inventory_custom_purity_field')?.classList.toggle('is-hidden', !custom);
    if (custom)
        document.getElementById('edit_inventory_custom_purity')?.focus();
}
function openInventorySplitModal(id) {
    if (!adminEditGuard())
        return;
    const item = db.stock.find(record => record.id === id);
    if (!item || item.inventoryPoolId) {
        toast('Pooled inventory must be split from the pool editor');
        return;
    }
    if (Number(item.currentWeight) <= 0) {
        toast('Only inventory with a remaining weight can be split');
        return;
    }
    inventorySplitCostOverridden = false;
    document.getElementById('inventory_split_modal')?.remove();
    const modal = document.createElement('div');
    modal.id = 'inventory_split_modal';
    modal.className = 'modal-backdrop';
    modal.innerHTML = `<form class="summary-modal" onsubmit="confirmInventorySplit(event)" role="dialog" aria-modal="true" aria-labelledby="inventory_split_title">
    <div class="summary-modal-head"><div><div class="eyebrow">Administrator inventory action</div><h2 id="inventory_split_title">Split inventory</h2></div><button type="button" class="modal-close" onclick="closeInventorySplitModal()" aria-label="Close">×</button></div>
    <p class="form-note" style="margin:16px 0;">Separate part of the current balance into a new record. Costs update with the grams until you edit a cost.</p>
    <div class="move-confirmation-summary"><div><span>Current weight</span><strong>${fmtWeight(item.currentWeight)}</strong></div><div><span>Remaining cost</span><strong>${fmtMoneyExact(item.cost)}</strong></div></div>
    <div class="form-grid"><div class="field"><label for="inventory_split_weight">Weight to split (g)</label><input id="inventory_split_weight" type="number" min="0.01" max="${Number(item.currentWeight)}" step="0.01" required value="${roundWeight(Number(item.currentWeight) / 2)}" oninput="updateInventorySplitCostPreview()"><span class="hint">The original record keeps the remaining grams.</span></div><div class="field"><label for="inventory_split_cost">Cost of split record (PHP)</label><input id="inventory_split_cost" type="text" inputmode="decimal" required value="${formatSplitMoneyInput(Number(item.cost || 0) * 0.5)}" oninput="updateSplitCostPair(this)" onblur="formatSplitMoneyInputElement(this)"></div><div class="field"><label for="inventory_split_remaining_cost">Cost kept on original (PHP)</label><input id="inventory_split_remaining_cost" type="text" inputmode="decimal" required value="${formatSplitMoneyInput(Number(item.cost || 0) * 0.5)}" oninput="updateSplitCostPair(this)" onblur="formatSplitMoneyInputElement(this)"></div></div><span class="hint">Edit either cost and the other one will auto-fill so both costs always equal ${fmtMoneyExact(item.cost)}.</span>
    <div class="form-actions"><button type="button" class="btn secondary" onclick="closeInventorySplitModal()">Cancel</button><button type="submit" class="btn">Split inventory</button></div>
  </form>`;
    modal.addEventListener('click', event => { if (event.target === modal)
        closeInventorySplitModal(); });
    document.body.appendChild(modal);
    document.getElementById('inventory_split_weight')?.focus();
}
function closeInventorySplitModal() { document.getElementById('inventory_split_modal')?.remove(); }
let inventorySplitCostOverridden = false;
function markInventorySplitCostOverride() { inventorySplitCostOverridden = true; }
function formatSplitMoneyInput(value) {
    const numeric = Number(String(value ?? '').replace(/,/g, ''));
    return Number.isFinite(numeric) ? numeric.toLocaleString('en-PH', { minimumFractionDigits: 0, maximumFractionDigits: 2 }) : '';
}
function formatSplitMoneyInputElement(input) { if (input)
    input.value = formatSplitMoneyInput(input.value); }
function updateSplitCostPair(changedInput) {
    const modal = changedInput?.closest?.('.modal-backdrop'), splitInput = document.getElementById('inventory_pool_split_cost') || document.getElementById('inventory_split_cost'), remainingInput = document.getElementById('inventory_pool_split_remaining_cost') || document.getElementById('inventory_split_remaining_cost');
    if (!modal || !changedInput || !splitInput || !remainingInput)
        return;
    const poolId = modal.dataset?.poolId, item = editingInventoryId && db.stock.find(record => record.id === editingInventoryId), pool = poolId && db.inventoryPools.find(record => record.id === poolId), total = pool ? inventoryPoolSnapshot(pool).cost : Number(item?.cost || 0), changed = Number(String(changedInput.value || '').replace(/,/g, ''));
    if (!Number.isFinite(changed) || changed < 0)
        return;
    inventorySplitCostOverridden = true;
    if (changedInput === splitInput)
        remainingInput.value = formatSplitMoneyInput(roundMoney(total - changed));
    else
        splitInput.value = formatSplitMoneyInput(roundMoney(total - changed));
}
function updateInventorySplitCostPreview() {
    if (inventorySplitCostOverridden)
        return;
    const item = db.stock.find(record => record.id === editingInventoryId), weight = Number(item?.currentWeight || 0), amount = Number(document.getElementById('inventory_split_weight')?.value || 0);
    if (!item || !weight || !Number.isFinite(amount) || amount <= 0 || amount >= weight)
        return;
    const splitCost = roundMoney(Number(item.cost || 0) * (amount / weight));
    const splitInput = document.getElementById('inventory_split_cost'), remainingInput = document.getElementById('inventory_split_remaining_cost');
    if (splitInput)
        splitInput.value = formatSplitMoneyInput(splitCost);
    if (remainingInput)
        remainingInput.value = formatSplitMoneyInput(roundMoney(Number(item.cost || 0) - splitCost));
}
function updateInventoryPoolSplitCostPreview() {
    if (inventorySplitCostOverridden)
        return;
    const modal = document.getElementById('inventory_pool_split_modal'), poolId = modal?.dataset?.poolId || editingInventoryPoolId, pool = poolId && db.inventoryPools.find(record => record.id === poolId), snapshot = pool && inventoryPoolSnapshot(pool), amount = inventoryPoolSplitWeight();
    if (!snapshot?.weight || !Number.isFinite(amount) || amount <= 0 || amount >= snapshot.weight)
        return;
    const splitCost = roundMoney(Number(snapshot.cost || 0) * (amount / Number(snapshot.weight))), splitInput = document.getElementById('inventory_pool_split_cost'), remainingInput = document.getElementById('inventory_pool_split_remaining_cost');
    if (splitInput)
        splitInput.value = formatSplitMoneyInput(splitCost);
    if (remainingInput)
        remainingInput.value = formatSplitMoneyInput(roundMoney(Number(snapshot.cost || 0) - splitCost));
}
function splitInventoryRecord(item, splitWeight, customSplitCost, customRemainderCost) {
    const current = roundWeight(item?.currentWeight), amount = roundWeight(splitWeight);
    if (!item || item.inventoryPoolId || !Number.isFinite(amount) || amount <= 0 || amount >= current)
        return null;
    const originalCost = roundMoney(Number(item.cost || 0)), automaticSplitCost = roundMoney(originalCost * (amount / current));
    const splitCost = customSplitCost === undefined ? automaticSplitCost : roundMoney(Number(customSplitCost));
    const remainderCost = customRemainderCost === undefined ? roundMoney(originalCost - splitCost) : roundMoney(Number(customRemainderCost));
    if (!Number.isFinite(splitCost) || !Number.isFinite(remainderCost) || splitCost < 0 || remainderCost < 0 || Math.abs(splitCost + remainderCost - originalCost) > 0.01)
        return null;
    item.currentWeight = roundWeight(current - amount);
    item.cost = remainderCost;
    return { ...item, id: uid('stk'), netWeight: amount, currentWeight: amount, cost: splitCost, payout: splitCost, inventorySplitFromId: item.id, inventorySplitAt: new Date().toISOString(), remarks: item.remarks ? `${item.remarks} · Split inventory` : 'Split inventory' };
}
async function confirmInventorySplit(event) {
    event?.preventDefault();
    if (!adminEditGuard())
        return;
    const modal = document.getElementById('inventory_split_modal');
    const input = document.getElementById('inventory_split_weight');
    const item = db.stock.find(record => record.id === editingInventoryId);
    if (!item) {
        closeInventorySplitModal();
        return;
    }
    const splitCost = Number(String(document.getElementById('inventory_split_cost')?.value || '').replace(/,/g, '')), remainingCost = Number(String(document.getElementById('inventory_split_remaining_cost')?.value || '').replace(/,/g, ''));
    const beforeState = JSON.parse(JSON.stringify(db)), split = splitInventoryRecord(item, Number(input?.value), splitCost, remainingCost);
    if (!split) {
        toast('Enter a valid weight and make sure both costs add up to the original remaining cost');
        return;
    }
    db.stock.push(split);
    if (!await saveDB()) {
        db = beforeState;
        render();
        toast('The inventory was not split');
        return;
    }
    closeInventorySplitModal();
    closeAdminEditModal();
    render();
    toast(`${fmtWeight(split.currentWeight)} split into a new inventory record`);
}
async function saveInventoryEdit() {
    if (!adminEditGuard())
        return;
    const item = db.stock.find(s => s.id === editingInventoryId);
    if (!item)
        return;
    const weight = Number(val('edit_inventory_weight')), cost = Number(val('edit_inventory_cost')), status = val('edit_inventory_status'), selectedKarat = val('edit_inventory_karat'), customKarat = customPurityGradeKey(val('edit_inventory_custom_purity')), karat = selectedKarat === '__custom__' ? customKarat : selectedKarat;
    if (!val('edit_inventory_date')) {
        toast('Date is required');
        return;
    }
    if (!Number.isFinite(weight) || weight < 0) {
        toast('Enter a valid non-negative current weight');
        return;
    }
    if (!Number.isFinite(cost) || cost < 0) {
        toast('Enter a valid remaining cost');
        return;
    }
    if (!karat) {
        toast('Enter a custom purity between 0.01% and 100%');
        return;
    }
    if (weight === 0 && !['Liquidated', 'Refined', 'Sold'].includes(status)) {
        toast('Choose Liquidated, Refined, or Sold when the remaining weight is zero');
        return;
    }
    if (weight > 0 && ['Liquidated', 'Refined', 'Sold'].includes(status)) {
        toast('Liquidated, Refined, or Sold inventory must have zero remaining weight');
        return;
    }
    const originalNetWeight = Number(item.netWeight);
    const inventoryWeightAdjustment = Number.isFinite(originalNetWeight) && weight > originalNetWeight ? roundWeight(weight - originalNetWeight) : Number(item.inventoryWeightAdjustment || 0);
    Object.assign(item, { date: val('edit_inventory_date'), status, karat, currentWeight: roundWeight(weight), cost: roundMoney(cost), paymentMethod: val('edit_inventory_payment').trim(), staff: val('edit_inventory_staff').trim(), itemType: val('edit_inventory_type'), remarks: val('edit_inventory_remarks').trim() });
    if (Number.isFinite(inventoryWeightAdjustment) && inventoryWeightAdjustment > 0)
        item.inventoryWeightAdjustment = Math.max(Number(item.inventoryWeightAdjustment || 0), inventoryWeightAdjustment);
    closeAdminEditModal();
    await saveDB();
    render();
    toast('Inventory record updated');
}
function reverseInventoryPurchase() {
    if (!adminEditGuard())
        return;
    const item = db.stock.find(item => item.id === editingInventoryId);
    if (!item || !isPurchaseRecord(item)) {
        toast('Choose the original purchase receipt in Purchase history.');
        return;
    }
    const receiptId = String(item.batchId || item.id);
    closeAdminEditModal();
    openPurchaseHistoryReversal(receiptId);
}
async function deleteInventoryRecord() {
    if (!adminEditGuard())
        return;
    const item = db.stock.find(s => s.id === editingInventoryId);
    if (!item)
        return;
    if (isPurchaseRecord(item)) {
        reverseInventoryPurchase();
        return;
    }
    const linked = db.liquidations.some(record => (record.lines || []).some(line => line.itemId === item.id)) ||
        db.inventoryPools.some(pool => (pool.itemIds || []).includes(item.id)) ||
        db.liquidationBatches.some(record => (record.lines || []).some(line => line.itemId === item.id)) ||
        db.refiningBatches.some(record => (record.itemIds || []).includes(item.id) || record.outputItemId === item.id) || db.retailSales.some(record => record.itemId === item.id);
    if (linked) {
        toast('This record cannot be deleted while linked to a pool, liquidation, refining or retail transaction. Reverse the linked operation first; no item or cash was changed.');
        return;
    }
    if (!await confirmDeletion('Delete inventory record?', `Permanently remove this ${item.metal} ${item.karat} item from inventory.`, [
        { label: 'Item', value: `${item.metal} ${item.karat} · ${item.itemType}` }, { label: 'Purchase date', value: fmtDate(item.date) },
        { label: 'Current weight', value: fmtWeight(item.currentWeight) }, { label: 'Remaining cost', value: fmtMoney(item.cost) }
    ]))
        return;
    db.stock = db.stock.filter(s => s.id !== item.id);
    closeAdminEditModal();
    await saveDB();
    render();
    toast('Inventory record deleted');
}
/* ============================= LIQUIDATION ============================= */
// Batch details are collapsed on first view.  This keeps the liquidation page
// compact while still letting a user expand exactly the batch they need.
// Bound the initial DOM work on tablets; totals still cover every open batch.
const LIQUIDATION_PAGE_SIZE = 10;
let liquidationBatchPage = 1;
let liquidationPaymentPage = 1;
function liquidationPageWindow(kind, records) {
    const pages = Math.max(1, Math.ceil(records.length / LIQUIDATION_PAGE_SIZE));
    const requested = kind === 'batches' ? liquidationBatchPage : liquidationPaymentPage;
    const page = Math.max(1, Math.min(pages, requested));
    if (kind === 'batches')
        liquidationBatchPage = page;
    else
        liquidationPaymentPage = page;
    return { page, pages, total: records.length, records: records.slice((page - 1) * LIQUIDATION_PAGE_SIZE, page * LIQUIDATION_PAGE_SIZE) };
}
function liquidationPageControls(kind, window) {
    if (window.pages <= 1)
        return '';
    return `<div class="cashflow-pagination liquidation-pagination" role="navigation" aria-label="${kind === 'batches' ? 'Open batches' : 'Awaiting payment'} pages"><span>Page ${window.page} of ${window.pages} · ${window.total} ${kind === 'batches' ? 'batches' : 'sales'}</span><div><button type="button" class="btn secondary small" onclick="changeLiquidationPage('${kind}',-1)" ${window.page <= 1 ? 'disabled' : ''}>Previous</button><button type="button" class="btn secondary small" onclick="changeLiquidationPage('${kind}',1)" ${window.page >= window.pages ? 'disabled' : ''}>Next</button></div></div>`;
}
function changeLiquidationPage(kind, delta) {
    if (kind !== 'batches' && kind !== 'payments')
        return;
    if (kind === 'batches')
        liquidationBatchPage += delta;
    else
        liquidationPaymentPage += delta;
    render();
    document.getElementById(kind === 'batches' ? 'liquidation_open_batches' : 'liquidation_pending_payments')?.scrollIntoView?.({ block: 'start' });
}
const expandedLiquidationBatches = new Set();
const liquidationBatchMergeSelection = new Set();
let liquidationBatchMergeBusy = false;
function toggleLiquidationBatchMergeSelection(id, checked) { if (checked)
    liquidationBatchMergeSelection.add(id);
else
    liquidationBatchMergeSelection.delete(id); render(); }
function mergeOpenLiquidationBatches(batchIds, details) {
    const ids = Array.from(new Set(batchIds || [])), batches = ids.map(id => db.liquidationBatches.find(batch => batch.id === id)).filter(Boolean);
    if (batches.length < 2 || batches.length !== ids.length)
        throw new Error('Select at least two open liquidation batches');
    const lines = [], lineIds = new Set();
    for (const batch of batches)
        for (const line of batch.lines || []) {
            if (!line.itemId || lineIds.has(line.itemId))
                throw new Error('The selected batches contain a duplicate inventory item');
            const item = db.stock.find(stock => stock.id === line.itemId);
            if (!item || item.status !== 'For Liquidation' || item.liquidationBatchId !== batch.id)
                throw new Error('One or more selected batch items changed');
            lineIds.add(line.itemId);
            lines.push(line);
        }
    const name = String(details?.name || '').trim(), buyer = String(details?.buyer || '').trim();
    if (!name || !buyer)
        throw new Error('Batch name and buyer are required');
    const metals = new Set(lines.map(line => String((db.stock.find(item => item.id === line.itemId) || {}).metal || ''))), mergedId = nextSequenceId('LB', db.liquidationBatches);
    const merged = { id: mergedId, name, buyer, notes: String(details?.notes || '').trim(), metal: metals.size === 1 ? [...metals][0] : 'Mixed', lines: JSON.parse(JSON.stringify(lines)), createdAt: new Date().toISOString(), createdBy: currentUser?.displayName || '' };
    merged.lines.forEach(line => { const item = db.stock.find(stock => stock.id === line.itemId); item.liquidationBatchId = mergedId; });
    db.liquidationBatches = db.liquidationBatches.filter(batch => !ids.includes(batch.id));
    db.liquidationBatches.push(merged);
    return merged;
}
function closeLiquidationBatchMerge() { document.getElementById('liquidation_batch_merge_modal')?.remove(); }
function openLiquidationBatchMerge() {
    const batches = Array.from(liquidationBatchMergeSelection).map(id => db.liquidationBatches.find(batch => batch.id === id)).filter(Boolean);
    if (batches.length < 2) {
        toast('Select at least two liquidation batches');
        return;
    }
    const lines = batches.flatMap(batch => batch.lines || []), weight = lines.reduce((sum, line) => sum + Number(line.weight || 0), 0), cost = lines.reduce((sum, line) => sum + Number(line.cost || 0), 0);
    const modal = document.createElement('div');
    modal.id = 'liquidation_batch_merge_modal';
    modal.className = 'modal-backdrop';
    modal.innerHTML = `<div class="inventory-move-modal" role="dialog" aria-modal="true" aria-labelledby="liquidation_batch_merge_title"><div class="summary-modal-head"><div><div class="eyebrow">Merge ${batches.length} open batches</div><h2 id="liquidation_batch_merge_title">Create one combined batch</h2></div><button class="modal-close" onclick="closeLiquidationBatchMerge()" aria-label="Close">×</button></div><p class="move-confirmation-intro">All selected items will stay in liquidation and move to the new buyer assignment. Original batch records will be replaced.</p><div class="move-confirmation-summary"><div><span>Source batches</span><strong>${batches.length}</strong></div><div><span>Items</span><strong>${lines.length}</strong></div><div><span>Total weight</span><strong>${fmtWeight(weight)}</strong></div><div><span>Total cost</span><strong>${fmtMoney(cost)}</strong></div></div><div class="form-grid"><div class="field"><label>New batch name</label><input id="merge_liquidation_name" value="Combined liquidation batch"></div><div class="field"><label>New buyer</label><input id="merge_liquidation_buyer"></div><div class="field span-2"><label>Notes</label><input id="merge_liquidation_notes" placeholder="Optional"></div></div><div class="form-actions"><button class="btn secondary" onclick="closeLiquidationBatchMerge()">Cancel</button><button class="btn" onclick="confirmLiquidationBatchMerge()">Merge batches</button></div></div>`;
    modal.addEventListener('click', event => { if (event.target === modal)
        closeLiquidationBatchMerge(); });
    document.body.appendChild(modal);
}
async function confirmLiquidationBatchMerge() {
    if (liquidationBatchMergeBusy)
        return;
    liquidationBatchMergeBusy = true;
    const beforeState = JSON.parse(JSON.stringify(db));
    try {
        const merged = mergeOpenLiquidationBatches(Array.from(liquidationBatchMergeSelection), { name: val('merge_liquidation_name'), buyer: val('merge_liquidation_buyer'), notes: val('merge_liquidation_notes') });
        if (!await saveDB()) {
            db = beforeState;
            toast('The batches were not merged');
            return;
        }
        liquidationBatchMergeSelection.clear();
        closeLiquidationBatchMerge();
        render();
        toast(`${merged.id}: liquidation batches merged`);
    }
    catch (error) {
        db = beforeState;
        toast(error.message || 'The batches could not be merged');
    }
    finally {
        liquidationBatchMergeBusy = false;
    }
}
function toggleLiquidationBatchMinimized(id) {
    if (expandedLiquidationBatches.has(id))
        expandedLiquidationBatches.delete(id);
    else
        expandedLiquidationBatches.add(id);
    render();
}
function liquidationBatchGradeBadges(batch, stockById = new Map(db.stock.map(item => [item.id, item]))) {
    const mixed = batch.metal === 'Mixed', labels = [];
    (batch.lines || []).forEach(line => {
        const item = stockById.get(line.itemId) || {};
        const grade = gradeLabel(item.metal || '', item.karat || '');
        const label = mixed ? `${item.metal || ''} ${grade}`.trim() : grade;
        if (label && !labels.some(entry => entry.label === label))
            labels.push({ label, metal: item.metal || batch.metal || '', key: item.karat || '' });
    });
    return labels.sort(compareLiquidationGrades).map(entry => `<span class="liquidation-batch-grade">${esc(entry.label)}</span>`).join('');
}
function liquidationGradeValue(metal, key) {
    const custom = customPurityFromKey(key);
    if (custom !== null)
        return custom;
    const karat = String(key || '').match(/^(\d+(?:\.\d+)?)K/i);
    if (karat && metal === 'Gold')
        return Number(karat[1]) * 100 / 24;
    const numeric = Number(String(key || '').replace(/[^\d.]/g, ''));
    return Number.isFinite(numeric) ? numeric : 0;
}
function compareLiquidationGrades(a, b) {
    if (a.metal !== b.metal)
        return a.metal.localeCompare(b.metal);
    const aKey = a.key || a.grade || '', bKey = b.key || b.grade || '';
    const customDelta = Number(customPurityFromKey(aKey) !== null) - Number(customPurityFromKey(bKey) !== null);
    if (customDelta)
        return customDelta;
    const valueDelta = liquidationGradeValue(b.metal, bKey) - liquidationGradeValue(a.metal, aKey);
    return Math.abs(valueDelta) > 0.001 ? valueDelta : gradeSortIndex(a.metal, aKey) - gradeSortIndex(b.metal, bKey);
}
function liquidationDisplayLines(record, stockById = new Map(db.stock.map(item => [item.id, item])), renderContext = null, consolidate = true) {
    if (consolidate && renderContext?.displayLines.has(record))
        return renderContext.displayLines.get(record);
    const rows = [], groups = new Map();
    for (const line of record.lines || []) {
        const item = stockById.get(line.itemId) || {};
        const poolId = line.sourcePoolId || line.originalSourcePoolId || (line.pooledAllocation ? (record.poolId || record.originalPoolId || item.inventoryPoolId) : '');
        if (!poolId) {
            rows.push({ ...line, sourceLines: [line] });
            continue;
        }
        const metal = item.metal || record.metal, karat = line.assay || item.karat || '';
        const key = JSON.stringify(consolidate ? [poolId] : [poolId, metal, karat]);
        let row = groups.get(key);
        if (!row) {
            row = { ...line, weight: 0, cost: 0, costPortion: 0, sellingAmount: 0, proceeds: 0, sourceLines: [], displayPoolId: poolId, displayItem: { ...item, metal, karat, customerName: '', itemType: 'Pooled inventory' } };
            groups.set(key, row);
            rows.push(row);
        }
        if (row.displayItem.metal !== metal)
            row.displayItem.metal = 'Mixed';
        if (row.displayItem.karat !== karat) {
            row.displayItem.karat = 'Mixed';
            row.assay = 'Mixed';
        }
        row.sourceLines.push(line);
        row.weight = roundWeight(row.weight + Number(line.weight || 0));
        row.cost = roundMoney(row.cost + Number(line.cost || 0));
        row.costPortion = roundMoney(row.costPortion + Number(line.costPortion || 0));
        const amount = Number(line.sellingAmount ?? line.proceeds ?? (Number(line.weight) * Number(line.sellingRate || record.sellingRate))) || 0;
        row.sellingAmount = roundMoney(row.sellingAmount + amount);
        row.proceeds = row.sellingAmount;
    }
    if (consolidate)
        renderContext?.displayLines.set(record, rows);
    return rows;
}
function liquidationItemCount(record, stockById, renderContext = null) { return record.lines?.length ? liquidationDisplayLines(record, stockById, renderContext).length : Number(record.itemCount || 0); }
function liquidationBatchKaratTotals(batch, stockById = new Map(db.stock.map(item => [item.id, item])), renderContext = null) {
    if (renderContext?.karatTotals.has(batch))
        return renderContext.karatTotals.get(batch);
    const totals = new Map();
    liquidationDisplayLines(batch, stockById, renderContext, false).forEach(line => {
        const item = line.displayItem || stockById.get(line.itemId) || {};
        const metal = item.metal || batch.metal || 'Unknown';
        const gradeKey = line.assay || item.karat || 'Unknown', grade = gradeLabel(metal, gradeKey);
        const key = `${metal}|${grade}`, entry = totals.get(key) || { metal, grade, key: gradeKey, items: 0, weight: 0, cost: 0 };
        entry.items += 1;
        entry.weight += Number(line.weight || 0);
        entry.cost += Number(line.cost || 0);
        totals.set(key, entry);
    });
    const result = Array.from(totals.values()).sort(compareLiquidationGrades);
    renderContext?.karatTotals.set(batch, result);
    return result;
}
function liquidationBatchDisplayName(batch) {
    return String(batch?.name || '').trim();
}
function liquidationBatchWeightOptions(batch, stockById = new Map(db.stock.map(item => [item.id, item])), renderContext = null) {
    const totals = new Map();
    const grades = liquidationBatchKaratTotals(batch, stockById, renderContext);
    for (const line of batch.lines || []) {
        const item = stockById.get(line.itemId);
        const metal = item?.metal || batch.metal || 'Unknown';
        totals.set(metal, (totals.get(metal) || 0) + Number(line.weight || 0));
    }
    return ['Gold', 'Silver', 'Platinum', ...Array.from(totals.keys()).filter(metal => !['Gold', 'Silver', 'Platinum'].includes(metal))]
        .filter(metal => totals.has(metal)).map(metal => `<div class="liquidation-weight-metal"><strong>${esc(metal)} total · ${fmtWeight(totals.get(metal))}</strong><ul>${grades.filter(entry => entry.metal === metal).map(entry => `<li>${esc(entry.grade)} · ${fmtWeight(entry.weight)}</li>`).join('')}</ul></div>`).join('');
}
function closeLiquidationItemBreakdown() { document.getElementById('liquidation_item_breakdown')?.remove(); }
function openLiquidationItemBreakdown(batchId, metal = '', grade = '') {
    const batch = db.liquidationBatches.find(record => record.id === batchId);
    if (!batch)
        return;
    const rows = liquidationDisplayLines(batch, undefined, null, false).filter(line => {
        const item = line.displayItem || db.stock.find(stock => stock.id === line.itemId) || {};
        return (!metal || (item.metal || batch.metal) === metal) && (!grade || (line.assay || item.karat) === grade);
    });
    const weight = rows.reduce((sum, line) => sum + Number(line.weight || 0), 0), cost = rows.reduce((sum, line) => sum + Number(line.cost || 0), 0);
    closeLiquidationItemBreakdown();
    const modal = document.createElement('div');
    modal.id = 'liquidation_item_breakdown';
    modal.className = 'modal-backdrop';
    modal.innerHTML = `<div class="inventory-move-modal" role="dialog" aria-modal="true" aria-labelledby="liquidation_item_breakdown_title"><div class="summary-modal-head"><div><div class="eyebrow">${esc(batch.id)} · ${esc(batch.buyer)}</div><h2 id="liquidation_item_breakdown_title">${metal ? esc(metal) + ' ' + esc(gradeLabel(metal, grade)) + ' · ' : ''}Item weight breakdown</h2></div><button class="modal-close" onclick="closeLiquidationItemBreakdown()" aria-label="Close">×</button></div><div class="move-confirmation-summary"><div><span>Items</span><strong>${rows.length}</strong></div><div><span>Total weight</span><strong>${fmtWeight(weight)}</strong></div><div><span>Inventory cost</span><strong>${fmtMoney(cost)}</strong></div></div>
  <div class="table-wrap liquidation-item-summary"><table><thead><tr><th>Karat / purity</th><th class="num-head">Weight</th><th class="num-head">Cost</th></tr></thead><tbody>${rows.map(line => {
        const item = line.displayItem || db.stock.find(stock => stock.id === line.itemId) || {}, itemMetal = item.metal || batch.metal;
        return `<tr><td><strong>${esc(itemMetal)} ${esc(gradeLabel(itemMetal, line.assay || item.karat || ''))}</strong></td><td class="num">${fmtWeight(line.weight)}</td><td class="num">${fmtMoney(line.cost)}</td></tr>`;
    }).join('')}</tbody></table></div><div class="item-weight-total"><strong>Item total</strong><span>${fmtWeight(weight)}</span><span>${fmtMoney(cost)}</span></div><div class="form-actions"><button class="btn secondary" onclick="closeLiquidationItemBreakdown()">Close</button></div></div>`;
    modal.addEventListener('click', event => { if (event.target === modal)
        closeLiquidationItemBreakdown(); });
    document.body.appendChild(modal);
    modal.querySelector('.modal-close')?.focus();
}
const liquidationPaymentBusy = new Set();
async function markLiquidationPaid(id) {
    if (!adminEditGuard() || liquidationPaymentBusy.has(id))
        return;
    const record = db.liquidations.find(item => item.id === id);
    if (!record || record.paymentStatus === 'Paid')
        return;
    liquidationPaymentBusy.add(id);
    const previous = record.paymentStatus;
    record.paymentStatus = 'Paid';
    try {
        if (!await saveDB()) {
            record.paymentStatus = previous;
            toast('Payment status was not saved. Please try again.');
            return;
        }
        toast(`${liquidationDisplayId(id)} marked Paid`);
    }
    finally {
        liquidationPaymentBusy.delete(id);
        render();
    }
}
function renderPendingLiquidationPayments(stockById = new Map(db.stock.map(item => [item.id, item])), renderContext = null) {
    const pending = db.liquidations.filter(record => ['Pending', 'Partially Paid'].includes(record.paymentStatus)).slice().sort((a, b) => String(b.date || '').localeCompare(String(a.date || '')));
    if (!pending.length)
        return '';
    const window = liquidationPageWindow('payments', pending);
    return `<section id="liquidation_pending_payments" class="block"><h2 class="block-title">Awaiting payment</h2><p class="form-note">These sales are recorded. They stay here until payment is marked Paid.</p>${liquidationPageControls('payments', window)}${window.records.map(record => `<section class="liquidation-pending-payment"><div class="batch-head"><div><h3>${esc(liquidationDisplayId(record.id))} · ${esc(record.batchName || record.metal)}</h3><p>${esc(record.buyer)} · ${fmtDate(record.date)} · <strong>${esc(record.paymentStatus)}</strong></p></div><div class="form-actions"><button class="btn secondary small" onclick="openLiquidationDetails('${esc(record.id)}')">Details</button>${isAdmin() ? `<button class="btn secondary small" onclick="openLiquidationEdit('${esc(record.id)}')">Edit payment</button><button class="btn small" onclick="markLiquidationPaid('${esc(record.id)}')" ${liquidationPaymentBusy.has(record.id) ? 'disabled' : ''}>Mark as Paid</button>` : ''}</div></div><div class="move-confirmation-summary"><div><span>Items</span><strong>${liquidationItemCount(record, stockById, renderContext)}</strong></div><div><span>Weight</span><strong>${fmtWeight(record.releasedWeight)}</strong></div><div><span>Total sold</span><strong>${fmtMoney(record.proceeds)}</strong></div><div><span>Inventory cost</span><strong>${fmtMoney(record.cost)}</strong></div></div></section>`).join('')}${liquidationPageControls('payments', window)}</section>`;
}
function renderLiquidation() {
    const stockById = new Map(db.stock.map(item => [item.id, item]));
    // Reuse derived rows only within this render so later transfers and edits stay current.
    const renderContext = { displayLines: new WeakMap(), karatTotals: new WeakMap() };
    const batches = db.liquidationBatches.slice().sort((a, b) => String(b.createdAt || '').localeCompare(String(a.createdAt || '')));
    const window = liquidationPageWindow('batches', batches);
    const allLines = batches.flatMap(batch => liquidationDisplayLines(batch, stockById, renderContext));
    const totalWeight = allLines.reduce((sum, line) => sum + Number(line.weight || 0), 0), totalCost = allLines.reduce((sum, line) => sum + Number(line.cost || 0), 0);
    return `<section id="liquidation_open_batches" class="block liquidation-overview">
    <div class="batch-head"><div><p class="eyebrow">Off-hand stock committed to buyers</p><h2 class="block-title">Open liquidation batches</h2><p class="form-note">These items are excluded from Current Inventory until the batch is sold or returned.</p></div><div class="form-actions"><button class="btn secondary" onclick="openLiquidationBatchMerge()" ${liquidationBatchMergeSelection.size >= 2 ? '' : 'disabled'}>Merge selected</button><button class="btn" onclick="goTab('inventory')">Create batch from Inventory</button></div></div>
    <div class="liquidation-compact-overview"><span><small>Open batches</small><strong>${batches.length}</strong></span><span><small>Items in transit</small><strong>${allLines.length}</strong></span><span><small>Total weight</small><strong>${fmtWeight(totalWeight)}</strong></span><span><small>Total carrying cost</small><strong>${fmtMoney(totalCost)}</strong></span></div>
  </section>
  ${liquidationPageControls('batches', window)}
  ${window.records.map(batch => {
        const lines = liquidationDisplayLines(batch, stockById, renderContext), cost = lines.reduce((sum, line) => sum + Number(line.cost || 0), 0), weight = lines.reduce((sum, line) => sum + Number(line.weight || 0), 0);
        const minimized = !expandedLiquidationBatches.has(batch.id), batchGradeBadges = liquidationBatchGradeBadges(batch, stockById), karatTotals = liquidationBatchKaratTotals(batch, stockById, renderContext), displayName = liquidationBatchDisplayName(batch);
        return `<section class="block liquidation-batch-card ${minimized ? 'is-minimized' : ''}">
      <div class="batch-head liquidation-batch-head"><div><div class="liquidation-batch-identity"><label class="liquidation-batch-select"><input type="checkbox" onchange="toggleLiquidationBatchMergeSelection('${esc(batch.id)}',this.checked)" ${liquidationBatchMergeSelection.has(batch.id) ? 'checked' : ''}> <span>Select batch</span></label><p class="eyebrow">${esc(batch.id)} · ${esc(batch.metal)}</p>${batchGradeBadges}</div>${displayName ? `<h2 class="block-title">${esc(displayName)}</h2>` : ''}<p class="liquidation-batch-buyer"><span>Assigned buyer</span><strong>${esc(batch.buyer || '—')}</strong>${batch.createdAt ? `<small>· Created ${fmtDateTime(batch.createdAt)}</small>` : ''}</p>${batch.notes ? `<p class="liquidation-batch-comment"><strong>Comment:</strong> ${esc(batch.notes)}</p>` : ''}</div><div class="form-actions"><button class="btn secondary small" onclick="toggleLiquidationBatchMinimized('${batch.id}')" aria-expanded="${minimized ? 'false' : 'true'}">${minimized ? 'Expand' : 'Minimize'}</button><button class="btn secondary small" onclick="openLiquidationBatchEdit('${batch.id}')">Edit batch</button><button class="btn secondary small" onclick="returnLiquidationBatch('${batch.id}')">Return to Inventory</button><button class="btn small" onclick="openCompleteLiquidationBatch('${batch.id}')">Record sale</button></div></div>
      <div class="liquidation-batch-compact-summary"><span><small>Items</small><strong><button type="button" class="link-button" onclick="openLiquidationItemBreakdown('${esc(batch.id)}')" aria-label="Verify weights of ${lines.length} items in ${esc(batch.id)}">${lines.length}</button></strong></span><div class="liquidation-weight-cell"><small>Total weight</small><details class="liquidation-weight-breakdown"><summary aria-label="View weight by metal and karat for ${esc(batch.id)}">${fmtWeight(weight)}</summary><div class="liquidation-metal-weights">${liquidationBatchWeightOptions(batch, stockById, renderContext)}</div></details></div><span><small>Total inventory cost</small><strong>${fmtMoney(cost)}</strong></span></div>
      ${lines.length === 1 && lines[0].displayPoolId ? '' : `<div class="liquidation-batch-karat-totals"><h3>Totals per karat / purity</h3><div class="table-wrap"><table><thead><tr><th>Metal</th><th>Karat / purity</th><th class="num-head">Items</th><th class="num-head">Total weight</th><th class="num-head">Total cost</th></tr></thead><tbody>${karatTotals.map(entry => `<tr><td><span class="metal-tag ${String(entry.metal).toLowerCase()}">${esc(entry.metal)}</span></td><td><strong>${esc(entry.grade)}</strong></td><td class="num"><button type="button" class="link-button" onclick="openLiquidationItemBreakdown('${esc(batch.id)}','${esc(entry.metal)}','${esc(entry.key)}')" aria-label="Verify ${entry.items} ${esc(entry.metal)} ${esc(entry.grade)} items">${entry.items}</button></td><td class="num"><strong>${fmtWeight(entry.weight)}</strong></td><td class="num"><strong>${fmtMoney(entry.cost)}</strong></td></tr>`).join('')}</tbody></table></div></div>`}
      ${minimized ? '' : `
      <div class="table-wrap liquidation-batch-items"><table><thead><tr><th>Item</th><th>Original seller</th><th>Purchase date</th><th>Status</th><th class="num-head">Weight</th><th class="num-head">Carrying cost</th></tr></thead><tbody>${lines.map(line => {
            const item = line.displayItem || db.stock.find(stock => stock.id === line.itemId) || {};
            return `<tr><td><strong>${esc(item.metal || batch.metal)} ${esc(gradeLabel(item.metal || batch.metal, item.karat || ''))}</strong><br><span class="form-note">${esc(item.itemType || 'Inventory item')} · ${esc(line.displayPoolId || line.itemId)}</span></td><td>${esc(item.customerName || '—')}</td><td>${fmtDate(item.date)}</td><td>${statusPill('For Liquidation')}</td><td class="num">${fmtWeight(line.weight)}</td><td class="num">${fmtMoney(line.cost)}</td></tr>`;
        }).join('')}</tbody><tfoot><tr><th colspan="4">Batch subtotal · ${lines.length} item${lines.length === 1 ? '' : 's'}</th><th class="num">${fmtWeight(weight)}</th><th class="num">${fmtMoney(cost)}</th></tr></tfoot></table></div>
      `}
    </section>`;
    }).join('') || `<section class="block"><div class="empty-note">No items are currently marked For Liquidation.<div class="form-actions" style="justify-content:center;"><button class="btn" onclick="goTab('inventory')">Open Current Inventory</button></div></div></section>`}${liquidationPageControls('batches', window)}${renderPendingLiquidationPayments(stockById, renderContext)}`;
}
function liquidationAmountLabel(record) {
    const amounts = new Map();
    (record.lines || []).forEach(line => {
        const assay = line.assay || (db.stock.find(item => item.id === line.itemId) || {}).karat || 'Item';
        const amount = Number(line.sellingAmount ?? line.proceeds ?? (Number(line.weight) * Number(line.sellingRate || record.sellingRate))) || 0;
        amounts.set(assay, (amounts.get(assay) || 0) + amount);
    });
    if (!amounts.size && Number(record.proceeds) > 0)
        return esc(fmtMoney(record.proceeds));
    return amounts.size ? Array.from(amounts.entries()).map(([assay, amount]) => `${esc(assay)}: ${esc(fmtMoney(amount))}`).join('<br>') : '—';
}
let editingOpenLiquidationBatchId = null;
const openLiquidationBatchAddSelection = new Set();
let openLiquidationBatchItemFilter = 'All';
function closeOpenLiquidationBatchModal() { document.getElementById('open_liquidation_batch_modal')?.remove(); editingOpenLiquidationBatchId = null; openLiquidationBatchAddSelection.clear(); openLiquidationBatchItemFilter = 'All'; }
function liquidationBatchItemMatchesFilter(item, filter) {
    return filter === 'All' || item.karat === filter || item.itemType === filter;
}
function liquidationBatchItemFilterOptions(items) {
    const availableGrades = new Set(items.map(item => item.karat).filter(Boolean));
    const gradeOrder = (GRADE_META[items[0]?.metal] || []).map(grade => grade.key);
    const grades = [...gradeOrder.filter(grade => availableGrades.delete(grade)), ...Array.from(availableGrades).sort()];
    const itemTypes = Array.from(new Set(items.map(item => item.itemType).filter(Boolean))).sort((a, b) => a.localeCompare(b));
    return ['All', ...grades, ...itemTypes.filter(type => !grades.includes(type))];
}
function visibleOpenLiquidationBatchAddRows() {
    return Array.from(document.querySelectorAll?.('[data-open-batch-add-row]') || []).filter(row => !row.hidden);
}
function syncOpenLiquidationBatchAddControls() {
    const count = document.getElementById('edit_open_batch_add_count'), button = document.getElementById('edit_open_batch_add_submit');
    if (count)
        count.textContent = String(openLiquidationBatchAddSelection.size);
    if (button)
        button.disabled = !openLiquidationBatchAddSelection.size;
    const visibleCheckboxes = visibleOpenLiquidationBatchAddRows().map(row => row.querySelector('input[data-open-batch-add-id]')).filter(Boolean);
    const selectedVisible = visibleCheckboxes.filter(checkbox => checkbox.checked).length;
    const selectAll = document.getElementById('edit_open_batch_select_all');
    if (selectAll) {
        selectAll.disabled = !visibleCheckboxes.length;
        selectAll.checked = visibleCheckboxes.length > 0 && selectedVisible === visibleCheckboxes.length;
        selectAll.indeterminate = selectedVisible > 0 && selectedVisible < visibleCheckboxes.length;
    }
    const shown = document.getElementById('edit_open_batch_visible_count');
    if (shown)
        shown.textContent = String(visibleCheckboxes.length);
}
function changeOpenLiquidationBatchItemFilter(filter) {
    openLiquidationBatchItemFilter = filter || 'All';
    Array.from(document.querySelectorAll?.('[data-open-batch-add-row]') || []).forEach(row => {
        row.hidden = !liquidationBatchItemMatchesFilter({ karat: row.dataset.itemKarat, itemType: row.dataset.itemType }, openLiquidationBatchItemFilter);
    });
    syncOpenLiquidationBatchAddControls();
}
function toggleAllVisibleOpenLiquidationBatchItems(checked) {
    visibleOpenLiquidationBatchAddRows().forEach(row => {
        const checkbox = row.querySelector('input[data-open-batch-add-id]');
        if (!checkbox)
            return;
        checkbox.checked = checked;
        if (checked)
            openLiquidationBatchAddSelection.add(checkbox.dataset.openBatchAddId);
        else
            openLiquidationBatchAddSelection.delete(checkbox.dataset.openBatchAddId);
    });
    syncOpenLiquidationBatchAddControls();
}
function toggleOpenLiquidationBatchItemPicker() {
    const picker = document.getElementById('edit_open_batch_item_picker');
    if (!picker)
        return;
    picker.classList.toggle('is-hidden');
    if (!picker.classList.contains('is-hidden')) {
        picker.querySelector('#edit_open_batch_item_filter')?.focus();
        changeOpenLiquidationBatchItemFilter(openLiquidationBatchItemFilter);
    }
}
function toggleOpenLiquidationBatchAddItem(id, checked) {
    if (checked)
        openLiquidationBatchAddSelection.add(id);
    else
        openLiquidationBatchAddSelection.delete(id);
    syncOpenLiquidationBatchAddControls();
}
function openLiquidationBatchEdit(id) {
    const batch = db.liquidationBatches.find(record => record.id === id);
    if (!batch || !adminEditGuard())
        return;
    openLiquidationBatchAddSelection.clear();
    openLiquidationBatchItemFilter = 'All';
    editingOpenLiquidationBatchId = id;
    const lines = batch.lines || [];
    const batchWeight = lines.reduce((sum, line) => sum + Number(line.weight || 0), 0), batchCost = lines.reduce((sum, line) => sum + Number(line.cost || 0), 0);
    const existingLineIds = new Set(lines.map(line => line.itemId));
    const eligible = db.stock.filter(item => movableInventory(item) && !item.liquidationBatchId && !existingLineIds.has(item.id));
    const eligiblePools = (db.inventoryPools || []).filter(pool => inventoryPoolSnapshot(pool).weight > 0);
    const eligiblePoolRows = eligiblePools.map(pool => inventoryDisplayRows(inventoryPoolItems(pool))[0]).filter(Boolean);
    const eligibleEntries = [...eligible, ...eligiblePoolRows];
    const modal = document.createElement('div');
    modal.id = 'open_liquidation_batch_modal';
    modal.className = 'modal-backdrop';
    modal.innerHTML = `<div class="inventory-move-modal liquidation-edit-modal" role="dialog" aria-modal="true" aria-labelledby="open_liquidation_batch_title">
    <div class="summary-modal-head"><div><div class="eyebrow">${esc(batch.id)} · ${esc(batch.metal)}</div><h2 id="open_liquidation_batch_title">Edit liquidation batch</h2></div><button class="modal-close" onclick="closeOpenLiquidationBatchModal()" aria-label="Close">×</button></div>
    <div class="form-grid" style="margin-top:16px;"><div class="field"><label>Batch name</label><input id="edit_open_batch_name" value="${esc(batch.name)}"></div><div class="field"><label>Assigned buyer</label><input id="edit_open_batch_buyer" value="${esc(batch.buyer)}"></div><div class="field span-2"><label>Notes</label><input id="edit_open_batch_notes" value="${esc(batch.notes || '')}"></div></div>
    <div class="liquidation-edit-current-head"><div><h3>Current batch items</h3><p class="form-note">Existing items remain unchanged.</p></div><button class="btn secondary small" onclick="toggleOpenLiquidationBatchItemPicker()">+ Add New Item</button></div>
    <div class="table-wrap liquidation-edit-current-items"><table><thead><tr><th>Item</th><th>Seller</th><th>Purchase date</th><th class="num-head">Weight</th><th class="num-head">Cost</th><th>Action</th></tr></thead><tbody>${lines.map((line, index) => { const item = db.stock.find(stock => stock.id === line.itemId) || {}; return `<tr><td><strong>${esc(item.metal || batch.metal)} ${esc(gradeLabel(item.metal || batch.metal, item.karat || ''))}</strong> · ${esc(item.itemType || 'Inventory item')}</td><td>${esc(item.customerName || '—')}</td><td>${fmtDate(item.date)}</td><td class="num">${fmtWeight(line.weight)}</td><td class="num">${fmtMoney(line.cost)}</td><td><button class="btn secondary small" onclick="returnLiquidationBatchItem('${esc(batch.id)}',${index})">Return to Inventory</button></td></tr>`; }).join('')}</tbody><tfoot><tr><th colspan="3">${lines.length} item${lines.length === 1 ? '' : 's'}</th><th class="num">${fmtWeight(batchWeight)}</th><th class="num">${fmtMoney(batchCost)}</th><th></th></tr></tfoot></table></div>
    <section id="edit_open_batch_item_picker" class="liquidation-edit-item-picker is-hidden"><div><h3>Add inventory to ${esc(batch.id)}</h3><p class="form-note">Available individual inventory and pooled inventory can be added to this batch.</p></div>${eligibleEntries.length ? `<div class="liquidation-edit-filter"><label for="edit_open_batch_item_filter">Item filter</label><select id="edit_open_batch_item_filter" onchange="changeOpenLiquidationBatchItemFilter(this.value)">${liquidationBatchItemFilterOptions(eligibleEntries).map(option => `<option value="${esc(option)}">${option === 'All' ? 'All items' : esc(option)}</option>`).join('')}</select><span class="form-note"><strong id="edit_open_batch_visible_count">${eligibleEntries.length}</strong> shown</span></div><div class="table-wrap"><table><thead><tr><th class="liquidation-select-all"><label><input id="edit_open_batch_select_all" type="checkbox" onchange="toggleAllVisibleOpenLiquidationBatchItems(this.checked)"> Select All</label></th><th>Item</th><th>Seller / pool</th><th>Purchase date</th><th class="num-head">Weight</th><th class="num-head">Cost</th></tr></thead><tbody>${eligibleEntries.map(item => { const token = item.isInventoryPool ? `pool:${item.inventoryPoolId}` : item.id; return `<tr data-open-batch-add-row data-item-karat="${esc(item.karat)}" data-item-type="${esc(item.itemType)}"><td><input type="checkbox" data-open-batch-add-id="${esc(token)}" onchange="toggleOpenLiquidationBatchAddItem(this.dataset.openBatchAddId,this.checked)" aria-label="Add ${esc(item.metal)} ${esc(gradeLabel(item.metal, item.karat))} ${item.isInventoryPool ? 'pool' : 'item'}"></td><td><strong>${esc(item.metal)} ${esc(gradeLabel(item.metal, item.karat))}</strong> · ${esc(item.itemType)}${item.isInventoryPool ? ' · Pool' : ''}</td><td>${esc(item.customerName || '—')}</td><td>${fmtDate(item.date)}</td><td class="num">${fmtWeight(item.currentWeight)}</td><td class="num">${fmtMoney(item.cost)}</td></tr>`; }).join('')}</tbody></table></div><div class="form-actions"><span class="form-note"><strong id="edit_open_batch_add_count">0</strong> selected</span><button id="edit_open_batch_add_submit" class="btn small" onclick="addItemsToOpenLiquidationBatch()" disabled>Add selected to batch</button></div>` : `<div class="empty-note">No available inventory can be added right now.</div>`}</section>
    <div class="form-actions liquidation-edit-actions"><button class="btn secondary" onclick="closeOpenLiquidationBatchModal()">Cancel</button><button class="btn" onclick="saveOpenLiquidationBatch()">Save batch</button></div>
  </div>`;
    modal.addEventListener('click', event => { if (event.target === modal)
        closeOpenLiquidationBatchModal(); });
    document.body.appendChild(modal);
}
async function addItemsToOpenLiquidationBatch() { return withLiquidationTransferSaving(() => addItemsToOpenLiquidationBatchNow()); }
async function addItemsToOpenLiquidationBatchNow() {
    const batch = db.liquidationBatches.find(record => record.id === editingOpenLiquidationBatchId);
    if (!batch)
        return;
    const name = val('edit_open_batch_name').trim(), buyer = val('edit_open_batch_buyer').trim();
    if (!name || !buyer) {
        toast('Batch name and buyer are required');
        return;
    }
    const chosen = Array.from(openLiquidationBatchAddSelection), chosenIds = chosen.filter(id => !id.startsWith('pool:')), chosenPoolIds = chosen.filter(id => id.startsWith('pool:')).map(id => id.slice(5));
    const items = chosenIds.map(id => db.stock.find(item => item.id === id)).filter(item => item && movableInventory(item) && !item.liquidationBatchId);
    const poolMoves = chosenPoolIds.map(id => db.inventoryPools.find(pool => pool.id === id)).filter(Boolean).map(prepareEntirePoolMove);
    if (!chosen.length) {
        toast('Select at least one inventory item or pool');
        return;
    }
    if (items.length !== chosenIds.length || poolMoves.length !== chosenPoolIds.length || poolMoves.some(move => !move)) {
        toast('One or more selected items or pools are no longer available');
        return;
    }
    const beforeState = snapshotLiquidationTransfer([...items.map(item => item.id), ...poolMoves.flatMap(move => inventoryPoolItems(db.inventoryPools.find(pool => pool.id === move.poolId)).map(item => item.id))], chosenPoolIds, [batch.id]);
    Object.assign(batch, { name, buyer, notes: val('edit_open_batch_notes').trim() });
    delete batch.buyerOffer;
    const appendedItems = appendItemsToLiquidationBatch(batch, items);
    if (appendedItems.length !== items.length) {
        db = beforeState;
        toast('One or more selected items are already in this batch');
        return;
    }
    if (!appendPoolMovesToLiquidationBatch(batch, poolMoves)) {
        db = beforeState;
        toast('One or more selected pools changed. Review the batch again.');
        return;
    }
    if (!await saveLiquidationTransfer(beforeState)) {
        db = beforeState;
        toast('Items were not added to the batch');
        return;
    }
    const batchId = batch.id, itemCount = appendedItems.length + poolMoves.length;
    closeOpenLiquidationBatchModal();
    render();
    openLiquidationBatchEdit(batchId);
    toast(`${itemCount} ${itemCount === 1 ? 'item' : 'items'} added to ${batchId}`);
}
function detachLiquidationBatchLine(batch, lineIndex) {
    const index = Number(lineIndex), line = batch?.lines?.[index], item = line ? db.stock.find(stock => stock.id === line.itemId) : null;
    if (!batch || !Number.isInteger(index) || index < 0 || !line || !item)
        return false;
    if (line.pooledAllocation) {
        if (!restorePooledLiquidationLine(line))
            return false;
    }
    else {
        item.status = line.previousStatus === 'For Selling' ? 'Available' : line.previousStatus || 'Available';
        if (line.costBasisOverridden && Number.isFinite(Number(line.originalCost)))
            item.cost = roundMoney(line.originalCost);
        delete item.liquidationBatchId;
    }
    batch.lines.splice(index, 1);
    const poolId = line.sourcePoolId || batch.poolId || '';
    if (poolId) {
        const pool = db.inventoryPools.find(record => record.id === poolId);
        if (pool) {
            pool.updatedAt = new Date().toISOString();
            syncInventoryPool(pool);
        }
    }
    if (!batch.lines.length)
        db.liquidationBatches = db.liquidationBatches.filter(record => record.id !== batch.id);
    else {
        delete batch.buyerOffer;
        refreshLiquidationBatchMetal(batch);
    }
    return true;
}
const liquidationReturning = new Set();
async function returnLiquidationInventory(batchId, itemId = null) {
    if (!adminEditGuard() || liquidationReturning.has(batchId))
        return;
    liquidationReturning.add(batchId);
    toast('Returning to Inventory…');
    try {
        const response = await fetch('/api/liquidation-return', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ operationId: uid('liquidation_return'), batchId, revision: db._revision, ...(itemId ? { itemId } : {}) }) });
        const result = await response.json().catch(() => null);
        if (!response.ok)
            throw new Error(result?.error || `Return failed (HTTP ${response.status}). Refresh the ledger before retrying.`);
        if (!Number.isInteger(result?.revision) || !Array.isArray(result.stock) || !Array.isArray(result.pools))
            throw new Error('The server did not confirm the return. Refresh before retrying.');
        for (const [key, records] of [['stock', result.stock], ['inventoryPools', result.pools]]) {
            const patches = new Map(records.map(item => [item.id, item]));
            db[key] = db[key].map(item => patches.get(item.id) || item);
        }
        db.liquidationBatches = db.liquidationBatches.filter(batch => batch.id !== batchId).concat(result.batch ? [result.batch] : []);
        db._revision = result.revision;
        closeOpenLiquidationBatchModal();
        render();
        if (itemId && result.batch)
            openLiquidationBatchEdit(batchId);
        toast('Returned to Inventory. Purchase cancellation is separate; no cash was refunded.');
    }
    catch (error) {
        toast(error.message || 'Inventory was not returned. Refresh before retrying.');
    }
    finally {
        liquidationReturning.delete(batchId);
    }
}
async function returnLiquidationBatchItem(batchId, lineIndex) {
    if (!adminEditGuard())
        return;
    const batch = db.liquidationBatches.find(record => record.id === batchId);
    if (!batch)
        return;
    if (typeof location !== 'undefined' && (location.protocol === 'http:' || location.protocol === 'https:')) {
        const line = batch.lines?.[Number(lineIndex)];
        if (!line) {
            toast('This batch item changed. Refresh before retrying.');
            return;
        }
        return returnLiquidationInventory(batchId, line.itemId);
    }
    const beforeState = JSON.parse(JSON.stringify(db));
    if (!detachLiquidationBatchLine(batch, lineIndex)) {
        toast('This batch item could not be returned');
        return;
    }
    if (!await saveDB()) {
        db = beforeState;
        render();
        toast('The item was not returned to Inventory');
        return;
    }
    const remains = db.liquidationBatches.some(record => record.id === batchId);
    closeOpenLiquidationBatchModal();
    render();
    if (remains)
        openLiquidationBatchEdit(batchId);
    toast('Item returned to Inventory');
}
async function saveOpenLiquidationBatch() {
    const batch = db.liquidationBatches.find(record => record.id === editingOpenLiquidationBatchId);
    if (!batch)
        return;
    const name = val('edit_open_batch_name').trim(), buyer = val('edit_open_batch_buyer').trim();
    if (!name || !buyer) {
        toast('Batch name and buyer are required');
        return;
    }
    const before = JSON.parse(JSON.stringify(batch));
    Object.assign(batch, { name, buyer, notes: val('edit_open_batch_notes').trim() });
    delete batch.buyerOffer;
    if (!await saveDB()) {
        Object.assign(batch, before);
        toast('Batch changes were not saved');
        return;
    }
    closeOpenLiquidationBatchModal();
    render();
    toast('Liquidation batch updated');
}
async function returnLiquidationBatch(id) {
    const batch = db.liquidationBatches.find(record => record.id === id);
    if (!batch || !adminEditGuard())
        return;
    if (!confirm(`Return every item in “${batch.name}” to Current Inventory?`))
        return;
    if (typeof location !== 'undefined' && (location.protocol === 'http:' || location.protocol === 'https:'))
        return returnLiquidationInventory(id);
    const beforeState = JSON.parse(JSON.stringify(db));
    const linked = (batch.lines || []).map(line => ({ line, item: db.stock.find(stock => stock.id === line.itemId) }));
    if (linked.some(({ line, item }) => !item || (line.pooledAllocation ? Number(item.currentWeight) + Number(line.weight) > Number(item.netWeight) + Number(item.inventoryWeightAdjustment || 0) + 0.005 : item.status !== 'For Liquidation' || item.liquidationBatchId !== batch.id))) {
        transactionDialogFeedback('liquidation_complete', 'One or more batch items changed. Refresh the ledger and review the latest batch.', true);
        return;
    }
    for (const { line, item } of linked) {
        if (line.pooledAllocation)
            restorePooledLiquidationLine(line);
        else {
            item.status = line.previousStatus || 'Available';
            delete item.liquidationBatchId;
        }
    }
    syncPoolsForLiquidationLines(batch.lines, batch.poolId);
    db.liquidationBatches = db.liquidationBatches.filter(record => record.id !== id);
    if (!await saveDB()) {
        db = beforeState;
        render();
        toast('The batch was not returned');
        return;
    }
    render();
    toast(`${batch.name} returned to Current Inventory`);
}
function closeCompleteLiquidationBatch() { document.getElementById('complete_liquidation_batch_modal')?.remove(); }
function updateCompleteLiquidationProfit(cost) {
    const totalInput = document.getElementById('complete_batch_total');
    const profitOutput = document.getElementById('complete_batch_profit');
    const marginOutput = document.getElementById('complete_batch_profit_margin');
    if (!totalInput || !profitOutput || !marginOutput)
        return;
    const hasAmount = String(totalInput.value || '').replace(/[,\s]/g, '') !== '';
    if (!hasAmount) {
        profitOutput.textContent = 'Enter total sold';
        marginOutput.textContent = '—';
        profitOutput.style.color = '';
        marginOutput.style.color = '';
        return;
    }
    const sold = parseMoneyEntry(totalInput.value), profit = roundMoney(sold - Number(cost || 0)), margin = Number(cost) > 0 ? profit / Number(cost) * 100 : 0;
    const color = profit >= 0 ? 'var(--sage)' : 'var(--rust)';
    profitOutput.textContent = fmtMoney(profit);
    marginOutput.textContent = `${margin.toFixed(2)}%`;
    profitOutput.style.color = color;
    marginOutput.style.color = color;
}
function openCompleteLiquidationBatch(id) {
    const batch = db.liquidationBatches.find(record => record.id === id);
    if (!batch || !adminEditGuard())
        return;
    const weight = (batch.lines || []).reduce((sum, line) => sum + Number(line.weight || 0), 0), cost = (batch.lines || []).reduce((sum, line) => sum + Number(line.cost || 0), 0);
    closeCompleteLiquidationBatch();
    const modal = document.createElement('div');
    modal.id = 'complete_liquidation_batch_modal';
    modal.dataset.batchId = id;
    modal.className = 'modal-backdrop';
    modal.innerHTML = `<div class="summary-modal" role="dialog" aria-modal="true" aria-labelledby="complete_liquidation_batch_title"><div class="summary-modal-head"><div><div class="eyebrow">${esc(batch.id)} · ${esc(batch.buyer)}</div><h2 id="complete_liquidation_batch_title">Record ${esc(batch.name)} sale</h2></div><button class="modal-close" onclick="closeCompleteLiquidationBatch()" aria-label="Close">×</button></div><div class="move-confirmation-summary" style="margin-top:16px;"><div><span>Items</span><strong>${liquidationItemCount(batch)}</strong></div><div><span>Total weight</span><strong>${fmtWeight(weight)}</strong></div><div><span>Carrying cost</span><strong>${fmtMoney(cost)}</strong></div><div><span>Assigned buyer</span><strong>${esc(batch.buyer)}</strong></div></div><div class="form-grid"><div class="field"><label>Sale date</label><input id="complete_batch_date" type="date" value="${todayStr()}"></div><div class="field"><label>Payment status</label><select id="complete_batch_payment"><option>Pending</option><option>Partially Paid</option><option>Paid</option></select></div><div class="field"><label>Total sold (PHP)</label><input id="complete_batch_total" inputmode="decimal" value="" oninput="formatMoneyEntry(this);updateCompleteLiquidationProfit(${cost})"></div><div class="field"><label>Final notes</label><input id="complete_batch_notes" value="${esc(batch.notes || '')}"></div></div><div class="move-confirmation-summary"><div><span>Total cost</span><strong>${fmtMoney(cost)}</strong></div><div><span>Profit or loss</span><strong id="complete_batch_profit">Enter total sold</strong></div><div><span>Profit margin</span><strong id="complete_batch_profit_margin">—</strong></div></div><p id="liquidation_complete_error" class="form-note transaction-dialog-error" role="alert" hidden></p><div class="form-actions"><button id="liquidation_complete_refresh" class="btn secondary transaction-dialog-refresh" type="button" onclick="refreshTransactionDialog('liquidation_complete')" hidden>Refresh ledger</button><button type="button" class="btn secondary" onclick="closeCompleteLiquidationBatch()">Cancel</button><button id="complete_batch_submit" type="button" class="btn" onclick="submitLiquidationBatch('${batch.id}')">Record liquidation</button></div></div>`;
    modal.addEventListener('click', event => { if (event.target === modal)
        closeCompleteLiquidationBatch(); });
    document.body.appendChild(modal);
}
function closeLiquidationDetails() { document.getElementById('liquidation_details_modal')?.remove(); }
function openLiquidationDetails(id) {
    if (!isAdmin())
        return;
    const record = db.liquidations.find(item => item.id === id);
    if (!record)
        return;
    const lines = liquidationDisplayLines(record);
    const profit = Number(record.margin) || 0;
    const profitMargin = Number(record.cost) > 0 ? (profit / Number(record.cost)) * 100 : 0;
    const modal = document.createElement('div');
    modal.id = 'liquidation_details_modal';
    modal.className = 'modal-backdrop';
    modal.innerHTML = `<div class="inventory-move-modal" role="dialog" aria-modal="true" aria-labelledby="liquidation_details_title">
    <div class="summary-modal-head"><div><div class="eyebrow">Liquidation batch details</div><h2 id="liquidation_details_title">${esc(liquidationDisplayId(record.id))}</h2></div><button class="modal-close" onclick="closeLiquidationDetails()" aria-label="Close">×</button></div>
    <div class="move-confirmation-summary" style="margin-top:16px;">
      <div><span>Date</span><strong>${fmtDate(record.date)}${record.recordedAt ? `<br><small>${new Date(record.recordedAt).toLocaleString('en-PH', { timeStyle: 'short' })}</small>` : ''}</strong></div><div><span>Buyer</span><strong>${esc(record.buyer)}</strong></div>
      ${record.poolId ? `<div><span>Pool ID</span><strong>${esc(record.poolId)}<br><small>${esc(record.poolName || '')}</small></strong></div>` : ''}
      <div><span>Items</span><strong>${lines.length || record.itemCount || 0}</strong></div><div><span>Status</span><strong>${esc(record.paymentStatus || '—')}</strong></div>
      <div><span>Total weight</span><strong>${fmtWeight(record.releasedWeight)}</strong></div><div><span>Total cost</span><strong>${fmtMoney(record.cost)}</strong></div>
      <div><span>Total sold</span><strong>${fmtMoney(record.proceeds)}</strong></div><div><span>Profit</span><strong>${fmtMoney(profit)} · ${profitMargin.toFixed(2)}%</strong></div>
    </div>
    ${lines.length ? `<div class="table-wrap move-confirmation-items"><table><thead><tr><th>Inventory item</th><th>Customer</th><th class="num-head">Weight</th><th class="num-head">Cost</th><th class="num-head">Total sold</th></tr></thead><tbody>${lines.map(line => {
        const item = line.displayItem || db.stock.find(stock => stock.id === line.itemId) || {};
        const amount = Number(line.sellingAmount ?? line.proceeds ?? (Number(line.weight) * Number(line.sellingRate || record.sellingRate))) || 0;
        return `<tr><td><strong>${esc(item.metal || record.metal)} ${esc(line.assay || item.karat || '')}</strong><br><span class="form-note">${esc(item.itemType || 'Inventory item')} · ${esc(line.displayPoolId || line.itemId)}</span></td><td>${esc(item.customerName || '—')}</td><td class="num">${fmtWeight(line.weight)}</td><td class="num">${fmtMoney(line.costPortion)}</td><td class="num">${fmtMoney(amount)}</td></tr>`;
    }).join('')}</tbody></table></div>` : '<div class="empty-note">Detailed item links are unavailable for this older liquidation record.</div>'}
    ${lines.some(line => line.displayPoolId) ? `<details><summary>Original pool component allocations</summary><div class="table-wrap"><table><thead><tr><th>Pool</th><th>Purchase item</th><th>Purity</th><th>Released weight</th><th>Allocated cost</th></tr></thead><tbody>${lines.filter(line => line.displayPoolId).flatMap(line => line.sourceLines.map(source => { const item = db.stock.find(item => item.id === source.itemId) || {}; return `<tr><td>${esc(line.displayPoolId)}</td><td>${esc(source.itemId)}</td><td>${esc(source.assay || item.karat || '')}</td><td>${fmtWeight(source.weight)}</td><td>${fmtMoneyExact(source.costPortion ?? source.cost)}</td></tr>`; })).join('')}</tbody></table></div></details>` : ''}
    ${record.remarks ? `<p class="move-confirmation-note"><strong>Notes</strong><span>${esc(record.remarks)}</span></p>` : ''}
    <div class="form-actions"><button class="btn secondary" onclick="closeLiquidationDetails()">Close</button></div>
  </div>`;
    modal.addEventListener('click', event => { if (event.target === modal)
        closeLiquidationDetails(); });
    document.body.appendChild(modal);
}
let liquidationRecordingBusy = false;
async function submitLiquidationBatch(batchId) {
    if (!adminEditGuard() || liquidationRecordingBusy)
        return;
    transactionDialogFeedback('liquidation_complete');
    const batch = db.liquidationBatches.find(record => record.id === batchId);
    if (!batch)
        return;
    const date = val('complete_batch_date'), totalSold = parseMoneyEntry(val('complete_batch_total'));
    if (!date) {
        transactionDialogFeedback('liquidation_complete', 'Enter the sale date');
        document.getElementById('complete_batch_date')?.focus?.();
        return;
    }
    if (!Number.isFinite(totalSold) || totalSold <= 0) {
        transactionDialogFeedback('liquidation_complete', 'Enter the total PHP sold amount for this batch');
        document.getElementById('complete_batch_total')?.focus?.();
        return;
    }
    const prepared = (batch.lines || []).map(line => ({ line, item: db.stock.find(stock => stock.id === line.itemId) }));
    if (!prepared.length || prepared.some(({ line, item }) => !item || (line.pooledAllocation
        ? Number(line.weight) <= 0 || Number(line.cost) < 0 || Number(item.currentWeight) + Number(line.weight) > Number(item.netWeight) + Number(item.inventoryWeightAdjustment || 0) + 0.005
        : item.status !== 'For Liquidation' || item.liquidationBatchId !== batch.id || Math.abs(Number(item.currentWeight) - Number(line.weight)) > .005 || Math.abs(Number(item.cost) - Number(line.cost)) > .01))) {
        transactionDialogFeedback('liquidation_complete', 'One or more batch items changed. Refresh the ledger and review the latest batch.', true);
        return;
    }
    if (typeof location !== 'undefined' && (location.protocol === 'http:' || location.protocol === 'https:')) {
        const modal = document.getElementById('complete_liquidation_batch_modal');
        const operationId = modal?.dataset?.operationId || uid('liquidation');
        if (modal?.dataset)
            modal.dataset.operationId = operationId;
        const button = document.getElementById('complete_batch_submit');
        liquidationRecordingBusy = true;
        if (button) {
            button.disabled = true;
            button.textContent = 'Recording…';
        }
        try {
            const response = await fetch('/api/liquidation-complete', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ operationId, batchId, revision: db._revision, date, totalSold, paymentStatus: val('complete_batch_payment'), notes: val('complete_batch_notes') }) });
            const result = await response.json().catch(() => null);
            if (!response.ok)
                throw new Error(result?.error || `Liquidation save failed (HTTP ${response.status}). Refresh the ledger before retrying.`);
            if (!result?.record || !Number.isInteger(result.revision) || !Array.isArray(result.stock) || !Array.isArray(result.pools))
                throw new Error('The server did not confirm the recording. Refresh and check Liquidation history before retrying.');
            for (const [key, records] of [['stock', result.stock], ['inventoryPools', result.pools]]) {
                const patches = new Map(records.map(item => [item.id, item]));
                db[key] = db[key].map(item => patches.get(item.id) || item);
            }
            db.liquidations = db.liquidations.filter(item => item.id !== result.record.id).concat([result.record]);
            db.liquidationBatches = db.liquidationBatches.filter(item => item.id !== result.removedBatchId);
            db._revision = result.revision;
            closeCompleteLiquidationBatch();
            render();
            toast(`Liquidation ${result.record.id} recorded`);
        }
        catch (error) {
            transactionDialogFeedback('liquidation_complete', error.message || 'Could not confirm the save. Refresh and check Liquidation history before retrying.', true);
        }
        finally {
            liquidationRecordingBusy = false;
            if (button) {
                button.disabled = false;
                button.textContent = 'Record liquidation';
            }
        }
        return;
    }
    const beforeState = JSON.parse(JSON.stringify(db));
    const button = document.getElementById('complete_batch_submit');
    liquidationRecordingBusy = true;
    if (button) {
        button.disabled = true;
        button.textContent = 'Recording…';
    }
    try {
        const totalWeight = prepared.reduce((sum, { line }) => sum + Number(line.weight || 0), 0), totalCost = prepared.reduce((sum, { line }) => sum + Number(line.cost || 0), 0);
        let allocatedSold = 0;
        const lines = prepared.map(({ line, item }, index) => {
            const weight = Number(line.weight), costPortion = Number(line.cost), ratio = totalCost > 0 ? costPortion / totalCost : weight / totalWeight;
            const sellingAmount = index === prepared.length - 1 ? roundMoney(totalSold - allocatedSold) : roundMoney(totalSold * ratio);
            allocatedSold = roundMoney(allocatedSold + sellingAmount);
            if (!line.pooledAllocation) {
                item.currentWeight = 0;
                item.cost = 0;
                item.status = 'Liquidated';
                delete item.liquidationBatchId;
            }
            return { itemId: item.id, assay: item.karat, weight: roundWeight(weight), sellingAmount, sellingRate: roundMoney(sellingAmount / weight), proceeds: sellingAmount, costPortion: roundMoney(costPortion), automaticCost: line.automaticCost ?? null, originalCost: line.originalCost ?? null, costBasisOverridden: line.costBasisOverridden === true, previousStatus: line.previousStatus || 'Available', pooledAllocation: line.pooledAllocation === true, partialAllocation: line.partialAllocation === true, sourcePoolId: line.sourcePoolId || null, originalSourcePoolId: line.originalSourcePoolId || null };
        });
        const uniqueRates = Array.from(new Set(lines.map(line => line.sellingRate))), liquidationId = nextSequenceId('L', db.liquidations);
        const pool = batch.poolId ? db.inventoryPools.find(record => record.id === batch.poolId) : null, remaining = pool ? syncInventoryPool(pool) : null, poolIds = syncPoolsForLiquidationLines(lines, batch.poolId);
        db.liquidations.push({ id: liquidationId, batchId: batch.id, batchName: batch.name, poolId: batch.poolId || null, originalPoolId: batch.originalPoolId || null, poolIds, poolName: batch.poolName || '', date, metal: batch.metal, buyer: batch.buyer, itemCount: liquidationItemCount(batch), sellingRate: uniqueRates.length === 1 ? uniqueRates[0] : null, releasedWeight: roundWeight(totalWeight), proceeds: roundMoney(totalSold), paymentStatus: val('complete_batch_payment'), cost: roundMoney(totalCost), margin: roundMoney(totalSold - totalCost), profitMargin: totalCost ? roundMoney((totalSold - totalCost) / totalCost * 100) : 0, lines, remainingPoolWeight: remaining?.weight, remainingPoolCost: remaining?.cost, remarks: val('complete_batch_notes').trim(), createdBy: currentUser?.displayName || '' });
        db.liquidationBatches = db.liquidationBatches.filter(record => record.id !== batch.id);
        if (!await saveDB()) {
            db = beforeState;
            render();
            transactionDialogFeedback('liquidation_complete', lastLedgerSaveError || 'Liquidation was not recorded. Refresh the ledger before retrying.', true);
            return;
        }
        closeCompleteLiquidationBatch();
        render();
        toast(`Liquidation ${liquidationId} recorded`);
    }
    catch (error) {
        db = beforeState;
        render();
        transactionDialogFeedback('liquidation_complete', error.message || 'Could not confirm the save. Refresh before retrying.', true);
    }
    finally {
        liquidationRecordingBusy = false;
        if (button) {
            button.disabled = false;
            button.textContent = 'Record liquidation';
        }
    }
}
let editingLiquidationId = null;
function openLiquidationEdit(id) {
    const record = db.liquidations.find(l => l.id === id);
    if (!record || !adminEditGuard())
        return;
    editingLiquidationId = id;
    const amountFields = (record.lines || []).length
        ? record.lines.map((line, index) => {
            const item = db.stock.find(stock => stock.id === line.itemId);
            const assay = line.assay || item?.karat || 'Item';
            const amount = Number(line.sellingAmount ?? line.proceeds ?? (Number(line.weight) * Number(line.sellingRate || record.sellingRate))) || 0;
            return `<div class="field"><label>${esc(assay)} · ${fmtWeight(line.weight)} total sold (PHP)</label><input id="edit_liquidation_line_amount_${index}" inputmode="decimal" value="${moneyEntryValue(amount)}" oninput="formatMoneyEntry(this)"></div>`;
        }).join('')
        : `<div class="field"><label>Total sold (PHP)</label><input id="edit_liquidation_amount" inputmode="decimal" value="${moneyEntryValue(record.proceeds)}" oninput="formatMoneyEntry(this)"></div>`;
    openAdminEditModal('Edit liquidation', `<div class="form-grid">
    <div class="field"><label>Release date</label><input id="edit_liquidation_date" type="date" value="${esc(record.date || todayStr())}"></div>
    <div class="field"><label>Buyer / refiner</label><input id="edit_liquidation_buyer" value="${esc(record.buyer || '')}"></div>
    ${amountFields}
    <div class="field"><label>Payment status</label><select id="edit_liquidation_payment">${['Pending', 'Partially Paid', 'Paid'].map(status => `<option ${record.paymentStatus === status ? 'selected' : ''}>${status}</option>`).join('')}</select></div>
    <div class="field span-2"><label>Remarks</label><textarea id="edit_liquidation_remarks">${esc(record.remarks || '')}</textarea></div>
  </div><p class="form-note">Released weights and inventory costs remain locked. Batch proceeds and profit are recalculated from the total PHP sold amounts.</p>`, 'saveLiquidationEdit', 'deleteLiquidationRecord');
}
async function saveLiquidationEdit() {
    if (!adminEditGuard())
        return;
    const record = db.liquidations.find(l => l.id === editingLiquidationId);
    if (!record)
        return;
    const beforeState = JSON.parse(JSON.stringify(db));
    const buyer = val('edit_liquidation_buyer').trim(), date = val('edit_liquidation_date');
    if (!date || !buyer) {
        toast('Date and buyer are required');
        return;
    }
    if ((record.lines || []).length) {
        const amounts = [];
        for (let index = 0; index < record.lines.length; index++) {
            const line = record.lines[index], amount = parseMoneyEntry(val('edit_liquidation_line_amount_' + index));
            if (!Number.isFinite(amount) || amount <= 0) {
                toast(`Enter a valid total sold amount for ${line.assay || 'each item'}`);
                return;
            }
            amounts.push(roundMoney(amount));
        }
        let proceeds = 0;
        const rates = [];
        record.lines.forEach((line, index) => { line.sellingAmount = amounts[index]; line.proceeds = amounts[index]; line.sellingRate = roundMoney(amounts[index] / Number(line.weight)); rates.push(line.sellingRate); proceeds += line.proceeds; });
        const uniqueRates = Array.from(new Set(rates));
        record.sellingRate = uniqueRates.length === 1 ? uniqueRates[0] : null;
        record.proceeds = roundMoney(proceeds);
    }
    else {
        const amount = parseMoneyEntry(val('edit_liquidation_amount'));
        if (!Number.isFinite(amount) || amount <= 0) {
            toast('Enter a valid total sold amount');
            return;
        }
        record.proceeds = roundMoney(amount);
        record.sellingRate = roundMoney(amount / Number(record.releasedWeight));
    }
    record.date = date;
    record.buyer = buyer;
    record.paymentStatus = val('edit_liquidation_payment');
    record.remarks = val('edit_liquidation_remarks').trim();
    record.margin = roundMoney(record.proceeds - Number(record.cost));
    record.profitMargin = Number(record.cost) > 0 ? roundMoney(record.margin / Number(record.cost) * 100) : 0;
    const saved = await saveDB();
    if (!saved) {
        db = beforeState;
        render();
        toast('Liquidation was not updated. Refresh and try again.');
        return;
    }
    closeAdminEditModal();
    render();
    toast('Liquidation updated');
}
let liquidationReversalBusy = false;
async function deleteLiquidationRecord() {
    if (!adminEditGuard() || liquidationReversalBusy)
        return;
    const record = db.liquidations.find(item => item.id === editingLiquidationId);
    if (!record)
        return;
    if (!await confirmDeletion('Reverse liquidation?', 'Restore the released stock to its original pool as one consolidated inventory record. Remove this sale from active financial totals and preserve its reversal audit.', [{ label: 'Buyer', value: record.buyer }, { label: 'Weight restored', value: fmtWeight(record.releasedWeight) }, { label: 'Sale reversed', value: fmtMoney(record.proceeds) }]))
        return;
    const reason = prompt('Reason for liquidation reversal:');
    if (!reason?.trim())
        return;
    liquidationReversalBusy = true;
    try {
        const response = await fetch('/api/liquidation-reversal', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ id: record.id, revision: db._revision, reason: reason.trim() }) });
        const result = await response.json();
        if (!response.ok)
            throw new Error(result.error || 'Reversal was not saved');
        for (const [key, records] of [['stock', result.stock], ['inventoryPools', result.pools]]) {
            const patches = new Map(records.map(item => [item.id, item]));
            db[key] = db[key].map(item => patches.get(item.id) || item);
        }
        db.liquidations = db.liquidations.filter(item => item.id !== result.id);
        db._reversedLiquidationIds = [...new Set([...(db._reversedLiquidationIds || []), result.id])];
        db._revision = result.revision;
        closeAdminEditModal();
        render();
        toast('Liquidation reversed; pooled inventory restored');
    }
    catch (error) {
        toast(error.message || 'Could not reverse liquidation');
    }
    finally {
        liquidationReversalBusy = false;
    }
}
/* ============================= REFINING ============================= */
let refMetal = 'Gold';
const refiningSelection = new Set();
let pendingInventoryRefiningIds = [];
let refiningActionBusy = false;
function beginRefiningAction() { if (refiningActionBusy)
    return false; refiningActionBusy = true; return true; }
function finishRefiningAction() { refiningActionBusy = false; }
function refiningEligibleItem(item) {
    if (!item || item.refiningBatchId || item.liquidationBatchId || Number(item.currentWeight) <= 0 || !['Available', 'For Refining'].includes(item.status))
        return false;
    if (item.status === 'For Refining')
        return true;
    if (!item.inventoryPoolId)
        return false;
    const pool = db.inventoryPools.find(candidate => candidate.id === item.inventoryPoolId);
    return pool && poolInventoryClassification(pool) === 'For Refining';
}
function refiningEligibleGroups() {
    const groups = [], byPool = new Map();
    db.stock.filter(item => item.metal === refMetal && refiningEligibleItem(item)).forEach(item => {
        if (!item.inventoryPoolId) {
            groups.push({ id: item.id, items: [item], pooled: false });
            return;
        }
        if (!byPool.has(item.inventoryPoolId)) {
            const pool = db.inventoryPools.find(candidate => candidate.id === item.inventoryPoolId);
            const group = { id: item.inventoryPoolId, items: [], pooled: true, pool };
            byPool.set(item.inventoryPoolId, group);
            groups.push(group);
        }
        byPool.get(item.inventoryPoolId).items.push(item);
    });
    return groups;
}
function toggleRefiningGroup(groupId, checked) {
    const group = refiningEligibleGroups().find(candidate => candidate.id === groupId);
    if (!group)
        return;
    group.items.forEach(item => { if (checked)
        refiningSelection.add(item.id);
    else
        refiningSelection.delete(item.id); });
    updateRefiningCombinedSummary();
    render();
}
function toggleRefiningSelection(id, checked) {
    if (checked)
        refiningSelection.add(id);
    else
        refiningSelection.delete(id);
    updateRefiningCombinedSummary();
    const eligible = db.stock.filter(item => item.metal === refMetal && refiningEligibleItem(item));
    const selectAll = document.getElementById('rf_select_all');
    if (selectAll)
        selectAll.textContent = eligible.length && eligible.every(item => refiningSelection.has(item.id)) ? 'Clear all' : 'Select all';
}
function changeRefiningMetal(metal) { refMetal = metal; refiningSelection.clear(); render(); }
function toggleAllRefiningSelection() {
    const eligible = db.stock.filter(item => item.metal === refMetal && refiningEligibleItem(item));
    const shouldSelect = eligible.length > 0 && !eligible.every(item => refiningSelection.has(item.id));
    eligible.forEach(item => shouldSelect ? refiningSelection.add(item.id) : refiningSelection.delete(item.id));
    document.querySelectorAll('.ref-group-chk').forEach(input => { input.checked = shouldSelect; });
    const selectAll = document.getElementById('rf_select_all');
    if (selectAll)
        selectAll.textContent = shouldSelect ? 'Clear all' : 'Select all';
    updateRefiningCombinedSummary();
}
function selectedRefiningItems() {
    return db.stock.filter(item => refiningSelection.has(item.id) && item.metal === refMetal && refiningEligibleItem(item));
}
function updateRefiningCombinedSummary() {
    const items = selectedRefiningItems();
    const weight = items.reduce((sum, item) => sum + Number(item.currentWeight), 0);
    const cost = items.reduce((sum, item) => sum + Number(item.cost || 0), 0);
    const countEl = document.getElementById('rf_selected_count'), weightEl = document.getElementById('rf_selected_weight'), costEl = document.getElementById('rf_selected_cost');
    if (countEl)
        countEl.textContent = String(items.length);
    if (weightEl)
        weightEl.textContent = fmtWeight(weight);
    if (costEl)
        costEl.textContent = fmtMoney(cost);
}
function closeInventoryRefiningConfirmation() {
    document.getElementById('inventory_refining_confirmation')?.remove();
    pendingInventoryRefiningIds = [];
}
function stageInventoryForRefining(items) {
    if (!items.length || items.some(item => !categorizableInventory(item)))
        return null;
    const metals = Array.from(new Set(items.map(item => item.metal)));
    if (metals.length !== 1)
        return null;
    items.forEach(item => { item.status = 'For Refining'; });
    refMetal = metals[0];
    refiningSelection.clear();
    items.forEach(item => refiningSelection.add(item.id));
    inventoryMoveSelection.clear();
    return { metal: refMetal, itemIds: items.map(item => item.id) };
}
function prepareInventoryForRefining() {
    const selected = selectedInventoryForCategory();
    if (!selected.length) {
        toast('Check at least one inventory record first');
        return;
    }
    const metals = Array.from(new Set(selected.map(item => item.metal)));
    if (metals.length !== 1) {
        toast('A refining batch can contain only one metal');
        return;
    }
    closeInventoryRefiningConfirmation();
    pendingInventoryRefiningIds = selected.map(item => item.id);
    const totalWeight = selected.reduce((sum, item) => sum + Number(item.currentWeight || 0), 0);
    const totalCost = selected.reduce((sum, item) => sum + Number(item.cost || 0), 0);
    const modal = document.createElement('div');
    modal.id = 'inventory_refining_confirmation';
    modal.className = 'modal-backdrop';
    modal.innerHTML = `<div class="inventory-move-modal" role="dialog" aria-modal="true" aria-labelledby="inventory_refining_confirmation_title">
    <div class="summary-modal-head"><div><div class="eyebrow">Confirm refining selection</div><h2 id="inventory_refining_confirmation_title">Move ${selected.length} ${selected.length === 1 ? 'item' : 'items'} to Refining?</h2></div><button class="modal-close" onclick="closeInventoryRefiningConfirmation()" aria-label="Close">×</button></div>
    <p class="move-confirmation-intro">These records will be assigned to an open refining batch and removed from Current Inventory until output is recorded or the batch is returned.</p>
    <div class="form-grid"><div class="field"><label for="inventory_refining_batch_name">Batch name</label><input id="inventory_refining_batch_name" value="${esc(`${metals[0]} refining run`)}" maxlength="120"></div><div class="field"><label for="inventory_refining_batch_notes">Notes</label><input id="inventory_refining_batch_notes" placeholder="Optional" maxlength="240"></div></div>
    <div class="move-confirmation-summary"><div><span>Metal</span><strong>${esc(metals[0])}</strong></div><div><span>Selected items</span><strong>${selected.length}</strong></div><div><span>Total weight</span><strong>${fmtWeight(totalWeight)}</strong></div><div><span>Inventory cost</span><strong>${fmtMoney(totalCost)}</strong></div></div>
    <div class="table-wrap move-confirmation-items"><table><thead><tr><th>Inventory item</th><th>Status</th><th class="num-head">Weight</th><th class="num-head">Cost</th></tr></thead><tbody>${selected.map(item => `<tr><td><strong>${esc(item.metal)} ${esc(item.karat)}</strong><br><span class="form-note">${esc(item.itemType)} · ${esc(item.customerName || '—')}</span></td><td>${esc(item.status)}</td><td class="num">${fmtWeight(item.currentWeight)}</td><td class="num">${fmtMoney(item.cost)}</td></tr>`).join('')}</tbody></table></div>
    <div class="form-actions"><button class="btn secondary" onclick="closeInventoryRefiningConfirmation()">Cancel</button><button class="btn" onclick="confirmInventoryForRefining()">Confirm &amp; open Refining</button></div>
  </div>`;
    modal.addEventListener('click', event => { if (event.target === modal)
        closeInventoryRefiningConfirmation(); });
    document.body.appendChild(modal);
}
async function confirmInventoryForRefining() {
    if (!beginRefiningAction())
        return;
    const ids = [...pendingInventoryRefiningIds];
    const items = ids.map(id => db.stock.find(item => item.id === id)).filter(Boolean);
    const beforeState = JSON.parse(JSON.stringify(db));
    if (!ids.length || items.length !== ids.length || !stageInventoryForRefining(items)) {
        finishRefiningAction();
        closeInventoryRefiningConfirmation();
        render();
        toast('One or more selected items changed. Select the inventory again.');
        return;
    }
    const batchId = nextSequenceId('R', db.refiningBatches);
    const inputWeight = items.reduce((sum, item) => sum + Number(item.currentWeight || 0), 0);
    const inputCost = items.reduce((sum, item) => sum + Number(item.cost || 0), 0);
    items.forEach(item => { item.refiningBatchId = batchId; });
    db.refiningBatches.push({ id: batchId, name: val('inventory_refining_batch_name').trim() || `${refMetal} refining run`, notes: val('inventory_refining_batch_notes').trim(), date: todayStr(), metal: refMetal, refiner: 'In-house refining', staff: currentUser?.displayName || '', status: 'Open', itemIds: ids, itemSnapshots: items.map(item => ({ itemId: item.id, currentWeight: Number(item.currentWeight), status: item.status, cost: Number(item.cost) || 0 })), inputWeight: roundWeight(inputWeight), inputCost: roundMoney(inputCost), createdAt: new Date().toISOString(), createdBy: currentUser?.displayName || '' });
    const saved = await saveDB();
    if (!saved) {
        finishRefiningAction();
        db = beforeState;
        inventoryMoveSelection.clear();
        refiningSelection.clear();
        closeInventoryRefiningConfirmation();
        render();
        toast('Inventory was not moved to Refining; changes were rolled back');
        return;
    }
    finishRefiningAction();
    const itemCount = items.length;
    closeInventoryRefiningConfirmation();
    goTab('refining');
    toast(`${batchId}: ${itemCount} ${itemCount === 1 ? 'item' : 'items'} moved to Refining`);
}
function renderRefining() {
    const openBatches = db.refiningBatches.filter(batch => String(batch.status || 'Completed') === 'Open').sort((a, b) => String(b.date || '').localeCompare(String(a.date || '')));
    const eligible = db.stock.filter(s => s.metal === refMetal && refiningEligibleItem(s));
    const groups = refiningEligibleGroups();
    Array.from(refiningSelection).forEach(id => { if (!eligible.some(item => item.id === id))
        refiningSelection.delete(id); });
    const selected = selectedRefiningItems();
    const selectedWeight = selected.reduce((sum, item) => sum + Number(item.currentWeight), 0);
    const selectedCost = selected.reduce((sum, item) => sum + Number(item.cost || 0), 0);
    const outputPurities = distinctKarats(refMetal);
    return `
  <section class="block">
    <div class="batch-head"><div><p class="eyebrow">Inputs removed from Current Inventory</p><h2 class="block-title">Open refining batches</h2><p class="form-note">Record output when the refiner returns the finished metal, or return the batch to inventory.</p></div></div>
    ${openBatches.length ? openBatches.map(batch => { const items = (batch.itemIds || []).map(id => db.stock.find(item => item.id === id)).filter(Boolean), weight = items.reduce((sum, item) => sum + Number(item.currentWeight || 0), 0), cost = items.reduce((sum, item) => sum + Number(item.cost || 0), 0); return `<article class="liquidation-batch-card"><div class="batch-head"><div><p class="eyebrow">${esc(batch.id)} · ${esc(batch.metal)}</p><h3 class="block-title">${esc(batch.name || batch.id)}</h3><p class="form-note">${items.length} item${items.length === 1 ? '' : 's'} · Created ${fmtDate(batch.date)}</p>${batch.notes ? `<p class="form-note"><strong>Notes:</strong> ${esc(batch.notes)}</p>` : ''}</div><div class="form-actions"><button class="btn secondary small" onclick="returnRefiningBatch('${esc(batch.id)}')">Return to Inventory</button><button class="btn small" onclick="openRefiningOutput('${esc(batch.id)}')">Record output</button></div></div><div class="liquidation-batch-compact-summary"><span><small>Items</small><strong>${items.length}</strong></span><span><small>Input weight</small><strong>${fmtWeight(weight)}</strong></span><span><small>Input cost</small><strong>${fmtMoney(cost)}</strong></span></div></article>`; }).join('') : `<div class="empty-note">No open refining batches.</div>`}
  </section>

  <section class="block">
    <h2 class="block-title">1. Select items to combine</h2>
    <p class="form-note">Check every processed item that will become one refined inventory record.</p>
    <div class="filter-row">
      <div class="field"><label>Metal</label><select onchange="changeRefiningMetal(this.value)">
        ${['Gold', 'Silver', 'Platinum'].map(m => `<option ${refMetal === m ? 'selected' : ''}>${m}</option>`).join('')}</select></div>
      <button type="button" class="btn secondary small" id="rf_select_all" onclick="toggleAllRefiningSelection()" ${groups.length ? '' : 'disabled'}>${eligible.length && eligible.every(item => refiningSelection.has(item.id)) ? 'Clear all' : 'Select all'}</button>
    </div>
    ${groups.length ? `
    <div class="item-check-row head"><span></span><span>Item</span><span>Weight</span><span>Cost</span><span></span><span></span></div>
    ${groups.map(group => {
        const first = group.items[0], pool = group.pool, weight = group.items.reduce((sum, item) => sum + Number(item.currentWeight || 0), 0), cost = group.items.reduce((sum, item) => sum + Number(item.cost || 0), 0), date = group.items.map(item => item.date).sort().at(-1) || first.date, label = group.pooled ? `${pool?.name || pool?.id || 'Pooled inventory'} · ${group.items.length} pooled records` : `${fmtDate(first.date)} · ${esc(first.karat)} · ${esc(first.customerName)}`;
        return `<div class="item-check-row" data-item="${esc(group.id)}">
      <input type="checkbox" class="ref-group-chk" onchange="toggleRefiningGroup('${esc(group.id)}',this.checked)" ${group.items.every(item => refiningSelection.has(item.id)) ? 'checked' : ''}>
      <span>${group.pooled ? `${fmtDate(date)} · ${esc(pool?.karat || first.karat)} · ${esc(label)}` : label}</span>
      <span class="num">${fmtWeight(weight)}</span><span class="num">${fmtMoney(cost)}</span><span></span><span></span>
      </div>`;
    }).join('')}
    ` : `<div class="empty-note">No ${refMetal.toLowerCase()} stock marked "For Refining".</div>`}
  </section>

  <section class="block">
    <h2 class="block-title">2. Create a refining batch</h2>
    <p class="form-note">The selected records leave Current Inventory immediately. Record the finished output later from the open batch.</p>
    <div class="refining-combine-summary">
      <div><span>Selected items</span><strong id="rf_selected_count">${selected.length}</strong></div>
      <div><span>Total input weight</span><strong id="rf_selected_weight">${fmtWeight(selectedWeight)}</strong></div>
      <div><span>Combined inventory cost</span><strong id="rf_selected_cost">${fmtMoney(selectedCost)}</strong></div>
      <div class="combine-arrow" aria-hidden="true">→</div>
      <div class="combined-output-label"><span>Result</span><strong>1 refined item</strong></div>
    </div>
    <div class="form-grid refining-simple-output">
      <div class="field"><label>Batch name</label><input id="rf_batch_name" value="${esc(`${refMetal} refining run`)}" maxlength="120"></div>
      <div class="field"><label>Notes</label><input id="rf_batch_notes" maxlength="240" placeholder="Optional"></div>
    </div>
    <div class="form-actions">
      <button class="btn" onclick="submitRefining()">Open refining batch</button>
      <span class="form-note">The combined input cost will be carried into the output later.</span>
    </div>
  </section>

  <section class="block">
    <h2 class="block-title">Refining history</h2>
    ${tableOrEmpty(db.refiningBatches.slice().sort((a, b) => b.date.localeCompare(a.date)), r => `<tr><td><strong>${esc(r.id)}</strong></td><td>${fmtDate(r.date)}</td><td><span class="metal-tag ${r.metal.toLowerCase()}">${r.metal}</span></td><td>${esc(r.refiner)}</td><td>${esc(r.staff || '—')}</td><td class="num">${(r.itemIds || []).length}</td>
      <td class="num">${fmtWeight(r.inputWeight)}</td><td class="num">${fmtMoney(r.inputCost)}</td><td>${esc(r.outputPurity || '—')} · ${fmtWeight(r.outputWeight ?? r.returnedMetal)}</td><td class="num">${fmtMoney(r.outputCost)}</td><td>${esc(r.status || 'Completed')}</td>${isAdmin() ? `<td>${adminEditButton('Refining', r.id)}</td>` : ''}</tr>`, ['ID', 'Date', 'Metal', 'Refiner', 'Staff', 'Items', 'Input wt', 'Input cost', 'Output', 'Output value', 'Status', ...(isAdmin() ? ['Actions'] : [])], 'No refining batches recorded yet.')}
  </section>
  `;
}
let pendingRefiningBatch = null;
function closeRefiningConfirmation() { document.getElementById('refining_confirmation_modal')?.remove(); pendingRefiningBatch = null; }
function changeRefiningOutputPurity() {
    const isCustom = val('rf_purity') === '__custom__';
    document.getElementById('rf_custom_purity_field')?.classList.toggle('is-hidden', !isCustom);
    if (isCustom)
        document.getElementById('rf_custom_purity')?.focus();
}
function selectedRefiningOutputPurity() {
    const selected = val('rf_purity');
    return selected === '__custom__' ? val('rf_custom_purity').trim() : selected;
}
function submitRefining() {
    const chosen = selectedRefiningItems().map(item => item.id);
    if (!chosen.length) {
        toast('Select at least one item for refining');
        return;
    }
    const date = todayStr(), refiner = 'In-house refining', batchName = val('rf_batch_name').trim() || `${refMetal} refining run`;
    const items = chosen.map(id => db.stock.find(s => s.id === id)).filter(Boolean);
    if (items.length !== chosen.length || items.some(item => !refiningEligibleItem(item))) {
        toast('One or more selected items are no longer available for refining');
        return;
    }
    const inputWeight = items.reduce((sum, item) => sum + Number(item.currentWeight), 0);
    const inputCost = items.reduce((sum, item) => sum + Number(item.cost || 0), 0);
    pendingRefiningBatch = { chosen, date, refiner, batchName, notes: val('rf_batch_notes').trim(), metal: refMetal, inputWeight: roundWeight(inputWeight), inputCost: roundMoney(inputCost) };
    const modal = document.createElement('div');
    modal.id = 'refining_confirmation_modal';
    modal.className = 'modal-backdrop';
    modal.innerHTML = `<div class="inventory-move-modal" role="dialog" aria-modal="true" aria-labelledby="refining_confirmation_title">
    <div class="summary-modal-head"><div><div class="eyebrow">Confirm refining batch</div><h2 id="refining_confirmation_title">${items.length} ${items.length === 1 ? 'item' : 'items'} will enter processing</h2></div><button class="modal-close" onclick="closeRefiningConfirmation()" aria-label="Close">×</button></div>
    <p class="move-confirmation-intro">The selected records will leave Current Inventory until the finished output is recorded.</p>
    <div class="move-confirmation-summary"><div><span>Input items</span><strong>${items.length}</strong></div><div><span>Total input weight</span><strong>${fmtWeight(inputWeight)}</strong></div><div><span>Combined cost</span><strong>${fmtMoney(inputCost)}</strong></div><div><span>Batch</span><strong>${esc(batchName)}</strong></div></div>
    <div class="table-wrap move-confirmation-items"><table><thead><tr><th>Input item</th><th>Customer</th><th class="num-head">Weight</th><th class="num-head">Cost</th></tr></thead><tbody>${items.map(item => `<tr><td><strong>${esc(item.metal)} ${esc(item.karat)}</strong><br><span class="form-note">${esc(item.itemType)} · ${fmtDate(item.date)}</span></td><td>${esc(item.customerName || '—')}</td><td class="num">${fmtWeight(item.currentWeight)}</td><td class="num">${fmtMoney(item.cost)}</td></tr>`).join('')}</tbody></table></div>
    <div class="form-actions"><button class="btn secondary" onclick="closeRefiningConfirmation()">Cancel</button><button class="btn" onclick="confirmRefiningBatch()">Confirm &amp; open batch</button></div>
  </div>`;
    modal.addEventListener('click', event => { if (event.target === modal)
        closeRefiningConfirmation(); });
    document.body.appendChild(modal);
}
async function confirmRefiningBatch() {
    if (!beginRefiningAction())
        return;
    const pending = pendingRefiningBatch;
    if (!pending) {
        finishRefiningAction();
        return;
    }
    const items = pending.chosen.map(id => db.stock.find(s => s.id === id)).filter(Boolean);
    if (items.length !== pending.chosen.length || items.some(item => !refiningEligibleItem(item))) {
        finishRefiningAction();
        closeRefiningConfirmation();
        toast('One or more input items changed. Review the batch again.');
        render();
        return;
    }
    const itemSnapshots = items.map(item => ({ itemId: item.id, currentWeight: Number(item.currentWeight), status: item.status, cost: Number(item.cost) || 0 }));
    const beforeState = JSON.parse(JSON.stringify(db));
    const { date, refiner, batchName, notes, metal, inputWeight, inputCost } = pending;
    const batchId = nextSequenceId('R', db.refiningBatches);
    items.forEach(item => { item.status = 'For Refining'; item.refiningBatchId = batchId; });
    db.refiningBatches.push({ id: batchId, name: batchName, notes, date, metal, refiner, staff: currentUser?.displayName || '', status: 'Open', itemIds: pending.chosen, itemSnapshots, inputCost: roundMoney(inputCost), inputWeight: roundWeight(inputWeight), createdAt: new Date().toISOString(), createdBy: currentUser?.displayName || '' });
    const itemCount = pending.chosen.length;
    const saved = await saveDB();
    if (!saved) {
        finishRefiningAction();
        db = beforeState;
        closeRefiningConfirmation();
        render();
        toast('Refining batch was not recorded; all inventory changes were rolled back');
        return;
    }
    finishRefiningAction();
    refiningSelection.clear();
    closeRefiningConfirmation();
    render();
    toast(`${batchId}: ${itemCount} ${itemCount === 1 ? 'item' : 'items'} opened for refining`);
}
function closeRefiningOutput() { document.getElementById('refining_output_modal')?.remove(); }
function openRefiningOutput(id) {
    const batch = db.refiningBatches.find(record => record.id === id);
    if (!batch || batch.status !== 'Open' || !adminEditGuard())
        return;
    const purities = distinctKarats(batch.metal), items = (batch.itemIds || []).map(itemId => db.stock.find(item => item.id === itemId)).filter(Boolean);
    const inputWeight = items.reduce((sum, item) => sum + Number(item.currentWeight || 0), 0), inputCost = items.reduce((sum, item) => sum + Number(item.cost || 0), 0);
    const modal = document.createElement('div');
    modal.id = 'refining_output_modal';
    modal.className = 'modal-backdrop';
    modal.innerHTML = `<div class="inventory-move-modal" role="dialog" aria-modal="true" aria-labelledby="refining_output_title"><div class="summary-modal-head"><div><div class="eyebrow">${esc(batch.id)} · ${esc(batch.name || 'Refining batch')}</div><h2 id="refining_output_title">Record refining output</h2></div><button class="modal-close" onclick="closeRefiningOutput()" aria-label="Close">×</button></div><p class="move-confirmation-intro">The inputs will be marked Refined and one finished item will return to Available inventory.</p><div class="move-confirmation-summary"><div><span>Input items</span><strong>${items.length}</strong></div><div><span>Input weight</span><strong>${fmtWeight(inputWeight)}</strong></div><div><span>Input cost</span><strong>${fmtMoney(inputCost)}</strong></div></div><div class="form-grid refining-simple-output"><div class="field"><label>Output purity / karat</label><select id="rf_output_purity"><option value="">— select purity —</option>${purities.map(purity => `<option value="${esc(purity)}">${esc(purity)}</option>`).join('')}<option value="__custom__">Custom karat / purity</option></select></div><div class="field"><label>Output weight (g)</label><input id="rf_output_weight" type="number" min="0.01" step="0.01"></div><div class="field is-hidden" id="rf_output_custom_field"><label>Custom output purity</label><input id="rf_output_custom" maxlength="40" placeholder="e.g. 23K or 99.9%"></div></div><div class="form-actions"><button class="btn secondary" onclick="closeRefiningOutput()">Cancel</button><button class="btn" onclick="completeRefiningOutput('${esc(batch.id)}')">Record output</button></div></div>`;
    modal.addEventListener('click', event => { if (event.target === modal)
        closeRefiningOutput(); });
    document.body.appendChild(modal);
    document.getElementById('rf_output_purity')?.addEventListener('change', event => document.getElementById('rf_output_custom_field')?.classList.toggle('is-hidden', event.target.value !== '__custom__'));
}
async function completeRefiningOutput(id) {
    if (!beginRefiningAction())
        return;
    const batch = db.refiningBatches.find(record => record.id === id);
    if (!batch || batch.status !== 'Open') {
        finishRefiningAction();
        return;
    }
    const selected = val('rf_output_purity'), purity = selected === '__custom__' ? val('rf_output_custom').trim() : selected, weight = Number(val('rf_output_weight'));
    if (!purity) {
        finishRefiningAction();
        toast('Select the output purity or karat');
        return;
    }
    if (!Number.isFinite(weight) || weight <= 0) {
        finishRefiningAction();
        toast('Enter a valid output weight');
        return;
    }
    const items = (batch.itemIds || []).map(itemId => db.stock.find(item => item.id === itemId)).filter(Boolean);
    if (items.length !== (batch.itemIds || []).length || items.some(item => item.status !== 'For Refining' || item.refiningBatchId !== batch.id || Number(item.currentWeight) <= 0)) {
        finishRefiningAction();
        toast('One or more refining inputs changed. Refresh and try again.');
        return;
    }
    const beforeState = JSON.parse(JSON.stringify(db)), inputCost = items.reduce((sum, item) => sum + Number(item.cost || 0), 0), outputWeight = roundWeight(weight), outputCost = roundMoney(inputCost), outputItemId = uid('stk');
    items.forEach(item => { item.currentWeight = 0; item.cost = 0; item.status = 'Refined'; delete item.refiningBatchId; });
    db.stock.push({ id: outputItemId, date: todayStr(), customerId: '', customerName: `Refining output · ${batch.refiner || 'In-house refining'}`, metal: batch.metal, itemType: 'Scrap', karat: purity, grossWeight: outputWeight, deductions: 0, netWeight: outputWeight, currentWeight: outputWeight, rate: roundMoney(outputCost / outputWeight), suggestedAmount: 0, payout: 0, overrideReason: '', paymentMethod: 'Refining transfer', staff: currentUser?.displayName || batch.refiner, status: 'Available', remarks: batch.notes || `Output from ${batch.id}`, cost: outputCost, sourceRefiningBatchId: batch.id });
    Object.assign(batch, { status: 'Completed', outputItemId, outputMetal: batch.metal, outputPurity: purity, outputWeight, outputCost, outputStatus: 'Available', expectedYield: outputWeight, actualYield: outputWeight, variance: 0, refiningCharges: 0, returnedMetal: outputWeight });
    if (!await saveDB()) {
        finishRefiningAction();
        db = beforeState;
        toast('Refining output was not recorded; all changes were rolled back');
        return;
    }
    finishRefiningAction();
    closeRefiningOutput();
    render();
    toast(`${batch.id}: output returned to inventory`);
}
async function returnRefiningBatch(id) {
    if (!beginRefiningAction())
        return;
    const batch = db.refiningBatches.find(record => record.id === id);
    if (!batch || batch.status !== 'Open' || !adminEditGuard()) {
        finishRefiningAction();
        return;
    }
    if (!confirm(`Return “${batch.name || batch.id}” to Current Inventory?`)) {
        finishRefiningAction();
        return;
    }
    const items = (batch.itemIds || []).map(itemId => db.stock.find(item => item.id === itemId)).filter(Boolean);
    if (items.length !== (batch.itemIds || []).length || items.some(item => item.status !== 'For Refining' || item.refiningBatchId !== batch.id)) {
        finishRefiningAction();
        toast('One or more refining inputs changed. Refresh and try again.');
        return;
    }
    const beforeState = JSON.parse(JSON.stringify(db));
    items.forEach((item, index) => { const snapshot = batch.itemSnapshots?.[index]; item.status = snapshot?.status || 'For Refining'; item.cost = roundMoney(snapshot?.cost ?? item.cost); delete item.refiningBatchId; });
    db.refiningBatches = db.refiningBatches.filter(record => record.id !== id);
    if (!await saveDB()) {
        finishRefiningAction();
        db = beforeState;
        toast('The refining batch was not returned');
        return;
    }
    finishRefiningAction();
    render();
    toast(`${batch.name || batch.id} returned to Current Inventory`);
}
let editingRefiningId = null;
function openRefiningEdit(id) {
    const record = db.refiningBatches.find(r => r.id === id);
    if (!record || !adminEditGuard())
        return;
    editingRefiningId = id;
    const outputLocked = Boolean(record.outputItemId);
    openAdminEditModal('Edit refining batch', `<div class="form-grid">
    <div class="field"><label>Date</label><input id="edit_refining_date" type="date" value="${esc(record.date || todayStr())}"></div>
    <div class="field"><label>Refiner</label><input id="edit_refining_refiner" value="${esc(record.refiner || '')}"></div>
    <div class="field"><label>Expected yield (g)</label><input id="edit_refining_expected" type="number" min="0" step="0.01" value="${Number(record.expectedYield) || 0}"></div>
    <div class="field"><label>Actual yield (g)</label><input id="edit_refining_actual" type="number" min="0" step="0.01" value="${Number(record.actualYield) || 0}" ${outputLocked ? 'readonly' : ''}></div>
    <div class="field"><label>Refining charges (PHP)</label><input id="edit_refining_charges" type="number" min="0" step="0.01" value="${Number(record.refiningCharges) || 0}" ${outputLocked ? 'readonly' : ''}></div>
    <div class="field"><label>Output weight (g)</label><input id="edit_refining_returned" type="number" min="0" step="0.01" value="${Number(record.outputWeight ?? record.returnedMetal) || 0}" ${outputLocked ? 'readonly' : ''}></div>
    <div class="field span-2"><label>Remarks</label><textarea id="edit_refining_remarks">${esc(record.remarks || '')}</textarea></div>
  </div><p class="form-note">${outputLocked ? 'Output purity, weight, charges, and input items are locked because they define the consolidated inventory item.' : 'Input items and input weight remain locked. Variance is recalculated automatically.'}</p>`, 'saveRefiningEdit', 'deleteRefiningRecord');
}
async function saveRefiningEdit() {
    if (!adminEditGuard())
        return;
    const record = db.refiningBatches.find(r => r.id === editingRefiningId);
    if (!record)
        return;
    const expected = Number(val('edit_refining_expected')), actual = Number(val('edit_refining_actual')), charges = Number(val('edit_refining_charges')), returned = Number(val('edit_refining_returned'));
    if (!val('edit_refining_date') || !val('edit_refining_refiner').trim()) {
        toast('Date and refiner are required');
        return;
    }
    if ([expected, actual, charges, returned].some(value => !Number.isFinite(value) || value < 0)) {
        toast('Yield, charges, and returned metal must be valid non-negative values');
        return;
    }
    const date = val('edit_refining_date'), refiner = val('edit_refining_refiner').trim(), remarks = val('edit_refining_remarks').trim();
    Object.assign(record, { date, refiner, expectedYield: roundWeight(expected), actualYield: roundWeight(actual), variance: roundWeight(actual - expected), refiningCharges: roundMoney(charges), returnedMetal: roundWeight(returned), remarks });
    const outputItem = record.outputItemId ? db.stock.find(item => item.id === record.outputItemId) : null;
    if (outputItem) {
        outputItem.date = date;
        outputItem.customerName = `Refining output · ${refiner}`;
        if (remarks)
            outputItem.remarks = remarks;
    }
    closeAdminEditModal();
    await saveDB();
    render();
    toast('Refining batch updated');
}
async function deleteRefiningRecord() {
    if (!adminEditGuard())
        return;
    const record = db.refiningBatches.find(r => r.id === editingRefiningId);
    if (!record)
        return;
    const snapshots = (record.itemSnapshots?.length ? record.itemSnapshots : (record.itemIds || []).map(itemId => {
        const item = db.stock.find(s => s.id === itemId);
        const previouslyReleased = db.liquidations.reduce((sum, batch) => sum + (batch.lines || []).filter(line => line.itemId === itemId).reduce((lineSum, line) => lineSum + Number(line.weight || 0), 0), 0);
        return { itemId, currentWeight: Math.max(0, (Number(item?.netWeight) || 0) - previouslyReleased), status: 'For Refining' };
    }));
    const items = snapshots.map(snapshot => ({ snapshot, item: db.stock.find(s => s.id === snapshot.itemId) }));
    if (items.some(entry => !entry.item)) {
        toast('Cannot reverse this batch because an inventory item is missing');
        return;
    }
    const outputItem = record.outputItemId ? db.stock.find(item => item.id === record.outputItemId) : null;
    if (record.outputItemId && !outputItem) {
        toast('Cannot reverse this batch because its output inventory item is missing');
        return;
    }
    if (outputItem) {
        const usedInLiquidation = db.liquidations.some(batch => (batch.lines || []).some(line => line.itemId === outputItem.id));
        const usedInRefining = db.refiningBatches.some(batch => batch.id !== record.id && (batch.itemIds || []).includes(outputItem.id));
        const usedInRetail = db.retailSales.some(sale => sale.itemId === outputItem.id);
        if (usedInLiquidation || usedInRefining || usedInRetail) {
            toast('Delete the later transaction using the refined output before reversing this batch');
            return;
        }
        if (Math.abs(Number(outputItem.currentWeight) - Number(record.outputWeight ?? record.returnedMetal)) > 0.005 || Math.abs(Number(outputItem.cost) - Number(record.outputCost)) > 0.01) {
            toast('The refined output inventory has changed and this batch cannot be reversed safely');
            return;
        }
    }
    if (items.some(entry => entry.item.status === 'Sold' || db.retailSales.some(sale => sale.itemId === entry.item.id))) {
        toast('Delete the later retail sale before reversing this refining batch');
        return;
    }
    if (items.some(entry => Number(entry.item.currentWeight) !== 0 || !['Refined', 'Liquidated'].includes(entry.item.status))) {
        toast('Inventory has changed and this refining batch cannot be reversed safely');
        return;
    }
    if (!await confirmDeletion('Delete refining batch?', `Remove the refined output and restore the original input inventory.`, [
        { label: 'Refiner', value: record.refiner }, { label: 'Date', value: fmtDate(record.date) },
        { label: 'Input items restored', value: String(items.length) }, { label: 'Output removed', value: fmtWeight(record.outputWeight ?? record.returnedMetal) }
    ]))
        return;
    if (outputItem)
        db.stock = db.stock.filter(item => item.id !== outputItem.id);
    items.forEach(({ snapshot, item }) => { item.currentWeight = roundWeight(snapshot.currentWeight); item.cost = roundMoney(snapshot.cost ?? item.cost); item.status = snapshot.status || 'For Refining'; });
    db.refiningBatches = db.refiningBatches.filter(r => r.id !== record.id);
    closeAdminEditModal();
    await saveDB();
    render();
    toast('Refining batch deleted and inventory restored');
}
/* ============================= RETAIL SALES ============================= */
let lastRetailSaleId = null;
let retailSaleSaving = false;
function renderRetail() {
    const eligible = db.stock.filter(s => !s.inventoryPoolId && s.status === 'Available' && s.itemType === 'Jewelry' && s.currentWeight > 0);
    return `
  <section class="block">
    <h2 class="block-title">Sell a jewelry item</h2>
    <div class="form-grid">
      <div class="field span-2"><label>Item</label>
        <select id="rt_item" onchange="selectRetailSaleItem()">
          <option value="">— choose item —</option>
          ${eligible.map(s => `<option value="${s.id}">${fmtDate(s.date)} · ${s.metal} ${esc(s.karat)} · ${fmtWeight(s.currentWeight)} · cost ${fmtMoney(s.cost)}</option>`).join('')}
        </select>
        ${!eligible.length ? `<span class="hint">No available jewelry is currently in stock.</span>` : ''}
      </div>
      <div class="field"><label>Buyer name</label><input id="rt_buyer" placeholder="Walk-in customer"></div>
      <div class="field"><label>Sale date</label><input id="rt_date" type="date" value="${todayStr()}"></div>
      <div class="field"><label>Weight to sell (g)</label><input id="rt_weight" type="number" min="0.01" step="0.01" disabled oninput="updateRetailSalePreview()"><span class="hint" id="rt_weight_hint">Choose an item first.</span></div>
      <div class="field"><label>Cost basis (automatic)</label><input id="rt_cost" value="" readonly><span class="hint" id="rt_remaining_hint"></span></div>
      <div class="field"><label>Sale price (PHP)</label><input id="rt_price" type="number" min="0" step="0.01"></div>
    </div>
    <div class="form-actions"><button class="btn" id="record_retail_sale" onclick="submitRetail()">Record sale</button></div>
  </section>

  <section class="block">
    <h2 class="block-title">Retail sales history</h2>
    ${tableOrEmpty(db.retailSales.slice().sort((a, b) => b.date.localeCompare(a.date)), r => `<tr><td>${fmtDate(r.date)}</td><td>${esc(r.buyer)}</td><td class="num">${fmtWeight(r.weight)}</td><td class="num">${fmtMoney(r.salePrice)}</td>
      <td class="num">${fmtMoney(r.cost)}</td><td class="num" style="color:${r.margin >= 0 ? 'var(--sage)' : 'var(--rust)'}">${fmtMoney(r.margin)}</td><td><div class="form-actions"><button class="btn secondary small" onclick="printRetailSummary('${r.id}')">Summary</button>${adminEditButton('Retail', r.id)}</div></td></tr>`, ['Date', 'Buyer', 'Weight', 'Sale price', 'Cost', 'Margin', 'Actions'], 'No retail sales recorded yet.')}
  </section>
  `;
}
function prepareRetailSaleAllocation(item, requestedWeight) {
    const availableWeight = roundWeight(Number(item?.currentWeight || 0)), availableCost = roundMoney(Number(item?.cost || 0)), weight = roundWeight(Number(requestedWeight));
    if (!item || item.inventoryPoolId || item.status !== 'Available' || item.itemType !== 'Jewelry' || weight < 0.01 || weight > availableWeight + 0.005)
        return null;
    const soldWeight = weight >= availableWeight - 0.005 ? availableWeight : weight, cost = soldWeight === availableWeight ? availableCost : roundMoney(availableCost * (soldWeight / availableWeight));
    return { weight: soldWeight, cost, remainingWeight: roundWeight(availableWeight - soldWeight), remainingCost: roundMoney(availableCost - cost) };
}
function selectRetailSaleItem() {
    const item = db.stock.find(record => record.id === val('rt_item')), weight = document.getElementById('rt_weight');
    if (weight) {
        weight.disabled = !item;
        weight.max = item ? String(item.currentWeight) : '';
        weight.value = item ? String(item.currentWeight) : '';
    }
    updateRetailSalePreview();
}
function updateRetailSalePreview() {
    const item = db.stock.find(record => record.id === val('rt_item')), prepared = prepareRetailSaleAllocation(item, val('rt_weight'));
    const cost = document.getElementById('rt_cost'), weightHint = document.getElementById('rt_weight_hint'), remainingHint = document.getElementById('rt_remaining_hint');
    if (cost)
        cost.value = prepared ? fmtMoneyExact(prepared.cost) : '';
    if (weightHint)
        weightHint.textContent = item ? `${fmtWeight(item.currentWeight)} available` : 'Choose an item first.';
    if (remainingHint)
        remainingHint.textContent = prepared ? `${fmtWeight(prepared.remainingWeight)} and ${fmtMoneyExact(prepared.remainingCost)} will remain in Inventory.` : '';
}
function applyRetailSaleAllocation(item, prepared, details) {
    if (!item || !prepared || !details || Number(details.salePrice) <= 0)
        return null;
    const previousStatus = item.status;
    item.currentWeight = prepared.remainingWeight;
    item.cost = prepared.remainingCost;
    item.status = prepared.remainingWeight > 0 ? 'Available' : 'Sold';
    const sale = { id: uid('rtl'), date: details.date, itemId: item.id, buyer: details.buyer || 'Walk-in', salePrice: roundMoney(details.salePrice), cost: prepared.cost, margin: roundMoney(Number(details.salePrice) - prepared.cost), itemSummary: `${item.metal} ${item.karat} ${item.itemType}`, weight: prepared.weight, inventoryAllocation: true, partialAllocation: prepared.remainingWeight > 0, previousStatus, remainingWeightAfter: prepared.remainingWeight, remainingCostAfter: prepared.remainingCost };
    db.retailSales.push(sale);
    lastRetailSaleId = sale.id;
    return sale;
}
async function submitRetail() {
    if (retailSaleSaving)
        return;
    const itemId = val('rt_item');
    if (!itemId) {
        toast('Choose an item to sell');
        return;
    }
    const item = db.stock.find(s => s.id === itemId);
    const price = parseFloat(val('rt_price'));
    if (!price || price <= 0) {
        toast('Enter a valid sale price');
        return;
    }
    const prepared = prepareRetailSaleAllocation(item, val('rt_weight'));
    if (!prepared) {
        toast(`Enter a weight between 0.01 g and ${Number(item?.currentWeight || 0).toFixed(2)} g`);
        return;
    }
    const buyer = val('rt_buyer').trim() || 'Walk-in';
    const beforeState = JSON.parse(JSON.stringify(db)), button = document.getElementById('record_retail_sale');
    retailSaleSaving = true;
    if (button) {
        button.disabled = true;
        button.setAttribute('aria-busy', 'true');
    }
    try {
        const sale = applyRetailSaleAllocation(item, prepared, { buyer, date: val('rt_date'), salePrice: price });
        if (!sale) {
            toast('The retail sale could not be prepared');
            return;
        }
        if (!await saveDB()) {
            db = beforeState;
            render();
            toast('The retail sale was not recorded');
            return;
        }
        render();
        toast(prepared.remainingWeight > 0 ? `Partial sale recorded; ${fmtWeight(prepared.remainingWeight)} remains in Inventory` : 'Sale recorded');
    }
    finally {
        retailSaleSaving = false;
        const currentButton = document.getElementById('record_retail_sale');
        if (currentButton) {
            currentButton.disabled = false;
            currentButton.removeAttribute('aria-busy');
        }
    }
}
let editingRetailId = null;
function openRetailEdit(id) {
    const record = db.retailSales.find(r => r.id === id);
    if (!record || !adminEditGuard())
        return;
    editingRetailId = id;
    openAdminEditModal('Edit retail sale', `<div class="form-grid">
    <div class="field"><label>Sale date</label><input id="edit_retail_date" type="date" value="${esc(record.date || todayStr())}"></div>
    <div class="field"><label>Buyer</label><input id="edit_retail_buyer" value="${esc(record.buyer || '')}"></div>
    <div class="field span-2"><label>Sale price (PHP)</label><input id="edit_retail_price" type="number" min="0" step="0.01" value="${Number(record.salePrice)}"></div>
  </div><p class="form-note">The sold item and inventory cost remain locked. Margin is recalculated automatically.</p>`, 'saveRetailEdit', 'deleteRetailRecord');
}
async function saveRetailEdit() {
    if (!adminEditGuard())
        return;
    const record = db.retailSales.find(r => r.id === editingRetailId);
    if (!record)
        return;
    const price = Number(val('edit_retail_price')), buyer = val('edit_retail_buyer').trim();
    if (!val('edit_retail_date') || !buyer) {
        toast('Date and buyer are required');
        return;
    }
    if (!Number.isFinite(price) || price <= 0) {
        toast('Enter a valid sale price');
        return;
    }
    record.date = val('edit_retail_date');
    record.buyer = buyer;
    record.salePrice = roundMoney(price);
    record.margin = roundMoney(price - Number(record.cost));
    closeAdminEditModal();
    await saveDB();
    render();
    toast('Retail sale updated');
}
async function deleteRetailRecord() {
    if (!adminEditGuard())
        return;
    const record = db.retailSales.find(r => r.id === editingRetailId);
    if (!record)
        return;
    const item = db.stock.find(s => s.id === record.itemId);
    if (!item) {
        toast('Cannot reverse this sale because its inventory item is missing');
        return;
    }
    if (record.inventoryAllocation === true) {
        const remainingWeight = roundWeight(record.remainingWeightAfter), remainingCost = roundMoney(record.remainingCostAfter), expectedStatus = remainingWeight > 0 ? 'Available' : 'Sold';
        if (item.status !== expectedStatus || Math.abs(Number(item.currentWeight) - remainingWeight) > .005 || Math.abs(Number(item.cost) - remainingCost) > .01) {
            toast('Delete later transactions for this jewelry item before reversing this sale');
            return;
        }
        if (!await confirmDeletion('Delete retail sale?', `Remove this sale and restore its sold weight and cost to inventory.`, [
            { label: 'Buyer', value: record.buyer }, { label: 'Date', value: fmtDate(record.date) },
            { label: 'Weight restored', value: fmtWeight(record.weight) }, { label: 'Cost restored', value: fmtMoney(record.cost) }
        ]))
            return;
        const beforeState = JSON.parse(JSON.stringify(db));
        item.currentWeight = roundWeight(Number(item.currentWeight) + Number(record.weight || 0));
        item.cost = roundMoney(Number(item.cost) + Number(record.cost || 0));
        item.status = record.previousStatus || 'Available';
        db.retailSales = db.retailSales.filter(r => r.id !== record.id);
        if (!await saveDB()) {
            db = beforeState;
            render();
            toast('The retail sale was not deleted');
            return;
        }
        closeAdminEditModal();
        render();
        toast('Retail sale deleted and sold balance restored');
        return;
    }
    if (item.status !== 'Sold' || Number(item.currentWeight) !== 0) {
        toast('Inventory has changed and this retail sale cannot be reversed safely');
        return;
    }
    if (!await confirmDeletion('Delete retail sale?', `Remove this sale and return the jewelry item to available inventory.`, [
        { label: 'Buyer', value: record.buyer }, { label: 'Date', value: fmtDate(record.date) },
        { label: 'Item', value: record.itemSummary || `${item.metal} ${item.karat} ${item.itemType}` }, { label: 'Sale amount', value: fmtMoney(record.salePrice) }
    ]))
        return;
    const previouslyReleased = db.liquidations.reduce((sum, batch) => sum + (batch.lines || []).filter(line => line.itemId === item.id).reduce((lineSum, line) => lineSum + Number(line.weight || 0), 0), 0);
    item.currentWeight = roundWeight(Math.min(Number(record.weight) || Number(item.netWeight), Math.max(0, Number(item.netWeight) - previouslyReleased)));
    item.status = 'Available';
    db.retailSales = db.retailSales.filter(r => r.id !== record.id);
    closeAdminEditModal();
    await saveDB();
    render();
    toast('Retail sale deleted and item restored');
}
function printRetailSummary(id) {
    const sale = db.retailSales.find(r => r.id === id), item = sale && db.stock.find(s => s.id === sale.itemId);
    if (!sale) {
        toast('Sale summary not found');
        return;
    }
    const summary = sale.itemSummary || (item ? `${item.metal} ${item.karat} ${item.itemType}` : 'Jewelry item');
    const weight = sale.weight || (item && item.netWeight) || 0;
    const w = window.open('', '_blank', 'width=620,height=700');
    if (!w) {
        toast('Allow pop-ups to open the transaction summary');
        return;
    }
    w.document.write(`<!doctype html><html><head><title>Retail Sale ${esc(sale.id)}</title><style>body{font-family:Arial,sans-serif;max-width:620px;margin:45px auto;color:#222}h1{font-family:Georgia,serif}table{width:100%;border-collapse:collapse;margin-top:24px}td{padding:10px;border-bottom:1px solid #ddd}td:last-child{text-align:right}.foot{margin-top:35px;font-size:12px;color:#666}@media print{button{display:none}}</style></head><body><h1>ZPP Gold Trading</h1><p>Retail transaction summary</p><table><tr><td>Reference</td><td>${esc(sale.id)}</td></tr><tr><td>Date</td><td>${esc(fmtDate(sale.date))}</td></tr><tr><td>Buyer</td><td>${esc(sale.buyer)}</td></tr><tr><td>Item</td><td>${esc(summary)}</td></tr><tr><td>Weight</td><td>${esc(fmtWeight(weight))}</td></tr><tr><td>Sale price</td><td>${esc(fmtMoney(sale.salePrice))}</td></tr></table><p class="foot">This summary records the selected jewelry item removed from available inventory.</p><button onclick="window.print()">Print</button></body></html>`);
    w.document.close();
}
/* ============================= USER ACCOUNTS ============================= */
function renderUsers() {
    if (!isAdmin())
        return '<div class="empty-note">Administrator access required.</div>';
    return `
  <section class="block">
    <h2 class="block-title">Create an account</h2>
    <div class="form-grid">
      <div class="field"><label>Account holder</label><input id="usr_name" placeholder="Full name"></div>
      <div class="field"><label>Username</label><input id="usr_username" autocomplete="off" placeholder="e.g. juan.santos"></div>
      <div class="field"><label>Temporary password</label><input id="usr_password" type="password" autocomplete="new-password" placeholder="At least 8 characters"></div>
      <div class="field"><label>Role and access</label><select id="usr_role" onchange="updateRoleDescription()"><option value="staff">Staff — limited access</option><option value="admin">Admin — full access</option></select><span class="hint" id="usr_role_description">Can view rates, override grades, record purchases, view inventory, and manage customers.</span></div>
    </div>
    <div class="form-actions"><button class="btn" onclick="createUserAccount()">Create account</button><span class="form-note">Only administrators can create accounts or grant administrator access.</span></div>
  </section>
  <section class="block">
    <h2 class="block-title">Accounts</h2>
    <div id="user_accounts_table">${renderUserAccountsTable()}</div>
  </section>`;
}
function renderUserAccountsTable() {
    return tableOrEmpty(userAccounts, user => `<tr><td>${esc(user.displayName)}</td><td>${esc(user.username)}</td><td>${esc(user.role)}</td><td>${user.active ? 'Active' : 'Disabled'}</td><td>${esc(new Date(user.createdAt).toLocaleDateString('en-PH'))}</td><td>${adminEditButton('User', user.id)}</td></tr>`, ['Name', 'Username', 'Role', 'Status', 'Created', 'Actions'], 'Loading accounts…');
}
async function loadUserAccounts() {
    if (!isAdmin())
        return;
    try {
        const response = await fetch('/api/users', { cache: 'no-store' });
        if (!response.ok)
            throw new Error('Could not load accounts');
        userAccounts = (await response.json()).users || [];
        const container = document.getElementById('user_accounts_table');
        if (container)
            container.innerHTML = renderUserAccountsTable();
    }
    catch (error) {
        toast(error.message || 'Could not load accounts');
    }
}
function updateRoleDescription() {
    const description = document.getElementById('usr_role_description');
    if (description)
        description.textContent = val('usr_role') === 'admin'
            ? 'Full access to pricing, purchases, inventory, liquidation, refining, retail sales, reports, and user accounts.'
            : 'Can view rates, override grades, record purchases, view inventory, and manage customers.';
}
async function createUserAccount() {
    const displayName = val('usr_name').trim(), username = val('usr_username').trim(), password = val('usr_password'), role = val('usr_role');
    try {
        const response = await fetch('/api/users', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ displayName, username, password, role }) });
        const result = await response.json();
        if (!response.ok)
            throw new Error(result.error || 'Could not create account');
        toast(`${role === 'admin' ? 'Admin' : 'Staff'} account ${result.user.username} created`);
        ['usr_name', 'usr_username', 'usr_password'].forEach(id => { const input = document.getElementById(id); if (input)
            input.value = ''; });
        await loadUserAccounts();
    }
    catch (error) {
        toast(error.message || 'Could not create account');
    }
}
let editingUserId = null;
function openUserEdit(id) {
    const account = userAccounts.find(user => user.id === id);
    if (!account || !adminEditGuard())
        return;
    editingUserId = id;
    openAdminEditModal('Edit user account', `<div class="form-grid">
    <div class="field"><label>Account holder</label><input id="edit_user_name" value="${esc(account.displayName)}"></div>
    <div class="field"><label>Username</label><input value="${esc(account.username)}" disabled><span class="hint">Usernames cannot be changed.</span></div>
    <div class="field"><label>Role and access</label><select id="edit_user_role"><option value="staff" ${account.role === 'staff' ? 'selected' : ''}>Staff — limited access</option><option value="admin" ${account.role === 'admin' ? 'selected' : ''}>Admin — full access</option></select></div>
    <div class="field"><label>Account status</label><select id="edit_user_active"><option value="true" ${account.active ? 'selected' : ''}>Active</option><option value="false" ${!account.active ? 'selected' : ''}>Disabled</option></select></div>
    <div class="field"><label>New password <span class="hint">optional</span></label><input id="edit_user_password" type="password" autocomplete="new-password" placeholder="At least 8 characters"></div>
    <div class="field"><label>Confirm new password</label><input id="edit_user_password_confirm" type="password" autocomplete="new-password" placeholder="Re-enter the new password"></div>
  </div><p class="form-note">Leave both password fields blank to keep the current password. Changing your own password signs you out so you can verify the new one.</p>`, 'saveUserEdit', 'deleteUserRecord');
}
async function saveUserEdit() {
    if (!adminEditGuard())
        return;
    const account = userAccounts.find(user => user.id === editingUserId);
    if (!account)
        return;
    const displayName = val('edit_user_name').trim(), role = val('edit_user_role'), active = val('edit_user_active') === 'true', password = val('edit_user_password'), passwordConfirm = val('edit_user_password_confirm');
    if (!displayName) {
        toast('Account holder name is required');
        return;
    }
    if (password && password.length < 8) {
        toast('New password must be at least 8 characters');
        return;
    }
    if (password !== passwordConfirm) {
        toast('New passwords do not match');
        return;
    }
    try {
        const response = await fetch(`/api/users/${encodeURIComponent(account.id)}`, { method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ displayName, role, active, password }) });
        const result = await response.json();
        if (!response.ok)
            throw new Error(result.error || 'Could not update account');
        closeAdminEditModal();
        if (currentUser?.id === account.id && password) {
            await signOut();
            toast('Password updated. Sign in again using the new password.');
            return;
        }
        if (currentUser?.id === account.id) {
            currentUser = { ...currentUser, displayName: result.user.displayName };
            showApp();
        }
        await loadUserAccounts();
        toast('User account updated');
    }
    catch (error) {
        toast(error.message || 'Could not update account');
    }
}
async function deleteUserRecord() {
    if (!adminEditGuard())
        return;
    const account = userAccounts.find(user => user.id === editingUserId);
    if (!account)
        return;
    if (account.id === currentUser?.id) {
        toast('You cannot delete the account currently signed in');
        return;
    }
    if (!await confirmDeletion('Delete user account?', `Permanently remove this account and revoke its access.`, [
        { label: 'Username', value: account.username }, { label: 'Role', value: account.role || 'User' }
    ]))
        return;
    try {
        const response = await fetch(`/api/users/${encodeURIComponent(account.id)}`, { method: 'DELETE' });
        const result = await response.json();
        if (!response.ok)
            throw new Error(result.error || 'Could not delete account');
        closeAdminEditModal();
        await loadUserAccounts();
        toast('User account deleted');
    }
    catch (error) {
        toast(error.message || 'Could not delete account');
    }
}
/* ============================= REPORTS ============================= */
function toCSV(rows, columns) {
    const head = columns.map(c => c.label).join(',');
    const body = rows.map(r => columns.map(c => {
        let v = typeof c.get === 'function' ? c.get(r) : r[c.key];
        v = (v == null ? '' : String(v)).replace(/"/g, '""');
        return `"${v}"`;
    }).join(',')).join('\n');
    return head + '\n' + body;
}
function downloadCSV(filename, csv) {
    const blob = new Blob([csv], { type: 'text/csv;charset=utf-8;' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    a.remove();
    URL.revokeObjectURL(url);
}
function exportStock() {
    downloadCSV('zpp_inventory.csv', toCSV(db.stock, [
        { label: 'Date', key: 'date' }, { label: 'Customer', key: 'customerName' }, { label: 'Metal', key: 'metal' }, { label: 'Karat', key: 'karat' },
        { label: 'Item type', key: 'itemType' }, { label: 'Gross weight', key: 'grossWeight' }, { label: 'Deductions', key: 'deductions' },
        { label: 'Net weight', key: 'netWeight' }, { label: 'Current weight', key: 'currentWeight' }, { label: 'Rate', key: 'rate' },
        { label: 'Payout', key: 'payout' }, { label: 'Cost remaining', key: 'cost' }, { label: 'Status', key: 'status' }, { label: 'Staff', key: 'staff' }
    ]));
}
function exportLiquidations() {
    downloadCSV('zpp_liquidations.csv', toCSV(liquidationHistoryRecords(), [
        { label: 'Liquidation ID', get: record => liquidationDisplayId(record.id) }, { label: 'Date', key: 'date' }, { label: 'Metal', key: 'metal' }, { label: 'Buyer/Refiner', key: 'buyer' }, { label: 'Number of items', get: record => liquidationItemCount(record) }, { label: 'Released weight', key: 'releasedWeight' },
        { label: 'Total sold by item', get: record => (record.lines || []).map(line => `${line.assay || 'Item'}: ${Number(line.sellingAmount ?? line.proceeds) || 0}`).join(' | ') },
        { label: 'Total sold', key: 'proceeds' }, { label: 'Payment status', key: 'paymentStatus' }, { label: 'Total cost', key: 'cost' }, { label: 'Profit', key: 'margin' }
    ]));
}
function exportRefining() {
    downloadCSV('zpp_refining.csv', toCSV(db.refiningBatches, [
        { label: 'Refining ID', key: 'id' }, { label: 'Date', key: 'date' }, { label: 'Metal', key: 'metal' }, { label: 'Refiner', key: 'refiner' }, { label: 'Staff', key: 'staff' },
        { label: 'Input item IDs', get: r => (r.itemIds || []).join(' | ') }, { label: 'Input weight', key: 'inputWeight' }, { label: 'Input cost', key: 'inputCost' },
        { label: 'Expected yield', key: 'expectedYield' }, { label: 'Actual yield', key: 'actualYield' }, { label: 'Variance', key: 'variance' },
        { label: 'Charges', key: 'refiningCharges' }, { label: 'Output purity', key: 'outputPurity' }, { label: 'Output weight', get: r => r.outputWeight ?? r.returnedMetal },
        { label: 'Output inventory cost', key: 'outputCost' }, { label: 'Status', key: 'status' }, { label: 'Notes', key: 'remarks' }
    ]));
}
function exportPurchases() {
    downloadCSV('zpp_purchase_history.csv', toCSV(purchaseHistoryRecords(), [
        { label: 'Date', key: 'date' }, { label: 'Seller', key: 'customerName' }, { label: 'Metal', key: 'metal' }, { label: 'Karat / purity', key: 'karat' },
        { label: 'Item type', key: 'itemType' }, { label: 'Net weight', key: 'netWeight' }, { label: 'Rate', key: 'rate' }, { label: 'Payout', key: 'payout' },
        { label: 'Payment method', key: 'paymentMethod' }, { label: 'Staff', key: 'staff' }, { label: 'Status', key: 'status' }
    ]));
}
function exportRetail() {
    downloadCSV('zpp_retail_sales.csv', toCSV(db.retailSales, [
        { label: 'Date', key: 'date' }, { label: 'Buyer', key: 'buyer' }, { label: 'Weight', key: 'weight' }, { label: 'Sale price', key: 'salePrice' }, { label: 'Cost', key: 'cost' }, { label: 'Margin', key: 'margin' }
    ]));
}
function exportCustomers() {
    downloadCSV('zpp_customers.csv', toCSV(db.customers, [
        { label: 'Name', key: 'name' }, { label: 'Contact', key: 'contact' }, { label: 'Notes', key: 'notes' }
    ]));
}
function exportRates() {
    downloadCSV('zpp_rate_history.csv', toCSV(visiblePricingHistory(), [
        { label: 'Effective date', key: 'effectiveDate' }, { label: 'Entered by', key: 'enteredBy' },
        { label: 'Gold 24K base', get: h => h.snapshot.gold.base }, { label: 'Silver base', get: h => h.snapshot.silver.base }, { label: 'Platinum base', get: h => h.snapshot.platinum.base }
    ]));
}
function closeCustomerHistoryModal() { document.getElementById('customer_history_modal')?.remove(); }
function filterCustomerHistory(value) {
    const query = String(value || '').trim().toLowerCase();
    const rows = Array.from(document.querySelectorAll('#customer_history_results [data-customer-history-search]'));
    let visible = 0;
    rows.forEach(row => {
        const matches = !query || String(row.dataset.customerHistorySearch || '').includes(query);
        row.hidden = !matches;
        if (matches)
            visible += 1;
    });
    const count = document.getElementById('customer_history_result_count');
    if (count)
        count.textContent = `Showing ${visible} of ${rows.length}`;
    document.getElementById('customer_history_search_empty')?.classList.toggle('is-hidden', visible > 0 || !rows.length);
}
function openCustomerHistoryModal() {
    closeCustomerHistoryModal();
    const purchases = purchaseHistoryRecords();
    const customers = db.customers.filter(customer => purchases.some(item => item.customerId === customer.id));
    const modal = document.createElement('div');
    modal.id = 'customer_history_modal';
    modal.className = 'modal-backdrop';
    modal.innerHTML = `<div class="inventory-move-modal" role="dialog" aria-modal="true" aria-labelledby="customer_history_title">
    <div class="summary-modal-head"><div><div class="eyebrow">${esc(purchaseHistoryFilterLabel())}</div><h2 id="customer_history_title">Customer history</h2><p class="form-note">Purchase totals grouped by customer for the selected dates.</p></div><button class="modal-close" onclick="closeCustomerHistoryModal()" aria-label="Close">×</button></div>
    <div class="dashboard-report-search customer-history-search"><div class="field"><label for="customer_history_search">Search customer</label><input id="customer_history_search" type="search" autocomplete="off" placeholder="Type a customer name" oninput="filterCustomerHistory(this.value)"></div><span id="customer_history_result_count">Showing ${customers.length} of ${customers.length}</span></div>
    <div id="customer_history_search_empty" class="empty-note is-hidden">No customers match your search.</div>
    <div id="customer_history_results">${tableOrEmpty(customers, customer => {
        const history = purchases.filter(item => item.customerId === customer.id);
        const totalWeight = history.reduce((sum, item) => sum + Number(item.netWeight || 0), 0);
        const totalPayout = history.reduce((sum, item) => sum + Number(item.payout || 0), 0);
        return `<tr data-customer-history-search="${dashboardSearchValue(customer.name, customer.contact)}"><td data-label="Customer"><strong>${esc(customer.name)}</strong></td><td data-label="Transactions" class="num">${history.length}</td><td data-label="Total weight sold" class="num">${fmtWeight(totalWeight)}</td><td data-label="Total payout" class="num">${fmtMoney(totalPayout)}</td></tr>`;
    }, ['Customer', 'Transactions', 'Total weight sold', 'Total payout'], 'No customer purchases match the selected dates.')}</div>
    <div class="form-actions" style="justify-content:flex-end;margin-top:18px;"><button class="btn" onclick="closeCustomerHistoryModal()">Close</button></div>
  </div>`;
    modal.addEventListener('click', event => { if (event.target === modal)
        closeCustomerHistoryModal(); });
    document.body.appendChild(modal);
    modal.querySelector('#customer_history_search')?.focus();
}
function renderLiquidationHistory() {
    const liquidations = liquidationHistoryRecords();
    const totalCost = liquidations.reduce((sum, item) => sum + Number(item.cost || 0), 0);
    const totalSold = liquidations.reduce((sum, item) => sum + Number(item.proceeds || 0), 0);
    const totalProfit = liquidations.reduce((sum, item) => sum + Number(item.margin || 0), 0);
    return `<section class="block">
    <div class="batch-head"><div><h2 class="block-title">Liquidation</h2><p class="form-note">Administrator record of all completed liquidation batches.</p></div><button class="btn small" onclick="exportLiquidations()">Download liquidation CSV</button></div>
    <div class="purchase-history-filter-card">
      <div class="purchase-history-filter-top"><div><strong>Liquidation date</strong><span>Choose a date range or use a quick option.</span></div><div class="purchase-history-presets"><button class="btn secondary small" onclick="setLiquidationHistoryDatePreset('today')">Today</button><button class="btn secondary small" onclick="setLiquidationHistoryDatePreset('month')">This month</button><button class="btn secondary small" onclick="setLiquidationHistoryDatePreset('all')" ${liquidationHistoryFrom || liquidationHistoryTo ? '' : 'disabled'}>Clear dates</button></div></div>
      <div class="purchase-history-date-row"><div class="field"><label for="liquidation_history_from">From</label><input id="liquidation_history_from" type="date" value="${esc(liquidationHistoryFrom)}"></div><div class="field"><label for="liquidation_history_to">To</label><input id="liquidation_history_to" type="date" value="${esc(liquidationHistoryTo)}"></div><button class="btn" onclick="applyLiquidationHistoryDates()">Apply dates</button></div>
      <div class="purchase-history-active-range"><span>Showing:</span><strong>${esc(liquidationHistoryFilterLabel())}</strong></div>
    </div>
    ${dashboardReportSearch('Search ID, date, buyer, metal, or status', liquidations.length)}
    <div class="stat-row" style="margin:16px 0;">
      <div class="stat"><div class="label">Liquidation batches</div><div class="value">${liquidations.length}</div></div>
      <div class="stat"><div class="label">Total cost</div><div class="value">${fmtMoney(totalCost)}</div></div>
      <div class="stat"><div class="label">Total sold</div><div class="value">${fmtMoney(totalSold)}</div></div>
      <div class="stat"><div class="label">Total profit</div><div class="value" style="color:${totalProfit >= 0 ? 'var(--sage)' : 'var(--rust)'}">${fmtMoney(totalProfit)}</div></div>
    </div>
    ${tableOrEmpty(liquidations, l => `<tr data-dashboard-search="${dashboardSearchValue(l.id, liquidationDisplayId(l.id), l.date, fmtDate(l.date), l.buyer, l.metal, l.paymentStatus)}"><td><button class="link-button" style="white-space:nowrap" onclick="openLiquidationDetails('${l.id}')">${esc(liquidationDisplayId(l.id))}</button></td><td>${fmtDate(l.date)}</td><td>${esc(l.buyer)}</td><td class="num">${liquidationItemCount(l)}</td>
      <td class="num">${fmtMoney(l.cost)}</td><td class="num">${fmtMoney(l.proceeds)}</td><td class="num" style="color:${l.margin >= 0 ? 'var(--sage)' : 'var(--rust)'}">${fmtMoney(l.margin)}</td><td>${esc(l.paymentStatus || '—')}</td><td><div class="form-actions"><button class="btn secondary small" onclick="openLiquidationDetails('${l.id}')">Details</button>${adminEditButton('Liquidation', l.id)}</div></td></tr>`, ['ID', 'Date', 'Buyer / refiner', 'Items', 'Total cost', 'Total sold', 'Profit', 'Status', 'Actions'], 'No liquidations recorded yet.')}
  </section>`;
}
function purchaseSellerKey(item) {
    const name = String(item.customerName || '').trim().replace(/\s+/g, ' ').toLocaleLowerCase('en-PH');
    // Unnamed sellers from separate transactions must never be merged together.
    return JSON.stringify([item.date, name ? 'seller' : 'transaction', name || item.batchId || item.id]);
}
function purchaseSellerGroups(purchases) {
    const groups = new Map();
    purchases.slice().sort(purchaseNewestFirst).forEach(item => {
        const key = purchaseSellerKey(item);
        if (!groups.has(key))
            groups.set(key, { key, date: item.date, seller: String(item.customerName || '').trim() || 'Walk-in', items: [], weight: 0, payout: 0 });
        const group = groups.get(key);
        group.items.push(item);
        group.weight += Number(item.netWeight || 0);
        group.payout += Number(item.payout || 0);
    });
    return [...groups.values()];
}
function purchaseSellerMetals(group) {
    return [...new Set(group.items.map(item => item.metal))].sort((a, b) => ['Gold', 'Silver', 'Platinum'].indexOf(a) - ['Gold', 'Silver', 'Platinum'].indexOf(b));
}
function purchaseSellerRow(group) {
    const statuses = [...new Set(group.items.map(item => item.status))], receipts = new Set(group.items.map(item => item.batchId || item.id));
    return `<tr data-dashboard-search="${dashboardSearchValue(group.date, fmtDate(group.date), group.seller, ...group.items.flatMap(item => [item.metal, item.karat, item.itemType, item.status, item.staff, item.batchId]))}"><td data-label="Date">${fmtDate(group.date)}</td><td data-label="Seller"><strong>${esc(group.seller)}</strong></td><td data-label="Items"><div class="purchase-seller-metals">${purchaseSellerMetals(group).map(metal => {
        const items = group.items.filter(item => item.metal === metal);
        return `<button type="button" class="purchase-seller-metal" data-purchase-seller-key="${esc(group.key)}" data-purchase-metal="${esc(metal)}" onclick="openPurchaseSellerMetal(this)" aria-label="View ${esc(metal)} items from ${esc(group.seller)} on ${esc(fmtDate(group.date))}"><strong>${esc(metal)}</strong><span class="purchase-metal-count">${items.length}</span></button>`;
    }).join('')}</div></td><td data-label="Net weight" class="num">${fmtWeight(group.weight)}</td><td data-label="Payout" class="num">${fmtMoney(group.payout)}</td><td data-label="Status">${statuses.length === 1 ? statusPill(statuses[0]) : '<span class="hint">Multiple statuses</span>'}</td><td data-label="Details"><div class="purchase-details"><span class="hint">${group.items.length} item${group.items.length === 1 ? '' : 's'} · ${receipts.size} receipt${receipts.size === 1 ? '' : 's'}</span><div class="form-actions"><button type="button" class="btn secondary small" data-purchase-seller-key="${esc(group.key)}" onclick="openPurchaseSellerAction(this,'receipt')">Receipt</button>${isAdmin() ? `<button type="button" class="btn secondary small" data-purchase-seller-key="${esc(group.key)}" onclick="openPurchaseSellerAction(this,'edit')">Edit</button><button type="button" class="btn secondary small" data-purchase-seller-key="${esc(group.key)}" onclick="openPurchaseSellerAction(this,'reverse')">Reverse purchase</button>` : ''}</div></div></td></tr>`;
}
function openPurchaseSellerAction(button, action) {
    if (!['receipt', 'edit', 'reverse'].includes(action))
        return;
    if (action !== 'receipt' && !adminEditGuard())
        return;
    const items = db.stock.filter(item => isPurchaseRecord(item) && purchaseHistoryDateMatch(item) && purchaseSellerKey(item) === button.dataset.purchaseSellerKey).sort(purchaseNewestFirst);
    if (!items.length) {
        toast('These purchases are no longer available in this date range');
        return;
    }
    const grouped = new Map();
    items.forEach(item => { const id = action === 'edit' ? item.id : item.batchId || item.id; if (!grouped.has(id))
        grouped.set(id, []); grouped.get(id).push(item); });
    const rows = Array.from(grouped, ([id, records]) => ({ id, records: action === 'edit' ? records : db.stock.filter(item => isPurchaseRecord(item) && (item.batchId || item.id) === id) }));
    if (rows.length === 1) {
        if (action === 'receipt')
            openPurchaseReceipt(rows[0].id);
        else if (action === 'reverse')
            openPurchaseHistoryReversal(rows[0].id);
        else
            openInventoryEdit(rows[0].id);
        return;
    }
    closePurchaseSellerItems();
    purchaseSellerReturnFocus = button;
    const title = action === 'receipt' ? 'Choose receipt to print' : action === 'reverse' ? 'Choose transaction to reverse' : 'Choose item to edit';
    const handler = action === 'receipt' ? 'openPurchaseReceipt(this.dataset.purchaseActionId)' : action === 'reverse' ? 'openPurchaseHistoryReversal(this.dataset.purchaseActionId)' : 'openInventoryEdit(this.dataset.purchaseActionId)';
    const label = action === 'receipt' ? 'Receipt' : action === 'reverse' ? 'Reverse purchase' : 'Edit';
    const modal = document.createElement('div');
    modal.id = 'purchase_seller_items_modal';
    modal.className = 'modal-backdrop';
    modal.innerHTML = `<div class="inventory-move-modal purchase-seller-items-modal" role="dialog" aria-modal="true" aria-labelledby="purchase_seller_items_title"><div class="summary-modal-head"><div><p class="eyebrow">${esc(items[0].customerName || 'Walk-in')} · ${esc(fmtDate(items[0].date))}</p><h2 id="purchase_seller_items_title">${title}</h2></div><button class="modal-close" type="button" onclick="closePurchaseSellerItems()" aria-label="Close">×</button></div>${tableOrEmpty(rows, row => `<tr><td>${action === 'edit' ? `${esc(row.records[0].metal)} ${esc(gradeLabel(row.records[0].metal, row.records[0].karat))} · ${esc(row.records[0].itemType)}` : esc(row.id)}</td><td>${row.records.length}</td><td class="num">${fmtWeight(row.records.reduce((sum, item) => sum + Number(item.netWeight || 0), 0))}</td><td class="num">${fmtMoney(row.records.reduce((sum, item) => sum + Number(item.payout || 0), 0))}</td><td><button type="button" class="btn secondary small" data-purchase-action-id="${esc(row.id)}" onclick="${handler}">${label}</button></td></tr>`, [action === 'edit' ? 'Item' : 'Receipt', 'Items', 'Net weight', 'Payout', 'Action'])}</div>`;
    modal.addEventListener('click', event => { if (event.target === modal)
        closePurchaseSellerItems(); });
    modal.addEventListener('keydown', event => { if (event.key === 'Escape') {
        event.preventDefault();
        closePurchaseSellerItems();
    } });
    document.body.appendChild(modal);
    modal.querySelector('.modal-close')?.focus();
}
let purchaseSellerReturnFocus = null;
function closePurchaseSellerItems() {
    document.getElementById('purchase_seller_items_modal')?.remove();
    purchaseSellerReturnFocus?.focus();
    purchaseSellerReturnFocus = null;
}
function openPurchaseSellerMetal(button) {
    const key = button.dataset.purchaseSellerKey, metal = button.dataset.purchaseMetal;
    const items = db.stock.filter(item => isPurchaseRecord(item) && purchaseHistoryDateMatch(item) && purchaseSellerKey(item) === key && item.metal === metal);
    if (!items.length) {
        toast('These purchase items are no longer available in this date range');
        return;
    }
    closePurchaseSellerItems();
    purchaseSellerReturnFocus = button;
    const first = items[0], weight = items.reduce((sum, item) => sum + Number(item.netWeight || 0), 0), payout = items.reduce((sum, item) => sum + Number(item.payout || 0), 0);
    const modal = document.createElement('div');
    modal.id = 'purchase_seller_items_modal';
    modal.className = 'modal-backdrop';
    modal.innerHTML = `<div class="inventory-move-modal purchase-seller-items-modal" role="dialog" aria-modal="true" aria-labelledby="purchase_seller_items_title"><div class="summary-modal-head"><div><p class="eyebrow">${esc(fmtDate(first.date))} · ${items.length} item${items.length === 1 ? '' : 's'}</p><h2 id="purchase_seller_items_title">${esc(first.customerName || 'Walk-in')} · ${esc(metal)}</h2></div><button class="modal-close" type="button" onclick="closePurchaseSellerItems()" aria-label="Close">×</button></div><div class="move-confirmation-summary"><div><span>Total weight</span><strong>${fmtWeight(weight)}</strong></div><div><span>Total payout</span><strong>${fmtMoney(payout)}</strong></div></div>${tableOrEmpty(items, item => `<tr><td><strong>${esc(gradeLabel(item.metal, item.karat))}</strong> · ${esc(item.itemType)}</td><td class="num">${fmtWeight(item.netWeight)}</td><td class="num">${fmtMoney(item.payout)}</td></tr>`, ['Karat / purity', 'Net weight', 'Payout'])}<div class="form-actions"><button class="btn secondary" type="button" onclick="closePurchaseSellerItems()">Close</button></div></div>`;
    modal.addEventListener('click', event => { if (event.target === modal)
        closePurchaseSellerItems(); });
    modal.addEventListener('keydown', event => { if (event.key === 'Escape') {
        event.preventDefault();
        closePurchaseSellerItems();
    } });
    document.body.appendChild(modal);
    modal.querySelector('.modal-close')?.focus();
}
function renderPurchaseHistory() {
    const allPurchases = db.stock.filter(isPurchaseRecord);
    const purchases = allPurchases.filter(purchaseHistoryDateMatch).slice().sort(purchaseNewestFirst);
    const sellerGroups = purchaseSellerGroups(purchases);
    const purchaseWeight = purchases.reduce((sum, item) => sum + Number(item.netWeight || 0), 0);
    const purchasePayout = purchases.reduce((sum, item) => sum + Number(item.payout || 0), 0);
    return `<div id="dashboard_report_content" class="dashboard-report-content">
  <section class="block recent-purchases purchase-history">
    <div class="batch-head"><div><h2 class="block-title">Purchase</h2><p class="form-note">Items are grouped by seller and purchase date. Choose a metal to view its items.</p></div><div class="form-actions">${isAdmin() ? `<button class="btn secondary small" onclick="openCustomerHistoryModal()">View customer history</button><button class="btn small" onclick="exportPurchases()">Download purchase CSV</button>` : ''}</div></div>
    <div class="purchase-history-filter-card">
      <div class="purchase-history-filter-top"><div><strong>Purchase date</strong><span>Choose a date range or use a quick option.</span></div><div class="purchase-history-presets"><button class="btn secondary small" onclick="setPurchaseHistoryDatePreset('today')">Today</button><button class="btn secondary small" onclick="setPurchaseHistoryDatePreset('month')">This month</button><button class="btn secondary small" onclick="setPurchaseHistoryDatePreset('all')" ${purchaseHistoryFrom || purchaseHistoryTo ? '' : 'disabled'}>Clear dates</button></div></div>
      <div class="purchase-history-date-row"><div class="field"><label for="purchase_history_from">From</label><input id="purchase_history_from" type="date" value="${esc(purchaseHistoryFrom)}"></div><div class="field"><label for="purchase_history_to">To</label><input id="purchase_history_to" type="date" value="${esc(purchaseHistoryTo)}"></div><button class="btn" onclick="applyPurchaseHistoryDates()">Apply dates</button></div>
      <div class="purchase-history-active-range"><span>Showing:</span><strong>${esc(purchaseHistoryFilterLabel())}</strong></div>
    </div>
    ${dashboardReportSearch('Search seller, metal, purity, status, or staff', sellerGroups.length)}
    <div class="stat-row" style="margin:16px 0;">
      <div class="stat"><div class="label">Items purchased</div><div class="value">${purchases.length}</div></div>
      <div class="stat"><div class="label">Total net weight</div><div class="value">${fmtWeight(purchaseWeight)}</div></div>
      <div class="stat"><div class="label">Total payout</div><div class="value">${fmtMoney(purchasePayout)}</div></div>
    </div>
    ${tableOrEmpty(sellerGroups, purchaseSellerRow, ['Date', 'Seller', 'Items', 'Net weight', 'Payout', 'Status', 'Details'], 'No purchases recorded yet.')}
  </section></div>`;
}
function renderReports() {
    const allPurchases = db.stock.filter(isPurchaseRecord);
    const allReadyStock = db.stock.filter(s => !s.inventoryPoolId && !s.refiningBatchId && (s.status === 'Available' || s.status === 'For Refining') && s.currentWeight > 0);
    const readyStock = allReadyStock.filter(readinessDateMatch).slice().sort((a, b) => b.date.localeCompare(a.date));
    const renderReadinessReport = () => `<div id="dashboard_report_content" class="dashboard-report-content"><section class="block">
    <div class="batch-head"><div><h2 class="block-title">Liquidation readiness</h2><p class="form-note">On-hand inventory that can be assigned to a liquidation batch or sent for refining.</p></div><button class="btn small" onclick="goTab('inventory')">Open inventory</button></div>
    <div class="purchase-history-filter-card">
      <div class="purchase-history-filter-top"><div><strong>Purchase date</strong><span>Defaults to the latest two weeks so the list stays manageable.</span></div><div class="purchase-history-presets"><button class="btn secondary small" onclick="setReadinessDatePreset('today')">Today</button><button class="btn secondary small" onclick="setReadinessDatePreset('two-weeks')">Last 2 weeks</button><button class="btn secondary small" onclick="setReadinessDatePreset('all')" ${readinessFrom || readinessTo ? '' : 'disabled'}>All dates</button></div></div>
      <div class="purchase-history-date-row"><div class="field"><label for="readiness_from">From</label><input id="readiness_from" type="date" value="${esc(readinessFrom)}"></div><div class="field"><label for="readiness_to">To</label><input id="readiness_to" type="date" value="${esc(readinessTo)}"></div><button class="btn" onclick="applyReadinessDates()">Apply dates</button></div>
      <div class="purchase-history-active-range"><span>Showing:</span><strong>${esc(readinessFilterLabel())}</strong><span>· ${readyStock.length} of ${allReadyStock.length} eligible items</span></div>
    </div>
    ${dashboardReportSearch('Search date, metal, purity, item type, or status', readyStock.length)}
    ${tableOrEmpty(readyStock, s => `<tr data-dashboard-search="${dashboardSearchValue(s.date, fmtDate(s.date), s.metal, s.karat, s.itemType, s.status, s.customerName)}"><td>${fmtDate(s.date)}</td><td><span class="metal-tag ${s.metal.toLowerCase()}">${s.metal}</span> ${esc(s.karat)}</td><td>${esc(s.itemType)}</td>
      <td class="num">${fmtWeight(s.currentWeight)}</td><td>${statusPill(s.status)}</td></tr>`, ['Date', 'Metal / karat', 'Type', 'Weight available', 'Status'], 'Nothing is currently eligible for liquidation.')}
  </section></div>`;
    const selectedReport = dashboardReportPanel === 'purchases' ? renderPurchaseHistory()
        : dashboardReportPanel === 'liquidations' ? `<div id="dashboard_report_content" class="dashboard-report-content">${renderLiquidationHistory()}</div>`
            : dashboardReportPanel === 'readiness' ? renderReadinessReport() : '';
    return `<section class="block dashboard-report-menu">
    <div><h2 class="block-title">Dashboard records</h2><p class="form-note">Open only the report you need. Select the active button again to close it.</p></div>
    <div class="dashboard-report-buttons">
      <button class="btn ${dashboardReportPanel === 'purchases' ? '' : 'secondary'}" aria-pressed="${dashboardReportPanel === 'purchases'}" onclick="toggleDashboardReport('purchases')"><span>Purchase</span><strong>${allPurchases.length}</strong></button>
      <button class="btn ${dashboardReportPanel === 'liquidations' ? '' : 'secondary'}" aria-pressed="${dashboardReportPanel === 'liquidations'}" onclick="toggleDashboardReport('liquidations')"><span>Liquidation</span><strong>${db.liquidations.length}</strong></button>
      <button class="btn ${dashboardReportPanel === 'readiness' ? '' : 'secondary'}" aria-pressed="${dashboardReportPanel === 'readiness'}" onclick="toggleDashboardReport('readiness')"><span>Liquidation readiness</span><strong>${allReadyStock.length}</strong></button>
    </div>
  </section>
  ${selectedReport}
  <section class="block export-ledger-compact">
    <details><summary>Export ledger data</summary><div class="stat-row">
      <div class="stat"><div class="label">Inventory ledger</div><button class="btn small" style="margin-top:8px;" onclick="exportStock()">Download CSV</button></div>
      <div class="stat"><div class="label">Liquidation</div><button class="btn small" style="margin-top:8px;" onclick="exportLiquidations()">Download CSV</button></div>
      <div class="stat"><div class="label">Refining history</div><button class="btn small" style="margin-top:8px;" onclick="exportRefining()">Download CSV</button></div>
      <div class="stat"><div class="label">Retail sales</div><button class="btn small" style="margin-top:8px;" onclick="exportRetail()">Download CSV</button></div>
      <div class="stat"><div class="label">Customers</div><button class="btn small" style="margin-top:8px;" onclick="exportCustomers()">Download CSV</button></div>
      <div class="stat"><div class="label">Rate history</div><button class="btn small" style="margin-top:8px;" onclick="exportRates()">Download CSV</button></div>
    </div></details>
  </section>`;
}
/* ============================= INIT ============================= */
function installLiquidationWeightDismiss() {
    if (typeof document === 'undefined')
        return;
    document.addEventListener?.('click', event => {
        document.querySelectorAll?.('.liquidation-weight-breakdown[open]').forEach(details => {
            if (!details.contains(event.target))
                details.open = false;
        });
    });
    document.addEventListener?.('keydown', event => {
        if (event.key !== 'Escape')
            return;
        document.querySelectorAll?.('.liquidation-weight-breakdown[open]').forEach(details => { details.open = false; details.querySelector('summary')?.focus(); });
    });
}
function installButtonDoubleClickGuard() {
    if (typeof document === 'undefined')
        return;
    document.addEventListener?.('click', event => {
        const button = event.target?.closest?.('button');
        if (!button || button.disabled)
            return;
        const now = Date.now(), lockedUntil = Number(button.dataset?.clickLockedUntil || 0);
        if (lockedUntil > now) {
            event.preventDefault();
            event.stopImmediatePropagation();
            return;
        }
        if (!button.dataset)
            return;
        button.dataset.clickLockedUntil = String(now + 1200);
        button.setAttribute?.('aria-busy', 'true');
        setTimeout(() => {
            if (Number(button.dataset?.clickLockedUntil || 0) <= Date.now()) {
                delete button.dataset.clickLockedUntil;
                button.removeAttribute?.('aria-busy');
            }
        }, 1250);
    }, true);
}
installButtonDoubleClickGuard();
installLiquidationWeightDismiss();
initializeAuth();
