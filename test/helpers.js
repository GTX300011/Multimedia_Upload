/* 测试用：桩掉 obsidian 模块后加载 main.js（不依赖 Obsidian 运行时） */
'use strict';

const Module = require('module');
const path = require('path');
const crypto = require('crypto');

if (!global.crypto || !global.crypto.subtle) {
  global.crypto = crypto.webcrypto;
}

class DummyClass {
  constructor() {}
}

const obsidianStub = {
  Plugin: class {
    constructor() {}
    registerEvent() {}
    registerInterval() {}
    register() {}
    addCommand() {}
    addSettingTab() {}
    addStatusBarItem() {
      return { style: {}, setText() {} };
    }
    async loadData() {
      return {};
    }
    async saveData() {}
  },
  PluginSettingTab: DummyClass,
  Setting: class {
    constructor() {
      this.inputEl = { style: {}, addEventListener() {}, setAttribute() {} };
    }
    setName() {
      return this;
    }
    setDesc() {
      return this;
    }
    addText(cb) {
      cb({
        inputEl: { style: {}, addEventListener() {}, setAttribute() {} },
        setPlaceholder() {
          return this;
        },
        setValue() {
          return this;
        },
        onChange() {
          return this;
        },
      });
      return this;
    }
    addToggle(cb) {
      cb({ setValue() { return this; }, onChange() { return this; } });
      return this;
    }
    addDropdown(cb) {
      cb({
        addOption() {
          return this;
        },
        setValue() {
          return this;
        },
        onChange() {
          return this;
        },
      });
      return this;
    }
    addButton(cb) {
      cb({
        setButtonText() {
          return this;
        },
        setTooltip() {
          return this;
        },
        setDisabled() {
          return this;
        },
        setWarning() {
          return this;
        },
        setCta() {
          return this;
        },
        onClick() {
          return this;
        },
      });
      return this;
    }
    addSlider(cb) {
      cb({
        setLimits() { return this; },
        setValue() { return this; },
        setDynamicTooltip() { return this; },
        onChange() { return this; },
      });
      return this;
    }
    setHeading() {
      return this;
    }
  },
  Notice: DummyClass,
  Modal: DummyClass,
  Menu: DummyClass,
  MarkdownView: DummyClass,
  TFile: DummyClass,
  normalizePath: (p) => String(p || '').replace(/\\/g, '/').replace(/\/+/g, '/'),
  requestUrl: (opts) =>
    obsidianStub.requestUrlHandler
      ? obsidianStub.requestUrlHandler(opts)
      : Promise.resolve({ status: 200, text: '', arrayBuffer: new ArrayBuffer(0), headers: {} }),
};

const originalLoad = Module._load;
let hooked = false;

function loadPluginModule() {
  if (!hooked) {
    Module._load = function (request, parent, isMain) {
      if (request === 'obsidian') return obsidianStub;
      return originalLoad.apply(this, arguments);
    };
    hooked = true;
  }
  const mainPath = path.join(__dirname, '..', 'main.js');
  delete require.cache[require.resolve(mainPath)];
  return require(mainPath);
}

module.exports = { loadPluginModule, obsidianStub };
