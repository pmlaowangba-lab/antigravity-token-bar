'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
let DatabaseSync = null;
try {
  ({ DatabaseSync } = require('node:sqlite'));
} catch {
  DatabaseSync = null;
}

const DAILY_ENDPOINT = 'https://daily-cloudcode-pa.googleapis.com';
const PROD_ENDPOINT = 'https://cloudcode-pa.googleapis.com';
const ENDPOINTS = [DAILY_ENDPOINT, PROD_ENDPOINT];
const CACHE_TTL_MS = 30_000;
const TOKEN_REFRESH_BUFFER_MS = 60_000;

function formatResetIn(resetTimeIso, nowMs = Date.now()) {
  if (!resetTimeIso) return '';
  const targetMs = Date.parse(resetTimeIso);
  if (!Number.isFinite(targetMs)) return '';
  const diffSec = Math.max(0, Math.floor((targetMs - nowMs) / 1000));
  if (diffSec <= 0) return '即将重置';
  const days = Math.floor(diffSec / 86400);
  const hours = Math.floor((diffSec % 86400) / 3600);
  const mins = Math.floor((diffSec % 3600) / 60);
  if (days > 0) return `${days}天${hours}时`;
  if (hours > 0) return `${hours}时${mins}分`;
  return `${Math.max(1, mins)}分`;
}

function quotaTone(remainingPercent) {
  if (remainingPercent == null || !Number.isFinite(remainingPercent)) return 'muted';
  if (remainingPercent <= 15) return 'danger';
  if (remainingPercent <= 35) return 'warn';
  return 'good';
}

function clampPct(fraction) {
  const n = Number(fraction);
  if (!Number.isFinite(n)) return null;
  return Math.max(0, Math.min(100, Math.round(n * 100)));
}

function discoverDefaultTokenPaths(home = os.homedir()) {
  const candidates = [];
  const t3Root = path.join(home, '.t3', 'userdata', 'providers', 'antigravity');
  try {
    if (fs.existsSync(t3Root)) {
      for (const ent of fs.readdirSync(t3Root, { withFileTypes: true })) {
        if (!ent.isDirectory()) continue;
        const p = path.join(t3Root, ent.name, 'antigravity-acp', 'acp_token.json');
        if (fs.existsSync(p)) candidates.push(p);
      }
    }
  } catch {
    // 忽略目录访问异常
  }
  const geminiAcp = path.join(home, '.gemini', 'antigravity-acp', 'acp_token.json');
  if (fs.existsSync(geminiAcp)) {
    candidates.push(geminiAcp);
  }
  return candidates;
}

function readTokenFile(tokenPath) {
  const raw = fs.readFileSync(tokenPath, 'utf8');
  const data = JSON.parse(raw);
  if (!data || !data.client_id || !data.client_secret || !data.refresh_token) {
    throw new Error('acp_token.json 缺少 OAuth 字段');
  }
  return {
    clientId: String(data.client_id),
    clientSecret: String(data.client_secret),
    refreshToken: String(data.refresh_token),
    projectId: data.project_id ? String(data.project_id) : ''
  };
}

