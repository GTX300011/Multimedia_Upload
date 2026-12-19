'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { loadPluginModule, obsidianStub } = require('./helpers');

const Plugin = loadPluginModule();
const T = Plugin.__test;

test('multipart threshold and part size selection', () => {
  const cfg = { multipartThresholdMB: 8, partSizeMB: 8 };
  assert.equal(T.shouldUseOssMultipart(cfg, { size: 0 }), false);
  assert.equal(T.shouldUseOssMultipart(cfg, { size: 8 * 1024 * 1024 - 1 }), false);
  assert.equal(T.shouldUseOssMultipart(cfg, { size: 8 * 1024 * 1024 }), true);
  assert.equal(T.shouldUseOssMultipart({ multipartThresholdMB: 0, partSizeMB: 8 }, { size: 1e12 }), false);
  assert.equal(T.shouldUseOssMultipart({ multipartThresholdMB: 1, partSizeMB: 8 }, { size: 2e9 }), true);

  assert.equal(T.ossMultipartPartSize({ partSizeMB: 8 }, 100e6), 8 * 1024 * 1024);
  // 分片大小越界会被限制在 1-512 MB
  assert.equal(T.ossMultipartPartSize({ partSizeMB: 0.0001 }, 100e6), 1 * 1024 * 1024);
  assert.equal(T.ossMultipartPartSize({ partSizeMB: 99999 }, 100e6), 512 * 1024 * 1024);
  // 分片数超过 10000 时自动增大
  const huge = 200 * 1024 * 1024 * 1024; // 200 GB
  const part = T.ossMultipartPartSize({ partSizeMB: 1 }, huge);
  assert.ok(Math.ceil(huge / part) <= 10000);
  assert.ok(part > 1024 * 1024);
});

test('complete multipart XML escapes etags and orders parts', () => {
  assert.equal(T.quoteEtag('abc'), '"abc"');
  assert.equal(T.quoteEtag('"abc"'), '"abc"');
  assert.equal(T.xmlEscapeText('a&b<c>"d"'), 'a&amp;b&lt;c&gt;&quot;d&quot;');
  assert.throws(() => T.quoteEtag(''), /ETag/);

  const xml = T.buildCompleteMultipartXml(3, {
    '1': '"etag-1"',
    '2': 'etag&2',
    '3': '"etag-3"',
  });
  assert.equal(
    xml,
    '<CompleteMultipartUpload>' +
      '<Part><PartNumber>1</PartNumber><ETag>"etag-1"</ETag></Part>' +
      '<Part><PartNumber>2</PartNumber><ETag>"etag&amp;2"</ETag></Part>' +
      '<Part><PartNumber>3</PartNumber><ETag>"etag-3"</ETag></Part>' +
      '</CompleteMultipartUpload>'
  );
});

test('XHR response headers parser is case-insensitive', () => {
  const headers = T.parseXhrHeaders('ETag: "abc"\r\nContent-Length: 123\r\n\r\nX-Test: ok');
  assert.equal(headers.etag, '"abc"');
  assert.equal(headers['content-length'], '123');
  assert.equal(headers['x-test'], 'ok');
  assert.deepEqual(T.parseXhrHeaders(''), {});
});

test('multipart resume key is stable for the same name/size/mtime', () => {
  const p = new Plugin();
  const file = { size: 12345, lastModified: 1700000000000 };
  const k1 = p.multipartResumeKey('a.mp4', file);
  const k2 = p.multipartResumeKey('a.mp4', file);
  assert.equal(k1, k2);
  assert.notEqual(k1, p.multipartResumeKey('b.mp4', file));
  assert.notEqual(k1, p.multipartResumeKey('a.mp4', { size: 12346, lastModified: 1700000000000 }));
  assert.notEqual(k1, p.multipartResumeKey('a.mp4', { size: 12345, lastModified: 1700000000001 }));
});

