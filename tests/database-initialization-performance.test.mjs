import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { copyFile, mkdir, mkdtemp, realpath, rm, symlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { promisify } from 'node:util';

const runFile = promisify(execFile);

async function isolatedDatabase(t) {
  const directory = await realpath(await mkdtemp(path.join(tmpdir(), 'zpp-init-')));
  t.after(() => rm(directory, { recursive: true, force: true }));
  await mkdir(path.join(directory, 'src'));
  await mkdir(path.join(directory, 'public'));
  await mkdir(path.join(directory, 'data'));
  await copyFile(new URL('../src/server.ts', import.meta.url), path.join(directory, 'src/server.ts'));
  await symlink(new URL('../node_modules', import.meta.url).pathname, path.join(directory, 'node_modules'), 'dir');
  return {
    open: () => new DatabaseSync(path.join(directory, 'data/zpp-gold-trading.db')),
    async start() {
      const { stdout } = await runFile(process.execPath, ['--experimental-strip-types', '--input-type=module', '-e', `
        import { DatabaseSync } from 'node:sqlite';
        const statements = [];
        const prepare = DatabaseSync.prototype.prepare;
        DatabaseSync.prototype.prepare = function(sql) {
          statements.push(sql);
          return prepare.call(this, sql);
        };
        const { requestHandler } = await import(${JSON.stringify(path.join(directory, 'src/server.ts'))});
        let status, body;
        await requestHandler({url:'/api/health', method:'GET', headers:{}}, {
          writeHead(value) { status = value; },
          end(value) { body = JSON.parse(value); }
        });
        console.log(JSON.stringify({ status, body, statements }));
      `], {
        env: { ...process.env, VERCEL: '', TURSO_DATABASE_URL: '', TURSO_AUTH_TOKEN: '', ZPP_UPSTREAM_URL: '',
          ZPP_ADMIN_PASSWORD: 'Isolated-init-admin', ZPP_STAFF_PASSWORD: 'Isolated-init-staff', ZPP_SESSION_SECRET: 'isolated-init-secret' }
      });
      return JSON.parse(stdout.trim());
    }
  };
}

test('completed database initialization restarts without schema writes or an inventory scan', async t => {
  const fixture = await isolatedDatabase(t);
  const first = await fixture.start();
  assert.equal(first.status, 200);
  assert.ok(first.statements.every(sql => !/^ALTER TABLE users/i.test(sql)), 'fresh users schema already includes permissions');
  const db = fixture.open();
  assert.equal(db.prepare('SELECT COUNT(*) AS count FROM users').get().count, 2);
  db.prepare('INSERT INTO inventory (id,data) VALUES (?,?)').run('retained', '{"id":"retained","cost":1234.56}');
  const before = db.prepare('SELECT key,value FROM settings ORDER BY key').all();
  db.close();

  const restart = await fixture.start();
  assert.equal(restart.status, 200);
  assert.equal(restart.statements.length, 1, JSON.stringify(restart.statements));
  assert.ok(restart.statements.every(sql => /^SELECT\b/i.test(sql)));
  assert.ok(restart.statements.every(sql => !/\binventory\b/i.test(sql)));
  const reopened = fixture.open();
  assert.deepEqual(reopened.prepare('SELECT key,value FROM settings ORDER BY key').all(), before);
  assert.equal(reopened.prepare('SELECT data FROM inventory WHERE id=?').get('retained').data, '{"id":"retained","cost":1234.56}');
  reopened.close();
});

test('legacy startup migrates permissions and inventory once while retaining financial fields', async t => {
  const fixture = await isolatedDatabase(t);
  const db = fixture.open();
  db.exec(`CREATE TABLE settings (key TEXT PRIMARY KEY,value TEXT NOT NULL);
    CREATE TABLE inventory (id TEXT PRIMARY KEY,data TEXT NOT NULL);
    CREATE TABLE users (id TEXT PRIMARY KEY,username TEXT NOT NULL UNIQUE,display_name TEXT NOT NULL,
      role TEXT NOT NULL,password_hash TEXT NOT NULL,salt TEXT NOT NULL,active INTEGER NOT NULL DEFAULT 1,created_at TEXT NOT NULL);
    INSERT INTO settings VALUES ('ledger_revision','7');
    INSERT INTO settings VALUES ('pricing','{"retainedRate":5432.1}');
    INSERT INTO users VALUES ('legacy-staff','legacy','Legacy Staff','staff','retained-hash','retained-salt',1,'2020-01-01');`);
  db.prepare('INSERT INTO inventory VALUES (?,?)').run('legacy-item', JSON.stringify({id:'legacy-item',status:'For Selling',location:'old',cost:1234.56,currentWeight:1.25,batchId:'retained-batch'}));
  db.close();
  const first = await fixture.start();
  assert.equal(first.status, 200);
  assert.equal(first.statements.filter(sql => /^ALTER TABLE users/i.test(sql)).length, 1);
  const migrated = fixture.open();
  assert.deepEqual(JSON.parse(migrated.prepare('SELECT data FROM inventory').get().data), {
    id:'legacy-item',status:'Available',cost:1234.56,currentWeight:1.25,batchId:'retained-batch'
  });
  assert.equal(migrated.prepare("SELECT value FROM settings WHERE key='ledger_revision'").get().value, '8');
  assert.equal(migrated.prepare("SELECT value FROM settings WHERE key='pricing'").get().value, '{"retainedRate":5432.1}');
  const staff = migrated.prepare('SELECT * FROM users').get();
  assert.equal(staff.password_hash, 'retained-hash');
  assert.equal(staff.salt, 'retained-salt');
  assert.ok(JSON.parse(staff.permissions).includes('gold.buy'));
  assert.equal(migrated.prepare('SELECT COUNT(*) AS count FROM users').get().count, 1);
  migrated.close();
  const restart = await fixture.start();
  assert.equal(restart.status, 200);
  assert.equal(restart.statements.length, 1, JSON.stringify(restart.statements));
});

test('completed initialization still seeds default accounts if every user was deleted', async t => {
  const fixture = await isolatedDatabase(t);
  assert.equal((await fixture.start()).status, 200);
  const db = fixture.open();
  db.exec('DELETE FROM users');
  db.close();
  assert.equal((await fixture.start()).status, 200);
  const reopened = fixture.open();
  assert.deepEqual(reopened.prepare('SELECT username FROM users ORDER BY username').all().map(row => row.username), ['admin','staff']);
  reopened.close();
});

test('an interrupted migration must finish before later starts can use the initialized path', async t => {
  const fixture = await isolatedDatabase(t);
  const db = fixture.open();
  db.exec('CREATE TABLE inventory (id TEXT PRIMARY KEY,data TEXT NOT NULL)');
  db.prepare('INSERT INTO inventory VALUES (?,?)').run('broken', 'invalid-json');
  db.close();
  assert.equal((await fixture.start()).status, 500);
  const repair = fixture.open();
  repair.prepare('UPDATE inventory SET data=? WHERE id=?').run('{"id":"broken","status":"For Selling","cost":12.34}', 'broken');
  repair.close();
  assert.equal((await fixture.start()).status, 200);
  const recovered = fixture.open();
  assert.equal(JSON.parse(recovered.prepare('SELECT data FROM inventory').get().data).status, 'Available');
  assert.equal(recovered.prepare('SELECT COUNT(*) AS count FROM users').get().count, 2);
  recovered.close();
  assert.equal((await fixture.start()).statements.length, 1);
});