function buildQuotaPayload(summaryJson, modelsJson, nowMs = Date.now()) {
  const groups = [];
  const seenGroupIds = new Set();

  if (summaryJson && typeof summaryJson === 'object') {
    const rawGroups = Array.isArray(summaryJson.groups) && summaryJson.groups.length > 0
      ? summaryJson.groups
      : (Array.isArray(summaryJson.buckets) ? [{ displayName: '', buckets: summaryJson.buckets }] : []);

    for (const grp of rawGroups) {
      for (const b of (grp.buckets || [])) {
        if (b.disabled) continue;
        const pct = clampPct(b.remainingFraction);
        if (pct == null) continue;
        const id = String(b.bucketId || `${grp.displayName || 'group'}-${b.window || 'quota'}`);
        if (seenGroupIds.has(id)) continue;
        seenGroupIds.add(id);

        const isGemini = id.startsWith('gemini-') || /gemini/i.test(grp.displayName || '');
        const isWeekly = b.window === 'weekly';
        const is5h = b.window === '5h';
        const windowLabel = isWeekly ? '周限额' : is5h ? '5小时' : (b.displayName || '额度');
        const family = isGemini
          ? (grp.displayName || 'Gemini')
          : id.startsWith('3p-')
            ? 'Claude & GPT'
            : (grp.displayName || id);

        groups.push({
          id,
          family,
          isGemini,
          window: b.window || 'other',
          windowLabel,
          label: `${family} · ${windowLabel}`,
          remainingPercent: pct,
          resetTime: b.resetTime || null,
          resetInText: formatResetIn(b.resetTime, nowMs),
          tone: quotaTone(pct)
        });
      }
    }
  }

  const geminiModels = [];
  const gemini5hModels = [];
  const geminiWeeklyModels = [];
  const otherModels = [];
  const rawModels = modelsJson && typeof modelsJson === 'object' ? (modelsJson.models || {}) : {};

  for (const [modelId, m] of Object.entries(rawModels)) {
    if (!m || typeof m !== 'object') continue;
    if (modelId.startsWith('tab_')) continue;
    const isGemini = m.modelProvider === 'MODEL_PROVIDER_GOOGLE' || /^gemini-/i.test(modelId);

    const q5h = m.quotaInfo || null;
    const qWeekly = m.weeklyQuotaInfo || null;
    const primaryQ = q5h || qWeekly;
    if (!primaryQ) continue;

    const pct = clampPct(primaryQ.remainingFraction);
    if (pct != null) {
      const item = {
        id: modelId,
        name: m.displayName || modelId,
        remainingPercent: pct,
        resetTime: primaryQ.resetTime || null,
        resetInText: formatResetIn(primaryQ.resetTime, nowMs),
        tone: quotaTone(pct)
      };
      if (isGemini) geminiModels.push(item);
      else otherModels.push(item);
    }

    if (isGemini) {
      if (q5h) {
        const p5 = clampPct(q5h.remainingFraction);
        if (p5 != null) {
          const resetMs = q5h.resetTime ? Date.parse(q5h.resetTime) : NaN;
          const isLongWindow = Number.isFinite(resetMs) && (resetMs - nowMs) > 24 * 3600 * 1000;
          const entry = {
            id: modelId,
            name: m.displayName || modelId,
            remainingPercent: p5,
            resetTime: q5h.resetTime || null,
            resetInText: formatResetIn(q5h.resetTime, nowMs),
            tone: quotaTone(p5)
          };
          if (isLongWindow && !qWeekly) geminiWeeklyModels.push(entry);
          else gemini5hModels.push(entry);
        }
      }
      if (qWeekly) {
        const pw = clampPct(qWeekly.remainingFraction);
        if (pw != null) {
          geminiWeeklyModels.push({
            id: modelId,
            name: m.displayName || modelId,
            remainingPercent: pw,
            resetTime: qWeekly.resetTime || null,
            resetInText: formatResetIn(qWeekly.resetTime, nowMs),
            tone: quotaTone(pw)
          });
        }
      }
    }
  }

  geminiModels.sort((a, b) => a.remainingPercent - b.remainingPercent || a.name.localeCompare(b.name));
  gemini5hModels.sort((a, b) => a.remainingPercent - b.remainingPercent || a.name.localeCompare(b.name));
  geminiWeeklyModels.sort((a, b) => a.remainingPercent - b.remainingPercent || a.name.localeCompare(b.name));

  // 若 summary 中尚未返回 Gemini 的 5小时 / 周限额组，则由 fetchAvailableModels 分别补齐
  const hasGemini5h = groups.some(g => g.isGemini && g.window === '5h');
  const hasGeminiWeekly = groups.some(g => g.isGemini && g.window === 'weekly');

  if (!hasGeminiWeekly && geminiWeeklyModels.length > 0) {
    const worstW = geminiWeeklyModels[0];
    groups.unshift({
      id: 'gemini-weekly',
      family: 'Gemini',
      isGemini: true,
      window: 'weekly',
      windowLabel: '周限额',
      label: 'Gemini · 周限额',
      remainingPercent: worstW.remainingPercent,
      resetTime: worstW.resetTime,
      resetInText: worstW.resetInText,
      tone: quotaTone(worstW.remainingPercent)
    });
  }
  if (!hasGemini5h && gemini5hModels.length > 0) {
    const worst5 = gemini5hModels[0];
    groups.unshift({
      id: 'gemini-5h',
      family: 'Gemini',
      isGemini: true,
      window: '5h',
      windowLabel: '5小时',
      label: 'Gemini · 5小时',
      remainingPercent: worst5.remainingPercent,
      resetTime: worst5.resetTime,
      resetInText: worst5.resetInText,
      tone: quotaTone(worst5.remainingPercent)
    });
  }
  const hasAnyGeminiGroup = groups.some(g => g.isGemini);
  if (!hasAnyGeminiGroup && geminiModels.length > 0) {
    const worst = geminiModels[0];
    groups.unshift({
      id: 'gemini-models-quota',
      family: 'Gemini',
      isGemini: true,
      window: 'quota',
      windowLabel: '可用额度',
      label: 'Gemini · 可用额度',
      remainingPercent: worst.remainingPercent,
      resetTime: worst.resetTime,
      resetInText: worst.resetInText,
      tone: quotaTone(worst.remainingPercent)
    });
  }

  const geminiGroups = groups.filter(g => g.isGemini);
  let geminiSummary = null;
  if (geminiGroups.length > 0) {
    const lowest = [...geminiGroups].sort((a, b) => a.remainingPercent - b.remainingPercent)[0];
    geminiSummary = {
      remainingPercent: lowest.remainingPercent,
      resetTime: lowest.resetTime,
      resetInText: lowest.resetInText,
      tone: lowest.tone,
      label: lowest.label,
      modelsCount: geminiModels.length
    };
  }

  // 把 Gemini 分组排在最前
  groups.sort((a, b) => (b.isGemini ? 1 : 0) - (a.isGemini ? 1 : 0));

  return {
    ok: groups.length > 0 || geminiModels.length > 0,
    updatedAt: new Date(nowMs).toISOString(),
    gemini: geminiSummary,
    groups,
    geminiModels: geminiModels.slice(0, 8),
    error: groups.length === 0 && geminiModels.length === 0 ? '未获取到有效额度数据' : null
  };
}