test('OSS multipart upload: initiate, upload parts with V4 signed URLs, complete, then resume after a failed part', async () => {
  const p = new Plugin();
  p.settings = JSON.parse(JSON.stringify(T.DEFAULT_SETTINGS));
  p.settings.provider = 'oss';
  Object.assign(p.settings.oss, {
    endpoint: 'https://cdn.example.com',
    bucket: 'my-bucket',
    accessKeyId: 'AKID',
    secretAccessKey: 'SECRET',
    region: 'cn-hongkong',
    signatureVersion: 'v4',
    pathPrefix: 'obsidian',
    multipartThresholdMB: 1,
    partSizeMB: 1,
    accessMode: 'presigned',
  });
  p.settings._multipart = {};
  p._signCache = new Map();
  p._masterKey = null;
  p._uploadCancelRequested = false;
  let persisted = null;
  p.saveData = async (data) => {
    persisted = JSON.parse(JSON.stringify(data));
  };

  const bytes = new Uint8Array(Math.ceil(2.5 * 1024 * 1024));
  for (let i = 0; i < bytes.length; i += 4096) bytes[i] = i % 251;
  const file = new Blob([bytes], { type: 'video/mp4' });
  const metaFile = { lastModified: 1700000000123 };

  let failPart2 = true;
  let initCalls = 0;
  const partCalls = [];
  let completeBody = '';
  let initHeaders = null;

  obsidianStub.requestUrlHandler = async (opts) => {
    const u = new URL(opts.url);
    if (opts.method === 'POST' && u.searchParams.has('uploads')) {
      initCalls += 1;
      initHeaders = opts.headers;
      return {
        status: 200,
        text: '<InitiateMultipartUploadResult><UploadId>UPLOAD+ID/1=</UploadId></InitiateMultipartUploadResult>',
        headers: {},
      };
    }
    if (opts.method === 'PUT' && u.searchParams.has('partNumber')) {
      const n = Number(u.searchParams.get('partNumber'));
      assert.equal(u.searchParams.get('uploadId'), 'UPLOAD+ID/1=');
      assert.equal(u.searchParams.get('x-oss-signature-version'), 'OSS4-HMAC-SHA256');
      assert.match(u.searchParams.get('x-oss-signature'), /^[0-9a-f]{64}$/);
      assert.equal(opts.headers['Content-Type'], 'video/mp4');
      partCalls.push({ n: n, size: opts.body.byteLength });
      if (failPart2 && n === 2) {
        return { status: 500, text: '<Error><Code>InternalError</Code><Message>boom</Message></Error>', headers: {} };
      }
      return { status: 200, text: '', headers: { etag: '"etag-' + n + '"' } };
    }
    if (opts.method === 'POST' && u.searchParams.has('uploadId')) {
      completeBody = opts.body;
      return { status: 200, text: '<CompleteMultipartUploadResult/>', headers: {} };
    }
    throw new Error('unexpected request ' + opts.method + ' ' + opts.url);
  };

  const progress1 = [];
  await assert.rejects(() => p.uploadOssMultipart(file, 'big.mp4', (r) => progress1.push(r), metaFile), /分片 2/);
  assert.equal(initCalls, 1);
  assert.match(initHeaders.Authorization, /^OSS4-HMAC-SHA256 Credential=AKID\/\d{8}\/cn-hongkong\/oss\/aliyun_v4_request,Signature=[0-9a-f]{64}$/);
  assert.equal(initHeaders['x-oss-content-sha256'], 'UNSIGNED-PAYLOAD');
  assert.ok(initHeaders['x-oss-date']);
  assert.equal(initHeaders['Content-Type'], 'video/mp4');
  const resumeKey = p.multipartResumeKey('big.mp4', file, metaFile);
  assert.ok(p.settings._multipart[resumeKey]);
  assert.deepEqual(Object.keys(p.settings._multipart[resumeKey].parts), ['1']);
  assert.equal(partCalls.length, 2);
  assert.equal(partCalls[0].n, 1);
  assert.equal(partCalls[0].size, 1024 * 1024);
  assert.ok(persisted._multipart[resumeKey].uploadId);

  failPart2 = false;
  partCalls.length = 0;
  const progress2 = [];
  const url = await p.uploadOssMultipart(file, 'big.mp4', (r) => progress2.push(r), metaFile);
  assert.equal(initCalls, 1, 'should reuse existing UploadId');
  assert.deepEqual(partCalls.map((c) => c.n), [2, 3]);
  assert.equal(partCalls[1].size, 0.5 * 1024 * 1024);
  assert.match(url, /^https:\/\/cdn\.example\.com\/obsidian\//);
  assert.match(url, /x-oss-signature-version=OSS4-HMAC-SHA256/);
  assert.match(completeBody, /<CompleteMultipartUpload>/);
  assert.match(completeBody, /<PartNumber>1<\/PartNumber><ETag>"etag-1"<\/ETag>/);
  assert.match(completeBody, /<PartNumber>2<\/PartNumber><ETag>"etag-2"<\/ETag>/);
  assert.match(completeBody, /<PartNumber>3<\/PartNumber><ETag>"etag-3"<\/ETag>/);
  assert.equal(progress2[progress2.length - 1], 1);
  assert.equal(p.settings._multipart[resumeKey], undefined);
  obsidianStub.requestUrlHandler = null;
});
