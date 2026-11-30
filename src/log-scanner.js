'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const pricing = require('./pricing-engine');
const { loadUsageIndex, aggregateUsage, preciseBuckets } = require('./sqlite-usage');
const sharedLedger = require('./shared-ledger');

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const MODEL_CHANGE_REGEX = /Model Selection`?\s+(?:from\s+[^`]+?\s+)?to\s+`?([^.`<\n]+)`?/i;
const USER_REQUEST_REGEX = /<USER_REQUEST>([\s\S]*?)<\/USER_REQUEST>/i;
const TOOL_CREATED_AT_REGEX = /^Created At:\s*([^\r\n]+)/m;

function extractTimestampMs(row, fallbackMs) {
  const raw = row?.created_at || row?.timestamp || row?.metadata?.createdAt;
  if (raw) {
    const t = Date.parse(raw);
    if (!Number.isNaN(t) && t > 0) return t;
  }
  return fallbackMs;
}

function extractToolStartMs(nextEntry) {
  if (!nextEntry || !nextEntry.obj) return null;
  const content = nextEntry.obj.content;
  if (typeof content === 'string') {
    const m = content.match(TOOL_CREATED_AT_REGEX);
    if (m && m[1]) {
      const parsed = Date.parse(m[1].trim());
      if (!Number.isNaN(parsed) && parsed > 0) return parsed;
    }
  }
  return nextEntry.tsMs;
}

function parseDurationSeconds(val) {
  if (typeof val === 'number' && Number.isFinite(val) && val > 0) return val;
  if (typeof val === 'string') {
    const m = val.trim().match(/^([0-9]+(?:\.[0-9]+)?)s?$/i);
    if (m) return Number(m[1]);
  }
  return null;
}

function cleanUserTitle(raw) {
  const oneLine = String(raw || '')
    .replace(/\[Attachment:[^\]]*\]/gi, '')
    .replace(/\s+/g, ' ')
    .trim();
  if (!oneLine) return '';
  return oneLine.length > 26 ? `${oneLine.slice(0, 26)}…` : oneLine;
}

function ensureBaselineState(stateFilePath, legacyPluginStatePath) {
  try {
    if (fs.existsSync(stateFilePath)) {
      const parsed = JSON.parse(fs.readFileSync(stateFilePath, 'utf8'));
      if (parsed && typeof parsed.sinceIso === 'string' && !Number.isNaN(Date.parse(parsed.sinceIso))) {
        return parsed;
      }
    }
    if (legacyPluginStatePath && fs.existsSync(legacyPluginStatePath)) {
      const legacy = JSON.parse(fs.readFileSync(legacyPluginStatePath, 'utf8'));
      const legacyIso = legacy?.sinceIso || legacy?.sinceUtc || legacy?.since_utc;
      if (typeof legacyIso === 'string' && !Number.isNaN(Date.parse(legacyIso))) {
        const next = { sinceIso: legacyIso, fxCny: legacy.fxCny || pricing.DEFAULT_FX_CNY };
        fs.mkdirSync(path.dirname(stateFilePath), { recursive: true });
        fs.writeFileSync(stateFilePath, JSON.stringify(next, null, 2));
        return next;
      }
    }
  } catch {
    // 忽略损坏配置，自动重建
  }
  const fresh = { sinceIso: new Date().toISOString(), fxCny: pricing.DEFAULT_FX_CNY };
  try {
    fs.mkdirSync(path.dirname(stateFilePath), { recursive: true });
    fs.writeFileSync(stateFilePath, JSON.stringify(fresh, null, 2));
  } catch {
    // 只读环境降级为内存态
  }
  return fresh;
}

function parseConversationLog(filePath, convId, mtimeMs) {
  const rawText = fs.readFileSync(filePath, 'utf8');
  const lines = rawText.split('\n');
  const rawEntries = [];
  let activeModelName = 'Gemini 4 Carbon';
  let firstTitle = '';
  let userTurns = 0;
  let lastRealActivityMs = 0;
  let lastUserExplicitMs = 0;

  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    let obj;
    try {
      obj = JSON.parse(trimmed);
    } catch {
      continue;
    }

    const isSystemMsg = obj.source === 'SYSTEM';
    const tsMs = extractTimestampMs(obj, mtimeMs);

    if (typeof obj.content === 'string') {
      if (obj.content.includes('Model Selection')) {
        const m = obj.content.match(MODEL_CHANGE_REGEX);
        if (m && m[1]) activeModelName = m[1].trim();
      }
      if (obj.type === 'USER_INPUT' && !isSystemMsg) {
        userTurns += 1;
        if (obj.source === 'USER_EXPLICIT' || obj.content.includes('<USER_REQUEST>')) {
          if (tsMs > lastUserExplicitMs) lastUserExplicitMs = tsMs;
        }
        if (!firstTitle) {
          const innerReqMatch = obj.content.match(/<user_request>([\s\S]*?)<\/user_request>/);
          const reqMatch = innerReqMatch || obj.content.match(USER_REQUEST_REGEX);
          const candidate = cleanUserTitle(reqMatch ? reqMatch[1] : obj.content);
          if (candidate) firstTitle = candidate;
        }
      }
    }

    const directModel = obj.model || obj.model_name || obj.metadata?.model;
    if (typeof directModel === 'string' && directModel.trim()) {
      activeModelName = directModel.trim();
    }

    if (!isSystemMsg && (obj.type === 'PLANNER_RESPONSE' || obj.type === 'USER_INPUT')) {
      if (tsMs > lastRealActivityMs) lastRealActivityMs = tsMs;
    }

    rawEntries.push({
      obj,
      tsMs,
      isSystemMsg,
      modelAtStep: activeModelName
    });
  }

  const plannerSteps = [];
  let sumInput = 0;
  let sumCache = 0;
  let sumOutput = 0;
  let sumUSD = 0;
  let sumUSDToday = 0;
  const todayStr = pricing.formatLocalDate(new Date());

  for (let i = 0; i < rawEntries.length; i++) {
    const { obj, tsMs, modelAtStep } = rawEntries[i];
    const inTok = Math.max(0, Number(obj.input_tokens ?? obj.usage?.inputTokens ?? 0) || 0);
    const caTok = Math.max(0, Number(obj.cache_read_tokens ?? obj.usage?.cacheReadTokens ?? 0) || 0);
    const outTok = Math.max(0, Number(obj.output_tokens ?? obj.usage?.outputTokens ?? 0) || 0);
    const isPlanner = obj.type === 'PLANNER_RESPONSE' || (inTok + caTok + outTok > 0);
    if (!isPlanner || (inTok + caTok + outTok <= 0)) continue;

    // 精确耗时计算：
    // 1) 若日志存在显式流式耗时字段则直接使用；
    // 2) 否则读取紧邻下一步非 SYSTEM、非人工提问事件，并优先取工具 Created At（剔除长命令自身执行耗时）
    const explicitStreamSec = parseDurationSeconds(obj.streaming_duration ?? obj.streamingDuration);
    const explicitTtftSec = parseDurationSeconds(obj.time_to_first_token ?? obj.timeToFirstToken);
    let durationSec = explicitStreamSec != null ? explicitStreamSec + (explicitTtftSec || 0) : null;

    const nextEntry = i + 1 < rawEntries.length ? rawEntries[i + 1] : null;
    if (
      durationSec == null
      && nextEntry
      && !nextEntry.isSystemMsg
      && nextEntry.obj?.type !== 'USER_INPUT'
    ) {
      const endMs = extractToolStartMs(nextEntry);
      if (endMs != null) {
        const deltaSec = (endMs - tsMs) / 1000;
        if (deltaSec >= 0.4 && deltaSec <= 240) {
          durationSec = Number(deltaSec.toFixed(1));
        }
      }
    }

    let tokensPerSec = null;
    if (outTok > 0 && durationSec != null && durationSec >= 0.4) {
      const rate = outTok / durationSec;
      if (rate >= 1 && rate <= 600) {
        tokensPerSec = Number(rate.toFixed(1));
      }
    }

    const spec = pricing.resolveModelSpec(modelAtStep);
    const stepCost = pricing.calcStepCost(
      { inputTokens: inTok, cacheReadTokens: caTok, outputTokens: outTok },
      modelAtStep
    );
    sumInput += inTok;
    sumCache += caTok;
    sumOutput += outTok;
    sumUSD += stepCost.totalUSD;
    if (pricing.formatLocalDate(new Date(tsMs)) === todayStr) {
      sumUSDToday += stepCost.totalUSD;
    }

    plannerSteps.push({
      convId,
      tsMs,
      dateStr: pricing.formatLocalDate(new Date(tsMs)),
      modelKey: spec.key,
      modelLabel: spec.displayLabel,
      contextLimit: spec.contextLimit,
      physicalLimit: spec.physicalLimit || spec.contextLimit,
      inputTokens: inTok,
      cacheTokens: caTok,
      outputTokens: outTok,
      durationSec: durationSec != null ? Number(durationSec.toFixed(1)) : null,
      ttftSec: explicitTtftSec != null ? Number(explicitTtftSec.toFixed(1)) : null,
      tokensPerSec
    });
  }

  const promptSum = sumInput + sumCache;
  return {
    convId,
    title: firstTitle || `会话 ${convId.slice(0, 8)}`,
    mtimeMs,
    lastUserExplicitMs,
    lastRealActivityMs: lastRealActivityMs || mtimeMs,
    latestModel: activeModelName,
    steps: plannerSteps,
    sessionTotals: {
      turns: userTurns,
      calls: plannerSteps.length,
      inputTokens: sumInput,
      cacheTokens: sumCache,
      cacheHitRate: promptSum > 0 ? Number(((sumCache / promptSum) * 100).toFixed(1)) : 0,
      outputTokens: sumOutput,
      totalUSD: Math.round(sumUSD * 10000) / 10000,
      todayUSD: Math.round(sumUSDToday * 10000) / 10000
    }
  };
}

function eventsToBuckets(events, convIdFilter) {
  const buckets = {};
  const want = convIdFilter ? String(convIdFilter).trim().toLowerCase() : '';
  for (const ev of events || []) {
    if (ev.estimated) continue;
    if (want && String(ev.convId || '').trim().toLowerCase() !== want) continue;
    addStepIntoBuckets(buckets, {
      convId: ev.convId,
      dateStr: ev.date,
      modelKey: ev.model,
      modelLabel: ev.model,
      inputTokens: ev.input,
      cacheTokens: ev.cacheRead,
      outputTokens: (ev.thinking || 0) + (ev.output || 0)
    });
  }
  return buckets;
}

function mergePreciseSessionTotals(sessionView, usageIndex, convId, todayDate, fxCny) {
  if (!usageIndex || !convId || !sessionView) return sessionView;
  const opts = { todayDate, fxCny, convId };
  const todayP = aggregateUsage(usageIndex, { ...opts, range: 'today' });
  const allP = aggregateUsage(usageIndex, { ...opts, range: 'all' });
  if (!allP && !todayP) return sessionView;
  const base = sessionView.sessionTotals || {};
  const prompt = (allP?.inputTokens || 0) + (allP?.cacheReadTokens || 0);
  sessionView.sessionTotals = {
    turns: base.turns,
    calls: allP?.responses ?? base.calls,
    inputTokens: allP?.inputTokens ?? base.inputTokens,
    cacheTokens: allP?.cacheReadTokens ?? base.cacheTokens,
    cacheHitRate:
      prompt > 0
        ? Number((((allP?.cacheReadTokens || 0) / prompt) * 100).toFixed(1))
        : base.cacheHitRate,
    outputTokens: (allP?.thinkingTokens || 0) + (allP?.outputTokens || 0) || base.outputTokens,
    totalUSD: pricing.roundMoney(allP?.cost?.totalUSD ?? base.totalUSD),
    todayUSD: pricing.roundMoney(todayP?.cost?.totalUSD ?? 0),
    fromPrecise: true
  };
  return sessionView;
}

function addStepIntoBuckets(bucketsMap, step) {
  let day = bucketsMap[step.dateStr];
  if (!day) {
    day = {
      input: 0,
      cache: 0,
      output: 0,
      steps: 0,
      sessions: new Set(),
      models: {}
    };
    bucketsMap[step.dateStr] = day;
  }
  day.input += step.inputTokens;
  day.cache += step.cacheTokens;
  day.output += step.outputTokens;
  day.steps += 1;
  day.sessions.add(step.convId);

  const modelId = step.modelLabel || step.modelKey;
  let m = day.models[modelId];
  if (!m) {
    m = { label: modelId, input: 0, cache: 0, output: 0, steps: 0 };
    day.models[modelId] = m;
  }
  m.input += step.inputTokens;
  m.cache += step.cacheTokens;
  m.output += step.outputTokens;
  m.steps += 1;
}

function buildActiveSessionView(parsedConv) {
  if (!parsedConv || parsedConv.steps.length === 0) {
    return {
      conversationId: parsedConv?.convId || null,
      title: parsedConv?.title || '暂无活跃会话',
      modelLabel: parsedConv?.latestModel || 'Gemini 4 Carbon',
      contextUsed: 0,
      contextLimit: 512_000,
      physicalLimit: 1_048_576,
      remainingTokens: 512_000,
      usedPercent: 0,
      remainingPercent: 100,
      stepCacheHitRate: 0,
      healthTone: 'good',
      healthLabel: '空闲',
      healthNote: '等待当前会话产生首次模型请求…',
      sessionTotals: {
        turns: 0,
        calls: 0,
        inputTokens: 0,
        cacheTokens: 0,
        cacheHitRate: 0,
        outputTokens: 0,
        totalUSD: 0,
        todayUSD: 0
      },
      speed: {
        tokensPerSec: null,
        durationSec: null,
        ttftSec: null,
        outputTokens: 0,
        latestOutputTokens: 0,
        tone: 'muted',
        badgeLabel: '待生成',
        note: '等待首次模型输出后自动计算生成速度与耗时…'
      }
    };
  }

  const last = parsedConv.steps[parsedConv.steps.length - 1];
  const lastWithSpeed = [...parsedConv.steps].reverse().find(s => s.tokensPerSec != null) || null;

  const contextUsed = last.inputTokens + last.cacheTokens;
  const contextLimit = last.contextLimit || 512_000;
  const physicalLimit = last.physicalLimit || contextLimit;
  const remainingTokens = Math.max(0, contextLimit - contextUsed);
  const usedPercent = Number(Math.min(100, (contextUsed / contextLimit) * 100).toFixed(1));
  const remainingPercent = Number(Math.max(0, 100 - usedPercent).toFixed(1));
  const stepCacheHitRate = contextUsed > 0 ? Number(((last.cacheTokens / contextUsed) * 100).toFixed(1)) : 0;

  let healthTone = 'good';
  let healthLabel = '正常';
  let healthNote = `✓ 距 512K 自动压缩水位线余 ${(remainingTokens / 1000).toFixed(1)}K (${remainingPercent}%)，可顺畅继续对话。`;
  if (usedPercent >= 88) {
    healthTone = 'danger';
    healthLabel = '临近压缩';
    healthNote = `⚠ 已达压缩水位线 ${usedPercent}%（距触发自动摘要仅余 ${(remainingTokens / 1000).toFixed(1)}K），建议主动 /compact 或新开会话。`;
  } else if (usedPercent >= 72) {
    healthTone = 'warn';
    healthLabel = '偏高';
    healthNote = `提示：已达压缩水位线 ${usedPercent}%（余 ${(remainingTokens / 1000).toFixed(1)}K），长任务注意适时收敛上下文。`;
  }

  let speedObj;
  if (lastWithSpeed && lastWithSpeed.tokensPerSec != null) {
    const tps = lastWithSpeed.tokensPerSec;
    let tone = 'good';
    let badgeLabel = '流畅';
    let descWord = '端到端流畅';
    if (tps >= 75) {
      tone = 'good';
      badgeLabel = '极速';
      descWord = '端到端高速';
    } else if (tps >= 32) {
      tone = 'good';
      badgeLabel = '流畅';
      descWord = '端到端流畅';
    } else if (tps >= 14) {
      tone = 'warn';
      badgeLabel = '良好';
      descWord = '端到端平稳';
    } else {
      tone = 'danger';
      badgeLabel = '偏慢';
      descWord = '端到端偏慢';
    }
    const isLatestStepMeasured = lastWithSpeed === last;
    const durText = lastWithSpeed.durationSec != null ? `耗时 ${lastWithSpeed.durationSec}s ` : '';
    const tailSuffix = isLatestStepMeasured
      ? `内生成 ${lastWithSpeed.outputTokens.toLocaleString()} tok`
      : `测得 · 最新回复 ${last.outputTokens.toLocaleString()} tok`;
    speedObj = {
      tokensPerSec: tps,
      durationSec: lastWithSpeed.durationSec,
      ttftSec: lastWithSpeed.ttftSec,
      outputTokens: last.outputTokens,
      latestOutputTokens: last.outputTokens,
      tone,
      badgeLabel,
      note: `✓ ${descWord} (${tps} tok/s，含首字等待)，${durText}${tailSuffix}（${last.modelLabel}）。`
    };
  } else {
    speedObj = {
      tokensPerSec: null,
      durationSec: last.durationSec,
      ttftSec: last.ttftSec,
      outputTokens: last.outputTokens,
      latestOutputTokens: last.outputTokens,
      tone: 'muted',
      badgeLabel: '已记录',
      note: `本步输出 ${last.outputTokens.toLocaleString()} tok（${last.modelLabel}），磁盘日志未含单步流式时间戳。`
    };
  }

  return {
    conversationId: parsedConv.convId,
    title: parsedConv.title,
    source: parsedConv.source || 'Antigravity',
    sourceTag: parsedConv.sourceTag || 'AG',
    modelLabel: last.modelLabel,
    contextUsed,
    contextLimit,
    physicalLimit,
    remainingTokens,
    usedPercent,
    remainingPercent,
    stepCacheHitRate,
    healthTone,
    healthLabel,
    healthNote,
    sessionTotals: parsedConv.sessionTotals,
    speed: speedObj
  };
}

function discoverDefaultBrainSources(home) {
  const sources = [
    { dir: path.join(home, '.gemini', 'antigravity', 'brain'), source: 'Antigravity', sourceTag: 'AG' }
  ];
  const t3Root = path.join(home, '.t3', 'userdata', 'providers', 'antigravity');
  try {
    if (fs.existsSync(t3Root)) {
      for (const ent of fs.readdirSync(t3Root, { withFileTypes: true })) {
        if (!ent.isDirectory()) continue;
        const brainDir = path.join(t3Root, ent.name, 'antigravity-acp', 'brain');
        if (fs.existsSync(brainDir)) {
          sources.push({ dir: brainDir, source: 'T3 Code', sourceTag: 'T3' });
        }
      }
    }
  } catch {
    // 忽略目录访问异常
  }
  return sources;
}

function createLogScanner(options = {}) {
  const home = os.homedir();
  const explicitBrainRoot = options.brainRootDir || null;
  const explicitBrainSources = Array.isArray(options.brainSources) ? options.brainSources : null;
  const conversationsDir = options.conversationsDir !== undefined
    ? options.conversationsDir
    : (options.brainRootDir ? null : path.join(home, '.gemini', 'antigravity', 'conversations'));
  const stateFilePath = options.stateFilePath || path.join(home, '.antigravity-token-bar', 'state.json');
  const legacyStatePath = path.join(home, '.gemini', 'config', 'plugin-data', 'token-meter', 'standalone-state.json');

  let state = ensureBaselineState(stateFilePath, options.stateFilePath ? null : legacyStatePath);
  const fileCache = new Map();

  function listConversationTranscripts() {
    const sources = explicitBrainSources
      ? explicitBrainSources
      : explicitBrainRoot
        ? [{ dir: explicitBrainRoot, source: 'Antigravity', sourceTag: 'AG' }]
        : discoverDefaultBrainSources(home);

    const results = [];
    const seenConvPaths = new Set();
    for (const src of sources) {
      if (!src || !src.dir || !fs.existsSync(src.dir)) continue;
      let entries = [];
      try {
        entries = fs.readdirSync(src.dir, { withFileTypes: true });
      } catch {
        continue;
      }
      for (const ent of entries) {
        if (!ent.isDirectory() || !UUID_PATTERN.test(ent.name)) continue;
        const logPath = path.join(src.dir, ent.name, '.system_generated', 'logs', 'transcript.jsonl');
        if (seenConvPaths.has(logPath)) continue;
        try {
          const st = fs.statSync(logPath);
          if (st.isFile() && st.size > 0) {
            seenConvPaths.add(logPath);
            results.push({
              convId: ent.name,
              logPath,
              mtimeMs: st.mtimeMs,
              size: st.size,
              source: src.source || 'Antigravity',
              sourceTag: src.sourceTag || 'AG'
            });
          }
        } catch {
          // 忽略无日志目录
        }
      }
    }
    return results;
  }

  function getSnapshot(query = {}) {
    const files = listConversationTranscripts();
    const sinceMs = Date.parse(state.sinceIso) || 0;
    const fxCny = Number(state.fxCny) > 0 ? Number(state.fxCny) : pricing.DEFAULT_FX_CNY;

    const fullBuckets = {};
    const freshBuckets = {};
    const parsedList = [];

    for (const f of files) {
      const cached = fileCache.get(f.logPath);
      let parsed;
      if (cached && cached.mtimeMs === f.mtimeMs && cached.size === f.size) {
        parsed = cached.parsed;
      } else {
        try {
          parsed = parseConversationLog(f.logPath, f.convId, f.mtimeMs);
          parsed.source = f.source || 'Antigravity';
          parsed.sourceTag = f.sourceTag || 'AG';
          fileCache.set(f.logPath, { mtimeMs: f.mtimeMs, size: f.size, parsed });
        } catch {
          continue;
        }
      }
      if (parsed.steps.length > 0) {
        parsedList.push(parsed);
      }

      for (const step of parsed.steps) {
        addStepIntoBuckets(fullBuckets, step);
        if (step.tsMs >= sinceMs) {
          addStepIntoBuckets(freshBuckets, step);
        }
      }
    }

    // 优先按用户最近亲自发送消息的时间排序（保证锁定用户当前正在交互的窗口，不被后台自动循环跑工具的其他 Agent 抢焦点）
    parsedList.sort((a, b) => (b.lastUserExplicitMs - a.lastUserExplicitMs) || (b.lastRealActivityMs - a.lastRealActivityMs));

    const requestedConvId = typeof query.convId === 'string' && query.convId.trim() ? query.convId.trim() : null;
    const normConvId = (id) => String(id || '').trim().toLowerCase();
    let targetParsed = null;
    if (requestedConvId) {
      const hit = parsedList.find((p) => normConvId(p.convId) === normConvId(requestedConvId));
      targetParsed = hit || {
        convId: requestedConvId,
        title: `会话 ${requestedConvId.slice(0, 8)}`,
        steps: [],
        latestModel: 'Gemini 4 Carbon'
      };
    } else {
      targetParsed = parsedList[0] || null;
    }

    const recentSessions = parsedList.slice(0, 12).map(p => {
      const last = p.steps[p.steps.length - 1];
      const used = last ? (last.inputTokens + last.cacheTokens) : 0;
      const lim = last?.contextLimit || 512_000;
      const pct = Math.min(100, Math.round((used / lim) * 100));
      return {
        conversationId: p.convId,
        title: p.title,
        source: p.source || 'Antigravity',
        sourceTag: p.sourceTag || 'AG',
        modelLabel: last?.modelLabel || p.latestModel,
        contextUsed: used,
        contextLimit: lim,
        usedPercent: pct,
        calls: p.steps.length,
        updatedAtMs: p.lastRealActivityMs
      };
    });

    let activeBuckets = {};
    const activeConvId = targetParsed?.convId || null;

    const todayDate = pricing.formatLocalDate(new Date());
    const sinceLocalStr = pricing.formatLocalDate(new Date(sinceMs || Date.now()));
    const localUsageIndex = conversationsDir
      ? loadUsageIndex(conversationsDir, { fresh: String(query.fresh || '') === '1' })
      : null;

    // 方案 B：自动将本机聚合结果幂等写入 vault 共享目录，并合并所有机器的分片
    const sharedCfg = options.sharedLedgerDir !== undefined
      ? { ledgerDir: options.sharedLedgerDir, machineId: options.machineId || 'local' }
      : sharedLedger.detectVaultAndMachine();
    let usageIndex = localUsageIndex;
    if (sharedCfg.ledgerDir && localUsageIndex) {
      try {
        sharedLedger.exportLocalUsageToShared(localUsageIndex, sharedCfg);
      } catch {
        // 写入共享目录失败不影响看板展示
      }
      usageIndex = sharedLedger.loadMergedUsageIndex(localUsageIndex, sharedCfg);
    }

    const machineFilter = query.machine || '';
    const workspaceFilter = query.workspace || '';
    const modelFilter = query.model || '';
    const categoryFilter = query.category || '';
    const precise = usageIndex
      ? preciseBuckets(usageIndex, todayDate, {
          machine: machineFilter,
          workspace: workspaceFilter,
          model: modelFilter,
          category: categoryFilter,
          fxCny
        })
      : null;

    if (usageIndex && activeConvId) {
      activeBuckets = eventsToBuckets(usageIndex.events, activeConvId);
    } else if (targetParsed) {
      for (const step of targetParsed.steps) addStepIntoBuckets(activeBuckets, step);
    }

    const activePreciseLedger =
      usageIndex && activeConvId
        ? {
            today: aggregateUsage(usageIndex, { todayDate, range: 'today', convId: activeConvId, machine: machineFilter, fxCny }),
            month: aggregateUsage(usageIndex, { todayDate, range: 'month', convId: activeConvId, machine: machineFilter, fxCny }),
            year: aggregateUsage(usageIndex, { todayDate, range: 'year', convId: activeConvId, machine: machineFilter, fxCny }),
            allTime: aggregateUsage(usageIndex, { todayDate, range: 'all', convId: activeConvId, machine: machineFilter, fxCny })
          }
        : null;

    const activePreciseView =
      usageIndex && activeConvId
        ? aggregateUsage(usageIndex, {
            todayDate,
            range: query.range || 'today',
            grain: query.grain || 'day',
            model: query.model || '',
            workspace: query.workspace || '',
            category: query.category || '',
            convId: activeConvId,
            machine: machineFilter,
            fxCny
          })
        : null;

    const activeSession = mergePreciseSessionTotals(
      buildActiveSessionView(targetParsed),
      usageIndex,
      activeConvId,
      todayDate,
      fxCny
    );

    return {
      ok: true,
      scannedAt: new Date().toISOString(),
      sinceIso: state.sinceIso,
      sinceLocalLabel: new Date(sinceMs || Date.now()).toLocaleString('zh-CN', { hour12: false }),
      fxCny,
      selectedConvId: requestedConvId || null,
      recentSessions,
      activeSession,
      activePreciseView,
      activePreciseLedger,
      activeLedger: pricing.summarizeBuckets(activeBuckets, { todayDate, fxCny }),
      activeHeatmap: pricing.buildHeatmapGrid(activeBuckets, { endDate: todayDate, weeks: 52, fxCny }),
      freshLedger: pricing.summarizeBuckets(freshBuckets, { todayDate, fxCny }),
      fullLedger: pricing.summarizeBuckets(fullBuckets, { todayDate, fxCny }),
      freshHeatmap: pricing.buildHeatmapGrid(freshBuckets, { endDate: todayDate, weeks: 52, fxCny, minDate: sinceLocalStr }),
      fullHeatmap: pricing.buildHeatmapGrid(
        (precise && precise.daily) || fullBuckets,
        { endDate: todayDate, weeks: 52, fxCny }
      ),
      preciseToday: precise ? precise.cards.today : null,
      preciseLedger: precise ? precise.cards : null,
      preciseView: precise
        ? aggregateUsage(usageIndex, {
            todayDate,
            range: query.range || 'today',
            grain: query.grain || 'day',
            model: query.model || '',
            workspace: query.workspace || '',
            category: query.category || '',
            machine: machineFilter,
            fxCny
          })
        : null,
      preciseOptions: usageIndex
        ? {
            dataDir: path.dirname(conversationsDir),
            sharedDir: usageIndex.sharedDir || sharedCfg.ledgerDir || '',
            localMachine: usageIndex.localMachine || sharedCfg.machineId || '',
            models: usageIndex.models,
            workspaces: usageIndex.workspaces,
            categories: usageIndex.categories,
            machines: usageIndex.machines || []
          }
        : null
    };
  }

  function resetBaselineNow() {
    state = { ...state, sinceIso: new Date().toISOString() };
    try {
      fs.mkdirSync(path.dirname(stateFilePath), { recursive: true });
      fs.writeFileSync(stateFilePath, JSON.stringify(state, null, 2));
    } catch {
      // 忽略写入异常
    }
    return state;
  }

  return {
    getSnapshot,
    resetBaselineNow
  };
}

module.exports = {
  createLogScanner
};
