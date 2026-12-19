'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { loadPluginModule } = require('./helpers');

const Plugin = loadPluginModule();
const T = Plugin.__test;

function fakeContainer() {
  const el = {
    style: {},
    empty() {},
    createEl() {
      return { style: {}, setText() {}, addEventListener() {} };
    },
    createDiv() {
      return { style: {}, createEl() { return { style: {}, setText() {} }; }, setText() {} };
    },
  };
  return el;
}

function makePlugin() {
  const p = new Plugin();
  p.settings = JSON.parse(JSON.stringify(T.DEFAULT_SETTINGS));
  p._masterKey = null;
  p._masterPassword = '';
  p._signCache = new Map();
  p.app = { plugins: { enabledPlugins: new Set(), plugins: {} } };
  return p;
}

test('settings tab renders without errors in all providers and languages', () => {
  const p = makePlugin();
  const tab = new T.MultimediaSettingTab({}, p);
  tab.containerEl = fakeContainer();

  for (const lang of ['zh', 'en']) {
    T.setUiLanguage(lang);
    for (const provider of ['piclist', 's3', 'oss']) {
      p.settings.provider = provider;
      assert.doesNotThrow(() => tab.display(), provider + '/' + lang);
    }
    // 锁定的主密码状态也能渲染
    p.settings.provider = 'oss';
    p.settings._encryption = { version: 1, salt: 'x', iv: 'y', ciphertext: 'z', iterations: 210000 };
    p._masterKey = null;
    assert.doesNotThrow(() => tab.display(), 'oss/locked/' + lang);
    p.settings._encryption = null;
  }
  T.setUiLanguage('zh');
});

test('English and Chinese dictionaries cover main UI strings', () => {
  T.setUiLanguage('en');
  assert.equal(T.tt('上传方式'), 'Upload provider');
  assert.equal(T.tt('主密码加密'), 'Master password encryption');
  assert.equal(T.tt('批量旋转当前笔记的图片'), 'Batch rotate images in current note');
  T.setUiLanguage('zh');
  assert.equal(T.tt('主密码加密'), '主密码加密');
});
