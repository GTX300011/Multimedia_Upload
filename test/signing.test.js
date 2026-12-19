'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { loadPluginModule } = require('./helpers');

const Plugin = loadPluginModule();
const T = Plugin.__test;

test('OSS V4 header-auth signature matches Aliyun Go SDK vector', async () => {
  const datetime = T.amzDateString(new Date(1702743657 * 1000));
  assert.equal(datetime, '20231216T162057Z');

  const query = {
    'param1': 'value1',
    '+param1': 'value3',
    '|param1': 'value4',
    '+param2': '',
    '|param2': '',
    'param2': '',
  };
  const headers = {
    'x-oss-head1': 'value',
    'content-type': 'text/plain',
    'x-oss-content-sha256': 'UNSIGNED-PAYLOAD',
    'x-oss-date': datetime,
  };

  const built = await T.ossV4Build(
    'ak',
    'sk',
    'cn-hangzhou',
    'PUT',
    'bucket',
    '1234+-/123/1.txt',
    query,
    headers,
    datetime
  );
  assert.equal(built.date, '20231216');
  assert.equal(built.scope, '20231216/cn-hangzhou/oss/aliyun_v4_request');
  assert.equal(
    built.signature,
    'e21d18daa82167720f9b1047ae7e7f1ce7cb77a31e8203a7d5f4624fa0284afe'
  );
});

test('OSS V4 query-auth signature matches Aliyun Go SDK vector', async () => {
  const signTime = 1702781677;
  const datetime = T.amzDateString(new Date(signTime * 1000));
  assert.equal(datetime, '20231217T025437Z');

  const query = {
    'param1': 'value1',
    '+param1': 'value3',
    '|param1': 'value4',
    '+param2': '',
    '|param2': '',
    'param2': '',
    'x-oss-signature-version': 'OSS4-HMAC-SHA256',
    'x-oss-date': datetime,
    'x-oss-expires': '599',
    'x-oss-credential': 'ak/20231217/cn-hangzhou/oss/aliyun_v4_request',
  };
  const headers = {
    'content-type': 'application/octet-stream',
    'x-oss-head1': 'value',
  };

  const built = await T.ossV4Build(
    'ak',
    'sk',
    'cn-hangzhou',
    'PUT',
    'bucket',
    '1234+-/123/1.txt',
    query,
    headers,
    datetime
  );
  assert.equal(
    built.signature,
    'a39966c61718be0d5b14e668088b3fa07601033f6518ac7b523100014269c0fe'
  );
});

test('OSS V4 presigned GET URL contains expected params and parseExpires handles it', async () => {
  const cfg = {
    endpoint: 'https://cdn.example.com',
    bucket: 'my-bucket',
    accessKeyId: 'AKID',
    secretAccessKey: 'SECRET',
    region: 'cn-hongkong',
    signatureVersion: 'v4',
    signHours: 24,
  };
  const datetime = '20261219T010203Z';
  const url = await T.ossV4SignedUrl(cfg, 'GET', 'obsidian/a.png', {
    datetime,
    expiresSeconds: 86400,
  });
  assert.match(url, /^https:\/\/cdn\.example\.com\/obsidian\/a\.png\?/);
  assert.match(url, /x-oss-signature-version=OSS4-HMAC-SHA256/);
  assert.match(url, /x-oss-credential=AKID%2F20261219%2Fcn-hongkong%2Foss%2Faliyun_v4_request/);
  assert.match(url, /x-oss-date=20261219T010203Z/);
  assert.match(url, /x-oss-expires=86400/);
  assert.match(url, /x-oss-signature=[0-9a-f]{64}/);
  assert.equal(url.indexOf('OSSAccessKeyId='), -1);

  // 86400 秒后过期
  const expected = Date.UTC(2026, 11, 19, 1, 2, 3) / 1000 + 86400;
  assert.equal(T.parseExpires(url), expected);

  // V4 有效期封顶 7 天
  const longUrl = await T.ossV4SignedUrl(cfg, 'GET', 'k.png', { datetime, expiresSeconds: 99999999 });
  assert.match(longUrl, /x-oss-expires=604800/);
});

