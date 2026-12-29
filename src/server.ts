import http, { type IncomingMessage, type ServerResponse } from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { createHash, createHmac, randomBytes, scryptSync, timingSafeEqual } from 'node:crypto';
import { createClient, type Client, type InStatement } from '@libsql/client/web';
import { isDeepStrictEqual } from 'node:util';
import { gunzipSync } from 'node:zlib';

const currentDirectory = path.dirname(fileURLToPath(import.meta.url));
const parentDirectory = path.resolve(currentDirectory, '..');
const projectDirectory = fs.existsSync(path.join(parentDirectory, 'public'))
  ? parentDirectory
  : path.resolve(parentDirectory, '..');
const publicDirectory = path.join(projectDirectory, 'public');
const isVercel = Boolean(process.env.VERCEL);
const dataDirectory = isVercel ? path.join('/tmp', 'zpp-gold-trading') : path.join(projectDirectory, 'data');
const databaseFile = path.join(dataDirectory, 'zpp-gold-trading.db');
const upstreamApiUrl = process.env.ZPP_UPSTREAM_URL?.trim().replace(/\/$/, '') ?? '';
const tursoDatabaseUrl = process.env.TURSO_DATABASE_URL?.trim() ?? '';
const tursoAuthToken = process.env.TURSO_AUTH_TOKEN?.trim() ?? '';
const usesUpstream = Boolean(upstreamApiUrl);
const usesTurso = !usesUpstream && Boolean(tursoDatabaseUrl);
const host = '127.0.0.1';
const port = Number(process.env.ZPP_PORT ?? 4177);

interface LedgerRecord { id: string; [key: string]: unknown }
interface PricingSettings { [key: string]: unknown }
interface LedgerState {
  customers: LedgerRecord[];
  stock: LedgerRecord[];
  inventoryPools: LedgerRecord[];
  liquidationBatches: LedgerRecord[];
  liquidations: LedgerRecord[];
  refiningBatches: LedgerRecord[];
  retailSales: LedgerRecord[];
  pricingHistory: LedgerRecord[];
  pricing: PricingSettings | null;
  _revision?: number;
  _reversedLiquidationIds?: string[];
}
interface CashflowDaySetting {
  balanceBase: number;
  cashPaidBaseline: number;
  setAt: string;
  setBy: string;
  movementBaseline?: CashflowMovementBaseline;
  adjustments?: CashflowAdjustment[];
}
interface CashflowMovementBaseline {
  cashIn: number;
  manualCashOut: number;
  cashOut: number;
}
interface CashflowAdjustment {
  id: string;
  operation: 'set' | 'add' | 'deduct' | 'reset' | 'revert';
  amount: number;
  balanceAfter: number;
  note: string;
  createdAt: string;
  createdBy: string;
}
interface CashflowSettings { days: Record<string, CashflowDaySetting>; _storedValue?: string }
type UserRole = 'admin' | 'staff';
const DEFAULT_STAFF_PERMISSIONS = ['overview.view', 'gold.buy', 'gold.stock', 'gold.rates', 'gold.liquidate', 'gold.refine', 'gold.retail', 'gold.customers'];
interface AuthUser { id: string; username: string; displayName: string; role: UserRole; permissions: string[] }

const PUBLIC_GRADE_META: Record<string, Array<{ key: string; label: string }>> = {
  Gold: ['24K','23K','22K','21K','20K','18K','18K-BUO','17K','16K','14K','12K','10K','9K','8K','5K','98%','73%'].map(key => ({ key, label: key === '18K-BUO' ? '18K-Buo' : key })),
  Silver: ['999','925','900','800','750','600'].map(key => ({ key, label: ['750','600'].includes(key) ? `${Number(key) / 10}%` : key })),
  Platinum: ['999','950','900','850'].map(key => ({ key, label: key }))
};

export function validatePublicDailyRates(value: unknown): boolean {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const sheet = value as Record<string, any>;
  if (typeof sheet.effectiveDate !== 'string' || !sheet.effectiveDate) return false;
  if (!sheet.rates || typeof sheet.rates !== 'object' || Array.isArray(sheet.rates)) return false;
  for (const metal of Object.keys(PUBLIC_GRADE_META)) {
    const rates = sheet.rates[metal];
    if (!rates || typeof rates !== 'object' || Array.isArray(rates)) return false;
    for (const [key, raw] of Object.entries(rates)) {
      if (!PUBLIC_GRADE_META[metal].some(grade => grade.key === key) || !Number.isFinite(Number(raw)) || Number(raw) <= 0) return false;
    }
    if (!Object.keys(rates).length) return false;
  }
  return true;
}

export function publicPricingPayload(pricing: PricingSettings | null): { effectiveDate: string; unit: string; rates: Record<string, unknown[]> } {
  const sheet = pricing && typeof pricing === 'object' ? (pricing as Record<string, any>).publicDailyRates : null;
  if (!validatePublicDailyRates(sheet)) return { effectiveDate: '', unit: 'PHP per gram', rates: {} };
  const rates = Object.fromEntries(Object.entries(PUBLIC_GRADE_META).map(([metal, grades]) => [
    metal,
    grades.filter(grade => Number.isFinite(Number(sheet.rates[metal][grade.key])) && Number(sheet.rates[metal][grade.key]) > 0)
      .map(grade => ({ key: grade.key, label: grade.label, rate: Math.round(Number(sheet.rates[metal][grade.key])) }))
  ]));
  return { effectiveDate: sheet.effectiveDate, unit: 'PHP per gram', rates };
}

function isolatedPricingUpdate(current: PricingSettings | null, candidate: PricingSettings, scope: 'internal' | 'public'): PricingSettings {
  if (scope === 'public') return { ...current, publicDailyRates: candidate.publicDailyRates };
  const next = { ...candidate };
  if (current && Object.prototype.hasOwnProperty.call(current, 'publicDailyRates')) next.publicDailyRates = current.publicDailyRates;
  else delete next.publicDailyRates;
  return next;
}

if (!usesTurso && !usesUpstream) fs.mkdirSync(dataDirectory, { recursive: true });
const localDatabase = usesTurso || usesUpstream ? null : new DatabaseSync(databaseFile);
const tursoClient: Client | null = usesTurso ? createClient({ url: tursoDatabaseUrl, authToken: tursoAuthToken }) : null;
const schemaStatements = [
  'CREATE TABLE IF NOT EXISTS customers (id TEXT PRIMARY KEY, data TEXT NOT NULL)',
  'CREATE TABLE IF NOT EXISTS inventory (id TEXT PRIMARY KEY, data TEXT NOT NULL)',
  'CREATE TABLE IF NOT EXISTS inventory_pools (id TEXT PRIMARY KEY, data TEXT NOT NULL)',
  'CREATE TABLE IF NOT EXISTS liquidation_batches (id TEXT PRIMARY KEY, data TEXT NOT NULL)',
  'CREATE TABLE IF NOT EXISTS liquidations (id TEXT PRIMARY KEY, data TEXT NOT NULL)',
  'CREATE TABLE IF NOT EXISTS refining_batches (id TEXT PRIMARY KEY, data TEXT NOT NULL)',
  'CREATE TABLE IF NOT EXISTS retail_sales (id TEXT PRIMARY KEY, data TEXT NOT NULL)',
  'CREATE TABLE IF NOT EXISTS pricing_history (id TEXT PRIMARY KEY, data TEXT NOT NULL)',
  'CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT NOT NULL)',
  `CREATE TABLE IF NOT EXISTS users (
    id TEXT PRIMARY KEY,
    username TEXT NOT NULL UNIQUE,
    display_name TEXT NOT NULL,
    role TEXT NOT NULL CHECK(role IN ('admin', 'staff')),
    password_hash TEXT NOT NULL,
    salt TEXT NOT NULL,
    active INTEGER NOT NULL DEFAULT 1,
    permissions TEXT NOT NULL DEFAULT '[]',
    created_at TEXT NOT NULL
  )`
];

type SqlArgs = Array<string | number | null>;
type SqlStatement = { sql: string; args?: SqlArgs };

export async function withTransientDatabaseRetry<T>(operation: () => Promise<T>, attempts = 3, delayMs = 100): Promise<T> {
  let lastError: unknown;
  for (let attempt = 0; attempt < Math.max(1, attempts); attempt += 1) {
    try {
      return await operation();
    } catch (error) {
      lastError = error;
      if (attempt + 1 >= Math.max(1, attempts)) throw error;
      const waitMs = Math.max(0, delayMs) * (attempt + 1);
      if (waitMs) await new Promise(resolve => setTimeout(resolve, waitMs));
    }
  }
  throw lastError instanceof Error ? lastError : new Error('Database operation failed');
}

async function dbRun(sql: string, args: SqlArgs = []): Promise<void> {
  if (tursoClient) { await withTransientDatabaseRetry(() => tursoClient!.execute({ sql, args })); return; }
  localDatabase!.prepare(sql).run(...args);
}

async function dbAll<T>(sql: string, args: SqlArgs = []): Promise<T[]> {
  if (tursoClient) return (await withTransientDatabaseRetry(() => tursoClient!.execute({ sql, args }))).rows as unknown as T[];
  return localDatabase!.prepare(sql).all(...args) as unknown as T[];
}

async function dbGet<T>(sql: string, args: SqlArgs = []): Promise<T | undefined> {
  if (tursoClient) return (await withTransientDatabaseRetry(() => tursoClient!.execute({ sql, args }))).rows[0] as unknown as T | undefined;
  return localDatabase!.prepare(sql).get(...args) as unknown as T | undefined;
}

async function dbBatch(statements: SqlStatement[]): Promise<number[]> {
  if (tursoClient) {
    const results=await withTransientDatabaseRetry(() => tursoClient!.batch(statements.map(statement => ({ sql: statement.sql, args: statement.args ?? [] }) as InStatement), 'write'));
    return results.map(result=>Number(result.rowsAffected));
  }
  localDatabase!.exec('BEGIN IMMEDIATE');
  try {
    const changed=statements.map(statement=>Number(localDatabase!.prepare(statement.sql).run(...(statement.args??[])).changes));
    localDatabase!.exec('COMMIT');
    return changed;
  } catch (error) {
    localDatabase!.exec('ROLLBACK');
    throw error;
  }
}

function removeInventoryLocationFields(records: LedgerRecord[]): boolean {
  let changed=false;
  for (const record of records) {
    if (Object.prototype.hasOwnProperty.call(record, 'location')) {
      delete record.location;
      changed=true;
    }
  }
  return changed;
}

async function migrateForSellingInventory(): Promise<void> {
  const rows = await dbAll<{ id: string; data: string }>('SELECT id, data FROM inventory');
  const updates: SqlStatement[] = [];
  for (const row of rows) {
    const record=JSON.parse(row.data) as LedgerRecord;
    const migrated=record.status==='For Selling';
    const cleaned=removeInventoryLocationFields([record]);
    if(!migrated&&!cleaned)continue;
    if(migrated)record.status='Available';
    updates.push({sql:'UPDATE inventory SET data = ? WHERE id = ?',args:[JSON.stringify(record),row.id]});
  }
  if (!updates.length) return;
  const revision=Number((await dbGet<{value:string}>("SELECT value FROM settings WHERE key = 'ledger_revision'"))?.value??0)+1;
  updates.push({sql:"UPDATE settings SET value = ? WHERE key = 'ledger_revision'",args:[String(revision)]});
  await dbBatch(updates);
}

const sessionLifetimeMs = 12 * 60 * 60 * 1000;
const sessionSecret = process.env.ZPP_SESSION_SECRET ?? process.env.ZPP_ADMIN_PASSWORD ?? 'zpp-local-session-secret-change-in-production';

function passwordDigest(password: string, salt: string): string {
  return scryptSync(password, salt, 64).toString('hex');
}

async function createUser(username: string, displayName: string, role: UserRole, password: string, fixedId?: string, permissions: string[] = DEFAULT_STAFF_PERMISSIONS): Promise<AuthUser> {
  const normalized = username.trim().toLowerCase();
  const salt = randomBytes(16).toString('hex');
  const id = fixedId ?? `usr_${randomBytes(8).toString('hex')}`;
  const safePermissions = role === 'admin' ? [] : [...new Set(permissions.map(String).filter(Boolean))];
  await dbRun(`INSERT INTO users (id, username, display_name, role, password_hash, salt, active, permissions, created_at)
    VALUES (?, ?, ?, ?, ?, ?, 1, ?, ?)`,
  [id, normalized, displayName.trim(), role, passwordDigest(password, salt), salt, JSON.stringify(safePermissions), new Date().toISOString()]);
  return { id, username: normalized, displayName: displayName.trim(), role, permissions: safePermissions };
}

async function ensureDefaultUsers(): Promise<void> {
  const count = Number((await dbGet<{ count: number }>('SELECT COUNT(*) AS count FROM users'))?.count ?? 0);
  if (count) return;
  await createUser('admin', 'Administrator', 'admin', process.env.ZPP_ADMIN_PASSWORD ?? 'Admin@123', 'usr_default_admin');
  await createUser('staff', 'Sample Staff', 'staff', process.env.ZPP_STAFF_PASSWORD ?? 'Staff@123', 'usr_default_staff');
}

function defaultPricingSettings(): PricingSettings {
  const effectiveDate=manilaDateKey();
  return {
    effectiveDate,
    gold:{base:8500,overrides:{}},
    silver:{base:105,overrides:{}},
    platinum:{base:2450,overrides:{}},
    auto:{enabled:false,lastFetchDate:'',lastAppliedDate:'',lastFetchedAt:'',usdPhp:0,spotUsd:{},draft:null},
    dailyFormula:{effectiveDate,baseRates:{Gold:8500,Silver:105,Platinum:2450}},
    staffRateEditingUnlocked:false,
    featured:{metal:'Gold',key:'18K-BUO',low:6360,high:6560}
  } as PricingSettings;
}

// Bump this key when adding startup migrations so existing databases run them once.
const databaseInitializationKey = 'database_initialized_v1';

async function initializeDatabase(): Promise<void> {
  if (usesUpstream) return;
  if (tursoDatabaseUrl && !tursoAuthToken) throw new Error('TURSO_AUTH_TOKEN is required when TURSO_DATABASE_URL is configured');
  if (localDatabase) {
    localDatabase.exec('PRAGMA journal_mode=WAL');
    localDatabase.exec('PRAGMA foreign_keys=ON');
  }
  try {
    const initialized = await dbGet<{ value: string; hasUsers: number }>(
      'SELECT value, EXISTS(SELECT 1 FROM users) AS hasUsers FROM settings WHERE key = ?', [databaseInitializationKey]);
    if (initialized?.value === '1') {
      if (!Number(initialized.hasUsers)) await ensureDefaultUsers();
      return;
    }
  } catch (error) {
    // Fresh and older databases can be missing either table. Other failures
    // must surface rather than accidentally starting initialization writes.
    if (!/no such table:\s*(?:settings|users)\b/i.test(String(error))) throw error;
  }
  await dbBatch([
    ...schemaStatements.map(sql=>({sql})),
    {sql:"INSERT INTO settings (key, value) VALUES ('ledger_revision', '0') ON CONFLICT(key) DO NOTHING"},
    {sql:"INSERT INTO settings (key, value) VALUES ('pricing', ?) ON CONFLICT(key) DO NOTHING",args:[JSON.stringify(defaultPricingSettings())]}
  ]);
  const userColumns = await dbAll<{ name: string }>('PRAGMA table_info(users)');
  if (!userColumns.some(column => column.name === 'permissions')) {
    try { await dbRun("ALTER TABLE users ADD COLUMN permissions TEXT NOT NULL DEFAULT '[]'"); } catch (error) { if (!String(error).includes('duplicate column')) throw error; }
  }
  const permissionMigration = await dbGet<{ value: string }>("SELECT value FROM settings WHERE key = 'staff_permissions_migrated_v1'");
  if (!permissionMigration) {
    await dbRun("UPDATE users SET permissions = ? WHERE role = 'staff' AND (permissions IS NULL OR permissions = '[]')", [JSON.stringify(DEFAULT_STAFF_PERMISSIONS)]);
    await dbRun("INSERT INTO settings (key, value) VALUES ('staff_permissions_migrated_v1', '1') ON CONFLICT(key) DO NOTHING");
  }
  await migrateForSellingInventory();
  await ensureDefaultUsers();
  await dbRun('INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value=excluded.value', [databaseInitializationKey, '1']);
}

const databaseReady = initializeDatabase();

const tableMap = {
  customers: 'customers',
  stock: 'inventory',
  inventoryPools: 'inventory_pools',
  liquidationBatches: 'liquidation_batches',
  liquidations: 'liquidations',
  refiningBatches: 'refining_batches',
  retailSales: 'retail_sales',
  pricingHistory: 'pricing_history'
} as const;

function sendJson(response: ServerResponse, status: number, value: unknown, headers: Record<string, string> = {}): void {
  response.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', ...headers });
  response.end(JSON.stringify(value));
}

function cookies(request: IncomingMessage): Record<string, string> {
  return Object.fromEntries((request.headers.cookie ?? '').split(';').map(value => value.trim()).filter(Boolean).map(value => {
    const index = value.indexOf('=');
    return [decodeURIComponent(value.slice(0, index)), decodeURIComponent(value.slice(index + 1))];
  }));
}

function signSession(userId: string, expiresAt: number): string {
  const payload = Buffer.from(JSON.stringify({ userId, expiresAt }), 'utf8').toString('base64url');
  const signature = createHmac('sha256', sessionSecret).update(payload).digest('base64url');
  return `${payload}.${signature}`;
}

async function sessionUser(request: IncomingMessage): Promise<AuthUser | null> {
  const token = cookies(request).zpp_session;
  if (!token) return null;
  const [payload, suppliedSignature] = token.split('.');
  if (!payload || !suppliedSignature) return null;
  const expectedSignature = createHmac('sha256', sessionSecret).update(payload).digest('base64url');
  const suppliedBuffer = Buffer.from(suppliedSignature);
  const expectedBuffer = Buffer.from(expectedSignature);
  if (suppliedBuffer.length !== expectedBuffer.length || !timingSafeEqual(suppliedBuffer, expectedBuffer)) return null;
  let session: { userId: string; expiresAt: number };
  try {
    session = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8')) as { userId: string; expiresAt: number };
  } catch {
    return null;
  }
  if (!session.userId || !Number.isFinite(session.expiresAt) || session.expiresAt <= Date.now()) return null;
  const account = await dbGet<{
    username: string; displayName: string; role: UserRole; active: number; permissions: string;
  }>('SELECT username, display_name AS displayName, role, active, permissions FROM users WHERE id = ?', [session.userId]);
  if (!account?.active) return null;
  return { id: session.userId, username: account.username, displayName: account.displayName, role: account.role, permissions: JSON.parse(account.permissions || '[]') };
}

async function publicStateFor(user: AuthUser): Promise<LedgerState> {
  const [state,reversed]=await Promise.all([
    loadState(),
    user.role==='admin'?dbAll<{key:string}>("SELECT key FROM settings WHERE key GLOB 'liquidation_reversal:*'"):Promise.resolve([])
  ]);
  if(user.role==='admin')return {...state,_reversedLiquidationIds:reversed.map(row=>row.key.slice('liquidation_reversal:'.length))};
  return { ...state, liquidationBatches: [], liquidations: [], refiningBatches: [], retailSales: [], pricingHistory: [] };
}

