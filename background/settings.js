/* Background-owned settings and credential storage. */
(() => {
  'use strict';

  const SETTINGS_KEY = 'settings';
  const COMMIT_KEY = 'lf:settingsCommit';
  const SECRET_KEY = 'lf:secrets';
  const privateStorage = chrome.storage.local.setAccessLevel({ accessLevel: 'TRUSTED_CONTEXTS' })
    .then(() => true, () => false);
  let settingsQueue = Promise.resolve();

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
    const storeLocal = (value) => chrome.storage.local.set({ [SECRET_KEY]: value });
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
        if (snapshot.storedLocal === undefined) await chrome.storage.local.remove(SECRET_KEY);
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
    if (!await privateStorage) throw new Error('无法保护扩展的本地存储，请重新加载扩展');
    const [sync, local] = await Promise.all([
      chrome.storage.sync.get([SETTINGS_KEY, COMMIT_KEY]), chrome.storage.local.get(SECRET_KEY)
    ]);
    const storedPublic = sync[SETTINGS_KEY];
    const storedLocal = local[SECRET_KEY];
    const pending = storedLocal && storedLocal.pending;
    const finished = pending && pending.revision && pending.revision === sync[COMMIT_KEY];
    const snapshot = { storedPublic, storedLocal, pending,
      secrets: LF_MERGE_SECRETS(finished ? pending.secrets : storedLocal) };
    const full = LF_MIGRATE_SETTINGS(LF_MERGE(LF_DEFAULTS, storedPublic || {}));
    const split = LF_SPLIT_SECRETS(full);
    snapshot.pub = split.pub;
    if (split.hadKeys) {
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

  function getSettings() {
    return withSettings(async () => (await readSettings()).full);
  }

  function getPublicSettings() {
    return withSettings(async () => (await readSettings()).pub);
  }

  function editSettings(baseline, proposed, replaceCredentials) {
    return withSettings(async () => {
      const snapshot = await readSettings();
      if (snapshot.migrationPending) throw new Error('密钥迁移尚未完成，请稍后重试');
      const changes = mergeSettingsChanges(snapshot.full, baseline, proposed);
      const next = LF_SPLIT_SECRETS(changes);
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
      const snapshot = await readSettings();
      if (snapshot.migrationPending) throw new Error('密钥迁移尚未完成，请稍后重试');
      const pub = snapshot.pub;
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