function resolveAntigravityStateDbPath(home = os.homedir(), platform = process.platform) {
  if (platform === 'darwin') {
    return path.join(home, 'Library', 'Application Support', 'Antigravity', 'User', 'globalStorage', 'state.vscdb');
  }
  if (platform === 'win32') {
    const appData = process.env.APPDATA || path.join(home, 'AppData', 'Roaming');
    return path.join(appData, 'Antigravity', 'User', 'globalStorage', 'state.vscdb');
  }
  return path.join(home, '.config', 'Antigravity', 'User', 'globalStorage', 'state.vscdb');
}

function extractNestedBase64Strings(outerBase64) {
  if (!outerBase64 || typeof outerBase64 !== 'string') return [];
  let raw;
  try {
    raw = Buffer.from(outerBase64, 'base64');
  } catch {
    return [];
  }
  const results = [raw.toString('utf8')];
  const rawAscii = raw.toString('latin1');
  const matches = rawAscii.match(/[A-Za-z0-9+/]{16,}={0,2}/g) || [];
  for (const m of matches) {
    try {
      results.push(Buffer.from(m, 'base64').toString('utf8'));
    } catch {
      // 忽略非法片段
    }
  }
  return results;
}

function readAntigravityStateAuth(stateDbPath) {
  if (!DatabaseSync || !stateDbPath || !fs.existsSync(stateDbPath)) return null;
  let db = null;
  try {
    db = new DatabaseSync(stateDbPath, { readOnly: true });
    const oauthRow = db.prepare("SELECT value FROM ItemTable WHERE key='antigravityUnifiedStateSync.oauthToken'").get();
    const userRow = db.prepare("SELECT value FROM ItemTable WHERE key='antigravityUnifiedStateSync.userStatus'").get();

    let refreshToken = '';
    if (oauthRow && typeof oauthRow.value === 'string') {
      for (const txt of extractNestedBase64Strings(oauthRow.value)) {
        const m = txt.match(/1\/\/[A-Za-z0-9._-]+/);
        if (m) {
          refreshToken = m[0];
          break;
        }
      }
    }

    let email = '';
    if (userRow && typeof userRow.value === 'string') {
      for (const txt of extractNestedBase64Strings(userRow.value)) {
        const m = txt.match(/[a-zA-Z0-9_.+-]+@[a-zA-Z0-9-]+\.[a-zA-Z0-9-.]+/);
        if (m) {
          email = m[0];
          break;
        }
      }
    }

    if (!refreshToken) return null;
    const fingerprint = crypto.createHash('sha256').update(refreshToken).digest('hex').slice(0, 16);
    return { refreshToken, email, fingerprint };
  } catch {
    return null;
  } finally {
    try { db && db.close(); } catch {}
  }
}