function readJsonBody(request: IncomingMessage): Promise<unknown> {
  return new Promise((resolve, reject) => {
    let body = '';
    request.on('data', (chunk: Buffer) => {
      body += chunk.toString('utf8');
      if (body.length > 10_000_000) reject(new Error('Request is too large'));
    });
    request.on('end', () => {
      try { resolve(JSON.parse(body || '{}')); }
      catch { reject(new Error('Invalid JSON')); }
    });
    request.on('error', reject);
  });
}

function isLedgerState(value: unknown): value is LedgerState {
  if (!value || typeof value !== 'object') return false;
  const candidate = value as Partial<LedgerState>;
  return Object.keys(tableMap).every(key => Array.isArray(candidate[key as keyof LedgerState]));
}

function unchangedRecord(candidate: LedgerRecord, original: LedgerRecord): boolean {
  return JSON.stringify(candidate) === JSON.stringify(original);
}

async function saveStaffAdditions(candidate: LedgerState, user: AuthUser): Promise<void> {
  const current = await loadState();
  removeInventoryLocationFields(candidate.stock);
  if (!candidate.pricing || !current.pricing) throw new Error('Pricing settings are unavailable');
  const candidatePricing = JSON.parse(JSON.stringify(isolatedPricingUpdate(current.pricing, candidate.pricing, 'internal'))) as Record<string, any>;
  const currentPricing = JSON.parse(JSON.stringify(current.pricing)) as Record<string, any>;
  candidatePricing.gradeMultipliers = candidatePricing.gradeMultipliers ?? {};
  currentPricing.gradeMultipliers = currentPricing.gradeMultipliers ?? {};
  candidatePricing.dailyFormula = candidatePricing.dailyFormula ?? { effectiveDate: '', baseRates: {} };
  currentPricing.dailyFormula = currentPricing.dailyFormula ?? { effectiveDate: '', baseRates: {} };
  candidatePricing.dailyFormula.baseRates = candidatePricing.dailyFormula.baseRates ?? {};
  currentPricing.dailyFormula.baseRates = currentPricing.dailyFormula.baseRates ?? {};
  const permittedGrades: Record<string, Set<string>> = {
    gold: new Set(['24K', '23K', '22K', '21K', '20K', '18K', '18K-BUO', '17K', '16K', '14K', '12K', '10K', '9K', '8K', '5K', '98%', '73%']),
    silver: new Set(['999', '925', '900', '800', '750', '600']),
    platinum: new Set(['999', '950', '900', '850'])
  };
  const requestedOverrides: Record<string, Record<string, number>> = {};
  for (const metal of Object.keys(permittedGrades)) {
    requestedOverrides[metal] = candidatePricing[metal]?.overrides ?? {};
    for (const [grade, value] of Object.entries(requestedOverrides[metal])) {
      if (!permittedGrades[metal].has(grade) || !Number.isFinite(Number(value)) || Number(value) < 0) {
        throw new Error('Invalid staff rate override');
      }
      requestedOverrides[metal][grade] = Number(value);
    }
    candidatePricing[metal].overrides = {};
    currentPricing[metal].overrides = {};
  }
  if (JSON.stringify(candidatePricing) !== JSON.stringify(currentPricing)) {
    throw new Error('Staff may only change individual grade overrides');
  }
  const nextPricing = JSON.parse(JSON.stringify(current.pricing)) as Record<string, any>;
  for (const metal of Object.keys(permittedGrades)) nextPricing[metal].overrides = requestedOverrides[metal];
  const currentCustomers = new Map(current.customers.map(record => [record.id, record]));
  const currentStock = new Map(current.stock.map(record => [record.id, record]));
  if (current.customers.some(record => !candidate.customers.some(item => item.id === record.id && unchangedRecord(item, record))) ||
      current.stock.some(record => !candidate.stock.some(item => item.id === record.id && unchangedRecord(item, record)))) {
    throw new Error('Staff cannot edit or remove existing records');
  }
  const newCustomers = candidate.customers.filter(record => !currentCustomers.has(record.id));
  // Staff names are audit data, not user-editable purchase fields. Always
  // stamp newly created inventory with the authenticated account name.
  const newStock = candidate.stock.filter(record => !currentStock.has(record.id));
  if(newStock.length){
    const cancelled=await dbGet<{found:number}>("SELECT 1 AS found FROM settings AS cancellation JOIN json_each(cancellation.value,'$.items') AS item WHERE cancellation.key GLOB 'purchase_cancel:*' AND json_extract(item.value,'$.id') IN (SELECT value FROM json_each(?)) LIMIT 1",[JSON.stringify(newStock.map(item=>item.id))]);
    if(cancelled)throw new Error('A reversed purchase cannot be restored from stale data. Refresh and start a new receipt.');
  }
  newStock.forEach(record => { record.staff = user.displayName; });
  const staffRateOverridesUnlocked = currentPricing.staffRateEditingUnlocked === true;
  const knownCustomerIds = new Set([...current.customers, ...newCustomers].map(record => record.id));
  for (const customer of newCustomers) {
    if (!customer.id || !String(customer.name ?? '').trim()) throw new Error('Invalid customer record');
  }
  for (const item of newStock) {
    const status = String(item.status ?? '');
    if (!item.id || (item.customerId && !knownCustomerIds.has(String(item.customerId))) ||
        !['Gold', 'Silver', 'Platinum'].includes(String(item.metal ?? '')) ||
        !['Jewelry', 'Scrap'].includes(String(item.itemType ?? '')) ||
        !['Available', 'For Refining', 'On Hold'].includes(status) ||
        Number(item.netWeight) <= 0 || Number(item.currentWeight) !== Number(item.netWeight) ||
        Number(item.payout) < 0 || Number(item.cost) !== Number(item.payout)) {
      throw new Error('Invalid purchase record');
    }
    if (!staffRateOverridesUnlocked &&
        (Number(item.rate) !== Number(item.systemRate) || item.rateOverridden === true)) {
      throw new Error('Buying-rate overrides are locked by an administrator');
    }
  }
  await dbBatch([
    ...newCustomers.map(record => ({ sql: 'INSERT INTO customers (id, data) VALUES (?, ?)', args: [record.id, JSON.stringify(record)] })),
    ...newStock.map(record => ({ sql: 'INSERT INTO inventory (id, data) VALUES (?, ?)', args: [record.id, JSON.stringify(record)] })),
    { sql: "INSERT INTO settings (key, value) VALUES ('pricing', ?) ON CONFLICT(key) DO UPDATE SET value=excluded.value", args: [JSON.stringify(nextPricing)] },
    { sql: "INSERT INTO settings (key, value) VALUES ('ledger_revision', ?) ON CONFLICT(key) DO UPDATE SET value=excluded.value", args: [String(Number(current._revision||0)+1)] }
  ]);
  candidate._revision=Number(current._revision||0)+1;
}

function buyingDraftKey(user: AuthUser): string {
  return `buying_draft:${user.id}`;
}

async function loadState(): Promise<LedgerState> {
  return ledgerStateFromRows(await readLedgerRows());
}

interface LedgerStoredRow { store: string; id: string; data: string }
async function readLedgerRows(): Promise<LedgerStoredRow[]> {
  // One SQL statement gives a consistent snapshot with one Turso round trip.
  const selects=Object.entries(tableMap).map(([key,table])=>`SELECT '${key}' AS store, id, data FROM ${table}`);
  selects.push("SELECT 'settings' AS store, key AS id, value AS data FROM settings WHERE key IN ('pricing', 'ledger_revision')");
  return dbAll<LedgerStoredRow>(selects.join(' UNION ALL '));
}

function ledgerStateFromRows(rows: LedgerStoredRow[]): LedgerState {
  const state = {} as LedgerState;
  for (const key of Object.keys(tableMap) as Array<keyof typeof tableMap>) state[key]=[];
  state.pricing=null;state._revision=0;
  for(const row of rows){
    if(row.store==='settings'){
      if(row.id==='pricing')state.pricing=JSON.parse(row.data) as PricingSettings;
      else if(row.id==='ledger_revision')state._revision=Number(row.data);
    }else if(Object.prototype.hasOwnProperty.call(tableMap,row.store)){
      (state[row.store as keyof typeof tableMap] as LedgerRecord[]).push(JSON.parse(row.data) as LedgerRecord);
    }
  }
  removeInventoryLocationFields(state.stock);
  return state;
}

export function ledgerDeltaStatements(state: LedgerState, rows: LedgerStoredRow[]): SqlStatement[] {
  const statements:SqlStatement[]=[];
  for(const [key,table] of Object.entries(tableMap) as Array<[keyof typeof tableMap,string]>){
    const stored=new Map(rows.filter(row=>row.store===key).map(row=>[row.id,row.data]));
    for(const record of state[key]){
      if(!record.id)throw new Error(`${key} contains a record without an id`);
      const serialized=JSON.stringify(record);
      if(stored.get(record.id)!==serialized)statements.push({sql:`INSERT INTO ${table} (id, data) VALUES (?, ?) ON CONFLICT(id) DO UPDATE SET data=excluded.data`,args:[record.id,serialized]});
      stored.delete(record.id);
    }
    for(const id of stored.keys())statements.push({sql:`DELETE FROM ${table} WHERE id = ?`,args:[id]});
  }
  return statements;
}

async function loadCashflowSettings(): Promise<CashflowSettings> {
  const row = await dbGet<{ value: string }>("SELECT value FROM settings WHERE key = 'cashflow'");
  if (!row) return { days: {}, _storedValue: '' };
  try {
    const parsed = JSON.parse(row.value) as Partial<CashflowSettings>;
    return { days: parsed.days && typeof parsed.days === 'object' ? parsed.days : {}, _storedValue: row.value };
  } catch {
    return { days: {}, _storedValue: row.value };
  }
}

async function persistCashflowSettings(settings: CashflowSettings): Promise<void> {
  const serialized=JSON.stringify({days:settings.days});
  await dbBatch([
    {sql:"INSERT INTO settings (key,value) SELECT 'cashflow_write_guard',NULL WHERE COALESCE((SELECT value FROM settings WHERE key='cashflow'),'') != ?",args:[settings._storedValue??'']},
    {sql:"INSERT INTO settings (key,value) VALUES ('cashflow',?) ON CONFLICT(key) DO UPDATE SET value=excluded.value",args:[serialized]}
  ]);
  settings._storedValue=serialized;
}

interface PurchaseCancellation {
  poolSnapshots?: LedgerRecord[];
  id: string; transactionId: string; purchaseDate: string; cashflowDate: string;
  cashReturned: number; payout: number; items: LedgerRecord[]; reason: string;
  createdAt: string; createdBy: string;
}
async function loadPurchaseCancellations(): Promise<PurchaseCancellation[]> {
  const rows=await dbAll<{value:string}>("SELECT value FROM settings WHERE key GLOB 'purchase_cancel:*'");
  return rows.map(row=>JSON.parse(row.value) as PurchaseCancellation);
}
export function cashflowRecordsWithCancellations(records: LedgerRecord[], cancellations: PurchaseCancellation[]): LedgerRecord[] {
  const all=new Map(records.map(record=>[record.id,record]));
  for(const cancellation of cancellations)for(const item of cancellation.items){
    all.set(item.id,{...item,purchaseCancelled:true,cancelledAt:cancellation.createdAt,cancelledBy:cancellation.createdBy});
  }
  return [...all.values()];
}
async function loadCashflowState(): Promise<LedgerState> {
  const state=await loadState();
  return {...state,stock:cashflowRecordsWithCancellations(state.stock,await loadPurchaseCancellations())};
}
// Complete only the selected batch. Never accept a client-supplied ledger or cost.
export function prepareLiquidationCompletion(state:LedgerState,body:Record<string,unknown>,user:AuthUser,reservedIds:string[]=[]){
  if(user.role!=='admin')throw new PurchaseSaveError('Administrator access required',403);
  if(!Number.isInteger(body.revision)||body.revision!==state._revision)throw new PurchaseSaveError('The ledger changed. Refresh the ledger and review the batch before recording.',409);
  const operationId=String(body.operationId||''),batchId=String(body.batchId||''),date=String(body.date||''),totalSold=Number(body.totalSold),paymentStatus=String(body.paymentStatus||'');
  if(!/^[a-zA-Z0-9_-]{8,128}$/.test(operationId))throw new PurchaseSaveError('Invalid recording request. Reopen the batch and try again.',400);
  if(!validDateKey(date)||!Number.isFinite(totalSold)||totalSold<=0||totalSold>Number.MAX_SAFE_INTEGER/100||!['Pending','Partially Paid','Paid'].includes(paymentStatus))throw new PurchaseSaveError('Enter a valid sale date, total sold amount and payment status.',400);
  const next=structuredClone(state),batch=next.liquidationBatches.find(record=>record.id===batchId);
  if(!batch)throw new PurchaseSaveError('This batch was already recorded or is no longer available. Refresh and check Liquidation history.',409);
  const stock=new Map(next.stock.map(item=>[item.id,item])),allocations=Array.isArray(batch.lines)?batch.lines as LedgerRecord[]:[];
  if(!allocations.length)throw new PurchaseSaveError('The batch has no inventory allocations.',400);
  const groupedWeight=new Map<string,number>();
  for(const line of allocations){
    const item=stock.get(String(line.itemId)),weight=Number(line.weight),cost=Number(line.cost);
    if(!item||!Number.isFinite(weight)||weight<=0||!Number.isFinite(cost)||cost<0)throw new PurchaseSaveError('A batch inventory allocation is invalid. Refresh and review the batch.',409);
    groupedWeight.set(item.id,(groupedWeight.get(item.id)||0)+weight);
    if(line.pooledAllocation){
      if(Number(item.currentWeight)+(groupedWeight.get(item.id)||0)>Number(item.netWeight)+Number(item.inventoryWeightAdjustment||0)+.005)throw new PurchaseSaveError('The allocated inventory weight changed. Refresh and review the batch.',409);
    }else if(item.status!=='For Liquidation'||item.liquidationBatchId!==batch.id||Math.abs(Number(item.currentWeight)-weight)>.005||Math.abs(Number(item.cost)-cost)>.01)throw new PurchaseSaveError('One or more batch items changed. Refresh and review the batch.',409);
  }
  const round=(value:number)=>Math.round(value*100)/100;
  const totalWeight=round(allocations.reduce((sum,line)=>sum+Number(line.weight),0)),totalCost=round(allocations.reduce((sum,line)=>sum+Number(line.cost),0)),proceeds=round(totalSold);
  let allocatedSold=0,allocatedBasis=0;
  const lines=allocations.map((line,index)=>{
    const item=stock.get(String(line.itemId))!,weight=Number(line.weight),cost=Number(line.cost);
    allocatedBasis+=totalCost>0?cost:weight;
    const target=index===allocations.length-1?proceeds:round(proceeds*Math.min(1,allocatedBasis/(totalCost>0?totalCost:totalWeight)));
    const amount=round(target-allocatedSold);allocatedSold=target;
    if(!line.pooledAllocation){item.currentWeight=0;item.cost=0;item.status='Liquidated';delete item.liquidationBatchId;}
    return {itemId:item.id,assay:item.karat,weight:round(weight),sellingAmount:amount,sellingRate:round(amount/weight),proceeds:amount,costPortion:round(cost),automaticCost:line.automaticCost??null,originalCost:line.originalCost??null,costBasisOverridden:line.costBasisOverridden===true,previousStatus:line.previousStatus||'Available',pooledAllocation:line.pooledAllocation===true,partialAllocation:line.partialAllocation===true,sourcePoolId:line.sourcePoolId||null,originalSourcePoolId:line.originalSourcePoolId||null};
  });
  const poolIds=[...new Set(lines.map(line=>String(line.sourcePoolId||batch.poolId||stock.get(line.itemId)!.inventoryPoolId||'')).filter(Boolean))];
  for(const id of poolIds){
    const pool=next.inventoryPools.find(pool=>pool.id===id);if(!pool)throw new PurchaseSaveError('A source pool changed. Refresh and review the batch.',409);
    const items=(pool.itemIds as string[]).map(id=>stock.get(id)!);
    pool.remainingWeight=round(items.reduce((sum,item)=>sum+Number(item.currentWeight||0),0));pool.remainingCost=round(items.reduce((sum,item)=>sum+Number(item.cost||0),0));
    pool.status=Number(pool.remainingWeight)<=0?'FULLY LIQUIDATED':pool.onHold?'ON HOLD':Number(pool.remainingWeight)<Number(pool.originalWeight)+Number(pool.weightAdjustment||0)-.005?'PARTIALLY LIQUIDATED':'ACTIVE';
  }
  const maximum=[...next.liquidations.map(record=>record.id),...reservedIds].reduce((maximum,id)=>{const match=String(id).match(/^L-?(\d+)$/);return match?Math.max(maximum,Number(match[1])):maximum;},0);
  const id=`L-${String(maximum+1).padStart(4,'0')}`,rates=[...new Set(lines.map(line=>line.sellingRate))],pool=next.inventoryPools.find(pool=>pool.id===batch.poolId);
  const record:LedgerRecord={id,batchId:batch.id,batchName:batch.name,poolId:batch.poolId||null,originalPoolId:batch.originalPoolId||null,poolIds,poolName:batch.poolName||'',date,metal:batch.metal,buyer:batch.buyer,itemCount:lines.reduce((set,line)=>set.add(String(line.sourcePoolId||batch.poolId||line.itemId)),new Set<string>()).size,sellingRate:rates.length===1?rates[0]:null,releasedWeight:totalWeight,proceeds,paymentStatus,cost:totalCost,margin:round(proceeds-totalCost),profitMargin:totalCost?round((proceeds-totalCost)/totalCost*100):0,lines,remainingPoolWeight:pool?.remainingWeight,remainingPoolCost:pool?.remainingCost,remarks:String(body.notes||'').trim(),createdBy:user.displayName,recordedAt:new Date().toISOString()};
  next.liquidations.push(record);next.liquidationBatches=next.liquidationBatches.filter(item=>item.id!==batch.id);next._revision=Number(state._revision)+1;validateLedgerIntegrity(next);
  return {state:next,result:{ok:true,revision:next._revision,record,removedBatchId:batch.id,stock:next.stock.filter(item=>lines.some(line=>!line.pooledAllocation&&line.itemId===item.id)),pools:next.inventoryPools.filter(pool=>poolIds.includes(pool.id))},audit:{operationId,batchId:batch.id,liquidationId:id,sourceBatch:structuredClone(batch),createdAt:record.recordedAt,createdBy:user.displayName}};
}

export function liquidationCompletionStatements(state:LedgerState,prepared:ReturnType<typeof prepareLiquidationCompletion>):SqlStatement[]{
  return [
    {sql:"INSERT INTO settings(key,value) SELECT 'liquidation_completion_guard',NULL WHERE COALESCE(CAST((SELECT value FROM settings WHERE key='ledger_revision') AS INTEGER),0)!=?",args:[Number(state._revision)]},
    {sql:'INSERT INTO settings(key,value) VALUES (?,?)',args:[`liquidation_completion:${prepared.audit.operationId}`,JSON.stringify(prepared.audit)]},
    ...prepared.result.stock.map(item=>({sql:'UPDATE inventory SET data=? WHERE id=?',args:[JSON.stringify(item),item.id]})),
    ...prepared.result.pools.map(pool=>({sql:'UPDATE inventory_pools SET data=? WHERE id=?',args:[JSON.stringify(pool),pool.id]})),
    {sql:'INSERT INTO liquidations(id,data) VALUES (?,?)',args:[prepared.result.record.id,JSON.stringify(prepared.result.record)]},
    {sql:'DELETE FROM liquidation_batches WHERE id=?',args:[prepared.result.removedBatchId]},
    {sql:"UPDATE settings SET value=? WHERE key='ledger_revision'",args:[String(prepared.state._revision)]}
  ];
}

