// Storage rules boundaries, run against the emulator only (project `demo-ttl`): `npm run test:rules`.
// Every file is public to read, so these rules alone stop anyone replacing or deleting another's upload.
import { readFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { after, before, beforeEach, describe, test } from 'node:test';
import { assertFails, assertSucceeds, initializeTestEnvironment } from '@firebase/rules-unit-testing';
import { deleteObject, getBytes, ref, uploadBytes } from 'firebase/storage';

const here = dirname(fileURLToPath(import.meta.url));
const rules = await readFile(resolve(here, '../../storage.rules'), 'utf8');

let env;
before(async () => {
  env = await initializeTestEnvironment({ projectId: 'demo-ttl', storage: { rules } });
});
after(async () => { await env.cleanup(); });
beforeEach(async () => { await env.clearStorage(); });

const LIMIT = 5 * 1024 * 1024;
const IMAGE = { contentType: 'image/jpeg' };
const bytes = (n = 16) => new Uint8Array(n);
const as = (uid) => env.authenticatedContext(uid).storage();
const visitor = () => env.unauthenticatedContext().storage();
const put = (storage, path, n, meta = IMAGE) => uploadBytes(ref(storage, path), bytes(n), meta);
const seed = (path) => env.withSecurityRulesDisabled((ctx) => uploadBytes(ref(ctx.storage(), path), bytes(), IMAGE));

describe('report photos are create-only', () => {
  for (const folder of ['court_reports/members', 'court_reports/anon']) {
    test(`${folder}: nobody overwrites or deletes an existing photo`, async () => {
      await seed(`${folder}/r1.jpg`);
      await assertFails(put(as('p2'), `${folder}/r1.jpg`));
      await assertFails(put(visitor(), `${folder}/r1.jpg`));
      await assertFails(deleteObject(ref(as('p2'), `${folder}/r1.jpg`)));
      await assertFails(deleteObject(ref(visitor(), `${folder}/r1.jpg`)));
      await assertSucceeds(getBytes(ref(visitor(), `${folder}/r1.jpg`)));
    });
  }
  test('members: any signed-in member adds a photo; a visitor cannot', async () => {
    await assertSucceeds(put(as('p1'), 'court_reports/members/new.jpg'));
    await assertFails(put(visitor(), 'court_reports/members/other.jpg'));
  });
  test('anon: a visitor adds a photo', async () => {
    await assertSucceeds(put(visitor(), 'court_reports/anon/new.jpg'));
  });
});

describe('size limit and image types', () => {
  test('just under 5 MB is accepted; exactly 5 MB is refused', async () => {
    await assertSucceeds(put(as('p1'), 'avatars/p1/under.jpg', LIMIT - 1));
    await assertFails(put(as('p1'), 'avatars/p1/at.jpg', LIMIT));
    await assertSucceeds(put(visitor(), 'court_reports/anon/under.jpg', LIMIT - 1));
    await assertFails(put(visitor(), 'court_reports/anon/at.jpg', LIMIT));
  });
  test('only images', async () => {
    for (const contentType of ['application/pdf', 'text/html', 'image/svg+xml']) {
      const ok = contentType.startsWith('image/');
      const call = put(as('p1'), `avatars/p1/file-${contentType.replace(/\W/g, '')}`, 16, { contentType });
      await (ok ? assertSucceeds(call) : assertFails(call));
    }
    await assertFails(put(visitor(), 'court_reports/anon/page.html', 16, { contentType: 'text/html' }));
  });
});

describe('owner folders: only the owner writes', () => {
  for (const folder of ['avatars', 'listings', 'events', 'court_suggestions', 'court_reports']) {
    test(`${folder}/{uid}`, async () => {
      await assertSucceeds(put(as('p1'), `${folder}/p1/a.jpg`));
      await assertFails(put(as('p2'), `${folder}/p1/b.jpg`));
      await assertFails(put(visitor(), `${folder}/p1/c.jpg`));
      await seed(`${folder}/p1/d.jpg`);
      await assertFails(put(as('p2'), `${folder}/p1/d.jpg`));
      await assertFails(deleteObject(ref(as('p2'), `${folder}/p1/d.jpg`)));
    });
  }
});

describe('everything else', () => {
  test('any other path is read-only', async () => {
    for (const path of ['gallery/x.jpg', 'avatars/x.jpg', 'avatars/p1/sub/x.jpg', 'x.jpg']) {
      await assertFails(put(as('p1'), path));
    }
  });
});