function findMatchingCockpitGeminiWeekly(home = os.homedir(), existingGroups = [], nowMs = Date.now()) {
  if (!DatabaseSync || !Array.isArray(existingGroups) || existingGroups.length === 0) return null;
  const dbPath = path.join(home, '.antigravity_cockpit', 'platform-quota-history-v1.sqlite');
  if (!fs.existsSync(dbPath)) return null;

  const ref3pW = existingGroups.find(g => g.id === '3p-weekly' && g.resetTime);
  const refGem5 = existingGroups.find(g => g.isGemini && g.window === '5h' && g.resetTime);
  const ref3pResetMs = ref3pW ? Date.parse(ref3pW.resetTime) : NaN;
  const refGem5ResetMs = refGem5 ? Date.parse(refGem5.resetTime) : NaN;
  if (!Number.isFinite(ref3pResetMs) && !Number.isFinite(refGem5ResetMs)) return null;

  let db = null;
  try {
    db = new DatabaseSync(dbPath, { readOnly: true });
    const accounts = db.prepare(
      "SELECT account_id, MAX(observed_at) AS ts FROM quota_observations WHERE platform='antigravity' GROUP BY account_id ORDER BY ts DESC LIMIT 10"
    ).all();

    for (const acc of accounts) {
      if (!acc || !acc.account_id) continue;
      const observedMs = Number(acc.ts) || 0;
      // 超过 7 天的陈旧观测跳过；周限额在 reset_at 未过期前均有效，不因 6 小时未开 Cockpit 而丢失
      if (observedMs > 0 && (nowMs - observedMs) > 7 * 24 * 3600 * 1000) continue;

      const rows = db.prepare(`
        SELECT q.metric, q.remaining, q.reset_at, q.observed_at
        FROM quota_observations q
        INNER JOIN (
          SELECT metric, MAX(observed_at) AS max_ts
          FROM quota_observations
          WHERE platform='antigravity' AND account_id=?
          GROUP BY metric
        ) m ON q.metric = m.metric AND q.observed_at = m.max_ts
        WHERE q.platform='antigravity' AND q.account_id=?
          AND q.metric IN ('gemini-5h', 'gemini-weekly', '3p-weekly')
      `).all(acc.account_id, acc.account_id);

      const byMetric = new Map(rows.map(r => [String(r.metric), r]));
      const gemW = byMetric.get('gemini-weekly');
      if (!gemW) continue;
      // 若周限额重置时间已过期且观测超过 6 小时，视为已跨周，不再展示旧周数据
      const gemWResetMs = Number(gemW.reset_at) || 0;
      if (gemWResetMs > 0 && gemWResetMs <= nowMs && (nowMs - observedMs) > 6 * 3600 * 1000) continue;

      // 通过 3p-weekly 或 gemini-5h 的 reset_at 精确匹配同一账号（误差 <= 120s），绝不跨号串数据
      let matched = false;
      const row3p = byMetric.get('3p-weekly');
      if (Number.isFinite(ref3pResetMs) && row3p && Number(row3p.reset_at) > 0) {
        if (Math.abs(Number(row3p.reset_at) - ref3pResetMs) <= 120_000) matched = true;
      }
      const rowGem5 = byMetric.get('gemini-5h');
      if (!matched && Number.isFinite(refGem5ResetMs) && rowGem5 && Number(rowGem5.reset_at) > 0) {
        if (Math.abs(Number(rowGem5.reset_at) - refGem5ResetMs) <= 120_000) matched = true;
      }
      if (!matched) continue;

      const pct = Math.max(0, Math.min(100, Math.round(Number(gemW.remaining))));
      if (!Number.isFinite(pct)) continue;
      const resetIso = Number(gemW.reset_at) > 0 ? new Date(Number(gemW.reset_at)).toISOString() : null;
      return {
        id: 'gemini-weekly',
        family: 'Gemini',
        isGemini: true,
        window: 'weekly',
        windowLabel: '周限额',
        label: 'Gemini · 周限额',
        remainingPercent: pct,
        resetTime: resetIso,
        resetInText: formatResetIn(resetIso, nowMs),
        tone: quotaTone(pct)
      };
    }
    return null;
  } catch {
    return null;
  } finally {
    try { db && db.close(); } catch {}
  }
}

