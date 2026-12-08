import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {chmodSync, copyFileSync, mkdtempSync, readFileSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {basename, join} from 'node:path';
import {test} from 'node:test';
import {fileURLToPath} from 'node:url';

const read = file => JSON.parse(readFileSync(new URL(file,import.meta.url)));
const fixture = read('catalog.json');
const manifest = read('../lekalo.package.json');
const packageEntry = fileURLToPath(new URL('../' + manifest.command[1], import.meta.url));
const binary = process.env.LEKALO_SQL_GO_BIN ?? process.env.LEKALO_POSTGRES_GO_BIN;
const compare = 'storage.compare-types';
const postgres = ['storage.matrix','storage.type','storage.assignment-cast','storage.ddl','storage.table','storage.join','storage.default','storage.sequence','storage.index-name'];
const error = detail => ({error:{kind:'mapping',detail}});

function request(command, operation, input, success = true) {
  const protocol = 'lekalo/runtime/v1', request_id = 'sha256:' + 'b'.repeat(64);
  const invocation = spawnSync(command[0], command.slice(1), {
    input:JSON.stringify({protocol,request_id,operation,input}), encoding:'utf8', timeout:10_000,
  });
  if (!success) {
    assert.notEqual(invocation.status,0);
    assert.equal(invocation.stdout,'');
    return;
  }
  assert.equal(invocation.status,0,invocation.stderr);
  const reply = JSON.parse(invocation.stdout);
  assert.equal(reply.protocol,protocol);
  assert.equal(reply.request_id,request_id);
  return reply.result;
}

for (const [label, command] of [['git package',[process.execPath,packageEntry]], ['Go executable',binary && [binary]]]) {
  test(label + ' advertises supported operations and qualifies all four catalogs', {skip:!command}, () => {
    const call = (dialect,operation,input) => request(command,'sql.dispatch',{dialect,operation,input});
    const description = request(command,'describe',{});
    assert.equal(description.version,manifest.version);
    assert.equal(description.id, label === 'Go executable' && basename(binary).startsWith('lekalo-postgres') ? 'lekalo-postgres' : manifest.id);
    assert.ok(description.operations.includes('sql.dispatch'));
    assert.ok(description.operations.includes(compare));
    const pairs = [];
    for (const dialect of ['mysql','mariadb','sqlite','postgres']) {
      const rows = fixture[dialect === 'mariadb' ? 'mysql' : dialect];
      pairs.push('sql/v1/' + dialect + '/' + compare);
      const input = {types:rows.map(([declared,observed]) => ({declared,observed}))};
      const value = {equal:rows.map(r => r[2])};
      assert.deepEqual(call(dialect, compare, input), {value}, dialect);
      assert.deepEqual(call(dialect, compare, {types:[]}), {value:{equal:[]}});
      if (dialect === 'mysql' || dialect === 'mariadb') {
        assert.deepEqual(request(command, compare, {engine:dialect,...input}), value);
      }
      if (dialect !== 'postgres') {
        for (const op of postgres) assert.deepEqual(call(dialect,op,{}), error('operation-unsupported'));
      }
    }
    for (const op of postgres) pairs.push('sql/v1/postgres/' + op);
    assert.deepEqual(description.capabilities.filter(c => c.startsWith('sql/')).sort(), pairs.sort());
    assert.deepEqual(call('unknown',compare,{types:[]}),error('operation-unsupported'));
    assert.deepEqual(call('postgres','unavailable',{}),error('operation-unsupported'));

    const pair = t => ({types:[{declared:t,observed:t}]});
    assert.deepEqual(call('postgres',compare,pair('🌲'.repeat(256))), {value:{equal:[true]}});
    assert.deepEqual(call('postgres',compare,pair('🌲'.repeat(257))), error('type-invalid'));
    assert.deepEqual(call('postgres',compare,pair('\ud800')),error('type-invalid'));
    assert.deepEqual(call('postgres',compare,pair('\ufffd')), {value:{equal:[true]}});
    assert.deepEqual(call('sqlite',compare,{...pair('ANY'),strict:true}), error('input-invalid'));
    assert.deepEqual(call('sqlite',compare,{types:[{observed:''}]}),error('type-invalid'));
    request(command,compare,{engine:'mysql',...pair('🌲'.repeat(17))},false);
  });
}

test('standalone compatibility entry files retain their direct calls', t => {
  const root = mkdtempSync(join(tmpdir(),'lekalo-sql-entry-'));
  t.after(() => rmSync(root,{recursive:true,force:true}));
  for (const [name,extension] of [['lekalo-sql','mjs'],['lekalo-postgres','mjs'],['lekalo-mysql','cjs']]) {
    const entry = join(root, name+'.'+extension);
    copyFileSync(new URL('../bin/'+name+'.'+extension,import.meta.url),entry);
    const command = [process.execPath, entry];
    assert.equal(request(command,'describe',{}).id,name);
    if (name === 'lekalo-mysql') {
      assert.deepEqual(request(command,compare,{engine:'mysql',types:[]}), {equal:[]});
      request(command,'unknown',{},false);
    } else {
      assert.deepEqual(request(command,'storage.sequence',{table:'t',column:'id'}), {value:"nextval('seq_t_id')"});
    }
  }
  if (binary) {
    const legacy = join(root, 'lekalo-postgres' + (process.platform === 'win32' ? '.exe' : ''));
    copyFileSync(binary,legacy);
    chmodSync(legacy,0o755);
    assert.equal(request([legacy],'describe',{}).id,'lekalo-postgres');
    assert.deepEqual(request([legacy],'storage.sequence',{table:'t',column:'id'}),{value:"nextval('seq_t_id')"});
  }
});