test('OSS V1/V4 selection, region detection and URL expiry parsing', () => {
  assert.equal(T.ossSignVersion({}), 'v4');
  assert.equal(T.ossSignVersion({ signatureVersion: 'v1' }), 'v1');
  assert.equal(T.ossSignVersion({ signatureVersion: 'v4' }), 'v4');

  assert.equal(
    T.ossRegion({ endpoint: 'https://my-bucket.oss-cn-hangzhou.aliyuncs.com', region: 'cn-hongkong' }),
    'cn-hangzhou'
  );
  assert.equal(
    T.ossRegion({ endpoint: 'https://cdn.example.com', region: 'cn-hongkong' }),
    'cn-hongkong'
  );
  assert.throws(() => T.ossRegion({ endpoint: 'https://cdn.example.com', region: '' }), /Region/);

  // 20261219T010203Z = 1797642123
  const base = Date.UTC(2026, 11, 19, 1, 2, 3) / 1000;
  assert.equal(T.parseOssDateTime('20261219T010203Z'), base);
  assert.equal(T.parseOssDateTime('bad'), 0);

  const now = Math.floor(Date.now() / 1000);
  const soonUrl = 'https://cdn.example.com/k.png?OSSAccessKeyId=AK&Expires=' + (now + 10) + '&Signature=x';
  const laterUrl = 'https://cdn.example.com/k.png?OSSAccessKeyId=AK&Expires=' + (now + 600) + '&Signature=x';
  assert.equal(T.isExpiringOssSignedUrl(soonUrl, 60 * 1000), true);
  assert.equal(T.isExpiringOssSignedUrl(laterUrl, 60 * 1000), false);
  assert.equal(T.isExpiringOssSignedUrl('https://cdn.example.com/k.png', 9e9), false);
});

test('OSS V4 header auth includes content-type and x-oss-content-sha256 in signature', async () => {
  const cfg = {
    endpoint: 'https://cdn.example.com',
    bucket: 'my-bucket',
    accessKeyId: 'AKID',
    secretAccessKey: 'SECRET',
    region: 'cn-hongkong',
    signatureVersion: 'v4',
  };
  const headers = await T.ossV4AuthHeaders(cfg, 'POST', 'obsidian/a.mp4', { uploads: '' }, { contentType: 'video/mp4' });
  assert.equal(headers['x-oss-content-sha256'], 'UNSIGNED-PAYLOAD');
  assert.equal(headers['Content-Type'], 'video/mp4');
  assert.ok(headers['x-oss-date']);
  const m = /^OSS4-HMAC-SHA256 Credential=AKID\/\d{8}\/cn-hongkong\/oss\/aliyun_v4_request,Signature=([0-9a-f]{64})$/.exec(headers.Authorization);
  assert.ok(m);

  const built = await T.ossV4Build(
    'AKID',
    'SECRET',
    'cn-hongkong',
    'POST',
    'my-bucket',
    'obsidian/a.mp4',
    { uploads: '' },
    {
      'content-type': 'video/mp4',
      'x-oss-content-sha256': 'UNSIGNED-PAYLOAD',
      'x-oss-date': headers['x-oss-date'],
    },
    headers['x-oss-date']
  );
  assert.equal(m[1], built.signature);
  assert.match(built.canonicalRequest, /^POST\n\/my-bucket\/obsidian\/a\.mp4\nuploads\ncontent-type:video\/mp4\nx-oss-content-sha256:UNSIGNED-PAYLOAD\nx-oss-date:/);
});

test('V4 presigned PUT with multipart query signs partNumber/uploadId', async () => {
  const cfg = {
    endpoint: 'https://cdn.example.com',
    bucket: 'my-bucket',
    accessKeyId: 'AKID',
    secretAccessKey: 'SECRET',
    region: 'cn-hongkong',
    signatureVersion: 'v4',
  };
  const url = await T.ossPresignPut(cfg, 'obsidian/big.mp4', 'video/mp4', 3600, {
    partNumber: '2',
    uploadId: 'UP/LOAD+ID=',
  });
  const u = new URL(url);
  assert.equal(u.pathname, '/obsidian/big.mp4');
  assert.equal(u.searchParams.get('partNumber'), '2');
  assert.equal(u.searchParams.get('uploadId'), 'UP/LOAD+ID=');
  assert.match(u.searchParams.get('x-oss-signature'), /^[0-9a-f]{64}$/);

  // V1 also carries the query and a signature
  const v1 = await T.ossPresignPut(
    Object.assign({}, cfg, { signatureVersion: 'v1' }),
    'obsidian/big.mp4',
    'video/mp4',
    3600,
    { partNumber: '2', uploadId: 'UP/LOAD+ID=' }
  );
  const v1u = new URL(v1);
  assert.equal(v1u.searchParams.get('partNumber'), '2');
  assert.equal(v1u.searchParams.get('uploadId'), 'UP/LOAD+ID=');
  assert.ok(v1u.searchParams.get('Signature'));
  assert.ok(v1u.searchParams.get('OSSAccessKeyId'));
});