function readCockpitQuotaPayload(home = os.homedir(), nowMs = Date.now()) {
  if (!DatabaseSync) return null;
  const dbPath = path.join(home, '.antigravity_cockpit', 'platform-quota-history-v1.sqlite');
  if (!fs.existsSync(dbPath)) return null;
  let db = null;
  try {
    db = new DatabaseSync(dbPath, { readOnly: true });
    const latestAcc = db.prepare(
      "SELECT account_id, MAX(observed_at) AS ts FROM quota_observations WHERE platform='antigravity' GROUP BY account_id ORDER BY ts DESC LIMIT 1"
    ).get();
    if (!latestAcc || !latestAcc.account_id) return null;

    const rows = db.prepare(`
      SELECT q.metric, q.label, q.remaining, q.reset_at, q.observed_at
      FROM quota_observations q
      INNER JOIN (
        SELECT metric, MAX(observed_at) AS max_ts
        FROM quota_observations
        WHERE platform='antigravity' AND account_id=?
        GROUP BY metric
      ) m ON q.metric = m.metric AND q.observed_at = m.max_ts
      WHERE q.platform='antigravity' AND q.account_id=?
      ORDER BY q.metric
    `).all(latestAcc.account_id, latestAcc.account_id);

    if (!Array.isArray(rows) || rows.length === 0) return null;

    const bucketDefs = {
      'gemini-5h': { family: 'Gemini', isGemini: true, window: '5h', windowLabel: '5小时' },
      'gemini-weekly': { family: 'Gemini', isGemini: true, window: 'weekly', windowLabel: '周限额' },
      '3p-5h': { family: 'Claude & GPT', isGemini: false, window: '5h', windowLabel: '5小时' },
      '3p-weekly': { family: 'Claude & GPT', isGemini: false, window: 'weekly', windowLabel: '周限额' }
    };

    const groups = [];
    const geminiModels = [];
    let latestBucketObservedMs = 0;

    for (const r of rows) {
      const metric = String(r.metric || '');
      const pct = Math.max(0, Math.min(100, Math.round(Number(r.remaining))));
      if (!Number.isFinite(pct)) continue;
      const obsMs = Number(r.observed_at) || 0;
      const resetMs = Number(r.reset_at) || 0;
      const resetIso = resetMs > 0 ? new Date(resetMs).toISOString() : null;
      const resetInText = formatResetIn(resetIso, nowMs);
      const tone = quotaTone(pct);

      if (bucketDefs[metric]) {
        // 单个分组超过 6 小时未更新，或 reset_at 已过期超过 10 分钟，视为历史陈旧数据
        if (obsMs > 0 && (nowMs - obsMs) > 6 * 3600 * 1000) continue;
        if (resetMs > 0 && (nowMs - resetMs) > 10 * 60 * 1000) continue;
        if (obsMs > latestBucketObservedMs) latestBucketObservedMs = obsMs;
        const def = bucketDefs[metric];
        groups.push({
          id: metric,
          family: def.family,
          isGemini: def.isGemini,
          window: def.window,
          windowLabel: def.windowLabel,
          label: `${def.family} · ${def.windowLabel}`,
          remainingPercent: pct,
          resetTime: resetIso,
          resetInText,
          tone
        });
      } else if (/^gemini-/i.test(metric)) {
        geminiModels.push({
          id: metric,
          name: String(r.label || metric),
          remainingPercent: pct,
          resetTime: resetIso,
          resetInText,
          tone
        });
      }
    }

    if (groups.length === 0) return null;

    geminiModels.sort((a, b) => a.remainingPercent - b.remainingPercent || a.name.localeCompare(b.name));
    const order = ['gemini-5h', 'gemini-weekly', '3p-5h', '3p-weekly'];
    groups.sort((a, b) => order.indexOf(a.id) - order.indexOf(b.id));

    const geminiGroups = groups.filter(g => g.isGemini);
    let geminiSummary = null;
    if (geminiGroups.length > 0) {
      const lowest = [...geminiGroups].sort((a, b) => a.remainingPercent - b.remainingPercent)[0];
      geminiSummary = {
        remainingPercent: lowest.remainingPercent,
        resetTime: lowest.resetTime,
        resetInText: lowest.resetInText,
        tone: lowest.tone,
        label: lowest.label,
        modelsCount: geminiModels.length
      };
    }

    return {
      ok: true,
      source: 'cockpit-sqlite',
      updatedAt: new Date(latestBucketObservedMs || nowMs).toISOString(),
      gemini: geminiSummary,
      groups,
      geminiModels: geminiModels.slice(0, 8),
      error: null
    };
  } catch {
    return null;
  } finally {
    try { db && db.close(); } catch {}
  }
}

