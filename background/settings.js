/* Background-owned settings and credential storage. */
(() => {
  'use strict';

  const SETTINGS_KEY = 'settings';
  const COMMIT_KEY = 'lf:settingsCommit';
  const SECRET_KEY = 'lf:secrets';
  const SECRET_DB = 'lf:private';
  const privateStorage = openSecretStorage().catch(() => null);
  let settingsQueue = Promise.resolve();
  let snapshotCache;
  let storageRevision = 0;

  function invalidateSettings() {
    storageRevision++;
    snapshotCache = undefined;
  }

  chrome.storage.onChanged.addListener((changes, area) => {
    if ((area === 'sync' && (changes[SETTINGS_KEY] || changes[COMMIT_KEY]))
      || (area === 'local' && changes[SECRET_KEY])) invalidateSettings();
  });

  async function openSecretStorage() {
    const local = chrome.storage.local;
    const readLocal = async () => (await local.get(SECRET_KEY))[SECRET_KEY];
    const removeLocal = () => local.remove(SECRET_KEY);
    if (typeof local.setAccessLevel === 'function') {
      await local.setAccessLevel({ accessLevel: 'TRUSTED_CONTEXTS' });
      const databases = typeof indexedDB === 'undefined' ? [] : await indexedDB.databases();
      if (!databases.some(({ name }) => name === SECRET_DB)) {
        return { read: readLocal, write: (value) => local.set({ [SECRET_KEY]: value }), remove: removeLocal };
      }
    }

    // Chrome 116 的 storage.local 无法限制内容脚本访问。扩展源的 IndexedDB
    // 可跨 Worker 和浏览器重启保存密钥，升级浏览器后仍沿用同一份记录。
    const db = await new Promise((resolve, reject) => {
      const request = indexedDB.open(SECRET_DB, 1);
      request.onupgradeneeded = () => request.result.createObjectStore('secrets');
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
    const transact = (mode, operation) => new Promise((resolve, reject) => {
      const transaction = db.transaction('secrets', mode);
      const request = operation(transaction.objectStore('secrets'));
      transaction.oncomplete = () => resolve(request.result);
      transaction.onabort = () => reject(transaction.error);
    });
    const storage = {
      read: () => transact('readonly', (store) => store.get(SECRET_KEY)),
      write: (value) => transact('readwrite', (store) => store.put(value, SECRET_KEY)),
      remove: () => transact('readwrite', (store) => store.delete(SECRET_KEY))
    };
    const old = await readLocal();
    if (old !== undefined) {
      if (await storage.read() === undefined) await storage.write(old);
      await removeLocal();
    }
    return storage;
  }

  function withSettings(task) {
    const operation = settingsQueue.then(task);
    settingsQueue = operation.catch(() => {});
    return operation;
  }

  function sameSetting(a, b) {
    if (a === b) return true;
    return a != null && b != null && typeof a === 'object' && typeof b === 'object'
      && Array.isArray(a) === Array.isArray(b) && Object.keys(a).length === Object.keys(b).length
      && Object.keys(a).every((key) => Object.hasOwn(b, key) && sameSetting(a[key], b[key]));
  }

  // Apply edits relative to the displayed settings. Arrays are edited as a unit.
  function mergeSettingsChanges(current, before, after) {
    if (sameSetting(before, after) || sameSetting(current, after)) return current;
    if (sameSetting(current, before)) return after;
    const isRecord = (value) => value && typeof value === 'object' && !Array.isArray(value);
    if (![current, before, after].every(isRecord)) throw new Error('设置已在其他窗口更新，请重新打开后再编辑');
    const keys = new Set([...Object.keys(current), ...Object.keys(before), ...Object.keys(after)]);
    const own = (obj, key) => Object.hasOwn(obj, key) ? obj[key] : undefined;
    return Object.fromEntries([...keys].map((key) => [key,
      mergeSettingsChanges(own(current, key), own(before, key), own(after, key))
    ]).filter(([, value]) => value !== undefined));
  }

  async function commitSettings(snapshot, pub, secrets) {
    const publicChanged = !sameSetting(pub, snapshot.storedPublic);
    const secretsChanged = !sameSetting(secrets, snapshot.secrets);
    if (publicChanged || secretsChanged || snapshot.pending) invalidateSettings();
    const storeLocal = snapshot.secretStorage.write;
    if (publicChanged) {
      const bytes = new TextEncoder().encode(SETTINGS_KEY + JSON.stringify(pub)).length;
      if (bytes > (chrome.storage.sync.QUOTA_BYTES_PER_ITEM || 8192)) {
        throw new Error('同步设置超出单条 8KB 配额，请精简提示词或减少引擎数量');
      }
    }
    if (!publicChanged || !secretsChanged) {
      if (publicChanged && snapshot.pending) await storeLocal(secrets);
      if (publicChanged) await chrome.storage.sync.set({ [SETTINGS_KEY]: pub });
      if (!publicChanged && (secretsChanged || snapshot.pending)) await storeLocal(secrets);
      return;
    }

    // A staged credential set only becomes visible when its matching public settings are committed.
    const revision = crypto.randomUUID();
    await storeLocal({ ...snapshot.secrets, pending: { revision, secrets } });
    try {
      await chrome.storage.sync.set({ [SETTINGS_KEY]: pub, [COMMIT_KEY]: revision });
    } catch (error) {
      try {
        if (snapshot.storedLocal === undefined) await snapshot.secretStorage.remove();
        else await storeLocal(snapshot.storedLocal);
      } catch (rollbackError) {
        console.warn('[LF-BG] 设置回滚待恢复', rollbackError);
      }
      throw error;
    }
    try { await storeLocal(secrets); } catch (error) {
      console.warn('[LF-BG] 设置已提交，待清理本地暂存记录', error);
    }
  }

  async function readSettings() {
    const secretStorage = await privateStorage;
    if (!secretStorage) throw new Error('无法保护扩展的本地存储，请重新加载扩展');
    const [sync, storedLocal] = await Promise.all([
      chrome.storage.sync.get([SETTINGS_KEY, COMMIT_KEY]), secretStorage.read()
    ]);
    const storedPublic = sync[SETTINGS_KEY];
    const pending = storedLocal && storedLocal.pending;
    const finished = pending && pending.revision && pending.revision === sync[COMMIT_KEY];
    const snapshot = { storedPublic, storedLocal, secretStorage, pending,
      secrets: LF_MERGE_SECRETS(finished ? pending.secrets : storedLocal) };
    const full = LF_MIGRATE_SETTINGS(LF_MERGE(LF_DEFAULTS, storedPublic || {}));
    const split = LF_SPLIT_SECRETS(full);
    snapshot.pub = split.pub;
    if (split.hadKeys || split.hadSensitiveUrl) {
      const migrated = LF_MERGE_SECRETS(snapshot.secrets, split.secrets);
      try {
        await commitSettings(snapshot, split.pub, migrated);
        return readSettings();
      } catch (error) {
        console.warn('[LF-BG] 密钥迁移待重试', error);
        snapshot.migrationPending = true;
      }
      snapshot.full = LF_APPLY_SECRETS(split.pub, migrated);
    } else {
      snapshot.full = LF_APPLY_SECRETS(split.pub, snapshot.secrets);
    }
    return snapshot;
  }

  async function getSnapshot() {
    if (snapshotCache) return snapshotCache;
    const revision = storageRevision;
    const snapshot = await readSettings();
    if (revision === storageRevision && !snapshot.migrationPending) snapshotCache = snapshot;
    return snapshot;
  }

  function getSettings() {
    return withSettings(async () => (await getSnapshot()).full);
  }

  function getPublicSettings() {
    return withSettings(async () => (await getSnapshot()).pub);
  }

  function editSettings(baseline, proposed, replaceCredentials) {
    return withSettings(async () => {
      const snapshot = await getSnapshot();
      if (snapshot.migrationPending) throw new Error('密钥迁移尚未完成，请稍后重试');
      const changes = mergeSettingsChanges(snapshot.full, baseline, proposed);
      const next = LF_SPLIT_SECRETS(changes);
      if (next.hadSensitiveUrl) throw new Error('接口地址不能包含用户名、密码、查询参数或片段');
      const active = LF_ACTIVE_PROVIDER(next.pub);
      if (!active) throw new Error('至少需要保留一个启用的引擎');
      next.pub.activeProviderId = active.id;
      // A stale editor can still send the old key alongside an edited endpoint.
      const previous = LF_SPLIT_SECRETS(baseline).secrets;
      for (const area of ['providers', 'voice']) {
        for (const [id, entry] of Object.entries(next.secrets[area])) {
          const old = previous[area][id];
          if (old && old.key === entry.key && old.scope !== entry.scope) delete next.secrets[area][id];
        }
      }
      // Preserve dormant bound credentials for unchanged slots so unrelated edits do not erase them.
      if (!replaceCredentials) {
        const active = LF_SPLIT_SECRETS(snapshot.full).secrets;
        const keepDormant = (area, id, unchanged) => {
          const entry = snapshot.secrets[area][id];
          if (unchanged && entry?.scope && !active[area][id] && !next.secrets[area][id]) next.secrets[area][id] = entry;
        };
        for (const provider of next.pub.providers) {
          const stored = snapshot.pub.providers.find((item) => item.id === provider.id);
          keepDormant('providers', provider.id, sameSetting(provider, stored));
        }
        for (const engine of ['bailian', 'openai']) {
          keepDormant('voice', engine, sameSetting(next.pub.voice?.[engine], snapshot.pub.voice?.[engine]));
        }
      }
      await commitSettings(snapshot, next.pub, next.secrets);
      return LF_APPLY_SECRETS(next.pub, next.secrets);
    });
  }

  function patchPublicSettings(patch, sender) {
    return withSettings(async () => {
      const snapshot = await getSnapshot();
      if (snapshot.migrationPending) throw new Error('密钥迁移尚未完成，请稍后重试');
      const pub = structuredClone(snapshot.pub);
      const tabUrl = sender.tab && (sender.tab.url || sender.url);
      if (LF_IS_BLOCKED_SITE(pub, tabUrl)) throw new Error('此站点已禁用 BPFlow');
      for (const field of ['sourceLang', 'targetLang']) {
        const code = patch[field];
        if (code !== undefined && !Object.hasOwn(LF.BY_CODE, code) && !pub.customLangs.some((language) => language.code === code)) {
          throw new Error('当前语言未配置');
        }
      }
      if (patch.activeProviderId !== undefined
        && !pub.providers.some((provider) => provider.id === patch.activeProviderId && provider.enabled !== false)) {
        throw new Error('当前翻译引擎未启用');
      }
      for (const key of ['sourceLang', 'targetLang', 'activeProviderId', 'displayMode']) {
        if (typeof patch[key] === 'string') pub[key] = patch[key];
      }
      if (typeof patch.siteAuto === 'boolean') {
        const host = LF_NORMALIZE_HOST(tabUrl);
        if (!host) throw new Error('当前页面不支持站点规则');
        pub.siteRules = { ...pub.siteRules, [host]: { auto: patch.siteAuto } };
      }
      await commitSettings(snapshot, pub, snapshot.secrets);
      return pub;
    });
  }

  globalThis.LF_SETTINGS = { getSettings, getPublicSettings, editSettings, patchPublicSettings };
})();