function reconcileRestoredLiquidationPools(next:LedgerState,poolIds:Set<string>,lines:LedgerRecord[]){
  const stock=new Map(next.stock.map(item=>[item.id,item]));
  for(const poolId of poolIds){
    const pool=next.inventoryPools.find(pool=>pool.id===poolId)!;
    const items=(pool.itemIds as string[]).map(id=>stock.get(id)!);
    pool.remainingWeight=Math.round(items.reduce((sum,item)=>sum+Number(item.currentWeight),0)*100)/100;
    // Restore component acquisition shares once a whole pool is back. Sale
    // cost overrides never replace the original pool acquisition basis.
    const originals=pool.originalItems as LedgerRecord[]||[];
    const originalTotal=originals.reduce((sum,item)=>sum+Number(item.originalCost||0),0);
    const completeOriginals=items.every(item=>originals.some(original=>original.itemId===item.id))&&Math.abs(originalTotal-Number(pool.originalCost))<.01;
    const hasCostOverride=lines.some(line=>items.some(item=>item.id===line.itemId)&&line.costBasisOverridden);
    const restoredCost=items.reduce((sum,item)=>sum+Number(item.cost),0);
    if(Math.abs(Number(pool.remainingWeight)-Number(pool.originalWeight)-Number(pool.weightAdjustment||0))<.005&&(hasCostOverride||(completeOriginals&&Math.abs(restoredCost-Number(pool.originalCost))<.01))){
      let assigned=0;
      items.forEach((item,index)=>{
        const saved=originals.find(original=>original.itemId===item.id);
        const amount=completeOriginals&&saved?Number(saved.originalCost):Number(pool.originalCost)*Number(item.currentWeight)/Number(pool.remainingWeight);
        item.cost=index===items.length-1?Math.round((Number(pool.originalCost)-assigned)*100)/100:Math.round(amount*100)/100;assigned+=Number(item.cost);
      });
    }
    pool.remainingCost=Math.round(items.reduce((sum,item)=>sum+Number(item.cost),0)*100)/100;
    pool.status=Number(pool.remainingWeight)<=0?'FULLY LIQUIDATED':pool.onHold?'ON HOLD':Number(pool.remainingWeight)<Number(pool.originalWeight)+Number(pool.weightAdjustment||0)-.005?'PARTIALLY LIQUIDATED':'ACTIVE';
  }
}

export function prepareLiquidationReturn(state:LedgerState,body:Record<string,unknown>,user:AuthUser){
  if(user.role!=='admin')throw new PurchaseSaveError('Administrator access required',403);
  if(body.revision!==state._revision)throw new PurchaseSaveError('The ledger changed. Refresh and review the batch before returning inventory.',409);
  const operationId=String(body.operationId||''),batchId=String(body.batchId||''),itemId=body.itemId===undefined?'':String(body.itemId);
  if(!/^[a-zA-Z0-9_-]{8,128}$/.test(operationId))throw new PurchaseSaveError('Invalid return request. Reopen the batch.',400);
  const next=structuredClone(state),batch=next.liquidationBatches.find(batch=>batch.id===batchId);
  if(!batch)throw new PurchaseSaveError('This open batch was already returned or recorded. Refresh and check Liquidation history.',409);
  const stock=new Map(next.stock.map(item=>[item.id,item])),allLines=batch.lines as LedgerRecord[];
  const selected=itemId?allLines.find(line=>line.itemId===itemId):null;
  if(itemId&&!selected)throw new PurchaseSaveError('This item is no longer in the open batch. Refresh before retrying.',409);
  const sourcePool=(line:LedgerRecord)=>String(line.sourcePoolId||(line.pooledAllocation?(stock.get(String(line.itemId))?.inventoryPoolId||batch.poolId||''):'')||'');
  const selectedPool=selected?sourcePool(selected):'';
  const lines=allLines.filter(line=>!itemId||(selectedPool?sourcePool(line)===selectedPool:line.itemId===itemId));
  const pools=new Set<string>(),ids=new Set<string>();
  for(const line of lines){
    const item=stock.get(String(line.itemId)),weight=Number(line.weight),cost=Number(line.cost);
    if(!item||!Number.isFinite(weight)||weight<=0||!Number.isFinite(cost)||cost<0)throw new PurchaseSaveError('A source inventory allocation changed. Refresh and review the batch.',409);
    const poolId=String(line.sourcePoolId||batch.poolId||item.inventoryPoolId||'');
    if(line.pooledAllocation){
      const restored=Math.round((Number(item.currentWeight)+weight)*100)/100;
      if(!Number.isFinite(restored)||restored>Number(item.netWeight)+Number(item.inventoryWeightAdjustment||0)+.005)throw new PurchaseSaveError('Restoring this allocation would exceed its original weight.',409);
      item.currentWeight=restored;item.cost=Math.round((Number(item.cost)+cost)*100)/100;
      if(poolId){const pool=next.inventoryPools.find(pool=>pool.id===poolId);if(!pool||item.inventoryPoolId!==poolId||!(pool.itemIds as string[]).includes(item.id))throw new PurchaseSaveError('The source pool changed. Refresh and review the batch.',409);pools.add(poolId);}
    }else{
      if(item.status!=='For Liquidation'||item.liquidationBatchId!==batch.id||Math.abs(Number(item.currentWeight)-weight)>.005||Math.abs(Number(item.cost)-cost)>.01)throw new PurchaseSaveError('This inventory item changed. Refresh before returning it.',409);
      if(line.costBasisOverridden&&line.originalCost!==null&&line.originalCost!==undefined)item.cost=Number(line.originalCost);
      delete item.liquidationBatchId;
    }
    if(!Number.isFinite(Number(item.cost))||Number(item.cost)<0)throw new PurchaseSaveError('Invalid acquisition cost restoration.',409);
    item.status=line.previousStatus==='For Selling'?'Available':line.previousStatus||'Available';ids.add(item.id);
  }
  reconcileRestoredLiquidationPools(next,pools,lines);
  batch.lines=allLines.filter(line=>!lines.includes(line));delete batch.buyerOffer;
  const remaining=batch.lines as LedgerRecord[];
  if(remaining.length){const metals=new Set(remaining.map(line=>String(stock.get(String(line.itemId))!.metal)));batch.metal=metals.size===1?[...metals][0]:'Mixed';batch.poolIds=[...new Set(remaining.map(sourcePool).filter(Boolean))];if(batch.poolId&&!(batch.poolIds as string[]).includes(String(batch.poolId))){batch.originalPoolId=batch.originalPoolId||batch.poolId;delete batch.poolId;delete batch.poolName;}}
  else next.liquidationBatches=next.liquidationBatches.filter(item=>item.id!==batch.id);
  next._revision=Number(state._revision)+1;validateLedgerIntegrity(next);
  return {state:next,result:{ok:true,revision:next._revision,stock:next.stock.filter(item=>ids.has(item.id)||pools.has(String(item.inventoryPoolId))),pools:next.inventoryPools.filter(pool=>pools.has(pool.id)),batch:remaining.length?batch:null,removedBatchId:remaining.length?null:batch.id},audit:{operationId,batchId,sourceBatch:structuredClone(state.liquidationBatches.find(item=>item.id===batchId)),returnedLines:structuredClone(lines),createdAt:new Date().toISOString(),createdBy:user.displayName}};
}

export function liquidationReturnStatements(state:LedgerState,prepared:ReturnType<typeof prepareLiquidationReturn>):SqlStatement[]{
  return [
    {sql:"INSERT INTO settings(key,value) SELECT 'liquidation_return_guard',NULL WHERE COALESCE(CAST((SELECT value FROM settings WHERE key='ledger_revision') AS INTEGER),0)!=?",args:[Number(state._revision)]},
    {sql:'INSERT INTO settings(key,value) VALUES (?,?)',args:[`liquidation_return:${prepared.audit.operationId}`,JSON.stringify(prepared.audit)]},
    ...prepared.result.stock.map(item=>({sql:'UPDATE inventory SET data=? WHERE id=?',args:[JSON.stringify(item),item.id]})),
    ...prepared.result.pools.map(pool=>({sql:'UPDATE inventory_pools SET data=? WHERE id=?',args:[JSON.stringify(pool),pool.id]})),
    prepared.result.batch?{sql:'UPDATE liquidation_batches SET data=? WHERE id=?',args:[JSON.stringify(prepared.result.batch),prepared.result.batch.id]}:{sql:'DELETE FROM liquidation_batches WHERE id=?',args:[prepared.audit.batchId]},
    {sql:"UPDATE settings SET value=? WHERE key='ledger_revision'",args:[String(prepared.state._revision)]}
  ];
}

export class PurchaseLiquidationDependency extends Error{
  dependencies:{id:string;type:'open'|'recorded'}[];
  constructor(message:string,dependencies:{id:string;type:'open'|'recorded'}[]){super(message);this.dependencies=dependencies;}
}

export function prepareLiquidationReversal(state:LedgerState,id:string,reason:string,user:AuthUser){
  if(user.role!=='admin')throw new Error('Administrator access required');
  if(!reason.trim()||reason.length>500)throw new Error('Enter a reversal reason (up to 500 characters)');
  const record=state.liquidations.find(item=>item.id===id);
  if(!record)throw new Error('Liquidation was already reversed or no longer exists');
  const next=structuredClone(state),stock=new Map(next.stock.map(item=>[item.id,item]));
  const lines=Array.isArray(record.lines)?record.lines as LedgerRecord[]:[];
  if(!lines.length)throw new Error('Liquidation has no inventory allocations');
  if(!Number.isFinite(Number(record.cost))||!Number.isFinite(Number(record.releasedWeight))||Math.abs(lines.reduce((sum,line)=>sum+Number(line.costPortion??line.cost),0)-Number(record.cost))>.02||Math.abs(lines.reduce((sum,line)=>sum+Number(line.weight),0)-Number(record.releasedWeight))>.02)throw new Error('Liquidation totals do not reconcile with inventory allocations');
  const ids=new Set(lines.map(line=>String(line.itemId))),poolIds=new Set<string>();
  const linkedPools=state.inventoryPools.filter(pool=>(pool.itemIds as string[]||[]).some(id=>ids.has(id)));
  const dependencies=new Set([...ids,...linkedPools.flatMap(pool=>pool.itemIds as string[])]);
  if(state.stock.some(item=>dependencies.has(String(item.inventorySplitFromId)))||state.retailSales.some(item=>dependencies.has(String(item.itemId)))||state.refiningBatches.some(item=>(item.itemIds as string[]||[]).some(id=>dependencies.has(id)))||state.liquidationBatches.some(item=>(item.lines as LedgerRecord[]||[]).some(line=>dependencies.has(String(line.itemId)))))throw new Error('Reverse downstream sales, splits, refining or liquidation allocations first');
  for(const line of lines){
    const item=stock.get(String(line.itemId)),weight=Number(line.weight),cost=Number(line.costPortion??line.cost);
    if(!item||!Number.isFinite(Number(item.currentWeight))||Number(item.currentWeight)<0||!Number.isFinite(Number(item.cost))||Number(item.cost)<0||!Number.isFinite(weight)||weight<=0||!Number.isFinite(cost)||cost<0)throw new Error('Invalid liquidation inventory allocation');
    const poolId=String(line.sourcePoolId||record.poolId||item.inventoryPoolId||line.originalSourcePoolId||record.originalPoolId||'');
    if(poolId){const pool=next.inventoryPools.find(pool=>pool.id===poolId);if(!pool||item.inventoryPoolId!==poolId||!(pool.itemIds as string[]||[]).includes(item.id))throw new Error('Undo later pool changes before reversing this liquidation');poolIds.add(poolId);}
    else if(!line.pooledAllocation&&(item.status!=='Liquidated'||Number(item.currentWeight)!==0))throw new Error('Inventory has changed since liquidation');
    const restored=Math.round((Number(item.currentWeight)+weight)*100)/100;
    if(restored>Number(item.netWeight)+Number(item.inventoryWeightAdjustment||0)+.005)throw new Error('Restored weight exceeds the original inventory balance');
    if(!Number.isFinite(restored))throw new Error('Invalid restored inventory balance');
    item.currentWeight=restored;item.cost=Math.round((Number(item.cost)+(!poolId&&!line.pooledAllocation&&line.costBasisOverridden&&line.originalCost!==null&&line.originalCost!==undefined?Number(line.originalCost):cost))*100)/100;
    if(!Number.isFinite(Number(item.cost))||Number(item.cost)<0)throw new Error('Invalid restored acquisition cost');
    if(item.status==='Liquidated')item.status=line.previousStatus==='For Selling'?'Available':line.previousStatus||'Available';
  }
  reconcileRestoredLiquidationPools(next,poolIds,lines);
  next.liquidations=next.liquidations.filter(item=>item.id!==id);next._revision=Number(state._revision)+1;validateLedgerIntegrity(next);
  return {state:next,audit:{id,record:structuredClone(record),reason:reason.trim(),createdAt:new Date().toISOString(),createdBy:user.displayName},stock:next.stock.filter(item=>ids.has(item.id)||poolIds.has(String(item.inventoryPoolId))),pools:next.inventoryPools.filter(pool=>poolIds.has(pool.id))};
}

export function liquidationReversalStatements(state:LedgerState,prepared:ReturnType<typeof prepareLiquidationReversal>):SqlStatement[]{
  return [
        {sql:"INSERT INTO settings(key,value) SELECT 'liquidation_reversal_guard',NULL WHERE COALESCE(CAST((SELECT value FROM settings WHERE key='ledger_revision') AS INTEGER),0)!=?",args:[Number(state._revision)]},
        {sql:'INSERT INTO settings(key,value) VALUES (?,?)',args:[`liquidation_reversal:${prepared.audit.id}`,JSON.stringify(prepared.audit)]},
        ...prepared.stock.map(item=>({sql:'UPDATE inventory SET data=? WHERE id=?',args:[JSON.stringify(item),item.id]})),
        ...prepared.pools.map(pool=>({sql:'UPDATE inventory_pools SET data=? WHERE id=?',args:[JSON.stringify(pool),pool.id]})),
        {sql:'DELETE FROM liquidations WHERE id=?',args:[prepared.audit.id]},
        {sql:"UPDATE settings SET value=? WHERE key='ledger_revision'",args:[String(prepared.state._revision)]}
      ];
}

