/* One scheduler for network requests from all extension contexts. */
(() => {
  'use strict';

  const waiting = [];
  const MAX_WAITING = 256;
  let limit;
  let running = 0;

  function pump() {
    while (running < limit && waiting.length) {
      const job = waiting.shift();
      job.signal.removeEventListener('abort', job.cancel);
      running++;
      Promise.resolve().then(job.task).then(job.resolve, job.reject).finally(() => {
        running--;
        pump();
      });
    }
  }

  function setLimit(value) {
    limit = Math.max(1, Math.min(8, Math.round(Number(value) || 4)));
    pump();
  }

  function run(task, signal) {
    if (signal.aborted) return Promise.reject(signal.reason);
    if (waiting.length >= MAX_WAITING) return Promise.reject(new Error('翻译队列繁忙，请稍后重试'));
    return new Promise((resolve, reject) => {
      const job = { task, signal, resolve, reject, cancel: null };
      job.cancel = () => {
        const index = waiting.indexOf(job);
        if (index !== -1) waiting.splice(index, 1);
        reject(signal.reason);
      };
      signal.addEventListener('abort', job.cancel, { once: true });
      waiting.push(job);
      pump();
    });
  }

  globalThis.LF_TRANSLATION_QUEUE = { run, setLimit, initialize: (value) => { if (!limit) setLimit(value); } };
})();
