// Fictional data only. Actual SQLite, production repositories, real files and child processes.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { chmodSync, closeSync, existsSync, linkSync, mkdirSync, openSync, readFileSync, readdirSync,
  renameSync, statSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const digest = value => createHash('sha256').update(value).digest('hex');
const status = expected => error => error?.status === expected;
const storageFailure = error => error?.code === 'order_export_reconciliation_required';
export const exportFixtureIdentity = Object.freeze({ userId: 'export-agent-a', tokenHash: 'export-session-a' });
export const exportFixtureOther = Object.freeze({ userId: 'export-agent-b', tokenHash: 'export-session-b' });
export const exportFixtureManager = Object.freeze({ userId: 'export-manager', tokenHash: 'export-session-manager' });
export const exportFixtureId = 'aaaaaaaa-0000-4000-8000-000000000001';
export const exportFixtureNow = Date.parse('2025-04-15T09:00:00.000Z');

export async function seedExportFixture(api, database) {
  const q = (kind, text) => api.sqlQuery(kind, text, text);
  await database.write(async tx => {
    for (const table of ['notifications', 'order_limit_approvals', 'serials', 'orders', 'customers', 'sessions',
      'manager_agents', 'login_attempts', 'users', 'settings']) await tx.query(q('write', `DELETE FROM main.${table}`));
    const users = [[exportFixtureIdentity.userId, 'agent', 'export-warehouse-a'],
      [exportFixtureOther.userId, 'agent', 'export-warehouse-b'], [exportFixtureManager.userId, 'manager', null]];
    for (const [id, role, warehouse] of users) await tx.query(api.sqlQuery('write',
      "INSERT INTO main.users(id,username,name,role,manager_scope,warehouse_id,warehouse_name,site_code,password_hash,must_change_password,active,profile_revision) VALUES(?,?,?,?,'assigned',?,'Fictional warehouse',?,'opaque-fixture',0,1,1)",
      "INSERT INTO main.users(id,username,name,role,manager_scope,warehouse_id,warehouse_name,site_code,password_hash,must_change_password,active,profile_revision) VALUES($1,$2,$3,$4,'assigned',$5,'Fictional warehouse',$6,'opaque-fixture',0,1,1)"),
    [id, id, 'Fictional account', role, warehouse, id.toUpperCase()]);
    for (const identity of [exportFixtureIdentity, exportFixtureOther, exportFixtureManager]) await tx.query(api.sqlQuery('write',
      'INSERT INTO main.sessions(token_hash,user_id,expires_at) VALUES(?,?,?)',
      'INSERT INTO main.sessions(token_hash,user_id,expires_at) VALUES($1,$2,$3)'),
    [identity.tokenHash, identity.userId, exportFixtureNow + 3600000]);
    await tx.query(q('write', `INSERT INTO main.settings(key,value) VALUES('app','{"weeklyLimit":0}')`));
    const client = { id: 'export-client', name: 'Fictional customer', cui: 'FICTIONAL', county: 'Fictional county',
      city: 'Fictional city', address: 'Fictional address', route: 'Fictional route', warehouseIds: ['export-warehouse-a'] };
    await tx.query(api.sqlQuery('write', 'INSERT INTO main.customers(id,warehouse_id,data,active) VALUES(?,?,?,1)',
      'INSERT INTO main.customers(id,warehouse_id,data,active) VALUES($1,$2,$3,1)'), [client.id, 'export-warehouse-a', JSON.stringify(client)]);
  });
}