export function preparePurchaseCancellation(
  state: LedgerState, settings: CashflowSettings, transactionId: string, purchaseDate: string,
  reason: string, user: AuthUser, now = new Date(), priorCancellations: PurchaseCancellation[] = []
): {state: LedgerState; settings: CashflowSettings; cancellation: PurchaseCancellation} {
  if(user.role!=='admin')throw new Error('Administrator access required');
  if(!validDateKey(purchaseDate)||!transactionId)throw new Error('Choose a valid buying transaction');
  if(!reason.trim()||reason.length>500)throw new Error('Enter a cancellation reason (up to 500 characters)');
  const items=state.stock.filter(item=>String(item.batchId??item.id)===transactionId&&cashflowRecordDateKey(item)===purchaseDate&&!item.sourceRefiningBatchId&&!item.inventorySplitFromId);
  if(!items.length)throw new Error('This purchase was already cancelled or no longer exists');
  const ids=new Set(items.map(item=>item.id));
  const working=structuredClone(state);
  const affectedPools=state.inventoryPools.filter(pool=>(pool.itemIds as string[]||[]).some(id=>ids.has(id)));
  const poolIds=new Set(affectedPools.map(pool=>pool.id)),relatedIds=new Set([...ids,...affectedPools.flatMap(pool=>pool.itemIds as string[])]);
  const related=(record:LedgerRecord)=>poolIds.has(String(record.poolId))||(record.lines as LedgerRecord[]||[]).some(line=>poolIds.has(String(line.sourcePoolId))||relatedIds.has(String(line.itemId)));
  const open=state.liquidationBatches.filter(related),recorded=state.liquidations.filter(related);
  if(open.length||recorded.length){
    const dependencies=[...recorded.map(record=>({id:record.id,type:'recorded' as const})),...open.map(record=>({id:record.id,type:'open' as const}))];
    const nextStep=recorded.length?`Reverse linked liquidation ${recorded.map(record=>record.id).join(', ')} first in Liquidation history.`:`Return the linked items from open Liquidation batch ${open.map(record=>record.id).join(', ')} to Inventory first: Liquidation → Edit batch → Return to Inventory.`;
    throw new PurchaseLiquidationDependency(`Purchase was NOT reversed. ${nextStep} Then retry Reverse purchase. No cash was returned.`,dependencies);
  }
  for(const pool of affectedPools){
    const poolIds=new Set(pool.itemIds as string[]);
    if(items.some(item=>poolIds.has(item.id)&&item.inventoryPoolId!==pool.id)||[...state.liquidationBatches,...state.liquidations].some(record=>record.poolId===pool.id||(record.lines as LedgerRecord[]||[]).some(line=>line.sourcePoolId===pool.id||poolIds.has(String(line.itemId)))))throw new Error('Reverse linked liquidation before cancelling a pooled purchase');
    const target=working.inventoryPools.find(item=>item.id===pool.id)!;
    target.itemIds=(target.itemIds as string[]).filter(id=>!ids.has(id));
    target.originalItems=(target.originalItems as LedgerRecord[]||[]).filter(item=>!ids.has(String(item.itemId)));
    const remaining=working.stock.filter(item=>(target.itemIds as string[]).includes(item.id));
    if(!remaining.length){working.inventoryPools=working.inventoryPools.filter(item=>item.id!==pool.id);continue;}
    const total=(field:string)=>Math.round(remaining.reduce((sum,item)=>sum+Number(item[field]||0),0)*100)/100;
    const originals=target.originalItems as LedgerRecord[];
    const baseline=(field:string,fallback:string)=>Math.round(remaining.reduce((sum,item)=>sum+Number(originals.find(original=>original.itemId===item.id)?.[field]??item[fallback]??0),0)*100)/100;
    const metals=new Set(remaining.map(item=>String(item.metal))),grades=new Set(remaining.map(item=>String(item.karat)));
    target.metal=metals.size===1?[...metals][0]:'Mixed';target.karat=metals.size===1&&grades.size===1?[...grades][0]:'Mixed';
    target.remainingWeight=total('currentWeight');target.remainingCost=total('cost');target.originalWeight=baseline('originalWeight','netWeight');target.originalCost=Math.max(baseline('originalCost','payout'),Number(target.remainingCost));target.weightAdjustment=Math.max(0,Number(target.remainingWeight)-Number(target.originalWeight));target.status=target.onHold?'ON HOLD':Number(target.remainingWeight)<Number(target.originalWeight)+Number(target.weightAdjustment)-.005?'PARTIALLY LIQUIDATED':'ACTIVE';
  }
  const linked=items.some(item=>item.liquidationBatchId||item.refiningBatchId||!['Available','For Refining','On Hold'].includes(String(item.status))||Number(item.currentWeight)<=0)||
    [...state.liquidationBatches,...state.liquidations].some(record=>(record.lines as LedgerRecord[]||[]).some(line=>ids.has(String(line.itemId))))||
    state.refiningBatches.some(record=>(record.itemIds as string[]||[]).some(id=>ids.has(id))||ids.has(String(record.outputItemId)))||
    state.retailSales.some(record=>ids.has(String(record.itemId)))||
    state.stock.some(record=>ids.has(String(record.inventorySplitFromId)));
  if(linked)throw new Error('Return linked pool, liquidation, refining or split items before cancelling this purchase');
  const round=(value:number)=>Math.round(value*100)/100;
  if(items.some(item=>!Number.isFinite(Number(item.payout))||Number(item.payout)<0))throw new Error('Purchase has an invalid payout');
  const refund=round(items.filter(item=>String(item.paymentMethod).toLowerCase()==='cash').reduce((sum,item)=>sum+Number(item.payout),0));
  const date=manilaCashflowDateKey(now),createdAt=now.toISOString();
  const cancellation:PurchaseCancellation={id:`purchase_cancel:${purchaseDate}:${transactionId}`,transactionId,purchaseDate,cashflowDate:date,cashReturned:refund,payout:round(items.reduce((sum,item)=>sum+Number(item.payout),0)),items:JSON.parse(JSON.stringify(items)),poolSnapshots:structuredClone(affectedPools),reason:reason.trim(),createdAt,createdBy:user.displayName};
  const nextState=working;
  const nextSettings=JSON.parse(JSON.stringify(settings)) as CashflowSettings;
  const effectiveRecords=cashflowRecordsWithCancellations(state.stock,priorCancellations);
  let setting=nextSettings.days[date];
  if(!setting&&refund>0){
    const previousDate=Object.keys(nextSettings.days).filter(key=>validDateKey(key)&&key<date).sort().pop();
    if(!previousDate)throw new Error('Set current cash on hand before reverting a cash purchase');
    const balance=cashflowCarriedBalance(effectiveRecords,previousDate,date,nextSettings.days[previousDate]);
    const openingAt=new Date(`${date}T04:00:00+08:00`).toISOString();
    setting={balanceBase:balance,cashPaidBaseline:0,setAt:openingAt,setBy:'Automatic carry-over',adjustments:[{id:`cash_carry_${date}`,operation:'set',amount:balance,balanceAfter:balance,note:`Opening balance carried forward from ${previousDate}`,createdAt:openingAt,createdBy:'System'}]};
  }
  if(setting){
    const balance=round(cashflowBalanceForSettingRecords(effectiveRecords,date,setting)+refund);
    const grossCash=effectiveRecords.filter(item=>cashflowRecordDateKey(item)===date&&!item.sourceRefiningBatchId&&!item.inventorySplitFromId&&String(item.paymentMethod).toLowerCase()==='cash').reduce((sum,item)=>sum+Number(item.payout||0),0);
    nextSettings.days[date]={...setting,balanceBase:balance,cashPaidBaseline:round(grossCash),setAt:createdAt,setBy:user.displayName,
      adjustments:[...(setting.adjustments||[]),{id:cancellation.id,operation:'revert',amount:refund,balanceAfter:balance,note:`Cancelled ${transactionId}: ${reason.trim()}`,createdAt,createdBy:user.displayName}]};
  }
  nextState.stock=nextState.stock.filter(item=>!ids.has(item.id));
  nextState._revision=Number(state._revision||0)+1;
  return {state:nextState,settings:nextSettings,cancellation};
}
// A failing guard inserts NULL into a NOT NULL column, aborting the entire
// SQLite/libSQL write batch. A passing guard inserts no row at all.
export function purchaseCancellationStatements(state:LedgerState, prepared:ReturnType<typeof preparePurchaseCancellation>, cashflowValue:string):SqlStatement[]{
  const expected=Number(state._revision||0);
  return [
    {sql:"INSERT INTO settings (key,value) SELECT 'cashflow_write_guard', NULL WHERE COALESCE((SELECT CAST(value AS INTEGER) FROM settings WHERE key='ledger_revision'),0) != ? OR COALESCE((SELECT value FROM settings WHERE key='cashflow'),'') != ?",args:[expected,cashflowValue]},
    {sql:'INSERT INTO settings (key,value) VALUES (?,?)',args:[prepared.cancellation.id,JSON.stringify(prepared.cancellation)]},
    ...prepared.cancellation.items.map(item=>({sql:'DELETE FROM inventory WHERE id = ?',args:[item.id]})),
    ...prepared.state.inventoryPools.filter(pool=>!isDeepStrictEqual(pool,state.inventoryPools.find(old=>old.id===pool.id))).map(pool=>({sql:'UPDATE inventory_pools SET data=? WHERE id=?',args:[JSON.stringify(pool),pool.id]})),
    ...state.inventoryPools.filter(pool=>!prepared.state.inventoryPools.some(next=>next.id===pool.id)).map(pool=>({sql:'DELETE FROM inventory_pools WHERE id=?',args:[pool.id]})),
    {sql:"UPDATE settings SET value=json_set(value,'$.cancelled',1) WHERE key=?",args:[`purchase_receipt:${prepared.cancellation.transactionId}`]},
    {sql:"INSERT INTO settings (key,value) VALUES ('cashflow',?) ON CONFLICT(key) DO UPDATE SET value=excluded.value",args:[JSON.stringify({days:prepared.settings.days})]},
    {sql:"UPDATE settings SET value = ? WHERE key='ledger_revision'",args:[String(prepared.state._revision)]}
  ];
}

function validDateKey(value: string): boolean {
  return /^\d{4}-\d{2}-\d{2}$/.test(value) && !Number.isNaN(new Date(`${value}T00:00:00Z`).getTime());
}

function manilaDateKey(): string {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Manila', year: 'numeric', month: '2-digit', day: '2-digit'
  }).format(new Date());
}

export function manilaCashflowDateKey(value: Date = new Date()): string {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Manila', year: 'numeric', month: '2-digit', day: '2-digit'
  }).format(new Date(value.getTime()-4*60*60*1000));
}

function cashflowRecordDateKey(record: LedgerRecord): string {
  const recordedAt=Date.parse(String(record.recordedAt??''));
  return Number.isFinite(recordedAt)?manilaCashflowDateKey(new Date(recordedAt)):String(record.date??'');
}

function cashflowPurchases(state: LedgerState, date: string) {
  const history = state.stock.filter(record => !record.sourceRefiningBatchId && !record.inventorySplitFromId && cashflowRecordDateKey(record) === date);
  const purchases=history.filter(record=>!record.purchaseCancelled);
  const totalPurchases = purchases.reduce((sum, record) => sum + Number(record.payout ?? 0), 0);
  const cashPurchases = purchases
    .filter(record => String(record.paymentMethod ?? '').toLowerCase() === 'cash')
    .reduce((sum, record) => sum + Number(record.payout ?? 0), 0);
  const grouped = new Map<string, {
    id: string; recordedAt: string; customerName: string; paymentMethod: string;
    payout: number; itemCount: number; items: string[]; reverted: boolean;
  }>();
  for (const record of history) {
    const id = String(record.batchId ?? record.id);
    const existing = grouped.get(id) ?? {
      id,
      recordedAt: String(record.recordedAt ?? ''),
      customerName: String(record.customerName ?? '') || 'Walk-in seller',
      paymentMethod: String(record.paymentMethod ?? '') || 'Unspecified',
      payout: 0,
      itemCount: 0,
      items: [],
      reverted: Boolean(record.purchaseCancelled)
    };
    existing.payout += Number(record.payout ?? 0);
    existing.itemCount += 1;
    existing.items.push(`${String(record.metal ?? '')} ${String(record.karat ?? '')}`.trim());
    grouped.set(id, existing);
  }
  const transactions = Array.from(grouped.values()).map(transaction => ({
    ...transaction,
    payout: Math.round(transaction.payout * 100) / 100
  })).sort((a, b) => (b.recordedAt || '').localeCompare(a.recordedAt || ''));
  return {
    purchaseCount: purchases.length,
    totalPurchases: Math.round(totalPurchases * 100) / 100,
    cashPurchases: Math.round(cashPurchases * 100) / 100,
    nonCashPurchases: Math.round((totalPurchases - cashPurchases) * 100) / 100,
    grossCashPurchases: history.filter(record=>String(record.paymentMethod??'').toLowerCase()==='cash').reduce((sum,record)=>sum+Number(record.payout||0),0),
    transactions
  };
}

export function cashflowSales(state: LedgerState, date: string) {
  const sales = state.liquidations.filter(record => String(record.date ?? '') === date);
  const cashSales = sales.filter(record => String(record.paymentStatus ?? '').toLowerCase() === 'paid').reduce((sum, record) => sum + Number(record.proceeds ?? 0), 0);
  const transactions = sales.map(record => ({
    id: `sale:${String(record.id)}`, recordType: 'sale', recordedAt: String(record.date ?? ''),
    customerName: String(record.buyer ?? 'Buyer'), paymentMethod: String(record.paymentStatus ?? 'Pending'),
    payout: Math.round(Number(record.proceeds ?? 0) * 100) / 100, itemCount: Number(record.itemCount ?? 0),
    items: [`${String(record.metal ?? 'Inventory')} sale`], saleId: String(record.id)
  }));
  return { sales, cashSales: Math.round(cashSales * 100) / 100, transactions };
}

export function cashPurchasesSinceSetting(records: LedgerRecord[], date: string, setting: CashflowDaySetting): number {
  const cashRecords=records.filter(record=>!record.sourceRefiningBatchId&&!record.inventorySplitFromId&&cashflowRecordDateKey(record)===date&&String(record.paymentMethod??'').toLowerCase()==='cash');
  const setAt=Date.parse(setting.setAt||'');
  const allPurchasesAreTimed=Number.isFinite(setAt)&&cashRecords.every(record=>Number.isFinite(Date.parse(String(record.recordedAt??''))));
  if(allPurchasesAreTimed){
    const amount=cashRecords.filter(record=>Date.parse(String(record.recordedAt))>setAt).reduce((sum,record)=>sum+Number(record.payout??0),0);
    return Math.round(amount*100)/100;
  }
  const currentTotal=cashRecords.reduce((sum,record)=>sum+Number(record.payout??0),0);
  return Math.round(Math.max(currentTotal-Number(setting.cashPaidBaseline??0),0)*100)/100;
}

export function cashflowBalanceForSettingRecords(records: LedgerRecord[], date: string, setting: CashflowDaySetting): number {
  return Math.round((setting.balanceBase-cashPurchasesSinceSetting(records,date,setting))*100)/100;
}

function cashflowBalanceForSetting(state: LedgerState, date: string, setting: CashflowDaySetting): number {
  return cashflowBalanceForSettingRecords(state.stock,date,setting);
}

export function cashflowCarriedBalance(records: LedgerRecord[], previousDate: string, date: string, previousSetting: CashflowDaySetting): number {
  const previousBalance=cashflowBalanceForSettingRecords(records,previousDate,previousSetting);
  const skippedCashPurchases=records
    .filter(record=>!record.sourceRefiningBatchId&&!record.inventorySplitFromId&&cashflowRecordDateKey(record)>previousDate&&cashflowRecordDateKey(record)<date&&String(record.paymentMethod??'').toLowerCase()==='cash')
    .reduce((sum,record)=>sum+Number(record.payout??0),0);
  return Math.round((previousBalance-skippedCashPurchases)*100)/100;
}

async function carryForwardCashflowSetting(state: LedgerState, date: string, settings: CashflowSettings): Promise<CashflowDaySetting | undefined> {
  if (settings.days[date]) return settings.days[date];
  const previousDate=Object.keys(settings.days).filter(key=>validDateKey(key)&&key<date).sort().pop();
  if (!previousDate) return undefined;
  const carriedBalance=cashflowCarriedBalance(state.stock,previousDate,date,settings.days[previousDate]);
  const createdAt=new Date(`${date}T04:00:00+08:00`).toISOString();
  const setting: CashflowDaySetting={
    balanceBase:carriedBalance,
    cashPaidBaseline:0,
    setAt:createdAt,
    setBy:'Automatic carry-over',
    adjustments:[{
      id:`cash_carry_${date}`,
      operation:'set',
      amount:carriedBalance,
      balanceAfter:carriedBalance,
      note:`Opening balance carried forward from ${previousDate}`,
      createdAt,
      createdBy:'System'
    }]
  };
  settings.days[date]=setting;
  await persistCashflowSettings(settings);
  return setting;
}

export function cashflowMovementTotals(
  totals: { cashPurchases: number },
  adjustments: Array<Pick<CashflowAdjustment, 'operation' | 'amount'>>,
  baseline?: CashflowMovementBaseline
): CashflowMovementBaseline {
  const round=(value:number)=>Math.round(value*100)/100;
  const grossCashIn=adjustments.filter(item=>(item.operation==='add'||item.operation==='revert')).reduce((sum,item)=>sum+Number(item.amount??0),0);
  const grossManualCashOut=adjustments.filter(item=>item.operation==='deduct').reduce((sum,item)=>sum+Number(item.amount??0),0);
  const grossCashOut=Number(totals.cashPurchases??0)+grossManualCashOut;
  return {
    cashIn:round(Math.max(grossCashIn-Number(baseline?.cashIn??0),0)),
    manualCashOut:round(Math.max(grossManualCashOut-Number(baseline?.manualCashOut??0),0)),
    cashOut:round(Math.max(grossCashOut-Number(baseline?.cashOut??0),0))
  };
}

export function cashflowMovementTotalsForRecords(
  records: LedgerRecord[],
  date: string,
  adjustments: Array<Pick<CashflowAdjustment, 'operation' | 'amount' | 'createdAt'>>,
  baseline?: CashflowMovementBaseline
): CashflowMovementBaseline {
  const resets=adjustments.filter(item=>item.operation==='reset'&&Number.isFinite(Date.parse(String(item.createdAt??''))));
  const latestReset=resets.sort((a,b)=>String(b.createdAt).localeCompare(String(a.createdAt)))[0];
  if(latestReset){
    const resetAt=Date.parse(latestReset.createdAt);
    const cashRecords=records.filter(record=>!record.sourceRefiningBatchId&&!record.inventorySplitFromId&&cashflowRecordDateKey(record)===date&&String(record.paymentMethod??'').toLowerCase()==='cash');
    const movementAdjustments=adjustments.filter(item=>(item.operation==='add'||item.operation==='revert')||item.operation==='deduct');
    const allMovementsAreTimed=cashRecords.every(record=>Number.isFinite(Date.parse(String(record.recordedAt??''))))&&movementAdjustments.every(item=>Number.isFinite(Date.parse(String(item.createdAt??''))));
    if(allMovementsAreTimed){
      const round=(value:number)=>Math.round(value*100)/100;
      const cashPurchases=cashRecords.filter(record=>Date.parse(String(record.recordedAt))>resetAt).reduce((sum,record)=>sum+Number(record.payout??0),0);
      const cashIn=movementAdjustments.filter(item=>(item.operation==='add'||item.operation==='revert')&&Date.parse(item.createdAt)>resetAt).reduce((sum,item)=>sum+Number(item.amount??0),0);
      const manualCashOut=movementAdjustments.filter(item=>item.operation==='deduct'&&Date.parse(item.createdAt)>resetAt).reduce((sum,item)=>sum+Number(item.amount??0),0);
      return {cashIn:round(cashIn),manualCashOut:round(manualCashOut),cashOut:round(cashPurchases+manualCashOut)};
    }
  }
  const cashPurchases=records.filter(record=>!record.sourceRefiningBatchId&&!record.inventorySplitFromId&&cashflowRecordDateKey(record)===date&&String(record.paymentMethod??'').toLowerCase()==='cash').reduce((sum,record)=>sum+Number(record.payout??0),0);
  return cashflowMovementTotals({cashPurchases},adjustments,baseline);
}

async function cashflowSnapshot(date: string) {
  const state = await loadCashflowState();
  const totals = cashflowPurchases(state, date);
  const sales = cashflowSales(state, date);
  const settings=await loadCashflowSettings();
  const setting = await carryForwardCashflowSetting(state,date,settings);
  const adjustments = setting?.adjustments ?? [];
  const movements=cashflowMovementTotalsForRecords(state.stock,date,adjustments,setting?.movementBaseline);
  const cashPurchasesAfterSetting=setting?cashPurchasesSinceSetting(state.stock,date,setting):0;
  const cashOnHand = setting ? cashflowBalanceForSetting(state,date,setting) : null;
  return {
    date,
    ...totals, sales: sales.sales, cashSales: sales.cashSales, transactions: [...totals.transactions, ...sales.transactions],
    configured: Boolean(setting),
    cashOnHand,
    cashIn: Math.round((movements.cashIn + sales.cashSales) * 100) / 100,
    cashOut: movements.cashOut,
    manualCashOut: movements.manualCashOut,
    netCashflow: Math.round((movements.cashIn + sales.cashSales - movements.cashOut) * 100) / 100,
    balanceBase: setting?.balanceBase ?? null,
    cashPurchasesAfterSetting,
    setAt: setting?.setAt ?? '',
    setBy: setting?.setBy ?? '',
    adjustments: adjustments.slice().sort((a, b) => b.createdAt.localeCompare(a.createdAt))
  };
}

class LedgerRevisionConflict extends Error {}

async function currentLedgerRevision(): Promise<number> {
  const row = await dbGet<{ value: string }>("SELECT value FROM settings WHERE key = 'ledger_revision'");
  return Number(row?.value ?? 0);
}

