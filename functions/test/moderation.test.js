// Uploaded-image moderation (index.js moderateUploadedImage). Cloud Vision is replaced by a stub before
// index.js loads, so no test reaches Google. Emulator only (project demo-ttl): `npm run test:functions`.
const { test, beforeEach, after } = require('node:test');
const assert = require('node:assert/strict');
const Module = require('node:module');
const admin = require('firebase-admin');

if (!process.env.FIRESTORE_EMULATOR_HOST || !process.env.FIREBASE_STORAGE_EMULATOR_HOST) {
  throw new Error('Run through the emulator: npm run test:functions');
}
// What the stubbed SafeSearch returns next: an annotation, or an Error to throw.
let verdict;
const visionStub = {
  ImageAnnotatorClient: class {
    async safeSearchDetection() {
      if (verdict instanceof Error) throw verdict;
      return [{ safeSearchAnnotation: verdict }];
    }
  },
};
const load = Module._load;
Module._load = function stubbed(request, ...rest) {
  if (request === '@google-cloud/vision') return visionStub;
  return load.call(this, request, ...rest);
};
const BUCKET = 'demo-ttl.appspot.com';
if (!admin.apps.length) admin.initializeApp({ projectId: 'demo-ttl', storageBucket: BUCKET });
// index.js initialises the default app itself; reuse the one above.
const init = admin.initializeApp;
admin.initializeApp = () => admin.app();
const { moderateUploadedImage } = require('../index');
admin.initializeApp = init;

const db = admin.firestore();
const bucket = () => admin.storage().bucket(BUCKET);
const clear = () => fetch(
  `http://${process.env.FIRESTORE_EMULATOR_HOST}/emulator/v1/projects/demo-ttl/databases/(default)/documents`,
  { method: 'DELETE' },
);
const fileExists = async (path) => (await bucket().file(path).exists())[0];
const SAFE = { adult: 'VERY_UNLIKELY', violence: 'UNLIKELY', racy: 'POSSIBLE' };
const UNSAFE = { adult: 'LIKELY', violence: 'VERY_UNLIKELY', racy: 'UNLIKELY' };
/** Uploads `path`, then runs the trigger as the deployed onObjectFinalized would. */
async function upload(path) {
  await bucket().file(path).save('img', { contentType: 'image/jpeg' });
  await moderateUploadedImage.run({ data: { name: path, bucket: BUCKET } });
}

beforeEach(async () => {
  await clear();
  verdict = SAFE;
});
after(() => { Module._load = load; return admin.app().delete(); });

test('a rejected image is deleted and taken off what showed it', async () => {
  const report = 'court_reports/members/r1.jpg';
  await db.doc('courts/c1').set({ uid: 'p1', category: 'report', photo_paths: [report, 'court_reports/members/r2.jpg'], note: 'Net down' });
  await db.doc('listings/l1').set({ uid: 'p1', photo_paths: ['listings/p1/l1.jpg'] });
  await db.doc('users/p1').set({ uid: 'p1', avatar: 'avatars/p1/me.jpg' });

  verdict = UNSAFE;
  await upload(report);
  await upload('listings/p1/l1.jpg');
  await upload('avatars/p1/me.jpg');
  for (const p of [report, 'listings/p1/l1.jpg', 'avatars/p1/me.jpg']) assert.equal(await fileExists(p), false, p);
  const c = (await db.doc('courts/c1').get()).data();
  assert.deepEqual([c.photo_paths, c.note], [['court_reports/members/r2.jpg'], 'Net down']); // the note stays
  assert.deepEqual((await db.doc('listings/l1').get()).data().photo_paths, []);
  assert.equal((await db.doc('users/p1').get()).data().avatar, '');
  const removed = await db.collection('notifications').where('uid', '==', 'p1').where('sub_category', '==', 'photo_removed').get();
  assert.equal(removed.size, 2); // listing and avatar; a report photo carries no uid to tell

  // A safe image stays.
  verdict = SAFE;
  await upload('court_reports/anon/a1.jpg');
  assert.equal(await fileExists('court_reports/anon/a1.jpg'), true);
});

test('a Vision error does not leave the image public', async () => {
  verdict = new Error('Vision unavailable');
  for (const p of ['court_reports/anon/a2.jpg', 'avatars/p1/me.jpg']) {
    await upload(p);
    assert.equal(await fileExists(p), false, `${p} is still up after SafeSearch failed`);
  }
});