function createQuotaService(options = {}) {
  const fetchImpl = options.fetchImpl || globalThis.fetch;
  const home = options.homeDir || os.homedir();
  const disabled = Boolean(options.disabled);
  const cacheTtlMs = Number(options.cacheTtlMs) > 0 ? Number(options.cacheTtlMs) : CACHE_TTL_MS;
  const stateDbPath = options.stateDbPath !== undefined
    ? options.stateDbPath
    : (!Array.isArray(options.tokenPaths) ? resolveAntigravityStateDbPath(home) : null);

  let tokenCache = null; // { cacheKey, accessToken, expiresAtMs }
  let quotaCache = null; // { fetchedAtMs, stateFingerprint, data }
  let inflight = null;

  function resolveTokenPath() {
    if (Array.isArray(options.tokenPaths)) {
      return options.tokenPaths.find(p => p && fs.existsSync(p)) || null;
    }
    const list = discoverDefaultTokenPaths(home);
    return list[0] || null;
  }

  function resolveOAuthCredentials() {
    const tokenPath = resolveTokenPath();
    if (!tokenPath) return null;
    const acpTok = readTokenFile(tokenPath);
    const stateAuth = stateDbPath ? readAntigravityStateAuth(stateDbPath) : null;
    if (stateAuth && stateAuth.refreshToken) {
      return {
        cacheKey: `state-vscdb:${stateAuth.email || 'unknown'}:${stateAuth.fingerprint}`,
        source: 'antigravity-state-vscdb',
        accountEmail: stateAuth.email || null,
        clientId: acpTok.clientId,
        clientSecret: acpTok.clientSecret,
        refreshToken: stateAuth.refreshToken,
        projectId: ''
      };
    }
    const fp = crypto.createHash('sha256').update(acpTok.refreshToken).digest('hex').slice(0, 16);
    return {
      cacheKey: `acp-token:${tokenPath}:${fp}`,
      source: 'acp-token',
      accountEmail: null,
      clientId: acpTok.clientId,
      clientSecret: acpTok.clientSecret,
      refreshToken: acpTok.refreshToken,
      projectId: acpTok.projectId
    };
  }

  async function getAccessToken(creds) {
    const nowMs = Date.now();
    if (tokenCache && tokenCache.cacheKey === creds.cacheKey && tokenCache.expiresAtMs > nowMs + TOKEN_REFRESH_BUFFER_MS) {
      return tokenCache.accessToken;
    }
    const body = new URLSearchParams({
      client_id: creds.clientId,
      client_secret: creds.clientSecret,
      refresh_token: creds.refreshToken,
      grant_type: 'refresh_token'
    });
    const res = await fetchImpl('https://oauth2.googleapis.com/token', {
      method: 'POST',
      body,
      signal: AbortSignal.timeout(8000)
    });
    if (!res.ok) {
      throw new Error(`OAuth 刷新失败 (${res.status})`);
    }
    const json = await res.json();
    if (!json || !json.access_token) {
      throw new Error('OAuth 未返回 access_token');
    }
    const expiresInSec = Number(json.expires_in) || 3600;
    tokenCache = {
      cacheKey: creds.cacheKey,
      accessToken: json.access_token,
      expiresAtMs: nowMs + expiresInSec * 1000
    };
    return json.access_token;
  }

  async function postInternal(accessToken, projectId, operation) {
    const headers = {
      Authorization: `Bearer ${accessToken}`,
      'Content-Type': 'application/json',
      'User-Agent': `antigravity/2.36.0 ${process.platform}/${process.arch}`
    };
    const payload = JSON.stringify(projectId ? { project: projectId } : {});
    for (const ep of ENDPOINTS) {
      try {
        const res = await fetchImpl(`${ep}/v1internal:${operation}`, {
          method: 'POST',
          headers,
          body: payload,
          signal: AbortSignal.timeout(8000)
        });
        if (res.ok) {
          return await res.json();
        }
      } catch {
        // 尝试下一个端点
      }
    }
    return null;
  }

  async function refresh(force = false) {
    if (disabled || typeof fetchImpl !== 'function') {
      return {
        ok: false,
        updatedAt: new Date().toISOString(),
        gemini: null,
        groups: [],
        geminiModels: [],
        error: '限额查询已禁用'
      };
    }
    const nowMs = Date.now();
    const stateAuthNow = stateDbPath ? readAntigravityStateAuth(stateDbPath) : null;
    const currentFingerprint = stateAuthNow ? `${stateAuthNow.email || ''}:${stateAuthNow.fingerprint}` : '';
    const accountChanged = Boolean(currentFingerprint) && currentFingerprint !== (quotaCache?.stateFingerprint || '');
    if (accountChanged) {
      tokenCache = null;
      quotaCache = null;
    }

    if (!force && !accountChanged && quotaCache && (nowMs - quotaCache.fetchedAtMs) < cacheTtlMs) {
      return quotaCache.data;
    }

    if (inflight && !accountChanged) return inflight;

    const req = (async () => {
      try {
        const creds = resolveOAuthCredentials();
        if (creds) {
          const accessToken = await getAccessToken(creds);
          const [summaryJson, modelsJson] = await Promise.all([
            postInternal(accessToken, creds.projectId, 'retrieveUserQuotaSummary'),
            postInternal(accessToken, creds.projectId, 'fetchAvailableModels')
          ]);
          const data = buildQuotaPayload(summaryJson, modelsJson, Date.now());
          if (data && data.ok) {
            const hasGemWeekly = (data.groups || []).some(g => g.isGemini && g.window === 'weekly');
            if (!hasGemWeekly && !Array.isArray(options.tokenPaths)) {
              const matchedWeekly = findMatchingCockpitGeminiWeekly(home, data.groups, Date.now());
              if (matchedWeekly) {
                const gem5Idx = data.groups.findIndex(g => g.isGemini && g.window === '5h');
                if (gem5Idx >= 0) data.groups.splice(gem5Idx + 1, 0, matchedWeekly);
                else data.groups.unshift(matchedWeekly);
                const geminiGroups = data.groups.filter(g => g.isGemini);
                if (geminiGroups.length > 0) {
                  const lowest = [...geminiGroups].sort((a, b) => a.remainingPercent - b.remainingPercent)[0];
                  data.gemini = {
                    remainingPercent: lowest.remainingPercent,
                    resetTime: lowest.resetTime,
                    resetInText: lowest.resetInText,
                    tone: lowest.tone,
                    label: lowest.label,
                    modelsCount: (data.geminiModels || []).length
                  };
                }
              }
            }
            data.source = creds.source;
            if (creds.accountEmail) data.accountEmail = creds.accountEmail;
            quotaCache = { fetchedAtMs: Date.now(), stateFingerprint: currentFingerprint, data };
            return data;
          }
        }

        // OAuth 不可用时再降级尝试本地 Cockpit 实时只读库（仅接受未过期的有效分组）
        if (!Array.isArray(options.tokenPaths)) {
          const cockpitData = readCockpitQuotaPayload(home, Date.now());
          if (cockpitData && cockpitData.ok) {
            quotaCache = { fetchedAtMs: Date.now(), stateFingerprint: currentFingerprint, data: cockpitData };
            return cockpitData;
          }
        }

        const data = {
          ok: false,
          updatedAt: new Date().toISOString(),
          gemini: null,
          groups: [],
          geminiModels: [],
          error: creds ? '未获取到有效额度数据' : '未找到 OAuth 登录凭据（请先用 Google 登录 Antigravity）'
        };
        quotaCache = { fetchedAtMs: Date.now(), stateFingerprint: currentFingerprint, data };
        return data;
      } catch (err) {
        if (!Array.isArray(options.tokenPaths)) {
          const cockpitData = readCockpitQuotaPayload(home, Date.now());
          if (cockpitData && cockpitData.ok) {
            quotaCache = { fetchedAtMs: Date.now(), stateFingerprint: currentFingerprint, data: cockpitData };
            return cockpitData;
          }
        }
        const data = {
          ok: false,
          updatedAt: new Date().toISOString(),
          gemini: quotaCache?.data?.gemini || null,
          groups: quotaCache?.data?.groups || [],
          geminiModels: quotaCache?.data?.geminiModels || [],
          error: err?.message || '获取限额失败'
        };
        quotaCache = { fetchedAtMs: Date.now() - cacheTtlMs + 15_000, stateFingerprint: currentFingerprint, data };
        return data;
      }
    })();
    inflight = req;
    req.finally(() => {
      if (inflight === req) inflight = null;
    });

    return req;
  }

  function getCachedOrTriggerRefresh() {
    if (disabled) return null;
    const nowMs = Date.now();
    const stateAuthNow = stateDbPath ? readAntigravityStateAuth(stateDbPath) : null;
    const currentFingerprint = stateAuthNow ? `${stateAuthNow.email || ''}:${stateAuthNow.fingerprint}` : '';
    const accountChanged = Boolean(currentFingerprint) && currentFingerprint !== (quotaCache?.stateFingerprint || '');
    if (accountChanged || !quotaCache || (nowMs - quotaCache.fetchedAtMs) >= cacheTtlMs) {
      void refresh(accountChanged);
    }
    return quotaCache ? quotaCache.data : {
      ok: false,
      loading: true,
      updatedAt: null,
      gemini: null,
      groups: [],
      geminiModels: [],
      error: null
    };
  }

  return {
    refresh,
    getCachedOrTriggerRefresh
  };
}

module.exports = {
  createQuotaService,
  buildQuotaPayload,
  formatResetIn,
  discoverDefaultTokenPaths,
  resolveAntigravityStateDbPath,
  readAntigravityStateAuth
};