export function validateLedgerIntegrity(state: LedgerState): void {
  const stockIds = new Set(state.stock.map(record => record.id));
  const stockById = new Map(state.stock.map(record => [record.id, record]));
  if (stockIds.size !== state.stock.length) throw new Error('Inventory contains duplicate record IDs');
  // Older versions stored source rows as `Pooled`. They are historical records,
  // so keep accepting them instead of blocking every unrelated ledger update.
  const inventoryStatuses=new Set(['Available','For Liquidation','For Refining','On Hold','Liquidated','Refined','Sold','Pooled']);
  for (const item of state.stock) {
    if (!inventoryStatuses.has(String(item.status??''))) throw new Error(`Inventory item ${item.id} has an invalid status`);
  }
  const poolIds=new Set<string>();
  const pooledItemIds=new Set<string>();
  for(const pool of state.inventoryPools){
    if(!pool.id||poolIds.has(pool.id)) throw new Error('Inventory pools contain a missing or duplicate ID');
    poolIds.add(pool.id);
    const itemIds=Array.isArray(pool.itemIds)?pool.itemIds.map(String):[];
    if(itemIds.length<1||new Set(itemIds).size!==itemIds.length) throw new Error(`Inventory pool ${pool.id} must contain at least one unique item`);
    const items=itemIds.map(id=>stockById.get(id));
    if(items.some(item=>!item)) throw new Error(`Inventory pool ${pool.id} references a missing inventory item`);
    const metals=new Set(items.map(item=>String(item!.metal??''))),grades=new Set(items.map(item=>String(item!.karat??'')));
    const expectedMetal=metals.size===1?Array.from(metals)[0]:'Mixed';
    const expectedKarat=metals.size===1&&grades.size===1?Array.from(grades)[0]:'Mixed';
    if(String(pool.metal??'')!==expectedMetal||String(pool.karat??'')!==expectedKarat) throw new Error(`Inventory pool ${pool.id} has an invalid composition label`);
    const legacyPool=items.every(item=>item!.status==='Pooled'&&!item!.inventoryPoolId&&Number(item!.currentWeight||0)<=0);
    if(legacyPool) continue;
    for(const item of items){
      if(pooledItemIds.has(item!.id)||item!.inventoryPoolId!==pool.id) throw new Error(`Inventory item ${item!.id} has an invalid pool link`);
      pooledItemIds.add(item!.id);
    }
    const remainingWeight=Math.round(items.reduce((sum,item)=>sum+Number(item!.currentWeight||0),0)*100)/100;
    const remainingCost=Math.round(items.reduce((sum,item)=>sum+Number(item!.cost||0),0)*100)/100;
    const originalWeight=Number(pool.originalWeight||0),originalCost=Number(pool.originalCost||0),weightAdjustment=Math.max(0,Number(pool.weightAdjustment||0));
    if(originalWeight<=0||originalCost<0||remainingWeight>originalWeight+weightAdjustment+0.005||remainingCost>originalCost+0.01) throw new Error(`Inventory pool ${pool.id} has invalid totals`);
    const expectedStatus=remainingWeight<=0?'FULLY LIQUIDATED':pool.onHold===true?'ON HOLD':remainingWeight<originalWeight+weightAdjustment-0.005?'PARTIALLY LIQUIDATED':'ACTIVE';
    if(String(pool.status??'')!==expectedStatus||Math.abs(Number(pool.remainingWeight)-remainingWeight)>.005||Math.abs(Number(pool.remainingCost)-remainingCost)>.01) throw new Error(`Inventory pool ${pool.id} has an invalid status or remaining balance`);
  }
  for(const item of state.stock){
    if(item.inventoryPoolId&&!poolIds.has(String(item.inventoryPoolId))) throw new Error(`Inventory item ${item.id} references a missing pool`);
  }
  const consumedBy = new Map<string, string>();
  const claimInventory = (itemId: string, owner: string) => {
    if (!stockIds.has(itemId)) throw new Error(`${owner} references a missing inventory item`);
    const existing = consumedBy.get(itemId);
    if (existing) throw new Error(`Inventory item ${itemId} is already assigned to ${existing}`);
    consumedBy.set(itemId, owner);
  };
  for (const liquidation of state.liquidations) {
    const lines = Array.isArray(liquidation.lines) ? liquidation.lines as LedgerRecord[] : [];
    for (const line of lines) {
      if (line.pooledAllocation === true) {
        if (!stockIds.has(String(line.itemId ?? ''))) throw new Error(`liquidation ${liquidation.id} references a missing inventory item`);
        if (liquidation.poolId) {
          const pool=state.inventoryPools.find(item=>item.id===liquidation.poolId);
          // A completed pooled allocation is a historical trace. Pool merges and
          // later returns can legitimately remove its source item from the
          // pool's current itemIds list, so validate the pool identity but do
          // not require the old line item to remain a current pool member.
          if(!pool) throw new Error(`liquidation ${liquidation.id} references a missing inventory pool`);
        }
      } else claimInventory(String(line.itemId ?? ''), `liquidation ${liquidation.id}`);
    }
    if(liquidation.poolId&&!poolIds.has(String(liquidation.poolId))) throw new Error(`liquidation ${liquidation.id} references a missing inventory pool`);
  }
  const openRefiningItemIds = new Set<string>();
  for (const batch of state.refiningBatches) {
    const itemIds = Array.isArray(batch.itemIds) ? batch.itemIds.map(String) : [];
    if (!batch.id || !itemIds.length) throw new Error(`Refining batch ${batch.id || '(unknown)'} has no items`);
    const isOpen = String(batch.status ?? 'Completed') === 'Open';
    for (const itemId of itemIds) {
      const item = stockById.get(itemId);
      if (!item) throw new Error(`Refining batch ${batch.id} references a missing inventory item`);
      if (isOpen) {
        if (openRefiningItemIds.has(itemId) || consumedBy.has(itemId)) throw new Error(`Inventory item ${itemId} is already assigned to another transaction`);
        if (item.status !== 'For Refining' || item.refiningBatchId !== batch.id || Number(item.currentWeight) <= 0) {
          throw new Error(`Inventory item ${itemId} is not linked to refining batch ${batch.id}`);
        }
        openRefiningItemIds.add(itemId);
      } else {
        claimInventory(itemId, `refining batch ${batch.id}`);
      }
    }
    if (isOpen && batch.outputItemId) throw new Error(`Open refining batch ${batch.id} cannot have an output item`);
    if (batch.outputItemId && !stockIds.has(String(batch.outputItemId))) {
      throw new Error(`Refining batch ${batch.id} references a missing output inventory item`);
    }
  }
  const retailAllocatedWeight=new Map<string,number>();
  for (const sale of state.retailSales) {
    if(!sale.itemId) continue;
    const itemId=String(sale.itemId);
    if(sale.inventoryAllocation===true){
      const item=stockById.get(itemId),weight=Number(sale.weight),cost=Number(sale.cost);
      if(!item||weight<=0||cost<0) throw new Error(`retail sale ${sale.id} has an invalid inventory allocation`);
      retailAllocatedWeight.set(itemId,(retailAllocatedWeight.get(itemId)||0)+weight);
    } else claimInventory(itemId, `retail sale ${sale.id}`);
  }
  for(const [itemId,soldWeight] of retailAllocatedWeight){
    const item=stockById.get(itemId)!;
    const effectiveWeight=Number(item.netWeight||0)+Math.max(0,Number(item.inventoryWeightAdjustment||0));
    if(Number(item.currentWeight||0)+soldWeight>effectiveWeight+0.005) throw new Error(`Retail allocations for inventory item ${itemId} exceed its available weight`);
  }
  const pendingItemIds=new Set<string>();
  for (const batch of state.liquidationBatches) {
    if (!batch.id || !String(batch.name??'').trim() || !String(batch.buyer??'').trim()) throw new Error('Liquidation batch name and buyer are required');
    const lines=Array.isArray(batch.lines)?batch.lines as LedgerRecord[]:[];
    if (!lines.length) throw new Error(`Liquidation batch ${batch.id} has no items`);
    const metals=new Set<string>();
    for (const line of lines) {
      const itemId=String(line.itemId??'');
      const item=stockById.get(itemId);
      if (!item) throw new Error(`Liquidation batch ${batch.id} references a missing inventory item`);
      if (!['Available','For Refining','On Hold'].includes(String(line.previousStatus??''))) throw new Error(`Liquidation batch ${batch.id} has an invalid previous status`);
      if (line.pooledAllocation === true) {
        const effectiveWeight=Number(item.netWeight)+Math.max(0,Number(item.inventoryWeightAdjustment||0));
        if (Number(line.weight)<=0 || Number(line.cost)<0 || Number(item.currentWeight)+Number(line.weight)>effectiveWeight+0.005) {
          throw new Error(`Liquidation batch ${batch.id} has invalid pooled allocation totals`);
        }
      } else {
        if (pendingItemIds.has(itemId)) throw new Error(`Inventory item ${itemId} belongs to more than one open liquidation batch`);
        if (consumedBy.has(itemId)) throw new Error(`Inventory item ${itemId} is already used by a completed transaction`);
        if (item.status!=='For Liquidation' || item.liquidationBatchId!==batch.id) throw new Error(`Inventory item ${itemId} is not linked to liquidation batch ${batch.id}`);
        if (Number(item.currentWeight)<=0 || Number(line.weight)<=0 || Number(line.cost)<0 ||
            Math.abs(Number(item.currentWeight)-Number(line.weight))>.005 || Math.abs(Number(item.cost)-Number(line.cost))>.01) {
          throw new Error(`Liquidation batch ${batch.id} has invalid item totals`);
        }
        pendingItemIds.add(itemId);
      }
      metals.add(String(item.metal??''));
    }
    const expectedMetal=metals.size===1?Array.from(metals)[0]:'Mixed';
    if (!metals.size || String(batch.metal??'')!==expectedMetal) throw new Error(`Liquidation batch ${batch.id} has an invalid metal label`);
  }
  for (const item of state.stock) {
    const pending=pendingItemIds.has(item.id);
    if (item.status==='For Liquidation'&&!pending) throw new Error(`Inventory item ${item.id} is missing its liquidation batch`);
    if (item.status!=='For Liquidation'&&item.liquidationBatchId) throw new Error(`Inventory item ${item.id} has a stale liquidation batch link`);
    if (item.refiningBatchId && !openRefiningItemIds.has(item.id)) throw new Error(`Inventory item ${item.id} has a stale refining batch link`);
  }
}

class PurchaseSaveError extends Error {
  readonly status: number;
  constructor(message: string, status: number) { super(message); this.status = status; }
}

async function readCompactLedgerBody(request: IncomingMessage): Promise<unknown> {
  let body:unknown;
        body = await readJsonBody(request);
        if (body && typeof body === 'object' && !Array.isArray(body) && ('compression' in body || 'data' in body)) {
          const envelope = body as Record<string,unknown>;
          if (Object.keys(envelope).length !== 2 || envelope.compression !== 'gzip-base64' || typeof envelope.data !== 'string' || !envelope.data.length || envelope.data.length > 10_000_000 ||
              envelope.data.length % 4 !== 0 || /[^A-Za-z0-9+/=]/.test(envelope.data)) throw new Error('Invalid envelope');
          const compressed = Buffer.from(envelope.data,'base64');
          if (compressed.toString('base64') !== envelope.data) throw new Error('Invalid envelope');
          body = JSON.parse(gunzipSync(compressed,{maxOutputLength:10_000_000}).toString('utf8'));
        }
  return body;
}

const inventoryPoolUndoKey='latest_inventory_pool_undo_v1';
const inventoryPoolUndoStores=['stock','inventoryPools','liquidationBatches','liquidations'] as const;
type InventoryPoolUndoStore=typeof inventoryPoolUndoStores[number];
interface InventoryPoolUndoRecord {
  id:string;kind:'pool'|'split';createdAt:string;
  before:Record<InventoryPoolUndoStore,LedgerRecord[]>;
  after:Record<InventoryPoolUndoStore,LedgerRecord[]>;
}
function poolUndoSummary(undo:InventoryPoolUndoRecord|null){return undo?{id:undo.id,kind:undo.kind,createdAt:undo.createdAt}:null;}
async function undoInventoryPoolChange(body:Record<string,any>):Promise<Record<string,unknown>>{
  if(!Number.isInteger(body.revision)||body.revision<0||typeof body.operationId!=='string'||!body.operationId)throw new PurchaseSaveError('Invalid pool Undo request',400);
  const dependencies=['stock','inventoryPools','liquidationBatches','liquidations','refiningBatches','retailSales'] as const;
  const rows=await dbAll<LedgerStoredRow>([...dependencies.map(key=>`SELECT '${key}' AS store,id,data FROM ${tableMap[key]}`),"SELECT 'settings' AS store,key AS id,value AS data FROM settings WHERE key IN ('ledger_revision',?)"].join(' UNION ALL '),[inventoryPoolUndoKey]);
  const current=ledgerStateFromRows(rows),stored=rows.find(row=>row.store==='settings'&&row.id===inventoryPoolUndoKey);
  if(!stored)throw new PurchaseSaveError('No Pool or Split is available to undo',409);
  const undo=JSON.parse(stored.data) as InventoryPoolUndoRecord;
  if(current._revision!==body.revision||undo.id!==body.operationId)throw new PurchaseSaveError('The inventory changed. Refresh before using Undo.',409);
  const next={...current},removedStockIds:string[]=[],removedPoolIds:string[]=[];
  for(const key of inventoryPoolUndoStores){
    const before=new Map(undo.before[key].map(record=>[record.id,record]));
    const after=new Map(undo.after[key].map(record=>[record.id,record]));
    const ids=new Set([...before.keys(),...after.keys()]),actual=new Map(current[key].map(record=>[record.id,record]));
    for(const id of ids)if(!isDeepStrictEqual(actual.get(id),after.get(id)))throw new PurchaseSaveError('Undo is unavailable because the affected records have changed or been used.',409);
    const removed=[...after.keys()].filter(id=>!before.has(id));
    if(key==='stock')removedStockIds.push(...removed);
    if(key==='inventoryPools')removedPoolIds.push(...removed);
    next[key]=current[key].filter(record=>!ids.has(record.id)).concat([...before.values()]);
  }
  // A new transaction may reference a pool or split item even if its balance
  // was later restored. Undo must not leave that newer history dangling.
  const removedStock=new Set(removedStockIds),removedPools=new Set(removedPoolIds);
  const referencesRemoved=(record:LedgerRecord)=>removedStock.has(String(record.itemId??''))||removedStock.has(String(record.inventorySplitFromId??''))||removedStock.has(String(record.outputItemId??''))||(Array.isArray(record.itemIds)&&record.itemIds.some(id=>removedStock.has(String(id))))||removedPools.has(String(record.poolId??''))||(Array.isArray(record.poolIds)&&record.poolIds.some(id=>removedPools.has(String(id))))||(Array.isArray(record.lines)&&record.lines.some(raw=>{const line=raw as LedgerRecord;return removedStock.has(String(line.itemId??''))||removedPools.has(String(line.sourcePoolId??''));}));
  if([...next.stock,...next.liquidationBatches,...next.liquidations,...next.refiningBatches,...next.retailSales].some(referencesRemoved))throw new PurchaseSaveError('Undo is unavailable because the pool or split is referenced by another record.',409);
  try{validateLedgerIntegrity(next);}catch{throw new PurchaseSaveError('Undo is unavailable because the inventory has been used by another transaction.',409);}
  const statements:SqlStatement[]=[{sql:"INSERT INTO settings (key,value) SELECT 'inventory_pool_undo_guard',NULL WHERE CAST((SELECT value FROM settings WHERE key='ledger_revision') AS INTEGER) != ?",args:[body.revision]}];
  for(const key of inventoryPoolUndoStores)if(undo.before[key].length)statements.push({sql:`INSERT INTO ${tableMap[key]} (id,data) SELECT json_extract(value,'$.id'),value FROM json_each(?) WHERE 1 ON CONFLICT(id) DO UPDATE SET data=excluded.data`,args:[JSON.stringify(undo.before[key])]});
  if(removedStockIds.length)statements.push({sql:'DELETE FROM inventory WHERE id IN (SELECT value FROM json_each(?))',args:[JSON.stringify(removedStockIds)]});
  if(removedPoolIds.length)statements.push({sql:'DELETE FROM inventory_pools WHERE id IN (SELECT value FROM json_each(?))',args:[JSON.stringify(removedPoolIds)]});
  statements.push({sql:'DELETE FROM settings WHERE key=?',args:[inventoryPoolUndoKey]},{sql:"UPDATE settings SET value=? WHERE key='ledger_revision'",args:[String(body.revision+1)]});
  try{await dbBatch(statements);}catch(error){if(/constraint|inventory_pool_undo_guard/i.test(String(error)))throw new PurchaseSaveError('The inventory changed. Refresh before using Undo.',409);throw error;}
  return {ok:true,revision:body.revision+1,changes:undo.before,removedStockIds,removedPoolIds,undo:null};
}

async function saveInventoryPoolPatch(body: Record<string,any>): Promise<Record<string,unknown>> {
  const stores=['stock','inventoryPools','liquidationBatches','liquidations'] as const;
  const invalid=(message:string):never=>{throw new PurchaseSaveError(message,400);};
  const changes=body.changes,removed=body.removedPoolIds;
  if(!Number.isInteger(body.revision)||body.revision<0||!changes||typeof changes!=='object'||Array.isArray(changes)||Object.keys(changes).length!==stores.length||Object.keys(changes).some(key=>!stores.includes(key as typeof stores[number]))||stores.some(key=>!Array.isArray(changes[key]))||!changes.stock.length||!changes.inventoryPools.length||!Array.isArray(removed)||removed.some(id=>typeof id!=='string'||!id)||new Set(removed).size!==removed.length)invalid('Invalid pool change');
  for(const key of stores){
    const ids=new Set<string>();
    for(const record of changes[key]){
      if(!record||typeof record!=='object'||Array.isArray(record)||typeof record.id!=='string'||!record.id||ids.has(record.id)||(key==='inventoryPools'&&removed.includes(record.id)))invalid('Pool records require unique IDs');
      ids.add(record.id);
    }
  }
  const dependencies=['stock','inventoryPools','liquidationBatches','liquidations','refiningBatches','retailSales'] as const;
  const started=performance.now();
  const rows=await dbAll<LedgerStoredRow>([...dependencies.map(key=>`SELECT '${key}' AS store,id,data FROM ${tableMap[key]}`),"SELECT 'settings' AS store,key AS id,value AS data FROM settings WHERE key='ledger_revision'"].join(' UNION ALL '));
  const readAt=performance.now(),current=ledgerStateFromRows(rows);
  if(current._revision!==body.revision)throw new PurchaseSaveError('The ledger changed. Refresh before pooling or splitting again.',409);
  const next={...current};
  const without=(record:LedgerRecord,fields:string[])=>Object.fromEntries(Object.entries(record).filter(([key])=>!fields.includes(key)));
  const stockById=new Map(current.stock.map(item=>[item.id,item]));
  const stockFields=['inventoryPoolId','status','currentWeight','cost','inventoryWeightAdjustment'];
  const splitFields=[...stockFields,'id','netWeight','payout','inventorySplitFromId','inventorySplitAt','remarks'];
  for(const item of changes.stock as LedgerRecord[]){
    if(['currentWeight','cost'].some(field=>typeof item[field]!=='number'||!Number.isFinite(item[field])||Number(item[field])<0))invalid('Invalid pool inventory balance');
    if(item.inventoryWeightAdjustment!==undefined&&(typeof item.inventoryWeightAdjustment!=='number'||!Number.isFinite(item.inventoryWeightAdjustment)||item.inventoryWeightAdjustment<0))invalid('Invalid pool weight adjustment');
    const original=stockById.get(item.id);
    if(original){
      if(!isDeepStrictEqual(without(item,stockFields),without(original,stockFields)))invalid('Pool changes cannot alter purchase history');
    }else{
      const source=stockById.get(String(item.inventorySplitFromId??''));
      if(!source||typeof item.netWeight!=='number'||item.netWeight<=0||Number(item.netWeight)!==Number(item.currentWeight)||Number(item.payout)!==Number(item.cost)||!isDeepStrictEqual(without(item,splitFields),without(source,splitFields)))invalid('New inventory must trace to a split source');
    }
  }
  for(const key of ['liquidationBatches','liquidations'] as const){
    const originals=new Map(current[key].map(record=>[record.id,record]));
    const stripTrace=(record:LedgerRecord)=>({...without(record,['poolId','poolIds','originalPoolId','lines']),lines:(Array.isArray(record.lines)?record.lines as LedgerRecord[]:[]).map(line=>without(line,['sourcePoolId','originalSourcePoolId']))});
    for(const record of changes[key] as LedgerRecord[]){
      const original=originals.get(record.id);
      if(!original||!isDeepStrictEqual(stripTrace(record),stripTrace(original)))invalid('Pool changes cannot alter transaction history');
    }
  }
  for(const pool of changes.inventoryPools as LedgerRecord[])if(['originalWeight','originalCost','remainingWeight','remainingCost'].some(field=>typeof pool[field]!=='number'||!Number.isFinite(pool[field])||Number(pool[field])<0)||Number(pool.originalWeight)<=0)invalid('Invalid pool balance');
  const poolIds=new Set(current.inventoryPools.map(pool=>pool.id));
  if(removed.some((id:string)=>!poolIds.has(id)))invalid('A source pool no longer exists');
  for(const key of stores){
    const patches=new Map<string,LedgerRecord>((changes[key] as LedgerRecord[]).map(record=>[record.id,record]));
    next[key]=current[key].filter(record=>key!=='inventoryPools'||!removed.includes(record.id)).map(record=>{const patch=patches.get(record.id);patches.delete(record.id);return patch||record;}).concat([...patches.values()]);
  }
  for(const field of ['currentWeight','cost']){
    const total=(records:LedgerRecord[])=>records.reduce((sum,item)=>sum+Number(item[field]||0),0);
    if(Math.abs(total(next.stock)-total(current.stock))>(field==='cost'?.011:.005))invalid('Pooling and splitting must preserve total weight and cost');
  }
  try{validateLedgerIntegrity(next);}catch(error){invalid(error instanceof Error?error.message:'Invalid pool change');}
  const validateAt=performance.now();
  const undo:InventoryPoolUndoRecord={id:`poolop_${randomBytes(12).toString('hex')}`,kind:(changes.stock as LedgerRecord[]).some(item=>!stockById.has(item.id))?'split':'pool',createdAt:new Date().toISOString(),before:{stock:[],inventoryPools:[],liquidationBatches:[],liquidations:[]},after:{stock:[],inventoryPools:[],liquidationBatches:[],liquidations:[]}};
  for(const key of stores){
    const ids=new Set<string>((changes[key] as LedgerRecord[]).map(record=>record.id));
    if(key==='inventoryPools')removed.forEach((id:string)=>ids.add(id));
    undo.before[key]=current[key].filter(record=>ids.has(record.id));
    undo.after[key]=next[key].filter(record=>ids.has(record.id));
  }
  const statements:SqlStatement[]=[{sql:"INSERT INTO settings (key,value) SELECT 'inventory_pool_revision_guard',NULL WHERE CAST((SELECT value FROM settings WHERE key='ledger_revision') AS INTEGER) != ?",args:[body.revision]}];
  for(const key of stores)if(changes[key].length)statements.push({sql:`INSERT INTO ${tableMap[key]} (id,data) SELECT json_extract(value,'$.id'),value FROM json_each(?) WHERE 1 ON CONFLICT(id) DO UPDATE SET data=excluded.data`,args:[JSON.stringify(changes[key])]});
  statements.push({sql:'INSERT INTO settings (key,value) VALUES (?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value',args:[inventoryPoolUndoKey,JSON.stringify(undo)]});
  if(removed.length)statements.push({sql:'DELETE FROM inventory_pools WHERE id IN (SELECT value FROM json_each(?))',args:[JSON.stringify(removed)]});
  statements.push({sql:"UPDATE settings SET value=? WHERE key='ledger_revision'",args:[String(body.revision+1)]});
  try{await dbBatch(statements);}catch(error){if(/constraint|inventory_pool_revision_guard/i.test(String(error)))throw new PurchaseSaveError('The ledger changed. Refresh before pooling or splitting again.',409);throw error;}
  console.info('inventory_pool_timing',JSON.stringify({readMs:Math.round(readAt-started),validateMs:Math.round(validateAt-readAt),writeMs:Math.round(performance.now()-validateAt),stockRows:changes.stock.length,poolRows:changes.inventoryPools.length,statements:statements.length}));
  return {ok:true,revision:body.revision+1,undo:poolUndoSummary(undo)};
}

