'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { ROOT } = require('./helpers');

const readJson = (file) => JSON.parse(fs.readFileSync(path.join(ROOT, file), 'utf8'));

test('扩展清单、npm 清单和锁文件使用同一版本', () => {
  const manifest = readJson('manifest.json');
  const pkg = readJson('package.json');
  const lock = readJson('package-lock.json');
  assert.equal(pkg.version, manifest.version, 'package.json');
  assert.equal(lock.version, manifest.version, 'package-lock.json');
  assert.equal(lock.packages[''].version, manifest.version, 'package-lock.json 的根包');
});
