/* 直播分片的有序交付 —— 纯逻辑回归 */
'use strict';

const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { ROOT, loadSlice } = require('./helpers');

const { createOrderedPipe } = loadSlice(
  'offscreen/offscreen.js',
  'function createOrderedPipe',
  'function createWavRecorder',
  ['createOrderedPipe']
);

function makePipe() {
  const out = [];
  const pipe = createOrderedPipe((text, at) => out.push({ text, at }));
  return { out, pipe };
}

test('PCM 工作线程跨处理块连续切片，边界样本恰好出现一次', () => {
  const messages = [];
  let processor;
  const sampleRate = 16000;
  const begin = 128;
  const sandbox = vm.createContext({ sampleRate, currentFrame: begin,
    AudioWorkletProcessor: class { port = { postMessage: (data) => messages.push(data) }; },
    registerProcessor: (name, cls) => { processor = new cls(); }
  });
  vm.runInContext(fs.readFileSync(path.join(ROOT, 'offscreen/pcm-capture.js'), 'utf8'), sandbox);
  const length = sampleRate * 5;
  const source = Float32Array.from({ length: length * 2 + 50 }, (_, i) => i);
  for (let i = 0; i < source.length; i += 127) {
    sandbox.currentFrame = begin + i;
    processor.process([[source.subarray(i, i + 127)]]);
  }
  assert.deepStrictEqual(messages.map(({ beganFrame }) => beganFrame), [begin, begin + length]);
  assert.deepStrictEqual(Array.from(messages[0].pcm), Array.from(source.subarray(0, length)));
  assert.deepStrictEqual(Array.from(messages[1].pcm), Array.from(source.subarray(length, 2 * length)));
});

test('顺序完成时按序立即交付', () => {
  const { out, pipe } = makePipe();
  pipe.settle(1, 'aaa', 100);
  pipe.settle(2, 'bbb', 200);
  assert.deepStrictEqual(out, [{ text: 'aaa', at: 100 }, { text: 'bbb', at: 200 }]);
});

test('后一片先完成时压住，等前一片到达再连放', () => {
  const { out, pipe } = makePipe();
  pipe.settle(2, 'second', 200);
  pipe.settle(3, 'third', 300);
  assert.strictEqual(out.length, 0, '缺 1 号时不能放行');
  pipe.settle(1, 'first', 100);
  assert.deepStrictEqual(out.map((x) => x.text), ['first', 'second', 'third']);
  assert.strictEqual(pipe.waiting(), 0);
});

test('空文本占位：静音/失败/被丢弃的片不能卡住后面的片', () => {
  const { out, pipe } = makePipe();
  pipe.settle(2, 'keep', 200);
  pipe.settle(1, '', 100);
  assert.deepStrictEqual(out, [{ text: 'keep', at: 200 }]);
  assert.strictEqual(pipe.waiting(), 0);
});

test('缺号时后续保持等待，补齐后恢复', () => {
  const { out, pipe } = makePipe();
  pipe.settle(1, 'one', 100);
  pipe.settle(3, 'three', 300);
  assert.deepStrictEqual(out.map((x) => x.text), ['one']);
  assert.strictEqual(pipe.waiting(), 1);
  pipe.settle(2, 'two', 200);
  assert.deepStrictEqual(out.map((x) => x.text), ['one', 'two', 'three']);
});

test('reset 清空等待队列（停止直播时）', () => {
  const { out, pipe } = makePipe();
  pipe.settle(2, 'orphan', 200);
  assert.strictEqual(pipe.waiting(), 1);
  pipe.reset();
  assert.strictEqual(pipe.waiting(), 0);
  pipe.settle(1, 'fresh', 100);
  assert.deepStrictEqual(out.map((x) => x.text), ['fresh']);
});