async function transferToLiquidation(body: Record<string, any>): Promise<{ok: boolean; revision: number}> {
  const stores = ['stock','inventoryPools','liquidationBatches'] as const;
  const changes = body.changes;
  const invalid = (message: string): never => { throw new PurchaseSaveError(message, 400); };
  if (!Number.isInteger(body.revision) || body.revision < 0 || !changes || typeof changes !== 'object' || Array.isArray(changes) ||
      Object.keys(changes).some(key => !stores.includes(key as typeof stores[number])) ||
      stores.some(key => !Array.isArray(changes[key])) || !changes.stock.length || !changes.liquidationBatches.length) invalid('Invalid liquidation transfer');
  for (const key of stores) {
    const ids = new Set<string>();
    for (const record of changes[key]) {
      if (!record || typeof record !== 'object' || Array.isArray(record) || typeof record.id !== 'string' || !record.id || ids.has(record.id)) invalid('Transfer records require unique IDs');
      ids.add(record.id);
    }
  }
  // A single statement captures all integrity dependencies and the revision
  // consistently, without loading customers, pricing or pricing history.
  const dependencies = ['stock','inventoryPools','liquidationBatches','liquidations','refiningBatches','retailSales'] as const;
  const rows = await dbAll<LedgerStoredRow>([
    ...dependencies.map(key => `SELECT '${key}' AS store,id,data FROM ${tableMap[key]}`),
    "SELECT 'settings' AS store,key AS id,value AS data FROM settings WHERE key='ledger_revision'"
  ].join(' UNION ALL '));
  const current = ledgerStateFromRows(rows);
  if (current._revision !== body.revision) throw new PurchaseSaveError('The ledger changed. Refresh before moving inventory again.', 409);
  const next = structuredClone(current);
  const originals = new Map(current.stock.map(item => [item.id,item]));
  const patched = new Map<string, LedgerRecord>(changes.stock.map((item: LedgerRecord) => [item.id,item]));
  const without = (record: LedgerRecord, fields: string[]) => Object.fromEntries(Object.entries(record).filter(([key]) => !fields.includes(key)));
  const stockFields = ['status','currentWeight','cost','liquidationBatchId','inventoryWeightAdjustment'];
  const poolFields = ['remainingWeight','remainingCost','status','updatedAt'];
  for (const key of stores) {
    const existing = new Map(current[key].map(record => [record.id,record]));
    for (const record of changes[key] as LedgerRecord[]) {
      const original = existing.get(record.id);
      if (key !== 'liquidationBatches') {
        if (!original || !isDeepStrictEqual(without(record,key === 'stock' ? stockFields : poolFields),without(original,key === 'stock' ? stockFields : poolFields))) invalid('Historical inventory and pool fields cannot be changed during transfer');
        const numeric = key === 'stock' ? ['currentWeight','cost'] : ['remainingWeight','remainingCost'];
        if (numeric.some(field => typeof record[field] !== 'number' || !Number.isFinite(record[field]) || Number(record[field]) < 0)) invalid('Invalid transfer balances');
        if (key === 'stock') {
          const adjustment = record.inventoryWeightAdjustment;
          if (adjustment !== undefined && (typeof adjustment !== 'number' || !Number.isFinite(adjustment) || adjustment < 0)) invalid('Invalid inventory weight adjustment');
          if (adjustment !== original!.inventoryWeightAdjustment) {
            const expected = Math.max(Number(original!.inventoryWeightAdjustment || 0),Math.round((Number(original!.currentWeight)-Number(original!.netWeight))*100)/100);
            if (adjustment !== expected) invalid('Inventory weight adjustment cannot be increased during transfer');
          }
        }
      } else if (original) {
        const oldLines = original.lines as unknown[];
        if (!Array.isArray(oldLines) || !Array.isArray(record.lines) || record.lines.length < oldLines.length || !isDeepStrictEqual(record.lines.slice(0,oldLines.length),oldLines)) invalid('Existing liquidation allocations cannot be changed or removed');
      }
      const index = next[key].findIndex(item => item.id === record.id);
      if (index < 0) next[key].push(record); else next[key][index] = record;
    }
  }
  const pooled = new Map<string,{weight:number;cost:number;overridden:boolean;ids:Set<string>}>();
  const pooledWeights = new Map<string,number>();
  const fullIds = new Set<string>();
  for (const batch of changes.liquidationBatches as LedgerRecord[]) {
    const old = current.liquidationBatches.find(item => item.id === batch.id);
    if (!Array.isArray(batch.lines)) invalid('Liquidation batch allocations are required');
    const added = (batch.lines as LedgerRecord[]).slice(Array.isArray(old?.lines) ? old.lines.length : 0);
    for (const line of added) {
      const id = String(line.itemId ?? ''), original = originals.get(id), candidate = patched.get(id);
      if (!original || !candidate || !['Available','For Refining','On Hold'].includes(String(original.status)) || original.liquidationBatchId ||
          line.previousStatus !== original.status || ['weight','cost'].some(field => typeof line[field] !== 'number' || !Number.isFinite(line[field])) || Number(line.weight) <= 0 || Number(line.cost) < 0) invalid('Invalid source inventory allocation');
      if (line.sourcePoolId && line.sourcePoolId !== original!.inventoryPoolId) invalid('Invalid source pool trace');
      if (line.pooledAllocation === true) {
        if (candidate!.status !== original!.status || candidate!.liquidationBatchId !== original!.liquidationBatchId) invalid('Partial allocations must preserve source inventory status');
        const groupKey = original!.inventoryPoolId ? `pool:${original!.inventoryPoolId}` : `item:${id}`;
        const group = pooled.get(groupKey) ?? {weight:0,cost:0,overridden:false,ids:new Set<string>()};
        group.weight += Number(line.weight); group.cost += Number(line.cost); group.overridden ||= line.costBasisOverridden === true; group.ids.add(id);
        pooledWeights.set(id,(pooledWeights.get(id) ?? 0)+Number(line.weight));
        pooled.set(groupKey,group);
      } else {
        if (fullIds.has(id) || original!.inventoryPoolId || candidate!.status !== 'For Liquidation' || candidate!.liquidationBatchId !== batch.id ||
            Math.abs(Number(candidate!.currentWeight)-Number(original!.currentWeight))>.005 || Math.abs(Number(line.weight)-Number(original!.currentWeight))>.005 ||
            Math.abs(Number(candidate!.cost)-Number(line.cost))>.01 || (line.costBasisOverridden !== true && Math.abs(Number(line.cost)-Number(original!.cost))>.01)) invalid('Full allocation does not match source inventory');
        fullIds.add(id);
      }
    }
  }
  const matched = new Set(fullIds);
  for (const [key,group] of pooled) {
    const source = current.stock.filter(item => key.startsWith('pool:') ? `pool:${item.inventoryPoolId}` === key : group.ids.has(item.id));
    const candidates = source.map(item => patched.get(item.id) ?? item);
    const total = (items: LedgerRecord[],field:string) => items.reduce((sum,item) => sum+Number(item[field]),0);
    const oldWeight = total(source,'currentWeight'), newWeight = total(candidates,'currentWeight');
    const oldCost = total(source,'cost'), newCost = total(candidates,'cost');
    if (Math.abs(oldWeight-newWeight-group.weight)>.005 || newCost>oldCost+.01 ||
        (!(newWeight<=.005 && group.overridden) && Math.abs(oldCost-newCost-group.cost)>.011) ||
        (newWeight<=.005 && newCost>.01)) invalid('Pooled allocation does not match the removed weight or cost');
    for (const item of source) {
      const candidate = patched.get(item.id);
      if (Math.abs(Number(item.currentWeight)-Number((candidate ?? item).currentWeight)-(pooledWeights.get(item.id) ?? 0))>.005) invalid('Allocation weight does not match its source inventory row');
      if (candidate) {
        if (candidate.status !== item.status || candidate.liquidationBatchId !== item.liquidationBatchId || Number(candidate.currentWeight)>Number(item.currentWeight)+.005 || fullIds.has(item.id)) invalid('Invalid pooled inventory change');
        matched.add(item.id);
      }
    }
  }
  if (patched.size !== matched.size || !matched.size) invalid('Every changed inventory row must match a new liquidation allocation');
  try { validateLedgerIntegrity(next); } catch (error) { invalid(error instanceof Error ? error.message : 'Invalid liquidation transfer'); }
  try {
    await dbBatch([
      {sql:"INSERT INTO settings (key,value) SELECT 'liquidation_transfer_revision_guard',NULL WHERE CAST((SELECT value FROM settings WHERE key='ledger_revision') AS INTEGER) != ?",args:[body.revision]},
      ...stores.flatMap(key => (changes[key] as LedgerRecord[]).map(record => ({sql:`INSERT INTO ${tableMap[key]} (id,data) VALUES (?,?) ON CONFLICT(id) DO UPDATE SET data=excluded.data`,args:[record.id,JSON.stringify(record)]}))),
      {sql:"UPDATE settings SET value=? WHERE key='ledger_revision'",args:[String(body.revision+1)]}
    ]);
  } catch (error) {
    if (/constraint|liquidation_transfer_revision_guard/i.test(String(error))) throw new PurchaseSaveError('The ledger changed. Refresh before moving inventory again.',409);
    throw error;
  }
  return {ok:true,revision:body.revision+1};
}

// Purchases are append-only. Read only their customer and small settings rows;
// never upload, compare or rewrite the existing ledger to record a new receipt.
async function createPurchase(body: Record<string, any>, user: AuthUser): Promise<Record<string, any>> {
  if (user.role !== 'admin' && !user.permissions.includes('gold.buy')) throw new PurchaseSaveError('Buying access required', 403);
  const batchId = body.batchId;
  if (typeof batchId !== 'string' || !/^[a-zA-Z0-9_-]{1,160}$/.test(batchId) ||
      !Number.isInteger(body.revision) || body.revision < 0 || !Array.isArray(body.items) || !body.items.length || body.items.length > 500) {
    throw new PurchaseSaveError('Invalid purchase request', 400);
  }
  const customer = body.customer == null ? null : {
    id: body.customer.id, name: String(body.customer.name ?? '').trim(),
    contact: String(body.customer.contact ?? ''), notes: String(body.customer.notes ?? '')
  };
  if (customer && (typeof customer.id !== 'string' || !customer.id || !customer.name)) throw new PurchaseSaveError('Invalid seller', 400);
  const fields = ['id','batchId','date','recordedAt','customerId','customerName','paymentMethod','metal','karat','itemType','status',
    'grossWeight','deductions','netWeight','currentWeight','rate','systemRate','rateOverridden','payoutOverridden','suggestedAmount','payout','cost','remarks','overrideReason'];
  const ids = new Set<string>();
  const items: LedgerRecord[] = body.items.map((raw: Record<string, any>) => {
    if (!raw || typeof raw !== 'object') throw new PurchaseSaveError('Invalid purchase item', 400);
    const item = Object.fromEntries(fields.filter(key => Object.hasOwn(raw, key)).map(key => [key, raw[key]])) as LedgerRecord;
    const numeric = ['netWeight','currentWeight','rate','systemRate','payout','cost'];
    if (typeof item.id !== 'string' || !item.id || ids.has(item.id) || item.batchId !== batchId ||
        !validDateKey(String(item.date ?? '')) || !Number.isFinite(Date.parse(String(item.recordedAt ?? ''))) ||
        !['Gold','Silver','Platinum'].includes(String(item.metal)) || !String(item.karat ?? '').trim() ||
        !['Jewelry','Scrap'].includes(String(item.itemType)) || !['Available','For Refining','On Hold'].includes(String(item.status)) ||
        !['Cash','Bank transfer','GCash'].includes(String(item.paymentMethod)) ||
        numeric.some(key => typeof item[key] !== 'number' || !Number.isFinite(item[key])) ||
        Number(item.netWeight) <= 0 || item.currentWeight !== item.netWeight || Number(item.rate) <= 0 ||
        Number(item.systemRate) < 0 || Number(item.payout) < 0 || item.cost !== item.payout ||
        typeof item.customerId !== 'string' || typeof item.customerName !== 'string') {
      throw new PurchaseSaveError('Invalid purchase item', 400);
    }
    ids.add(item.id); item.staff = user.displayName;
    return item;
  });
  const first = items[0];
  if (items.some(item => ['date','recordedAt','customerId','customerName','paymentMethod'].some(key => item[key] !== first[key])) ||
      (customer && customer.id !== first.customerId) || (!first.customerId && (customer || first.customerName))) {
    throw new PurchaseSaveError('Purchase items must belong to one seller and receipt', 400);
  }
  const markerKey = `purchase_receipt:${batchId}`;
  const fingerprint = createHash('sha256').update(JSON.stringify({userId:user.id,customer,items})).digest('hex');
  const rows = await dbAll<{key:string;value:string}>("SELECT key,value FROM settings WHERE key IN ('pricing','ledger_revision',?)", [markerKey]);
  const readReplay = (value: string) => {
    const stored = JSON.parse(value);
    if(stored.cancelled)throw new PurchaseSaveError('This purchase was reversed. Start a new receipt instead of retrying it.',409);
    if (stored.fingerprint !== fingerprint) throw new PurchaseSaveError('This purchase has already been recorded. Check transaction history before trying again.', 409);
    return stored.result;
  };
  const replay = rows.find(row => row.key === markerKey);
  if (replay) return readReplay(replay.value);
  const revision = Number(rows.find(row => row.key === 'ledger_revision')?.value ?? 0);
  if (revision !== body.revision) throw new PurchaseSaveError('The ledger changed in another session. Refresh and try again. Your payout draft is retained.', 409);
  const pricing = JSON.parse(rows.find(row => row.key === 'pricing')?.value ?? '{}');
  if (user.role !== 'admin' && pricing.staffRateEditingUnlocked !== true &&
      items.some(item => item.rate !== item.systemRate || item.rateOverridden === true)) {
    throw new PurchaseSaveError('Buying-rate overrides are locked by an administrator', 403);
  }
  if (first.customerId && !customer) {
    const existing = await dbGet<{data:string}>('SELECT data FROM customers WHERE id = ?', [String(first.customerId)]);
    if (!existing) throw new PurchaseSaveError('Seller no longer exists. Choose a seller and try again.', 400);
    const savedCustomer = JSON.parse(existing.data);
    items.forEach(item => { item.customerName = savedCustomer.name; });
  }
  const result = {ok:true,batchId,revision:revision+1,items,customer};
  try {
    await dbBatch([
      // A failed revision check aborts the entire SQL transaction before any
      // customer/item can be inserted. Concurrent ledger saves cannot erase it.
      {sql:"INSERT INTO settings (key,value) SELECT 'purchase_revision_guard',NULL WHERE CAST((SELECT value FROM settings WHERE key='ledger_revision') AS INTEGER) != ?",args:[revision]},
      ...(customer ? [{sql:'INSERT INTO customers (id,data) VALUES (?,?)',args:[customer.id,JSON.stringify(customer)]}] : []),
      ...items.map(item => ({sql:'INSERT INTO inventory (id,data) VALUES (?,?)',args:[item.id,JSON.stringify(item)]})),
      {sql:'INSERT INTO settings (key,value) VALUES (?,?)',args:[markerKey,JSON.stringify({fingerprint,result})]},
      {sql:"UPDATE settings SET value = ? WHERE key='ledger_revision'",args:[String(revision+1)]}
    ]);
  } catch (error) {
    // Also recover when the database committed but its acknowledgement was lost.
    const stored = await dbGet<{value:string}>('SELECT value FROM settings WHERE key = ?', [markerKey]);
    if (stored) return readReplay(stored.value);
    if (/constraint|purchase_revision_guard/i.test(String(error))) throw new PurchaseSaveError('The ledger changed or this purchase already exists. Refresh and check transaction history before retrying.', 409);
    throw error;
  }
  return result;
}