export async function createExportDraft(api, database, products, kind = 'accessories') {
  const authority = new api.AuthorityRepository(database, 'main', () => exportFixtureNow),
    actor = await authority.captureRequestActor(exportFixtureIdentity),
    drafts = new api.OrderDraftRepository(database, 'main', { products, warehouses: [] }, () => exportFixtureNow);
  await drafts.create(actor, { id: exportFixtureId, kind });
  const accessory = products.find(p => p.kind === 'accessories'), stand = products.find(p => p.kind === 'stands' && p.category === 'Standuri');
  const input = { revision: 1, notes: 'Fictional export fixture', items: kind === 'sim' ? []
    : [{ id: kind === 'stands' || kind === 'stand_client' ? stand.id : accessory.id, quantity: 2 }],
  standItems: kind === 'combined' ? [{ id: stand.id, quantity: 1 }] : [],
  serials: kind === 'sim' ? ['123456789012345678'] : [],
  clientId: ['sim', 'stand_client'].includes(kind) ? 'export-client' : undefined };
  await drafts.save(actor, exportFixtureId, input);
  return { actor, revision: 2 };
}

export async function runOrderExportStorageContract(api, fixture) {
  const cases = [], add = async (id, action) => {
    try { await action(); cases.push(id); }
    catch (error) { process.stderr.write('Export fixture failed case: ' + id + '\n'); throw error; }
  };
  const db = fixture.database;
  const q = (kind, text) => api.sqlQuery(kind, text, text);
  const readRow = async () => (await db.read(tx => tx.query(q('read', 'SELECT * FROM main.orders WHERE id=\'' + exportFixtureId + '\'')))).rows[0];
  const mutate = text => db.write(tx => tx.query(q('write', text)));
  const sameBusiness = async () => {
    const result = {};
    await db.read(async tx => {
      for (const table of ['orders', 'serials', 'order_list_revision', 'notifications', 'order_limit_approvals', 'portfolio_revision'])
        result[table] = (await tx.query(q('read', `SELECT * FROM main.${table} ORDER BY 1`))).rows;
    });
    return JSON.stringify(result, (_key, value) => typeof value === 'bigint' ? value.toString() : value);
  };
  const setup = async (kind = 'accessories', extra = {}) => {
    await seedExportFixture(api, db);
    const draft = await createExportDraft(api, db, fixture.products, kind), root = fixture.freshRoot();
    return { ...draft, root, storage: fixture.storage(root, extra), kind };
  };
  const finish = c => c.storage.finalize(c.actor, exportFixtureId, { revision: c.revision });
  const operation = c => {
    const ids = c.storage.operations(); assert.equal(ids.length, 1); return ids[0];
  };
  const directory = (c, id = operation(c)) => join(c.root, 'operations', id);
  const json = (c, name) => JSON.parse(readFileSync(join(directory(c), name), 'utf8'));
  const pending = async (kind = 'accessories', after = 'staged') => {
    const c = await setup(kind, { observeDurableStep(step) { if (step === after) throw new Error('Fictional lost acknowledgement'); } });
    await assert.rejects(finish(c), error => error?.code === 'finalization_reconciliation_required');
    return c;
  };
  const resume = c => fixture.storage(c.root);

  for (const kind of ['accessories', 'stands', 'sim', 'combined', 'stand_client']) await add('export.success.' + kind, async () => {
    const c = await setup(kind), result = await finish(c), id = operation(c), snapshot = await sameBusiness();
    assert.equal(result.finalized, true); assert.equal(result.order.status, 'finalized');
    assert.equal(json(c, 'settled.json').outcome, 'committed');
    const read = await c.storage.readFinalized(exportFixtureIdentity, exportFixtureId);
    assert.equal(read.order.revision, 3); assert.equal(json(c, 'intent.json').draftRevision, 2);
    if (kind === 'stand_client') {
      assert.equal(read.bytes, null); assert.equal(existsSync(join(directory(c), 'object.xlsx')), false);
    } else {
      const stage = json(c, 'stage-intent.json'), saved = readFileSync(join(directory(c), 'object.xlsx'));
      assert.equal(stage.objectSha256, digest(saved)); assert.equal(stage.objectBytes, saved.length);
      assert.equal(read.storedSha256, digest(saved)); assert.equal(read.bytes.length > 0, true);
      assert.deepEqual(fixture.workbookEntries(saved), fixture.workbookEntries(fixture.legacyRender(JSON.parse(stage.orderJson))));
      assert.equal((statSync(join(directory(c), 'object.xlsx')).mode & 0o777), 0o600);
    }
    const again = await c.storage.finalize(c.actor, exportFixtureId, { revision: 0 });
    assert.equal(again.finalized, false); assert.deepEqual(c.storage.operations(), [id]);
    await c.storage.reconcile(id); assert.equal(await sameBusiness(), snapshot);
  });

  await add('export.renderer.template_hash_mismatch', async () => {
    assert.throws(() => api.createOrderExportRenderer({ seedProducts: fixture.products, templates: {
      ...fixture.templates, accesorii: { ...fixture.templates.accesorii, sha256: '0'.repeat(64) },
    } }), /template identity differs/);
  });
  await add('export.renderer.captures_template_and_seed_inputs', async () => {
    const templates = structuredClone(fixture.templates), products = structuredClone(fixture.products);
    const renderer = api.createOrderExportRenderer({ seedProducts: products, templates });
    templates.accesorii.bytes.fill(0); products.splice(0);
    const c = await setup(), result = await finish(c), stage = json(c, 'stage-intent.json');
    const bytes = renderer.render(JSON.parse(stage.orderJson), { products: fixture.products, raw: null, mappingsRaw: null });
    assert.deepEqual(fixture.workbookEntries(bytes), fixture.workbookEntries(fixture.legacyRender(JSON.parse(stage.orderJson))));
    assert.equal(result.finalized, true);
  });

  for (const step of ['begin', 'stage-intent', 'object', 'staged']) await add('export.reconcile.lost_' + step + '_ack', async () => {
    const c = await pending('accessories', step), snapshot = await sameBusiness();
    assert.equal((await readRow()).status, 'draft');
    const result = await resume(c).reconcile(operation(c));
    assert.equal(result.outcome, 'rolled_back'); assert.equal(result.databaseMutated, false);
    assert.equal(existsSync(join(directory(c), 'object.xlsx')), false);
    assert.equal(await sameBusiness(), snapshot);
  });
  await add('export.reconcile.committed_acknowledgement_lost', async () => {
    let tripped = false;
    const proxy = fixture.proxyDatabase({ afterWrite(result, changed) {
      if (changed && result?.finalized === true && !tripped) {
        tripped = true; throw new api.CommitOutcomeUnknownError(new Error('Fictional lost commit acknowledgement'));
      }
    } });
    const c = await setup('accessories', { database: proxy });
    await assert.rejects(finish(c), error => error?.phase === 'database_commit_unknown');
    assert.equal((await readRow()).status, 'finalized');
    assert.equal(existsSync(join(directory(c), 'object.xlsx')), true);
    await assert.rejects(resume(c).readFinalized(exportFixtureIdentity, exportFixtureId), storageFailure);
    const snapshot = await sameBusiness(), recovered = await resume(c).reconcile(operation(c));
    assert.equal(recovered.outcome, 'committed'); assert.equal(recovered.objectRetained, true);
    assert.equal((await resume(c).readFinalized(exportFixtureIdentity, exportFixtureId)).bytes.length > 0, true);
    assert.equal(await sameBusiness(), snapshot);
  });
  await add('export.reconcile.journal_settlement_ack_lost', async () => {
    const c = await pending('accessories', 'settled'), snapshot = await sameBusiness();
    assert.equal((await readRow()).status, 'finalized');
    assert.equal((await resume(c).reconcile(operation(c))).outcome, 'committed');
    assert.equal(await sameBusiness(), snapshot);
  });
  await add('export.reconcile.no_object_commit_attribution_remains_explicit', async () => {
    const proxy = fixture.proxyDatabase({ afterWrite(result, changed) {
      if (changed && result?.finalized === true) throw new api.CommitOutcomeUnknownError(new Error('Fictional lost acknowledgement'));
    } });
    const c = await setup('stand_client', { database: proxy });
    await assert.rejects(finish(c), error => error?.phase === 'database_commit_unknown');
    const recovered = await resume(c).reconcile(operation(c));
    assert.equal(recovered.outcome, 'finalized_without_object'); assert.equal(recovered.objectRetained, false);
    assert.equal((await resume(c).readFinalized(exportFixtureIdentity, exportFixtureId)).bytes, null);
  });

  for (const point of ['begin', 'stage-intent', 'object', 'staged', 'inside-update', 'after-commit', 'settled']) {
    await add('export.native_process_death.' + point, async () => {
      const c = await setup(), child = await fixture.child({ root: c.root, point, action: 'kill' });
      assert.equal(child.signal, 'SIGKILL');
      const committed = point === 'after-commit' || point === 'settled';
      assert.equal((await readRow()).status, committed ? 'finalized' : 'draft');
      const snapshot = await sameBusiness(), recovered = await resume(c).reconcile(operation(c));
      assert.equal(recovered.outcome, committed ? 'committed' : 'rolled_back');
      assert.equal(existsSync(join(directory(c), 'object.xlsx')), committed);
      assert.equal(await sameBusiness(), snapshot);
    });
  }
  await add('export.native_lock_excludes_reconcile_until_original_commit_settles', async () => {
    const c = await setup(), child = await fixture.pausedChild({ root: c.root, point: 'inside-update' });
    try {
      await assert.rejects(resume(c).reconcile(child.operationId), /still active/);
      assert.equal(existsSync(join(c.root, 'operations', child.operationId, 'object.xlsx')), true);
    } finally { await child.resume(); }
    assert.equal((await readRow()).status, 'finalized');
    assert.equal((await resume(c).reconcile(operation(c))).outcome, 'committed');
  });
  await add('export.native_concurrent_winner_preserves_winner_and_discards_only_loser', async () => {
    const c = await setup(), child = await fixture.pausedChild({ root: c.root, point: 'staged' });
    try {
      const winner = await resume(c).finalize(c.actor, exportFixtureId, { revision: c.revision });
      assert.equal(winner.finalized, true);
      const before = await sameBusiness(); await child.resume();
      assert.equal(await sameBusiness(), before);
      const ids = c.storage.operations(); assert.equal(ids.length, 2);
      const loser = join(c.root, 'operations', child.operationId);
      assert.equal(JSON.parse(readFileSync(join(loser, 'settled.json'), 'utf8')).outcome, 'concurrent_finalization');
      assert.equal(existsSync(join(loser, 'object.xlsx')), false);
      assert.equal((await resume(c).readFinalized(exportFixtureIdentity, exportFixtureId)).bytes.length > 0, true);
    } finally { await child.resume(); }
  });

  await add('export.authority_revoked_after_stage_rolls_back_and_discards', async () => {
    const c = await setup(), child = await fixture.pausedChild({ root: c.root, point: 'staged', expectedFailure: true });
    try { await mutate("DELETE FROM main.sessions WHERE user_id='export-agent-a'"); }
    finally { await child.resume(); }
    assert.equal((await readRow()).status, 'draft');
    assert.equal(existsSync(join(directory(c), 'object.xlsx')), false);
    assert.equal(json(c, 'settled.json').outcome, 'rolled_back');
  });
  await add('export.stage_exception_never_deletes_unknown_bytes_or_changes_order', async () => {
    const c = await pending(), original = readFileSync(join(directory(c), 'object.xlsx'));
    writeFileSync(join(directory(c), 'object.xlsx'), Buffer.concat([original, Buffer.from('changed')]), { mode: 0o600 });
    const snapshot = await sameBusiness();
    await assert.rejects(resume(c).reconcile(operation(c)), /Unknown staged bytes/);
    assert.equal(existsSync(join(directory(c), 'object.xlsx')), true); assert.equal(await sameBusiness(), snapshot);
  });
  await add('export.finalized_payload_mismatch_cannot_be_reconciled_or_served', async () => {
    const c = await setup(); await finish(c);
    await mutate("UPDATE main.orders SET payload=json_set(payload,'$.notes','changed') WHERE id='" + exportFixtureId + "'");
    const snapshot = await sameBusiness();
    await assert.rejects(c.storage.reconcile(operation(c)), /differs from its export intent/);
    await assert.rejects(c.storage.readFinalized(exportFixtureIdentity, exportFixtureId), /differs from its export intent/);
    assert.equal(existsSync(join(directory(c), 'object.xlsx')), true); assert.equal(await sameBusiness(), snapshot);
  });
  await add('export.finalized_column_mismatch_cannot_be_served', async () => {
    const c = await setup(); await finish(c); await mutate("UPDATE main.orders SET warehouse_id='changed' WHERE id='" + exportFixtureId + "'");
    await assert.rejects(c.storage.readFinalized(exportFixtureIdentity, exportFixtureId), /differs from its export intent/);
  });
  await add('export.terminal_commit_cannot_be_discarded_after_database_rewrite', async () => {
    const c = await setup(); await finish(c); await mutate("UPDATE main.orders SET status='draft' WHERE id='" + exportFixtureId + "'");
    await assert.rejects(c.storage.reconcile(operation(c)), /unfinished order references|disposition differ/);
    assert.equal(existsSync(join(directory(c), 'object.xlsx')), true);
  });

  for (const scenario of ['other-agent', 'missing-session', 'expired-session', 'inactive', 'password-required', 'nul-id']) {
    await add('export.read_authority.' + scenario, async () => {
      const c = await setup(); await finish(c); let identity = exportFixtureIdentity, id = exportFixtureId, expected = 401;
      if (scenario === 'other-agent') { identity = exportFixtureOther; expected = 404; }
      if (scenario === 'missing-session') identity = { ...identity, tokenHash: 'absent' };
      if (scenario === 'expired-session') await mutate(`UPDATE main.sessions SET expires_at=${exportFixtureNow} WHERE user_id='export-agent-a'`);
      if (scenario === 'inactive') await mutate("UPDATE main.users SET active=0 WHERE id='export-agent-a'");
      if (scenario === 'password-required') { identity = exportFixtureManager; await mutate("UPDATE main.users SET must_change_password=1 WHERE id='export-manager'"); expected = 428; }
      if (scenario === 'nul-id') { id = 'missing\0order'; expected = 404; }
      await assert.rejects(c.storage.readFinalized(identity, id), status(expected));
    });
  }
  await add('export.read_authority.manager_national_read_is_preserved', async () => {
    const c = await setup(); await finish(c);
    assert.equal((await c.storage.readFinalized(exportFixtureManager, exportFixtureId)).bytes.length > 0, true);
  });
  await add('export.draft_export_refused', async () => {
    const c = await setup(); await assert.rejects(c.storage.readFinalized(exportFixtureIdentity, exportFixtureId), status(400));
    assert.deepEqual(c.storage.operations(), []);
  });

  for (const member of ['object.xlsx', 'intent.json', 'staged.json']) await add('export.filesystem.symlink_' + member, async () => {
    const c = await setup(); await finish(c); const path = join(directory(c), member), outside = fixture.outsideFile();
    const before = readFileSync(outside); unlinkSync(path); symlinkSync(outside, path);
    await assert.rejects(c.storage.readFinalized(exportFixtureIdentity, exportFixtureId));
    assert.deepEqual(readFileSync(outside), before);
  });
  await add('export.filesystem.symlink_root_refused', async () => {
    const c = await setup(), link = join(fixture.folder, 'symlink-root'); symlinkSync(c.root, link);
    assert.throws(() => fixture.storage(link), /canonical|symlink/);
  });
  await add('export.filesystem.replaced_root_refused', async () => {
    const c = await setup(); await finish(c); renameSync(c.root, c.root + '-retained'); mkdirSync(c.root, { mode: 0o700 });
    await assert.rejects(c.storage.readFinalized(exportFixtureIdentity, exportFixtureId), /root was replaced/);
  });
  await add('export.filesystem.extra_hardlink_refused', async () => {
    const c = await setup(); await finish(c); const path = join(directory(c), 'object.xlsx'); linkSync(path, path + '.foreign-link');
    await assert.rejects(c.storage.readFinalized(exportFixtureIdentity, exportFixtureId), /file identity differs/);
  });
  await add('export.filesystem.group_readable_member_refused', async () => {
    const c = await setup(); await finish(c); chmodSync(join(directory(c), 'object.xlsx'), 0o640);
    await assert.rejects(c.storage.readFinalized(exportFixtureIdentity, exportFixtureId), /file identity differs/);
  });
  await add('export.filesystem.incomplete_begin_retained_without_fallback', async () => {
    const c = await setup(); await finish(c); unlinkSync(join(directory(c), 'intent.json'));
    await assert.rejects(c.storage.readFinalized(exportFixtureIdentity, exportFixtureId), /Incomplete export begin/);
    await assert.rejects(c.storage.reconcile(operation(c)), /Incomplete export begin/);
    assert.equal(existsSync(join(directory(c), 'object.xlsx')), true);
  });
  await add('export.capacity_refusal_preserves_database_and_prior_bytes', async () => {
    const c = await setup('accessories', { minimumFreeBytes: Number.MAX_SAFE_INTEGER - 100000000 });
    const snapshot = await sameBusiness();
    await assert.rejects(finish(c), error => error?.phase === 'journal_begin_unknown');
    assert.equal(await sameBusiness(), snapshot);
    assert.equal(readdirSync(directory(c)).length, 0);
    await assert.rejects(resume(c).reconcile(operation(c)), /Incomplete export begin/);
  });
  await add('export.native_lock_survives_helper_exit_and_releases_on_owner_close', async () => {
    const path = join(fixture.folder, 'native-lock-proof'), fd = openSync(path, 'wx+', 0o600);
    try {
      assert.equal(fixture.flockFd(fd), 0); assert.equal(fixture.flockPath(path), 1);
    } finally { closeSync(fd); }
    assert.equal(fixture.flockPath(path), 0);
  });

  for (const scenario of ['valid', 'missing-inventory', 'wrong-payload', 'wrong-bytes', 'other-order-key']) {
    await add('export.historical_manifest.' + scenario, async () => {
      const c = await setup(); await finish(c); const row = await readRow(), payload = JSON.parse(row.payload),
        original = readFileSync(join(directory(c), 'object.xlsx')), legacy = fixture.freshRoot(),
        clean = fixture.freshRoot();
      const parts = payload.exportKey.split('/'); mkdirSync(join(legacy, parts[0]), { mode: 0o700 });
      mkdirSync(join(legacy, parts[0], parts[1]), { mode: 0o700 });
      writeFileSync(join(legacy, ...parts), original, { mode: 0o600 });
      let entry = { key: payload.exportKey, bytes: original.length, sha256: digest(original), payloadSha256: digest(row.payload) };
      if (scenario === 'wrong-payload') entry = { ...entry, payloadSha256: '0'.repeat(64) };
      if (scenario === 'wrong-bytes') entry = { ...entry, sha256: '0'.repeat(64) };
      if (scenario === 'other-order-key') {
        payload.exportKey = payload.exportKey.replace(exportFixtureId, 'bbbbbbbb-0000-4000-8000-000000000002');
        await db.write(tx => tx.query(api.sqlQuery('write', 'UPDATE main.orders SET payload=? WHERE id=?',
          'UPDATE main.orders SET payload=$1 WHERE id=$2'), [JSON.stringify(payload), exportFixtureId]));
      }
      const reader = fixture.storage(clean, { historical: { root: legacy, inventory: scenario === 'missing-inventory' ? [] : [entry] } });
      const snapshot = await sameBusiness();
      if (scenario === 'valid') assert.equal((await reader.readFinalized(exportFixtureIdentity, exportFixtureId)).storedSha256, digest(original));
      else await assert.rejects(reader.readFinalized(exportFixtureIdentity, exportFixtureId), storageFailure);
      assert.equal(await sameBusiness(), snapshot); assert.deepEqual(readFileSync(join(legacy, ...parts)), original);
    });
  }
  return cases;
}
