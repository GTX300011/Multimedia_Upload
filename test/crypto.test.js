'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { loadPluginModule } = require('./helpers');

const Plugin = loadPluginModule();
const T = Plugin.__test;

test('AES-GCM secrets roundtrip and wrong password fails', async () => {
  const salt = new Uint8Array(16).fill(7);
  const key = await T.deriveMasterKey('correct horse', salt, 100000);
  const secrets = {
    oss: { accessKeyId: 'AK-OSS', secretAccessKey: 'SK-OSS' },
    s3: { accessKeyId: 'AK-S3', secretAccessKey: 'SK-S3' },
  };
  const enc = await T.encryptSecrets(secrets, key);
  assert.ok(enc.iv && enc.ciphertext);
  assert.equal(Buffer.from(enc.ciphertext, 'base64').toString('utf8').indexOf('SK-OSS'), -1);

  const dec = await T.decryptSecrets(enc, key);
  assert.deepEqual(dec, secrets);

  // 每次加密使用随机 IV，同一明文密文不同
  const enc2 = await T.encryptSecrets(secrets, key);
  assert.notEqual(enc2.ciphertext, enc.ciphertext);
  assert.notEqual(enc2.iv, enc.iv);

  const wrongKey = await T.deriveMasterKey('wrong horse', salt, 100000);
  await assert.rejects(() => T.decryptSecrets(enc, wrongKey));
});

test('collectSecretPayload / applySecretPayload transfer AK and SK only', () => {
  const src = {
    oss: { accessKeyId: 'a1', secretAccessKey: 's1', bucket: 'b' },
    s3: { accessKeyId: 'a2', secretAccessKey: 's2' },
  };
  const payload = T.collectSecretPayload(src);
  assert.deepEqual(payload, {
    oss: { accessKeyId: 'a1', secretAccessKey: 's1' },
    s3: { accessKeyId: 'a2', secretAccessKey: 's2' },
  });
  const dst = {
    oss: { accessKeyId: '', secretAccessKey: '', bucket: 'b' },
    s3: { accessKeyId: '', secretAccessKey: '' },
  };
  T.applySecretPayload(dst, payload);
  assert.equal(dst.oss.accessKeyId, 'a1');
  assert.equal(dst.oss.secretAccessKey, 's1');
  assert.equal(dst.s3.accessKeyId, 'a2');
  assert.equal(dst.s3.secretAccessKey, 's2');
});

test('plugin: master password encrypts data.json, locks, unlocks, and removes encryption', async () => {
  const p = new Plugin();
  p.settings = JSON.parse(JSON.stringify(T.DEFAULT_SETTINGS));
  p.settings.oss.accessKeyId = 'AK-OSS';
  p.settings.oss.secretAccessKey = 'SK-OSS';
  p.settings.s3.accessKeyId = 'AK-S3';
  p.settings.s3.secretAccessKey = 'SK-S3';
  p.settings._multipart = {};
  p._signCache = new Map();

  let saved = null;
  p.saveData = async (data) => {
    saved = JSON.parse(JSON.stringify(data));
  };

  // 启用主密码
  await p.setMasterPassword('pass1234', false);
  assert.ok(saved);
  assert.ok(saved._encryption);
  assert.equal(saved._encryption.algorithm, 'AES-GCM');
  assert.equal(saved._encryption.kdf, 'PBKDF2-SHA256');
  assert.equal(saved.oss.accessKeyId, undefined);
  assert.equal(saved.oss.secretAccessKey, undefined);
  assert.equal(saved.s3.accessKeyId, undefined);
  assert.equal(saved.s3.secretAccessKey, undefined);
  // 内存中仍保留明文，供本次会话继续上传
  assert.equal(p.settings.oss.accessKeyId, 'AK-OSS');
  // 密文里不应出现明文
  const rawCipher = Buffer.from(saved._encryption.ciphertext, 'base64').toString('utf8');
  assert.equal(rawCipher.indexOf('SK-OSS'), -1);

  // 模拟重启：新建插件实例，loadData 读到密文
  const p2 = new Plugin();
  p2.loadData = async () => saved;
  p2.saveData = async (data) => {
    saved = JSON.parse(JSON.stringify(data));
  };
  await p2.loadSettings();
  p2._signCache = new Map();
  assert.equal(p2.hasEncryption(), true);
  assert.equal(p2.isLocked(), true);
  assert.equal(p2.settings.oss.accessKeyId, '');
  assert.equal(p2.settings.oss.secretAccessKey, '');

  // 错误密码抛错
  await assert.rejects(() => p2.tryUnlock('nope'));
  assert.equal(p2.isLocked(), true);

  // 正确密码解锁
  await p2.tryUnlock('pass1234');
  assert.equal(p2.isLocked(), false);
  assert.equal(p2.settings.oss.accessKeyId, 'AK-OSS');
  assert.equal(p2.settings.oss.secretAccessKey, 'SK-OSS');
  assert.equal(p2.settings.s3.secretAccessKey, 'SK-S3');

  // 锁定状态下保存设置：保留原密文，不覆盖成空密钥
  p2.lockMasterPassword();
  assert.equal(p2.isLocked(), true);
  p2.settings.oss.bucket = 'new-bucket';
  await p2.saveSettings();
  assert.equal(saved.oss.bucket, 'new-bucket');
  assert.equal(saved.oss.accessKeyId, undefined);
  assert.ok(saved._encryption && saved._encryption.ciphertext);

  // 解锁后仍能解开
  await p2.tryUnlock('pass1234');
  assert.equal(p2.settings.oss.secretAccessKey, 'SK-OSS');

  // 修改主密码：旧密码失效，新密码可解
  await p2.setMasterPassword('newpass99', true);
  const p3 = new Plugin();
  p3.loadData = async () => saved;
  p3.saveData = async (data) => {
    saved = JSON.parse(JSON.stringify(data));
  };
  await p3.loadSettings();
  await assert.rejects(() => p3.tryUnlock('pass1234'));
  await p3.tryUnlock('newpass99');
  assert.equal(p3.settings.oss.accessKeyId, 'AK-OSS');

  // 移除加密：明文写回
  await p3.disableEncryption();
  assert.equal(p3.hasEncryption(), false);
  assert.equal(saved._encryption, undefined);
  assert.equal(saved.oss.accessKeyId, 'AK-OSS');
  assert.equal(saved.oss.secretAccessKey, 'SK-OSS');
});