async function saveState(state: LedgerState): Promise<void> {
  removeInventoryLocationFields(state.stock);
  validateLedgerIntegrity(state);
  const [storedRows,archived]=await Promise.all([
    readLedgerRows(),dbAll<{key:string}>("SELECT key FROM settings WHERE key GLOB 'liquidation_reversal:*'")
  ]);
  const currentRevision=Number(storedRows.find(row=>row.store==='settings'&&row.id==='ledger_revision')?.data??0);
  if (!Number.isInteger(state._revision) || state._revision !== currentRevision) {
    throw new LedgerRevisionConflict('The ledger changed in another session. Refresh and try again.');
  }
  if(archived.some(row=>state.liquidations.some(record=>record.id===row.key.slice('liquidation_reversal:'.length))))throw new LedgerRevisionConflict('A reversed liquidation cannot be restored or its ID reused. Refresh and try again.');
  if(storedRows.some(row=>row.store==='liquidations'&&!state.liquidations.some(record=>record.id===row.id)))throw new LedgerRevisionConflict('Use Reverse liquidation to restore inventory and preserve its audit trail.');
  const nextRevision=currentRevision+1;
  const currentPricingRow=storedRows.find(row=>row.store==='settings'&&row.id==='pricing');
  if (state.pricing) state.pricing = isolatedPricingUpdate(currentPricingRow ? JSON.parse(currentPricingRow.data) : null, state.pricing, 'internal');
  const statements=ledgerDeltaStatements(state,storedRows);
  statements.push({
    sql: "INSERT INTO settings (key, value) VALUES ('pricing', ?) ON CONFLICT(key) DO UPDATE SET value=excluded.value",
    args: [JSON.stringify(state.pricing)]
  });
  // Every mutation checks the revision inside the same write transaction.
  // A concurrent save cannot apply a stale delta after the snapshot was read.
  const guarded=statements.map(statement=>({
    sql:statement.sql.startsWith('DELETE ')
      ?statement.sql+" AND (SELECT CAST(value AS INTEGER) FROM settings WHERE key='ledger_revision') = ?"
      :statement.sql.replace('VALUES (?, ?)',"SELECT ?, ? WHERE (SELECT CAST(value AS INTEGER) FROM settings WHERE key='ledger_revision') = ?")
        .replace("VALUES ('pricing', ?)","SELECT 'pricing', ? WHERE (SELECT CAST(value AS INTEGER) FROM settings WHERE key='ledger_revision') = ?"),
    args:[...(statement.args??[]),currentRevision]
  }));
  guarded.push({sql:"UPDATE settings SET value = ? WHERE key = 'ledger_revision' AND CAST(value AS INTEGER) = ?",args:[String(nextRevision),currentRevision]});
  const changes=await dbBatch(guarded);
  if(changes.at(-1)!==1)throw new LedgerRevisionConflict('The ledger changed in another session. Refresh and try again.');
  state._revision=nextRevision;
}

async function savePricingState(pricing: PricingSettings, pricingHistory?: LedgerRecord[]): Promise<number> {
  const nextRevision=(await currentLedgerRevision())+1;
  const statements: SqlStatement[] = [];
  if (pricingHistory) {
    statements.push({ sql: 'DELETE FROM pricing_history' });
    for (const record of pricingHistory) {
      if (!record.id) throw new Error('Pricing history contains a record without an id');
      statements.push({
        sql: 'INSERT INTO pricing_history (id, data) VALUES (?, ?)',
        args: [record.id, JSON.stringify(record)]
      });
    }
  }
  statements.push(
    {
      sql: "INSERT INTO settings (key, value) VALUES ('pricing', ?) ON CONFLICT(key) DO UPDATE SET value=excluded.value",
      args: [JSON.stringify(pricing)]
    },
    {
      sql: "INSERT INTO settings (key, value) VALUES ('ledger_revision', ?) ON CONFLICT(key) DO UPDATE SET value=excluded.value",
      args: [String(nextRevision)]
    }
  );
  await dbBatch(statements);
  return nextRevision;
}

function staffEditablePricing(currentPricing: PricingSettings, candidatePricing: PricingSettings): PricingSettings {
  const current = JSON.parse(JSON.stringify(currentPricing)) as Record<string, any>;
  const candidate = JSON.parse(JSON.stringify(candidatePricing)) as Record<string, any>;
  if (current.staffRateEditingUnlocked !== true) throw new Error('Daily buying rates are locked by an administrator');
  const metals = ['gold', 'silver', 'platinum'];
  const permittedBaseRates = new Set(['Gold', 'Silver', 'Platinum', 'Silver925']);
  const candidateFormula = candidate.dailyFormula ?? { effectiveDate: '', baseRates: {} };
  const candidateBaseRates = candidateFormula.baseRates ?? {};
  if (typeof candidateFormula.effectiveDate !== 'string' || !candidateFormula.effectiveDate ||
      Object.entries(candidateBaseRates).some(([metal, value]) => !permittedBaseRates.has(metal) || !Number.isFinite(Number(value)) || Number(value) <= 0)) {
    throw new Error('Invalid staff daily buying rate');
  }
  const immutableCandidate = JSON.parse(JSON.stringify(candidate)) as Record<string, any>;
  const immutableCurrent = JSON.parse(JSON.stringify(current)) as Record<string, any>;
  delete immutableCandidate.dailyFormula; delete immutableCurrent.dailyFormula;
  for (const metal of metals) {
    immutableCandidate[metal] = immutableCandidate[metal] ?? {};
    immutableCurrent[metal] = immutableCurrent[metal] ?? {};
    delete immutableCandidate[metal].overrides;
    delete immutableCurrent[metal].overrides;
  }
  if (JSON.stringify(immutableCandidate) !== JSON.stringify(immutableCurrent)) {
    throw new Error('Staff may only edit daily buying rates');
  }
  const next = JSON.parse(JSON.stringify(current)) as Record<string, any>;
  next.dailyFormula = { effectiveDate: candidateFormula.effectiveDate, baseRates: candidateBaseRates };
  for (const metal of metals) next[metal].overrides = candidate[metal]?.overrides ?? {};
  return next as PricingSettings;
}

function serveFile(response: ServerResponse, filename: string, contentType: string): void {
  const filepath = path.join(publicDirectory, filename);
  if (!fs.existsSync(filepath)) return sendJson(response, 404, { error: 'File not found' });
  response.writeHead(200, { 'Content-Type': contentType, 'Cache-Control': 'no-store' });
  fs.createReadStream(filepath).pipe(response);
}

function readRawBody(request: IncomingMessage): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[]=[];
    let size=0;
    request.on('data',(chunk: Buffer)=>{
      size+=chunk.length;
      if(size>10_000_000){ reject(new Error('Request is too large')); request.destroy(); return; }
      chunks.push(chunk);
    });
    request.on('end',()=>resolve(Buffer.concat(chunks)));
    request.on('error',reject);
  });
}

async function proxyApiRequest(request: IncomingMessage,response: ServerResponse,url: URL): Promise<void> {
  const headers=new Headers();
  for(const [name,value] of Object.entries(request.headers)){
    if(!value||['host','connection','content-length'].includes(name.toLowerCase())) continue;
    headers.set(name,Array.isArray(value)?value.join(', '):value);
  }
  const method=request.method||'GET';
  const body=method==='GET'||method==='HEAD'?undefined:await readRawBody(request);
  const upstreamResponse=await fetch(`${upstreamApiUrl}${url.pathname}${url.search}`,{
    method,headers,body,redirect:'manual'
  });
  const responseHeaders:Record<string,string|string[]>={};
  upstreamResponse.headers.forEach((value,name)=>{
    if(!['connection','content-encoding','content-length','transfer-encoding','set-cookie'].includes(name.toLowerCase())) responseHeaders[name]=value;
  });
  const cookies=typeof upstreamResponse.headers.getSetCookie==='function'
    ? upstreamResponse.headers.getSetCookie()
    : (upstreamResponse.headers.get('set-cookie')?[upstreamResponse.headers.get('set-cookie')!]:[]);
  if(cookies.length) responseHeaders['set-cookie']=cookies.map(cookie=>cookie.replace(/;\s*Secure/gi,'').replace(/;\s*Domain=[^;]+/gi,''));
  response.writeHead(upstreamResponse.status,responseHeaders);
  response.end(Buffer.from(await upstreamResponse.arrayBuffer()));
}

