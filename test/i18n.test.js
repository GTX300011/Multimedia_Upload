'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const { loadPluginModule } = require('./helpers');

const Plugin = loadPluginModule();
const T = Plugin.__test;

const CJK = /[\u4e00-\u9fff]/;

test('language detection honours explicit setting and falls back to auto', () => {
  assert.equal(T.detectUiLanguage('zh'), 'zh');
  assert.equal(T.detectUiLanguage('en'), 'en');
  assert.ok(['zh', 'en'].includes(T.detectUiLanguage('auto')));
});

test('static settings/button/command labels are translated in English mode', () => {
  T.setUiLanguage('en');
  try {
    // 读取 main.js 里所有 .setName('...') / .setDesc('...') / .setButtonText('...') / addOption('x', '...') 的静态字面量
    const src = fs.readFileSync(path.join(__dirname, '..', 'main.js'), 'utf8');
    const found = [];
    const pushMatches = (re) => {
      let m;
      while ((m = re.exec(src)) !== null) {
        // 跳过注释行
        const lineStart = src.lastIndexOf('\n', m.index) + 1;
        const line = src.slice(lineStart, src.indexOf('\n', m.index));
        if (/^\s*(\/\/|\*|\/\*)/.test(line)) continue;
        found.push(m[1]);
      }
    };
    pushMatches(/\.setName\('([^'\\]*)'\)/g);
    pushMatches(/\.setDesc\('([^'\\]*)'\)/g);
    pushMatches(/\.setButtonText\('([^'\\]*)'\)/g);
    pushMatches(/\.addOption\('[^']*',\s*'([^'\\]*)'\)/g);
    pushMatches(/^\s*name:\s*'([^'\\]*)',$/gm);

    const untranslated = [];
    for (const s of new Set(found)) {
      if (!CJK.test(s)) continue;
      if (s === '简体中文') continue; // 语言名保留中文
      const out = T.tt(s);
      if (CJK.test(out)) untranslated.push(s + '  =>  ' + out);
    }
    assert.deepEqual(untranslated, []);
  } finally {
    T.setUiLanguage('zh');
  }
});

test('dynamic notices and labels translate with numbers and file names', () => {
  T.setUiLanguage('en');
  try {
    const cases = [
      ['正在上传 (2/5)：a.png　42%', 'Uploading (2/5): a.png 42%'],
      ['正在上传 1/3…', 'Uploading 1/3…'],
      ['上传失败：big.mp4\nHTTP 500', 'Upload failed: big.mp4\nHTTP 500'],
      ['正在上传 (1/2)：x.png', 'Uploading (1/2): x.png'],
      ['本地附件上传完成：成功 3 处，失败 1 处', 'Local attachments uploaded: 3 succeeded, 1 failed'],
      ['完成：2 篇笔记，5 处附件', 'Finished: 2 notes, 5 attachments'],
      ['批量旋转完成：成功 4 张，失败 1 张', 'Batch rotate finished: 4 succeeded, 1 failed'],
      ['已清理分片断点：成功 2 个', 'Multipart checkpoints cleared: 2 succeeded'],
      ['删除选中的 3 个对象', 'Delete 3 selected objects'],
      ['桶里共 10 个对象，其中 2 个没有被任何 Markdown 笔记引用，合计 3.5 KB。', 'Bucket has 10 objects; 2 are not referenced by any Markdown note (3.5 KB total).'],
      ['将旋转这篇笔记里的 2 张 OSS 图片，并覆盖云端对象。覆盖前会把原图另存到 _originals/ 备份。', 'Rotate 2 OSS images in this note and overwrite the cloud objects. The current originals will be backed up to _originals/ first.'],
      ['将旋转这篇笔记里的 2 张 OSS 图片，并覆盖云端对象。当前未开启「覆盖前备份原图」，覆盖后不可恢复。', 'Rotate 2 OSS images in this note and overwrite the cloud objects. Backup original before overwrite is off; overwrite cannot be undone.'],
      ['已复制链接', 'Link copied'],
      ['❌ 失败：HTTP 403', '❌ Failed: HTTP 403'],
      ['正在扫描 20/100…', 'Scanning 20/100…'],
    ];
    for (const [zh, en] of cases) {
      assert.equal(T.tt(zh), en, zh);
    }
  } finally {
    T.setUiLanguage('zh');
  }
});

test('Chinese mode returns original strings unchanged', () => {
  T.setUiLanguage('zh');
  assert.equal(T.tt('上传方式'), '上传方式');
  assert.equal(T.tt('删除选中的 3 个对象'), '删除选中的 3 个对象');
});