export async function requestHandler(request: IncomingMessage, response: ServerResponse): Promise<void> {
  const requestStarted=performance.now();
  const url = new URL(request.url ?? '/', `http://${request.headers.host ?? `${host}:${port}`}`);
  try {
    if (url.pathname === '/api/market') return sendJson(response, 410, { error: 'Internet pricing is disabled. Enter buying rates manually in Daily Rate Setup.' });
    if(usesUpstream&&url.pathname.startsWith('/api/')) return await proxyApiRequest(request,response,url);
    await databaseReady;
    if (request.method === 'GET' && url.pathname === '/api/health') {
      return sendJson(response, 200, { ok: true, database: usesTurso ? 'turso' : databaseFile, persistent: usesTurso || !isVercel });
    }
    if (request.method === 'POST' && url.pathname === '/api/login') {
      const body = await readJsonBody(request) as Record<string, unknown>;
      const username = String(body.username ?? '').trim().toLowerCase();
      const password = String(body.password ?? '');
      const row = await dbGet<{
          id: string; username: string; display_name: string; role: UserRole;
          password_hash: string; salt: string; active: number; permissions: string;
        }>(`SELECT id, username, display_name, role, password_hash, salt, active, permissions
        FROM users WHERE username = ?`, [username]);
      const suppliedHash = row ? passwordDigest(password, row.salt) : passwordDigest(password, 'invalid-login-salt');
      const valid = Boolean(row?.active &&
        timingSafeEqual(Buffer.from(suppliedHash, 'hex'), Buffer.from(row.password_hash, 'hex')));
      if (!valid || !row) return sendJson(response, 401, { error: 'Invalid username or password' });
      const user: AuthUser = { id: row.id, username: row.username, displayName: row.display_name, role: row.role, permissions: JSON.parse(row.permissions || '[]') };
      const token = signSession(user.id, Date.now() + sessionLifetimeMs);
      const secure = isVercel ? '; Secure' : '';
      const state=url.searchParams.get('includeState')==='1'?await publicStateFor(user):undefined;
      return sendJson(response, 200, { user, state }, { 'Set-Cookie': `zpp_session=${token}; HttpOnly; SameSite=Strict; Path=/; Max-Age=43200${secure}` });
    }
    if (request.method === 'POST' && url.pathname === '/api/logout') {
      const secure = isVercel ? '; Secure' : '';
      return sendJson(response, 200, { ok: true }, { 'Set-Cookie': `zpp_session=; HttpOnly; SameSite=Strict; Path=/; Max-Age=0${secure}` });
    }
    if (request.method === 'GET' && url.pathname === '/api/session') {
      const user = await sessionUser(request);
      const state=user&&url.searchParams.get('includeState')==='1'?await publicStateFor(user):undefined;
      return sendJson(response, 200, user ? { authenticated: true, user, state } : { authenticated: false });
    }
    if (request.method === 'GET' && url.pathname === '/api/public-pricing') {
      const row=await dbGet<{value:string}>("SELECT value FROM settings WHERE key = 'pricing'");
      return sendJson(response, 200, publicPricingPayload(row?JSON.parse(row.value):null), { 'Access-Control-Allow-Origin': '*', Vary: 'Origin' });
    }
    const user = await sessionUser(request);
    if (url.pathname.startsWith('/api/') && !user) return sendJson(response, 401, { error: 'Sign in required' });
    if (request.method === 'GET' && url.pathname === '/api/state') return sendJson(response, 200, await publicStateFor(user!));
    if (request.method === 'GET' && url.pathname === '/api/cashflow') {
      const date = url.searchParams.get('date') || manilaCashflowDateKey();
      if (!validDateKey(date)) return sendJson(response, 400, { error: 'Invalid cashflow date' });
      return sendJson(response, 200, await cashflowSnapshot(date));
    }
    if(request.method==='POST'&&url.pathname==='/api/liquidation-return'){
      if(user!.role!=='admin')return sendJson(response,403,{error:'Administrator access required'});
      const body=await readJsonBody(request) as Record<string,unknown>,state=await loadState();
      let prepared:ReturnType<typeof prepareLiquidationReturn>;
      try{prepared=prepareLiquidationReturn(state,body,user!);}catch(error){return sendJson(response,error instanceof PurchaseSaveError?error.status:400,{error:error instanceof Error?error.message:'Cannot return liquidation inventory'});}
      try{await dbBatch(liquidationReturnStatements(state,prepared));}catch(error){if(/constraint|liquidation_return_guard/i.test(String(error)))return sendJson(response,409,{error:'The ledger changed or this return was already applied. Refresh before retrying.'});throw error;}
      return sendJson(response,200,prepared.result);
    }
    if(request.method==='POST'&&url.pathname==='/api/liquidation-complete'){
      if(user!.role!=='admin')return sendJson(response,403,{error:'Administrator access required'});
      const body=await readJsonBody(request) as Record<string,unknown>;
      const [state,archived,prior]=await Promise.all([loadState(),dbAll<{key:string}>("SELECT key FROM settings WHERE key GLOB 'liquidation_reversal:*'"),dbGet<{value:string}>('SELECT value FROM settings WHERE key=?',[`liquidation_completion:${String(body.operationId||'')}`])]);
      if(prior)return sendJson(response,409,{error:'This liquidation request was already recorded. Refresh and check Liquidation history before retrying.'});
      let prepared:ReturnType<typeof prepareLiquidationCompletion>;
      try{prepared=prepareLiquidationCompletion(state,body,user!,archived.map(row=>row.key.slice('liquidation_reversal:'.length)));}
      catch(error){return sendJson(response,error instanceof PurchaseSaveError?error.status:400,{error:error instanceof Error?error.message:'Cannot record liquidation'});}
      try{await dbBatch(liquidationCompletionStatements(state,prepared));}
      catch(error){if(/constraint|liquidation_completion_guard/i.test(String(error)))return sendJson(response,409,{error:'The ledger changed or this batch was already recorded. Refresh and check Liquidation history.'});throw error;}
      return sendJson(response,200,prepared.result);
    }
    if(request.method==='POST'&&url.pathname==='/api/liquidation-reversal'){
      if(user!.role!=='admin')return sendJson(response,403,{error:'Administrator access required'});
      const body=await readJsonBody(request) as Record<string,unknown>,state=await loadState();
      if(body.revision!==state._revision)return sendJson(response,409,{error:'The ledger changed. Refresh before reversing.'});
      let prepared:ReturnType<typeof prepareLiquidationReversal>;
      try{prepared=prepareLiquidationReversal(state,String(body.id||''),String(body.reason||''),user!);}catch(error){return sendJson(response,400,{error:error instanceof Error?error.message:'Cannot reverse liquidation'});}
      try{await dbBatch(liquidationReversalStatements(state,prepared));}catch{return sendJson(response,409,{error:'Liquidation already reversed or ledger changed. Refresh before retrying.'});}
      return sendJson(response,200,{ok:true,revision:prepared.state._revision,stock:prepared.stock,pools:prepared.pools,id:prepared.audit.id});
    }
    if(request.method==='POST'&&url.pathname==='/api/cashflow/cancel-purchase'){
      if(user!.role!=='admin')return sendJson(response,403,{error:'Administrator access required'});
      const body=await readJsonBody(request) as Record<string,unknown>;
      const state=await loadState();
      if(body.revision!==state._revision)return sendJson(response,409,{error:'The ledger changed. Refresh and try again.'});
      const settings=await loadCashflowSettings();
      let prepared:ReturnType<typeof preparePurchaseCancellation>;
      try{prepared=preparePurchaseCancellation(state,settings,String(body.transactionId??''),String(body.date??''),String(body.reason??''),user!,new Date(),await loadPurchaseCancellations());}
      catch(error){return sendJson(response,400,{error:error instanceof Error?error.message:'Cannot cancel purchase',...(error instanceof PurchaseLiquidationDependency?{liquidationDependencies:error.dependencies}:{})});}
      try{validateLedgerIntegrity(prepared.state);}catch(error){return sendJson(response,400,{error:error instanceof Error?error.message:'Linked inventory prevents cancellation'});}
      try{await dbBatch(purchaseCancellationStatements(state,prepared,settings._storedValue??''));}
      catch{return sendJson(response,409,{error:'The ledger or cashflow changed, or this purchase was already reverted. Refresh before trying again.'});}
      if(body.compact===true)return sendJson(response,200,{ok:true,revision:prepared.state._revision,removedItemIds:prepared.cancellation.items.map(item=>item.id),inventoryPools:prepared.state.inventoryPools,cashReturned:prepared.cancellation.cashReturned});
      return sendJson(response,200,{ok:true,state:await publicStateFor(user!),cashReturned:prepared.cancellation.cashReturned});
    }
    if (request.method === 'PUT' && url.pathname === '/api/cashflow') {
      if (user!.role !== 'admin') return sendJson(response, 403, { error: 'Administrator access required' });
      const body = await readJsonBody(request) as Record<string, unknown>;
      const date = String(body.date ?? manilaCashflowDateKey());
      const operation = String(body.operation ?? 'set') as CashflowAdjustment['operation'];
      const amount = Number(body.amount ?? body.balance);
      const note = String(body.note ?? '').trim();
      if (!validDateKey(date)) return sendJson(response, 400, { error: 'Invalid cashflow date' });
      if (!['set', 'add', 'deduct', 'reset'].includes(operation)) return sendJson(response, 400, { error: 'Invalid cash adjustment type' });
      if (!Number.isFinite(amount) || amount < 0 || amount > 1_000_000_000_000) {
        return sendJson(response, 400, { error: 'Enter a valid non-negative cash amount' });
      }
      if (note.length > 500) return sendJson(response, 400, { error: 'Cashflow notes must be 500 characters or fewer' });
      const state = await loadCashflowState();
      const totals = cashflowPurchases(state, date);
      const settings = await loadCashflowSettings();
      const previous = await carryForwardCashflowSetting(state,date,settings);
      if (!previous && operation !== 'set' && operation !== 'add') return sendJson(response, 400, { error: 'Set the cash on hand before deducting cash' });
      const currentBalance = previous ? cashflowBalanceForSetting(state,date,previous) : 0;
      if (operation === 'reset') {
        if (!previous) return sendJson(response, 400, { error: 'Set the cash on hand before resetting IN and OUT' });
        const createdAt=new Date().toISOString();
        const grossMovements=cashflowMovementTotals({cashPurchases:totals.grossCashPurchases},previous.adjustments??[]);
        const adjustment:CashflowAdjustment={
          id:`cash_${randomBytes(8).toString('hex')}`,
          operation:'reset',amount:0,balanceAfter:currentBalance,
          note:note||'IN and OUT counters reset',createdAt,createdBy:user!.displayName
        };
        settings.days[date]={
          ...previous,
          movementBaseline:grossMovements,
          adjustments:[...(previous.adjustments??[]),adjustment]
        };
        await persistCashflowSettings(settings);
        return sendJson(response, 200, await cashflowSnapshot(date));
      }
      const nextBalance = operation === 'set' ? amount : operation === 'add' ? currentBalance + amount : currentBalance - amount;
      if (nextBalance < 0) return sendJson(response, 400, { error: 'The deduction is greater than the current cash on hand' });
      const createdAt = new Date().toISOString();
      const adjustment: CashflowAdjustment = {
        id: `cash_${randomBytes(8).toString('hex')}`,
        operation,
        amount: Math.round(amount * 100) / 100,
        balanceAfter: Math.round(nextBalance * 100) / 100,
        note,
        createdAt,
        createdBy: user!.displayName
      };
      settings.days[date] = {
        balanceBase: adjustment.balanceAfter,
        cashPaidBaseline: totals.grossCashPurchases,
        setAt: createdAt,
        setBy: user!.displayName,
        movementBaseline: previous?.movementBaseline,
        adjustments: [...(previous?.adjustments ?? []), adjustment]
      };
      await persistCashflowSettings(settings);
      return sendJson(response, 200, await cashflowSnapshot(date));
    }
    if (request.method === 'GET' && url.pathname === '/api/pricing') {
      const state = await loadState();
      return sendJson(response, 200, { pricing: state.pricing, revision: state._revision });
    }
    if (request.method === 'PUT' && url.pathname === '/api/pricing') {
      const body = await readJsonBody(request) as Record<string, unknown>;
      const pricing = body.pricing;
      const pricingHistory = body.pricingHistory;
      if (!pricing || typeof pricing !== 'object' || Array.isArray(pricing)) {
        return sendJson(response, 400, { error: 'Invalid pricing settings' });
      }
      if (pricingHistory !== undefined && (!Array.isArray(pricingHistory) || pricingHistory.some(record => !record || typeof record !== 'object'))) {
        return sendJson(response, 400, { error: 'Invalid pricing history' });
      }
      if (user!.role !== 'admin' && pricingHistory !== undefined) return sendJson(response, 403, { error: 'Only administrators can save rate-sheet history' });
      const current = await loadState();
      const scope = body.scope ?? 'internal';
      if (scope !== 'internal' && scope !== 'public') return sendJson(response, 400, { error: 'Invalid pricing scope' });
      if (scope === 'public') {
        if (user!.role !== 'admin') return sendJson(response, 403, { error: 'Only administrators can edit public daily rates' });
        if (!validatePublicDailyRates((pricing as PricingSettings).publicDailyRates)) return sendJson(response, 400, { error: 'Invalid public daily rates' });
        if (pricingHistory !== undefined) return sendJson(response, 400, { error: 'Public rates cannot change internal rate history' });
      }
      const candidatePricing = isolatedPricingUpdate(current.pricing, pricing as PricingSettings, scope);
      const nextPricing = user!.role === 'admin'
        ? candidatePricing
        : staffEditablePricing(current.pricing as PricingSettings, candidatePricing);
      const revision = await savePricingState(nextPricing, user!.role === 'admin' ? pricingHistory as LedgerRecord[] | undefined : undefined);
      return sendJson(response, 200, { ok: true, revision });
    }
    if (request.method === 'GET' && url.pathname === '/api/buying-draft') {
      const row = await dbGet<{ value: string }>('SELECT value FROM settings WHERE key = ?', [buyingDraftKey(user!)]);
      if (!row) return sendJson(response, 200, { items: [], form: {} });
      try { return sendJson(response, 200, JSON.parse(row.value)); }
      catch { return sendJson(response, 200, { items: [], form: {} }); }
    }
    if (request.method === 'PUT' && url.pathname === '/api/buying-draft') {
      const body = await readJsonBody(request) as Record<string, unknown>;
      const items = Array.isArray(body.items) ? body.items : [];
      const form = body.form && typeof body.form === 'object' && !Array.isArray(body.form) ? body.form : {};
      if (items.length > 100 || items.some(item => !item || typeof item !== 'object')) {
        return sendJson(response, 400, { error: 'Invalid buying draft' });
      }
      const savedDate = manilaDateKey();
      await dbRun("INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value=excluded.value",
        [buyingDraftKey(user!), JSON.stringify({ items, form, savedDate })]);
      return sendJson(response, 200, { ok: true, savedDate });
    }
    if (request.method === 'DELETE' && url.pathname === '/api/buying-draft') {
      const rawTiming=request.headers['x-receipt-client-timing'];
      if(typeof rawTiming==='string'&&rawTiming.length<500){
        try{
          const timing=JSON.parse(rawTiming),fields=['saveMs','receiptInsertMs','totalMs'];
          if(fields.every(key=>typeof timing[key]==='number'&&Number.isFinite(timing[key])&&timing[key]>=0&&timing[key]<=3_600_000)){
            console.info('receipt_client_timing',JSON.stringify(Object.fromEntries(fields.map(key=>[key,Math.round(timing[key])]))));
          }
        }catch{/* Diagnostics must never affect draft cleanup. */}
      }
      await dbRun('DELETE FROM settings WHERE key = ?', [buyingDraftKey(user!)]);
      return sendJson(response, 200, { ok: true });
    }
    if (request.method === 'POST' && url.pathname === '/api/admin/verify') {
      const body = await readJsonBody(request) as Record<string, unknown>;
      const username = String(body.username ?? '').trim().toLowerCase();
      const password = String(body.password ?? '');
      const row = await dbGet<{
          id: string; username: string; display_name: string; role: UserRole;
          password_hash: string; salt: string; active: number;
        }>(`SELECT id, username, display_name, role, password_hash, salt, active
        FROM users WHERE username = ?`, [username]);
      const suppliedHash = row ? passwordDigest(password, row.salt) : passwordDigest(password, 'invalid-admin-verification-salt');
      const valid = Boolean(row?.active && row.role === 'admin' &&
        timingSafeEqual(Buffer.from(suppliedHash, 'hex'), Buffer.from(row.password_hash, 'hex')));
      if (!valid || !row) return sendJson(response, 401, { error: 'Invalid administrator username or password' });
      return sendJson(response, 200, { verified: true, admin: { id: row.id, username: row.username, displayName: row.display_name } });
    }
    if (request.method === 'POST' && url.pathname === '/api/client-timing') {
      if (user!.role !== 'admin') return sendJson(response,403,{error:'Administrator access required'});
      let body: unknown;
      try { body = await readJsonBody(request); }
      catch { return sendJson(response,400,{error:'Invalid client timing'}); }
      const fields = ['flow','outcome','prepareMs','requestMs','renderMs','totalMs','requestBytes','compressed'];
      if (!body || typeof body !== 'object' || Array.isArray(body)) return sendJson(response,400,{error:'Invalid client timing'});
      const timing = body as Record<string,unknown>;
      if (Object.keys(timing).length !== fields.length || Object.keys(timing).some(key => !fields.includes(key)) ||
          timing.flow !== 'liquidation-transfer' || (timing.outcome !== 'completed' && timing.outcome !== 'failed') || typeof timing.compressed !== 'boolean' ||
          ['prepareMs','requestMs','renderMs','totalMs','requestBytes'].some(key => typeof timing[key] !== 'number' || !Number.isFinite(timing[key]) || Number(timing[key]) < 0 || Number(timing[key]) > (key === 'requestBytes' ? 10_000_000 : 3_600_000))) {
        return sendJson(response,400,{error:'Invalid client timing'});
      }
      console.info('client_timing',JSON.stringify(Object.fromEntries(fields.map(key => [key,timing[key]]))));
      return sendJson(response,202,{ok:true});
    }
    if(request.method==='GET'&&url.pathname==='/api/inventory-pool'){
      if(user!.role!=='admin')return sendJson(response,403,{error:'Administrator access required'});
      const row=await dbGet<{value:string}>("SELECT json_object('id',json_extract(value,'$.id'),'kind',json_extract(value,'$.kind'),'createdAt',json_extract(value,'$.createdAt')) AS value FROM settings WHERE key=?",[inventoryPoolUndoKey]);
      return sendJson(response,200,{undo:row?poolUndoSummary(JSON.parse(row.value) as InventoryPoolUndoRecord):null});
    }
    if(request.method==='POST'&&url.pathname==='/api/inventory-pool'){
      if(user!.role!=='admin')return sendJson(response,403,{error:'Administrator access required'});
      let body:unknown;
      try{body=await readCompactLedgerBody(request);}catch{return sendJson(response,400,{error:'Invalid pool change'});}
      if(!body||typeof body!=='object'||Array.isArray(body))return sendJson(response,400,{error:'Invalid pool change'});
      try{return sendJson(response,200,(body as Record<string,any>).action==='undo'?await undoInventoryPoolChange(body as Record<string,any>):await saveInventoryPoolPatch(body as Record<string,any>));}
      catch(error){if(error instanceof PurchaseSaveError)return sendJson(response,error.status,{error:error.message});throw error;}
    }
    if (request.method === 'POST' && url.pathname === '/api/liquidation-transfer') {
      if (user!.role !== 'admin') return sendJson(response,403,{error:'Administrator access required'});
      let body: unknown;
      try {
        body = await readCompactLedgerBody(request);
      } catch {
        // Decode failures can contain input fragments; never log their errors.
        return sendJson(response,400,{error:'Invalid liquidation transfer'});
      }
      if (!body || typeof body !== 'object' || Array.isArray(body)) return sendJson(response,400,{error:'Invalid liquidation transfer'});
      const started=performance.now();let status=500;
      const reply=(code:number,payload:unknown)=>{status=code;return sendJson(response,code,payload,{'Server-Timing':`transfer;dur=${(performance.now()-started).toFixed(1)}`});};
      try { return reply(200,await transferToLiquidation(body as Record<string,any>)); }
      catch (error) {
        if (error instanceof PurchaseSaveError) return reply(error.status,{error:error.message});
        throw error;
      } finally {
        console.info('liquidation_transfer_timing',JSON.stringify({status,setupMs:Math.round(started-requestStarted),transferMs:Math.round(performance.now()-started),totalMs:Math.round(performance.now()-requestStarted)}));
      }
    }
    if (request.method === 'POST' && url.pathname === '/api/purchases') {
      const setupMs=performance.now()-requestStarted;
      let bodyMs=0,saveStarted=performance.now(),status=500,itemCount=0;
      const reply=(code:number,payload:unknown)=>{
        status=code;
        const saveMs=performance.now()-saveStarted;
        return sendJson(response,code,payload,{'Server-Timing':`setup;dur=${setupMs.toFixed(1)},body;dur=${bodyMs.toFixed(1)},save;dur=${saveMs.toFixed(1)}`});
      };
      try {
        const bodyStarted=performance.now(),body=await readJsonBody(request);
        bodyMs=performance.now()-bodyStarted;saveStarted=performance.now();
        if (!body || typeof body !== 'object' || Array.isArray(body)) return reply(400,{error:'Invalid purchase request'});
        itemCount=Array.isArray((body as Record<string,any>).items)?(body as Record<string,any>).items.length:0;
        try { return reply(200,await createPurchase(body as Record<string,any>,user!)); }
        catch (error) {
          if (error instanceof PurchaseSaveError) return reply(error.status,{error:error.message});
          throw error;
        }
      } finally {
        // Timings only: never log seller names, receipt IDs, rates or amounts.
        console.info('purchase_save_timing',JSON.stringify({status,itemCount,setupMs:Math.round(setupMs),bodyMs:Math.round(bodyMs),saveMs:Math.round(performance.now()-saveStarted),totalMs:Math.round(performance.now()-requestStarted)}));
      }
    }
    if (request.method === 'PUT' && url.pathname === '/api/state') {
      const body = await readJsonBody(request);
      if (!isLedgerState(body)) return sendJson(response, 400, { error: 'Invalid ledger state' });
      if (user!.role === 'admin') {
        try { await saveState(body); }
        catch (error) {
          if (error instanceof LedgerRevisionConflict) return sendJson(response, 409, { error: error.message });
          throw error;
        }
      }
      else {
        try { await saveStaffAdditions(body, user!); }
        catch (error) { return sendJson(response, 403, { error: error instanceof Error ? error.message : 'Staff action is not permitted' }); }
      }
      return sendJson(response, 200, { ok: true, revision: body._revision });
    }
    if (request.method === 'GET' && url.pathname === '/api/users') {
      if (user!.role !== 'admin') return sendJson(response, 403, { error: 'Administrator access required' });
          const users = await dbAll<{ id: string; username: string; displayName: string; role: UserRole; active: number; permissions: string; createdAt: string }>(`SELECT id, username, display_name AS displayName, role, active, permissions, created_at AS createdAt
        FROM users ORDER BY role, display_name`);
          return sendJson(response, 200, { users: users.map(user => ({ ...user, permissions: JSON.parse(String(user.permissions || '[]')) })) });
    }
    if (request.method === 'POST' && url.pathname === '/api/users') {
      if (user!.role !== 'admin') return sendJson(response, 403, { error: 'Administrator access required' });
      const body = await readJsonBody(request) as Record<string, unknown>;
      const username = String(body.username ?? '').trim().toLowerCase();
      const displayName = String(body.displayName ?? '').trim();
      const password = String(body.password ?? '');
          const role = String(body.role ?? 'staff') as UserRole;
          const permissions = Array.isArray(body.permissions) ? body.permissions.map(String).filter(Boolean) : DEFAULT_STAFF_PERMISSIONS;
      if (!/^[a-z0-9._-]{3,40}$/.test(username)) return sendJson(response, 400, { error: 'Username must be 3–40 letters, numbers, dots, dashes, or underscores' });
      if (!displayName) return sendJson(response, 400, { error: 'Display name is required' });
      if (password.length < 8) return sendJson(response, 400, { error: 'Password must be at least 8 characters' });
      if (!['admin', 'staff'].includes(role)) return sendJson(response, 400, { error: 'Role must be Admin or Staff' });
      try {
            const created = await createUser(username, displayName, role, password, undefined, permissions);
        return sendJson(response, 201, { user: created });
      } catch (error) {
        if (String(error).includes('UNIQUE')) return sendJson(response, 409, { error: 'Username already exists' });
        throw error;
      }
    }
    const userEditMatch = url.pathname.match(/^\/api\/users\/([^/]+)$/);
    if (request.method === 'PATCH' && userEditMatch) {
      if (user!.role !== 'admin') return sendJson(response, 403, { error: 'Administrator access required' });
      const targetId = decodeURIComponent(userEditMatch[1]);
      const target = await dbGet<{
            id: string; username: string; displayName: string; role: UserRole; active: number; permissions: string; createdAt: string;
        }>(`SELECT id, username, display_name AS displayName, role, active, created_at AS createdAt
            , permissions FROM users WHERE id = ?`, [targetId]);
      if (!target) return sendJson(response, 404, { error: 'Account not found' });
      const body = await readJsonBody(request) as Record<string, unknown>;
      const displayName = String(body.displayName ?? '').trim();
      const role = String(body.role ?? '') as UserRole;
      const active = body.active === true ? 1 : body.active === false ? 0 : -1;
      const password = String(body.password ?? '');
          const permissions = Array.isArray(body.permissions) ? [...new Set(body.permissions.map(String).filter(Boolean))] : JSON.parse(target.permissions || '[]');
      if (!displayName) return sendJson(response, 400, { error: 'Display name is required' });
      if (!['admin', 'staff'].includes(role)) return sendJson(response, 400, { error: 'Role must be Admin or Staff' });
      if (active < 0) return sendJson(response, 400, { error: 'Account status is required' });
      if (password && password.length < 8) return sendJson(response, 400, { error: 'New password must be at least 8 characters' });
      if (target.id === user!.id && (role !== 'admin' || !active)) {
        return sendJson(response, 400, { error: 'You cannot demote or disable the account currently signed in' });
      }
      if (target.role === 'admin' && target.active && (role !== 'admin' || !active)) {
        const activeAdminCount = Number((await dbGet<{ count: number }>("SELECT COUNT(*) AS count FROM users WHERE role = 'admin' AND active = 1"))?.count ?? 0);
        if (activeAdminCount <= 1) return sendJson(response, 400, { error: 'At least one active administrator is required' });
      }
      if (password) {
        const salt = randomBytes(16).toString('hex');
              await dbRun('UPDATE users SET display_name = ?, role = ?, active = ?, permissions = ?, password_hash = ?, salt = ? WHERE id = ?',
                [displayName, role, active, JSON.stringify(role === 'admin' ? [] : permissions), passwordDigest(password, salt), salt, targetId]);
      } else {
              await dbRun('UPDATE users SET display_name = ?, role = ?, active = ?, permissions = ? WHERE id = ?', [displayName, role, active, JSON.stringify(role === 'admin' ? [] : permissions), targetId]);
      }
          return sendJson(response, 200, { user: { id: target.id, username: target.username, displayName, role, active: Boolean(active), permissions: role === 'admin' ? [] : permissions, createdAt: target.createdAt } });
    }
    if (request.method === 'DELETE' && userEditMatch) {
      if (user!.role !== 'admin') return sendJson(response, 403, { error: 'Administrator access required' });
      const targetId = decodeURIComponent(userEditMatch[1]);
      const target = await dbGet<{
        id: string; username: string; role: UserRole; active: number;
      }>('SELECT id, username, role, active FROM users WHERE id = ?', [targetId]);
      if (!target) return sendJson(response, 404, { error: 'Account not found' });
      if (target.id === user!.id) return sendJson(response, 400, { error: 'You cannot delete the account currently signed in' });
      if (target.role === 'admin' && target.active) {
        const activeAdminCount = Number((await dbGet<{ count: number }>("SELECT COUNT(*) AS count FROM users WHERE role = 'admin' AND active = 1"))?.count ?? 0);
        if (activeAdminCount <= 1) return sendJson(response, 400, { error: 'At least one active administrator is required' });
      }
      await dbRun('DELETE FROM users WHERE id = ?', [targetId]);
      return sendJson(response, 200, { ok: true, deletedUser: target.username });
    }
    if (request.method === 'GET' && (url.pathname === '/' || url.pathname === '/index.html')) return serveFile(response, 'index.html', 'text/html; charset=utf-8');
    if (request.method === 'GET' && (url.pathname === '/website' || url.pathname === '/website.html')) return serveFile(response, 'website.html', 'text/html; charset=utf-8');
    if (request.method === 'GET' && url.pathname === '/website.css') return serveFile(response, 'website.css', 'text/css; charset=utf-8');
    if (request.method === 'GET' && url.pathname === '/website.js') return serveFile(response, 'website.js', 'text/javascript; charset=utf-8');
    if (request.method === 'GET' && url.pathname === '/store-location.png') return serveFile(response, 'store-location.png', 'image/png');
    if (request.method === 'GET' && url.pathname === '/app.js') return serveFile(response, 'app.js', 'text/javascript; charset=utf-8');
    if (request.method === 'GET' && url.pathname === '/receipt-print.html') return serveFile(response, 'receipt-print.html', 'text/html; charset=utf-8');
    if (request.method === 'GET' && url.pathname === '/receipt-print.js') return serveFile(response, 'receipt-print.js', 'text/javascript; charset=utf-8');
    if (request.method === 'GET' && url.pathname === '/zpp-logo.png') return serveFile(response, 'zpp-logo.png', 'image/png');
    return sendJson(response, 404, { error: 'Not found' });
  } catch (error) {
    console.error(error);
    return sendJson(response, 500, { error: error instanceof Error ? error.message : 'Server error' });
  }
}

export default requestHandler;

const isDirectRun = Boolean(process.argv[1]) && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isDirectRun) {
  const server = http.createServer(requestHandler);
  server.listen(port, host, () => {
    console.log(`ZPP Gold Trading: http://${host}:${port}`);
    console.log(usesUpstream ? `Database: live Vercel/Turso via ${upstreamApiUrl}` : usesTurso ? 'Database: Turso' : `SQLite database: ${databaseFile}`);
  });
}
