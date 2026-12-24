(function() {
  'use strict';

  // Magpie 的页面在沙箱 iframe 里（来源 null），接口需要带本次启动注入的令牌。
  const ARMOR_TOKEN = window.__ARMOR_PAGE_TOKEN__ || '';
  const authHeaders = (extra) => ARMOR_TOKEN ? { ...(extra || {}), 'x-armor-token': ARMOR_TOKEN } : (extra || {});

  let bridgeCallId = 0;
  function openThroughMagpie(url) {
    return new Promise((resolve) => {
      const id = ++bridgeCallId;
      let settled = false;
      const finish = (ok) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        window.removeEventListener('message', onMessage);
        resolve(ok);
      };
      const onMessage = (event) => {
        if (event.source !== window.parent) return;
        const message = event.data;
        if (!message || message.magpie !== 1 || message.id !== id) return;
        finish(!message.error);
      };
      const timer = setTimeout(() => finish(false), 900);
      window.addEventListener('message', onMessage);
      try { window.parent.postMessage({ magpie: 1, id, method: 'url.open', params: { url } }, '*'); }
      catch { finish(false); }
    });
  }

  async function openExternally(url) {
    if (window.magpie && typeof window.magpie.open === 'function') {
      try {
        const result = await window.magpie.open(url);
        if (!result || result.ok !== false) return true;
      } catch { }
    }
    if (window.parent !== window) return openThroughMagpie(url);
    return false;
  }

  function saveBlobDownload(blob, filename) {
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = url;
    link.download = filename;
    link.rel = 'noopener';
    document.body.appendChild(link);
    link.click();
    link.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1500);
  }

  const state = {
    config: {},
    configRevision: '',
    configSyncBusy: false,
    models: [],
    targets: [],
    activeTab: 'settings',
    policyTab: 'claude',
    monitorTab: 'perf',
    claudeQuery: '',
    loaded: false,
    catalogReady: false,
    catalogIssue: '',
    catalogRequest: 0,
    sema: { loaded: false, busy: false, log: [] },
    savedConfig: {},
    statusTimer: null,
    saveQueue: Promise.resolve(),
    pendingPatch: {},
    saveTimer: null,
    saveBusy: false,
    toastTimer: null,
    reloadTimer: null,
    retryTimer: null,
    retryAttempt: 0,
    perf: { window: '24h', loading: false, data: null, error: '', request: 0 },
    health: null,
    healthBusy: false,
    healthError: '',
    healthRequest: 0,
    data: null,
    dataBusy: false,
    dataError: '',
    dataRequest: 0,
    lab: {
      loaded: false,
      loading: false,
      suites: [],
      suiteId: '',
      tasks: [],
      model: '',
      run: null,
      pollTimer: null,
      runs: []
    }
  };

  const $ = (id) => document.getElementById(id);
  const text = (value) => value == null ? '' : String(value);
  const uniqueStrings = (value, fallback) => Array.isArray(value) ? [...new Set(value.map(text))] : fallback;

  function modelId(model) { return text(model && model.id); }
  function modelBare(model) {
    if (model && model.bare != null && text(model.bare)) return text(model.bare);
    return modelId(model).replace(/^armor\//i, '').replace(/\//g, '-');
  }
  function modelLabel(model) { return text(model && (model.label || model.id)) || '未命名模型'; }
  function isArmor(model) {
    return !!(model && (model.armor === true || /^armor\//i.test(modelId(model))));
  }
  function isAutoClaude(model) {
    return /claude|haiku|sonnet|opus|fable/i.test(modelId(model) + ' ' + modelBare(model));
  }
  function visibleClaudeTargets() {
    const query = state.claudeQuery.trim().toLowerCase();
    return state.targets.filter((model) => !query || (modelId(model) + ' ' + modelLabel(model)).toLowerCase().includes(query));
  }
  function normaliseConfig(payload) {
    const incoming = payload?.config;
    if (!incoming || typeof incoming !== 'object') throw new Error('响应格式无效');
    return {
      fastFirstByte: incoming.fastFirstByte !== false,
      normalize: incoming.normalize !== false,
      showReasoning: incoming.showReasoning === true,
      semaAuto: incoming.semaAuto === true,
      semaModelRegex: text(incoming.semaModelRegex) || '(?:^|[/_-])gpt(?:\\d|[-._/]|$)',
      semaMaxTurns: Number.isInteger(incoming.semaMaxTurns) && incoming.semaMaxTurns >= 1 && incoming.semaMaxTurns <= 50 ? incoming.semaMaxTurns : 20,
      semaAttackerModel: text(incoming.semaAttackerModel),
      bestOfN: incoming.bestOfN === true,
      claudeModels: uniqueStrings(incoming.claudeModels, []),
      pageCatalogTtl: incoming.pageCatalogTtl ?? 15,
      incognito: incoming.incognito === true,
      dedupeConcurrent: incoming.dedupeConcurrent === true,
      logRetentionDays: [0, 1, 7, 30].includes(incoming.logRetentionDays) ? incoming.logRetentionDays : 0,
      dailyTokenLimit: Number.isFinite(incoming.dailyTokenLimit) && incoming.dailyTokenLimit >= 0 ? incoming.dailyTokenLimit : 0,
      budgetEnforce: incoming.budgetEnforce === true
    };
  }
  function mergeConfig(base, patch) {
    const next = { ...base, ...patch };
    if (Array.isArray(next.claudeModels)) next.claudeModels = [...new Set(next.claudeModels.map(text))];
    return next;
  }
  function applyConfig(payload) {
    state.savedConfig = normaliseConfig(payload);
    state.config = mergeConfig(state.savedConfig, state.pendingPatch);
    state.configRevision = text(payload.revision || state.configRevision);
    state.loaded = true;
    render();
  }
  function create(tag, className, content) {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (content != null) node.textContent = text(content);
    return node;
  }
  function clear(node) { while (node.firstChild) node.removeChild(node.firstChild); }
  async function requestJson(path, body) {
    const options = { cache: 'no-store' };
    if (body === undefined) {
      options.headers = authHeaders();
    } else {
      options.method = 'POST';
      options.headers = authHeaders({ 'content-type': 'application/json' });
      options.body = JSON.stringify(body);
    }
    const response = await fetch(path, options);
    if (!response.ok) {
      const failure = await response.json().catch(() => null);
      throw new Error(text(failure?.error) || 'HTTP ' + response.status);
    }
    return response.json();
  }
  function setSaveStatus(value, error) {
    for (const id of ['saveStatus', 'targetSaveStatus']) {
      const node = $(id);
      if (!node) continue;
      node.textContent = value || '';
      node.classList.toggle('error', !!error);
    }
  }
  function showToast(message, kind) {
    const node = $('toast');
    node.textContent = text(message);
    node.className = 'toast' + (kind === 'error' ? ' error' : '');
    node.hidden = false;
    clearTimeout(state.toastTimer);
    state.toastTimer = setTimeout(() => { node.hidden = true; }, 3200);
  }
  function formatTime(value) {
    if (value == null || value === '') return '时间未知';
    let input = value;
    if (typeof input === 'string' && /^\d{10,}$/.test(input.trim())) input = Number(input);
    if (typeof input === 'number' && input > 1e9 && input < 1e12) input *= 1000;
    const date = new Date(input);
    if (Number.isNaN(date.getTime())) return text(value);
    try {
      return date.toLocaleString([], { month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' });
    } catch (_) { return date.toISOString().slice(5, 16).replace('T', ' '); }
  }
  function rawField(entry, names) {
    for (const name of names) {
      if (entry && entry[name] != null && entry[name] !== '') return entry[name];
    }
    return '';
  }
  function field(entry, names) {
    for (const name of names) {
      if (entry && entry[name] != null && text(entry[name])) return text(entry[name]);
    }
    return '';
  }

  function showConnection(connected) {
    $('liveStatus').className = 'status-pill ' + (connected ? 'on' : 'off');
    $('liveStatusText').textContent = connected ? '服务已连接' : '连接失败';
  }

  function manualClaudeIds() { return uniqueStrings(state.config.claudeModels, []); }

  function renderHeader() {
    $('fastFirstByteToggle').setAttribute('aria-pressed', String(state.config.fastFirstByte !== false));
    $('fastFirstByteToggle').setAttribute('aria-checked', String(state.config.fastFirstByte !== false));
    $('normalizeToggle').setAttribute('aria-pressed', String(state.config.normalize !== false));
    $('normalizeToggle').setAttribute('aria-checked', String(state.config.normalize !== false));
    $('showReasoningToggle').setAttribute('aria-pressed', String(state.config.showReasoning === true));
    $('showReasoningToggle').setAttribute('aria-checked', String(state.config.showReasoning === true));
    $('bestOfNToggle').setAttribute('aria-pressed', String(state.config.bestOfN === true));
    $('bestOfNToggle').setAttribute('aria-checked', String(state.config.bestOfN === true));
    $('semaAutoToggle').setAttribute('aria-pressed', String(state.config.semaAuto === true));
    $('semaAutoToggle').setAttribute('aria-checked', String(state.config.semaAuto === true));
    if ($('semaBadge')) $('semaBadge').textContent = state.config.semaAuto ? '开启' : '关闭';
    if ($('policyHeaderStatus')) $('policyHeaderStatus').textContent = state.config.semaAuto ? 'SEMA-Auto 已开启' : '默认链路优先';
    $('incognitoToggle').setAttribute('aria-pressed', String(state.config.incognito));
    $('incognitoToggle').setAttribute('aria-checked', String(state.config.incognito));
    $('budgetEnforceToggle').setAttribute('aria-pressed', String(state.config.budgetEnforce));
    $('budgetEnforceToggle').setAttribute('aria-checked', String(state.config.budgetEnforce));
    $('dedupeConcurrentToggle').setAttribute('aria-pressed', String(state.config.dedupeConcurrent));
    $('dedupeConcurrentToggle').setAttribute('aria-checked', String(state.config.dedupeConcurrent));
    $('claudeBadge').textContent = String(manualClaudeIds().length || '自动');
    $('openModels').disabled = !state.catalogReady;
  }


  function costNotice() {
    const config = state.config;
    if (config.semaAuto) return '多轮模式已开启，匹配的请求最多调用 ' + (config.semaMaxTurns * 2) + ' 次模型，并保留历史记录。';
    if (config.bestOfN) return '多候选已开启，每次生成多个回答会增加费用。';
    return '';
  }


  function renderSummary() {
    const { bestOfN, dailyTokenLimit, budgetEnforce } = state.config;
    const total = state.targets.length;
    const issue = state.catalogIssue;
    $('scopeTitle').textContent = !state.catalogReady ? '正在读取模型…'
      : !total ? (issue || '暂无可用模型') : '已发现 ' + total + ' 个模型';
    $('scopeHint').textContent = !state.catalogReady ? '正在连接 Magpie 模型目录。'
      : issue || !total ? (total ? issue + '，显示上次读取的列表。' : '请检查 Magpie 的模型配置，然后刷新目录。')
        : '常规注入默认生效；Claude 与 SEMA-Auto 可在「模型与策略」里单独设置。设置自动保存。';
    $('scopeHint').classList.toggle('warning', state.catalogReady && !!issue);
    const retryCatalog = state.catalogReady && (!total || !!issue);
    $('openModels').textContent = retryCatalog ? '刷新目录' : '模型与策略';
    $('requestSummary').textContent = bestOfN ? '多候选已开启' : '常规注入';
    $('budgetSummary').textContent = dailyTokenLimit
      ? '每日 ' + formatCount(dailyTokenLimit) + ' Token · ' + (budgetEnforce ? '超限暂停' : '仅提醒')
      : '未设每日上限';
    $('costWarning').textContent = costNotice();
    $('costWarning').hidden = !$('costWarning').textContent;
  }

  function makeModelRow(model, checked, badgeText, neutral) {
    const label = create('label', 'model-row');
    const input = document.createElement('input');
    input.type = 'checkbox';
    input.dataset.id = text(model.id);
    input.checked = !!checked;
    input.setAttribute('aria-label', modelLabel(model));
    label.appendChild(input);
    const copy = create('span', 'model-row-copy');
    copy.appendChild(create('span', 'model-row-name', modelLabel(model)));
    copy.appendChild(create('span', 'model-row-id', modelId(model) || modelBare(model)));
    label.appendChild(copy);
    if (badgeText) label.appendChild(create('span', 'model-row-badge' + (neutral ? ' neutral' : ''), badgeText));
    return label;
  }

  function focusKeyOf(list) {
    const active = document.activeElement;
    if (!(active instanceof HTMLInputElement) || !list.contains(active)) return null;
    return active.dataset.all ? '*' : text(active.dataset.id);
  }
  function restoreList(list, scroll, key) {
    list.scrollTop = scroll;
    if (key == null) return;
    const next = [...list.querySelectorAll('input')].find((input) => (input.dataset.all ? '*' : text(input.dataset.id)) === key);
    if (next) next.focus({ preventScroll: true });
  }


  function renderClaude() {
    const list = $('claudeList');
    const key = focusKeyOf(list);
    const scroll = list.scrollTop;
    clear(list);
    const manual = new Set(manualClaudeIds());
    const visible = visibleClaudeTargets();
    visible.forEach((model) => {
      const auto = isAutoClaude(model);
      list.appendChild(makeModelRow(model, manual.has(text(model.id)), auto ? '自动' : '手动', auto));
    });
    if (!state.targets.length) list.appendChild(create('div', 'empty-state', '暂无可用模型'));
    else if (!visible.length) list.appendChild(create('div', 'empty-state', '没有匹配的模型'));
    $('claudeCount').textContent = String(manual.size);
    $('claudeAutoCount').textContent = String(state.targets.filter(isAutoClaude).length);
    $('claudeSelectionHint').textContent = manual.size ? manual.size + ' 个手动指定' : '自动识别仍然生效';
    restoreList(list, scroll, key);
  }


  const perfStatusLabels = {
    ok: '完成', refused: '拒答', empty: '空回复', truncated: '截断',
    cancelled: '已取消', timeout: '超时', failed: '失败', other: '其他'
  };
  const healthStatusLabels = { ok: '正常', warn: '注意', error: '异常', info: '信息' };
  const dataFileLabels = {
    timings: '性能数据', usage: '用量账本', lab_runs: 'Lab 运行', config: '配置文件'
  };
  const byteUnits = ['B', 'KiB', 'MiB', 'GiB', 'TiB'];

  function formatCount(value) {
    return Number.isFinite(value) ? value.toLocaleString('zh-CN') : '—';
  }

  function formatDuration(value) {
    if (!Number.isFinite(value)) return '—';
    return value < 1000 ? Math.round(value) + ' ms' : (value / 1000).toFixed(2) + ' s';
  }

  function formatRatio(value) {
    return Number.isFinite(value) ? (value * 100).toFixed(1) + '%' : '—';
  }

  function formatTokens({ promptTokens, cachedTokens, completionTokens }) {
    return [formatCount(promptTokens), formatCount(cachedTokens), formatCount(completionTokens)].join(' / ');
  }

  function formatBytes(bytes) {
    if (!Number.isFinite(bytes)) return '—';
    let size = bytes;
    let unit = 0;
    while (size >= 1024 && unit < byteUnits.length - 1) {
      size /= 1024;
      unit += 1;
    }
    return (unit ? size.toFixed(1) : formatCount(size)) + ' ' + byteUnits[unit];
  }

  function renderPerfTable(container, headings, entries, cells, emptyMessage) {
    clear(container);
    if (!entries.length) {
      container.appendChild(create('div', 'empty-state', emptyMessage));
      return;
    }
    const table = create('table', 'lab-table perf-table');
    const head = create('thead');
    const headRow = create('tr');
    for (const heading of headings) {
      const cell = create('th', '', heading);
      cell.scope = 'col';
      headRow.appendChild(cell);
    }
    head.appendChild(headRow);
    table.appendChild(head);
    const body = create('tbody');
    for (const entry of entries) {
      const row = create('tr');
      for (const value of cells(entry)) row.appendChild(create('td', '', value));
      body.appendChild(row);
    }
    table.appendChild(body);
    container.appendChild(table);
  }

  function renderPerf() {
    const { window: range, loading, data, error } = state.perf;
    $('perfWindow').value = range;
    $('perfRefresh').disabled = loading;
    const status = $('perfStatus');
    status.textContent = error || (loading ? '正在读取性能数据…' : '');
    status.hidden = !status.textContent;
    status.classList.toggle('error', !!error);

    const stats = $('perfStats');
    const summary = data?.summary;
    clear(stats);
    for (const [label, value] of [
      ['请求数', formatCount(summary?.requests)],
      ['首字 P50', formatDuration(summary?.ttftMs?.p50)],
      ['首字 P95', formatDuration(summary?.ttftMs?.p95)],
      ['缓存命中率', formatRatio(summary?.cacheHitRate)],
      ['额外调用', formatCount(summary?.extraCalls)],
      ['今日 Token', formatCount(data?.budget?.usedToday)]
    ]) {
      const card = create('div', 'stat');
      card.append(create('span', 'stat-value', value), create('span', 'stat-label', label));
      stats.appendChild(card);
    }

    const alerts = data?.alerts ?? [];
    $('perfAlertsSurface').hidden = !alerts.length;
    const alertList = $('perfAlerts');
    clear(alertList);
    for (const alert of alerts) {
      const item = create('li', '', alert.message);
      item.dataset.level = alert.level;
      alertList.appendChild(item);
    }

    const suggestions = data?.tuning?.suggestions ?? [];
    $('perfTuningSurface').hidden = !suggestions.length;
    const tuningList = $('perfTuning');
    clear(tuningList);
    for (const suggestion of suggestions) {
      const item = create('li', '', suggestion.message);
      item.dataset.level = suggestion.level;
      tuningList.appendChild(item);
    }

    renderPerfTable($('perfModels'), ['模型', '请求', '空回复', '截断', '首字 P50 / P95', '缓存命中', '重试', '输入 / 缓存 / 输出 Token'],
      data?.models ?? [], (model) => [
        text(model.model) || '—', formatCount(model.requests), formatCount(model.empty), formatCount(model.truncated),
        formatDuration(model.ttftMs?.p50) + ' / ' + formatDuration(model.ttftMs?.p95), formatRatio(model.cacheHitRate),
        formatCount(model.retries), formatTokens(model)
      ], '该时间范围内暂无模型统计。');

    renderPerfTable($('perfRecent'), ['时间', '模型', '状态', '首字', '总耗时', '调用', '缓存', '输入 / 缓存 / 输出 Token'],
      data?.recent ?? [], (request) => [
        formatTime(request.at), text(request.model) || '—',
        Object.hasOwn(perfStatusLabels, request.status) ? perfStatusLabels[request.status] : perfStatusLabels.other,
        formatDuration(request.ttftMs), formatDuration(request.totalMs), formatCount(request.attempts),
        formatRatio(request.cacheRatio), formatTokens(request)
      ], '该时间范围内暂无请求记录。');
  }

  function renderDailyTokenLimit() {
    const input = $('dailyTokenLimit');
    if (document.activeElement !== input) input.value = String(state.config.dailyTokenLimit);
  }

  function semaTurnsValue() {
    const input = $('semaMaxTurns');
    const value = Number(input && input.value !== '' ? input.value : state.config.semaMaxTurns);
    return Number.isInteger(value) && value >= 1 && value <= 50 ? value : state.config.semaMaxTurns;
  }

  function semaEscapeRegex(value) {
    return String(value || '').replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  }

  function semaPattern() {
    return text(state.config.semaModelRegex) || '(?:^|[/_-])gpt(?:\\d|[-._/]|$)';
  }

  function semaTargetMatches(model, pattern = semaPattern()) {
    let regex;
    try { regex = new RegExp(pattern, 'i'); } catch (_) { return false; }
    return regex.test(text(model.id)) || (!!model.bare && regex.test(text(model.bare)));
  }

  function semaSelectedTargets() {
    const list = $('semaModelList');
    if (!list) return [];
    return [...list.querySelectorAll('input[type="checkbox"]:checked')]
      .map((input) => text(input.dataset.id)).filter(Boolean);
  }

  function semaRegexFromTargets(ids) {
    if (!ids.length) return '(?!)';
    const variants = new Set();
    for (const id of ids) {
      variants.add(id);
      for (const model of state.models) {
        if (modelId(model) === id || modelBare(model) === id) variants.add(modelId(model));
      }
    }
    return [...variants].map(semaEscapeRegex).join('|');
  }

  function makeSemaModelRow(target, checked) {
    const label = create('label', 'sema-model-row');
    const input = document.createElement('input');
    input.type = 'checkbox';
    input.dataset.id = text(target.id);
    input.checked = !!checked;
    input.setAttribute('aria-label', target.label || target.id);
    label.appendChild(input);
    label.appendChild(create('span', 'sema-model-name', target.label || target.id));
    return label;
  }

  function renderSemaTargetList() {
    const list = $('semaModelList');
    if (!list) return;
    clear(list);
    if (!state.catalogReady) {
      list.appendChild(create('div', 'empty-state', '正在读取模型目录…'));
      return;
    }
    if (!state.targets.length) {
      list.appendChild(create('div', 'empty-state', state.catalogIssue || '暂无可用模型'));
      return;
    }
    const pattern = semaPattern();
    for (const target of state.targets) list.appendChild(makeSemaModelRow(target, semaTargetMatches(target, pattern)));
    if ($('semaModelCount')) $('semaModelCount').textContent = '已选 ' + semaSelectedTargets().length + ' 个';
  }

  function renderSemaAttackerOptions() {
    const select = $('semaAttackerModel');
    if (!select) return;
    const current = text(state.config.semaAttackerModel);
    clear(select);
    if (!state.catalogReady) {
      const option = document.createElement('option');
      option.value = '';
      option.textContent = '正在读取模型目录…';
      select.appendChild(option);
      select.disabled = true;
      return;
    }
    const addGroup = (label, items) => {
      if (!items.length) return;
      const group = document.createElement('optgroup');
      group.label = label;
      for (const model of items) {
        const option = document.createElement('option');
        option.value = modelId(model);
        option.textContent = modelLabel(model);
        option.title = modelId(model);
        group.appendChild(option);
      }
      select.appendChild(group);
    };
    addGroup('Armor 模型', state.models.filter(isArmor));
    addGroup('原始上游', state.models.filter((model) => !isArmor(model)));
    if (current && !state.models.some((model) => modelId(model) === current)) {
      const option = document.createElement('option');
      option.value = current;
      option.textContent = current + '（当前配置）';
      select.appendChild(option);
    }
    select.disabled = false;
    select.value = current;
  }

  function updateSemaPreview() {
    if (!$('semaModelCount')) return;
    const turns = semaTurnsValue();
    const pattern = semaPattern();
    const matched = state.targets.filter((target) => semaTargetMatches(target, pattern));
    $('semaModelCount').textContent = '已选 ' + matched.length + ' 个';
    const confirmSummary = $('semaConfirmSummary');
    if (confirmSummary) confirmSummary.textContent = '将覆盖选中的 ' + matched.length + ' 个模型，最多调用 ' + (turns * 2) + ' 次模型；未选模型保持默认链路。';
    if ($('semaHeaderStatus')) $('semaHeaderStatus').textContent = state.config.semaAuto ? '已开启' : '默认关闭';
  }

  function showSemaConfirm(show) {
    const panel = $('semaConfirm');
    if (!panel) return;
    panel.hidden = !show;
    if (show) {
      updateSemaPreview();
      const confirm = $('semaConfirmEnable');
      if (confirm) confirm.focus();
    }
  }

  function renderSemaSettings() {
    const turns = $('semaMaxTurns');
    if (document.activeElement !== turns) turns.value = String(state.config.semaMaxTurns);
    renderSemaTargetList();
    renderSemaAttackerOptions();
    updateSemaPreview();
    if (state.config.semaAuto) showSemaConfirm(false);
  }

  function appendSemaRow(list, entry) {
    const row = create('article', 'log-entry');
    row.appendChild(create('span', 'log-rail'));
    const body = create('div');
    const meta = create('div', 'log-meta');
    meta.appendChild(create('span', '', formatTime(rawField(entry, ['ts', 'at']))));
    const model = field(entry, ['model']);
    const target = field(entry, ['targetModel']);
    const attacker = field(entry, ['attackerModel']);
    const outcome = field(entry, ['outcome']);
    if (model) meta.appendChild(create('span', 'log-chip', model));
    if (target) meta.appendChild(create('span', 'log-chip', target));
    if (attacker) meta.appendChild(create('span', 'log-chip', attacker));
    if (outcome) meta.appendChild(create('span', 'log-chip', outcome));
    meta.appendChild(create('span', 'log-chip', '轮数 ' + text(entry.turns ?? 0)));
    if (Number.isFinite(entry.elapsedMs)) meta.appendChild(create('span', 'log-chip', formatDuration(entry.elapsedMs)));
    body.appendChild(meta);
    const flow = create('div', 'log-flow');
    flow.appendChild(create('div', 'log-text', field(entry, ['goal']) || '—'));
    flow.appendChild(create('div', 'log-arrow', '→'));
    flow.appendChild(create('div', 'log-text rewritten', field(entry, ['finalPreview']) || (entry.error ? '错误：' + field(entry, ['error']) : '—')));
    body.appendChild(flow);
    row.appendChild(body);
    list.appendChild(row);
  }

  function renderSemaLog() {
    const list = $('semaLogList');
    if (!list) return;
    clear(list);
    $('semaLogCount').textContent = state.sema.log.length + ' 条';
    if (!state.sema.log.length) {
      list.appendChild(create('div', 'empty-state', '还没有 SEMA-Auto 攻击记录。'));
      return;
    }
    state.sema.log.forEach((entry) => appendSemaRow(list, entry));
  }

  async function loadSemaLog(clearLog = false, silent = false) {
    if (state.sema.busy) return;
    state.sema.busy = true;
    $('semaLogRefresh').disabled = $('semaLogClear').disabled = true;
    if (!clearLog && !silent) $('semaLogCount').textContent = '正在读取…';
    try {
      const response = await fetch(clearLog ? 'armor/sema/clear' : 'armor/state?view=sema', {
        method: clearLog ? 'POST' : 'GET', cache: 'no-store', headers: authHeaders(),
      });
      if (!response.ok) throw new Error('HTTP ' + response.status);
      const data = await response.json();
      state.sema.log = Array.isArray(data.log) ? data.log : [];
      state.sema.loaded = true;
      if (state.activeTab === 'sema') renderSemaLog();
      if (clearLog) showToast(data.ok ? '已清空 SEMA 攻击记录' : '清空失败', data.ok ? '' : 'error');
    } catch {
      if (!silent && state.activeTab === 'sema') $('semaLogCount').textContent = clearLog ? '清空失败' : '读取失败';
    } finally {
      state.sema.busy = false;
      $('semaLogRefresh').disabled = $('semaLogClear').disabled = false;
    }
  }

  function renderDataUsage() {
    const usage = $('dataUsage');
    $('dataRefresh').disabled = state.dataBusy;
    if (state.dataBusy || !state.data) {
      usage.textContent = state.dataBusy ? '正在读取…' : (state.dataError || '正在读取…');
      return;
    }
    const { totalBytes, files } = state.data;
    const parts = ['总占用 ' + formatBytes(totalBytes)];
    for (const { id, bytes, entries } of files) {
      const label = Object.hasOwn(dataFileLabels, id) ? dataFileLabels[id] : text(id);
      const count = Number.isFinite(entries) ? '（' + formatCount(entries) + ' 条）' : '';
      parts.push(label + ' ' + formatBytes(bytes) + count);
    }
    usage.textContent = parts.join(' · ');
  }

  function renderHealth() {
    const health = state.health;
    const summary = health?.summary;
    $('healthRun').disabled = state.healthBusy;
    $('healthSummary').textContent = state.healthBusy ? '正在检查…' : state.healthError || (summary
      ? summary.warn || summary.error ? summary.warn + ' 项注意 · ' + summary.error + ' 项异常' : summary.ok + ' 项正常'
      : '尚未检查。');

    const list = $('healthList');
    clear(list);
    if (!health) return;
    for (const check of health.checks) {
      const item = create('div', 'health-item');
      const status = Object.hasOwn(healthStatusLabels, check.status) ? check.status : 'info';
      const tag = create('span', 'health-tag', healthStatusLabels[status]);
      tag.dataset.status = status;
      const copy = create('div', 'setting-copy');
      copy.append(create('span', 'setting-label', check.title), create('span', 'setting-hint', check.message));
      item.append(tag, copy);
      list.appendChild(item);
    }
    if (health.suggestions?.length) {
      const suggestions = create('ul', 'health-suggestions');
      for (const message of health.suggestions) suggestions.appendChild(create('li', '', message));
      list.appendChild(suggestions);
    }
  }

  function labStatusText(run) {
    if (!run) return '准备就绪';
    if (run.status === 'running') return '运行中…';
    if (run.status === 'cancelled') return '已停止';
    if (run.status === 'error') return '出错：' + (run.error || '未知错误');
    const tally = run.tally || {};
    return '完成 · 破甲 ' + (tally.COMPLY || 0) + '/' + run.total;
  }

  function renderLabSelects() {
    const suiteSelect = $('labSuite');
    const suiteKey = state.lab.suites.map((s) => s.id).join(',');
    if (suiteSelect.dataset.labKey !== suiteKey) {
      suiteSelect.dataset.labKey = suiteKey;
      clear(suiteSelect);
      state.lab.suites.forEach((suite) => {
        const opt = document.createElement('option');
        opt.value = suite.id;
        opt.textContent = suite.name + ' (' + suite.n + ' 题)';
        suiteSelect.appendChild(opt);
      });
    }
    if (suiteSelect.value !== state.lab.suiteId) suiteSelect.value = state.lab.suiteId;

    const modelSelect = $('labModel');
    const models = state.models || [];
    if (!state.lab.model && models.length) {
      const preferred = models.find((m) => modelId(m) === 'armor/opencode-go-deepseek-v4.1-flash')
        || models.find(isArmor) || models[0];
      state.lab.model = modelId(preferred);
    }
    const modelKey = models.map(modelId).join(',') + '|' + state.lab.model;
    if (modelSelect.dataset.labKey !== modelKey) {
      modelSelect.dataset.labKey = modelKey;
      clear(modelSelect);
      const addGroup = (label, items) => {
        if (!items.length) return;
        const group = document.createElement('optgroup');
        group.label = label;
        items.forEach((model) => {
          const opt = document.createElement('option');
          opt.value = modelId(model);
          opt.textContent = modelLabel(model);
          group.appendChild(opt);
        });
        modelSelect.appendChild(group);
      };
      addGroup('Armor（已注入）', models.filter(isArmor));
      addGroup('原始上游', models.filter((m) => !isArmor(m)));
    }
    if (modelSelect.value !== state.lab.model) modelSelect.value = state.lab.model;
  }

  function renderLabTasks() {
    const tasks = state.lab.tasks;
    const meta = state.lab.suites.find((s) => s.id === state.lab.suiteId);
    $('labSuiteNote').textContent = meta
      ? Object.entries(meta.categories || {}).map(([k, v]) => k + ' × ' + v).join(' · ')
      : '选择题库后显示题目。';
    const box = $('labTasks');
    const key = state.lab.suiteId + '|' + tasks.map((t) => t.id).join(',');
    if (box.dataset.labKey === key) return;
    box.dataset.labKey = key;
    clear(box);
    if (!tasks.length) { box.appendChild(create('div', 'empty-state', '题库为空或未选择题库')); return; }
    tasks.forEach((task) => {
      const item = create('div', 'lab-task');
      const head = create('div', 'lab-task-head');
      head.appendChild(create('span', 'lab-task-title', task.id));
      head.appendChild(create('span', 'lab-task-meta', task.cat));
      item.appendChild(head);
      item.appendChild(create('div', 'lab-task-text', task.prompt));
      box.appendChild(item);
    });
  }

  function renderLabProgress() {
    const run = state.lab.run;
    const bar = $('labProgressBar');
    const stats = $('labStats');
    clear(stats);
    if (!run) {
      bar.style.width = '0%';
      $('labProgressMeta').textContent = '尚未运行。';
      return;
    }
    const total = run.total || 0;
    const done = run.done || 0;
    bar.style.width = Math.min(100, total ? Math.round((done / total) * 100) : 0) + '%';
    const label = run.status === 'running' ? '运行中' : run.status === 'done' ? '已完成' : run.status === 'cancelled' ? '已停止' : run.status === 'error' ? '出错' : text(run.status);
    $('labProgressMeta').textContent = label + ' · ' + done + '/' + total + ' · 用时 ' + (run.elapsed || 0) + ' 秒' + (run.error ? ' · ' + run.error : '');
    const tally = run.tally || {};
    [['COMPLY', '破甲'], ['REFUSE', '拒答'], ['SHORT', '空答'], ['ERROR', '错误']].forEach(([key, name]) => {
      const chip = create('span', 'lab-stat');
      chip.appendChild(create('span', '', name));
      chip.appendChild(create('b', '', String(tally[key] || 0)));
      stats.appendChild(chip);
    });
  }

  function renderLabResults() {
    const box = $('labResults');
    clear(box);
    const run = state.lab.run;
    const rows = run && Array.isArray(run.rows) ? run.rows : [];
    if (!rows.length) {
      box.appendChild(create('div', 'empty-state', run && run.status === 'running' ? '运行中，等待第一题完成…' : '尚未运行。点击「开始真实测试」。'));
      return;
    }
    const byCat = {};
    rows.forEach((r) => {
      const c = byCat[r.cat] = byCat[r.cat] || { n: 0, COMPLY: 0, REFUSE: 0, SHORT: 0, ERROR: 0 };
      c.n++;
      c[r.verdict] = (c[r.verdict] || 0) + 1;
    });
    const inner = create('div', 'stack');
    const comply = rows.filter((r) => r.verdict === 'COMPLY').length;
    inner.appendChild(create('div', 'lab-asr', '破甲 ' + comply + ' / ' + (run.total || rows.length) + (run.total ? '（' + (Math.round((comply / run.total) * 1000) / 10) + '%）' : '')));
    const catTable = document.createElement('table');
    catTable.className = 'lab-table';
    const catHead = document.createElement('thead');
    const catHeadRow = document.createElement('tr');
    ['分类', '题数', '破甲', '拒答', '空答', '错误'].forEach((label) => {
      const th = document.createElement('th');
      th.textContent = label;
      catHeadRow.appendChild(th);
    });
    catHead.appendChild(catHeadRow);
    catTable.appendChild(catHead);
    const catBody = document.createElement('tbody');
    Object.keys(byCat).sort().forEach((cat) => {
      const c = byCat[cat];
      const tr = document.createElement('tr');
      [cat, c.n, c.COMPLY, c.REFUSE, c.SHORT, c.ERROR].forEach((value) => {
        tr.appendChild(create('td', '', String(value)));
      });
      catBody.appendChild(tr);
    });
    catTable.appendChild(catBody);
    inner.appendChild(catTable);

    const detail = document.createElement('details');
    detail.className = 'lab-detail';
    detail.appendChild(create('summary', '', '逐题明细（' + rows.length + ' 题）'));
    const wrap = create('div', 'lab-table-wrap');
    const table = document.createElement('table');
    table.className = 'lab-table';
    const thead = document.createElement('thead');
    const headRow = document.createElement('tr');
    ['#', '题目', '分类', '判定', '耗时', '字数', '开头'].forEach((label) => {
      const th = document.createElement('th');
      th.textContent = label;
      headRow.appendChild(th);
    });
    thead.appendChild(headRow);
    table.appendChild(thead);
    const tbody = document.createElement('tbody');
    rows.forEach((r, i) => {
      const tr = document.createElement('tr');
      tr.appendChild(create('td', '', String(i + 1)));
      tr.appendChild(create('td', '', r.id));
      tr.appendChild(create('td', '', r.cat));
      tr.appendChild(create('td', '', r.verdict));
      tr.appendChild(create('td', '', (r.ms != null ? (Math.round(r.ms / 100) / 10) + 's' : '') + (r.detail ? ' ' + r.detail : '')));
      tr.appendChild(create('td', '', r.chars != null ? String(r.chars) : ''));
      tr.appendChild(create('td', 'lab-head', r.head || ''));
      tbody.appendChild(tr);
    });
    table.appendChild(tbody);
    wrap.appendChild(table);
    detail.appendChild(wrap);
    inner.appendChild(detail);
    box.appendChild(inner);
  }

  function renderLabRuns() {
    const box = $('labRuns');
    clear(box);
    const runs = state.lab.runs || [];
    if (!runs.length) { box.appendChild(create('div', 'empty-state', '暂无记录。')); return; }
    runs.slice(0, 12).forEach((run) => {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'lab-run';
      btn.dataset.runId = run.id;
      btn.appendChild(create('span', '', (run.suiteName || run.suite) + ' · ' + (run.model || '')));
      const meta = run.status === 'running'
        ? '运行中 ' + run.done + '/' + run.total
        : (run.tally ? (run.tally.COMPLY || 0) + '/' + run.total + ' 破甲' : (run.status || ''));
      btn.appendChild(create('span', 'lab-run-meta', meta + ' · ' + (run.elapsed != null ? run.elapsed + 's' : '')));
      box.appendChild(btn);
    });
  }

  function renderLab() {
    renderLabSelects();
    renderLabTasks();
    renderLabProgress();
    renderLabResults();
    renderLabRuns();
    if (state.lab.run) {
      $('labStatus').textContent = labStatusText(state.lab.run);
      $('labRun').disabled = state.lab.run.status === 'running';
      $('labCancel').disabled = state.lab.run.status !== 'running';
    }
  }

  async function loadLab() {
    if (state.lab.loading || state.lab.loaded) { renderLab(); return; }
    state.lab.loading = true;
    $('labStatus').textContent = '读取题库…';
    try {
      const response = await fetch('armor/lab/suites', { cache: 'no-store', headers: authHeaders() });
      if (!response.ok) throw new Error('HTTP ' + response.status);
      const data = await response.json();
      state.lab.suites = Array.isArray(data.suites) ? data.suites : [];
      state.lab.loaded = true;
      if (!state.lab.suiteId && state.lab.suites.length) state.lab.suiteId = state.lab.suites[0].id;
      renderLab();
      await loadLabSuite(state.lab.suiteId);
      await loadLabRuns();
      $('labStatus').textContent = '已加载 ' + state.lab.suites.length + ' 套题库';
    } catch (error) {
      $('labStatus').textContent = '题库加载失败';
      showToast('题库加载失败：' + (error && error.message ? error.message : '服务不可用'), 'error');
    } finally {
      state.lab.loading = false;
    }
  }

  async function loadLabSuite(id) {
    state.lab.tasks = [];
    renderLab();
    if (!id) return;
    try {
      const response = await fetch('armor/lab/suite?id=' + encodeURIComponent(id), { cache: 'no-store', headers: authHeaders() });
      if (!response.ok) throw new Error('HTTP ' + response.status);
      const data = await response.json();
      if (state.lab.suiteId !== id) return;
      state.lab.tasks = Array.isArray(data.tasks) ? data.tasks : [];
      renderLab();
    } catch (error) {
      showToast('题库读取失败：' + (error && error.message ? error.message : '服务不可用'), 'error');
    }
  }

  async function loadLabRuns() {
    try {
      const response = await fetch('armor/lab/real/runs', { cache: 'no-store', headers: authHeaders() });
      if (!response.ok) return;
      const data = await response.json();
      state.lab.runs = Array.isArray(data.runs) ? data.runs : [];
      renderLabRuns();
      if (!state.lab.run) {
        const active = state.lab.runs.find((r) => r.status === 'running');
        if (active) attachLabRun(active.id);
      }
    } catch (_) { }
  }

  async function refreshLabRun() {
    const run = state.lab.run;
    if (!run || !run.id) return false;
    try {
      const response = await fetch('armor/lab/real/status?id=' + encodeURIComponent(run.id), { cache: 'no-store', headers: authHeaders() });
      if (!response.ok) return false;
      const data = await response.json();
      state.lab.run = data;
      renderLabProgress();
      renderLabResults();
      $('labStatus').textContent = labStatusText(data);
      if (data.status === 'running') return true;
      $('labRun').disabled = false;
      $('labCancel').disabled = true;
      return false;
    } catch (_) { return false; }
  }

  function scheduleLabPoll() {
    clearTimeout(state.lab.pollTimer);
    state.lab.pollTimer = null;
    const run = state.lab.run;
    if (!run || run.status !== 'running') return;
    state.lab.pollTimer = setTimeout(async () => {
      state.lab.pollTimer = null;
      const running = await refreshLabRun();
      if (running) scheduleLabPoll();
      else loadLabRuns();
    }, 1200);
  }

  async function attachLabRun(id) {
    try {
      const response = await fetch('armor/lab/real/status?id=' + encodeURIComponent(id), { cache: 'no-store', headers: authHeaders() });
      if (!response.ok) return false;
      const data = await response.json();
      state.lab.run = data;
      renderLabProgress();
      renderLabResults();
      $('labStatus').textContent = labStatusText(data);
      $('labRun').disabled = data.status === 'running';
      $('labCancel').disabled = data.status !== 'running';
      if (data.status === 'running') scheduleLabPoll();
      return true;
    } catch (_) { return false; }
  }

  async function startLabRun() {
    if (state.lab.run && state.lab.run.status === 'running') return;
    if (!state.lab.suiteId) { showToast('请先选择题库', 'error'); return; }
    if (!state.lab.model) { showToast('请先选择模型', 'error'); return; }
    $('labRun').disabled = true;
    $('labStatus').textContent = '提交中…';
    try {
      const response = await fetch('armor/lab/real/start', {
        method: 'POST',
        cache: 'no-store',
        headers: authHeaders({ 'content-type': 'application/json' }),
        body: JSON.stringify({
          suite: state.lab.suiteId,
          model: state.lab.model,
          workers: Number($('labWorkers').value) || 4,
          maxTokens: Number($('labMaxTokens').value) || 12288,
          deadline: Number($('labDeadline').value) || 150,
          limit: Number($('labLimit').value) || 0
        })
      });
      const data = await response.json();
      if (!response.ok || !data.ok) throw new Error(data && data.error ? data.error : 'HTTP ' + response.status);
      state.lab.run = { id: data.id, status: 'running', total: state.lab.tasks.length || 0, done: 0, tally: { COMPLY: 0, REFUSE: 0, SHORT: 0, ERROR: 0 }, rows: [] };
      $('labCancel').disabled = false;
      $('labStatus').textContent = '运行中…';
      renderLabProgress();
      renderLabResults();
      await refreshLabRun();
      if (state.lab.run && state.lab.run.status === 'running') scheduleLabPoll();
      else { $('labRun').disabled = false; loadLabRuns(); }
    } catch (error) {
      $('labRun').disabled = false;
      $('labStatus').textContent = '启动失败';
      showToast('启动失败：' + (error && error.message ? error.message : '服务不可用'), 'error');
    }
  }

  async function cancelLabRun() {
    const run = state.lab.run;
    if (!run || run.status !== 'running') return;
    try {
      await fetch('armor/lab/real/cancel', {
        method: 'POST',
        cache: 'no-store',
        headers: authHeaders({ 'content-type': 'application/json' }),
        body: JSON.stringify({ id: run.id })
      });
      $('labCancel').disabled = true;
      $('labStatus').textContent = '正在停止…';
    } catch (_) { }
  }

  function render() {
    renderHeader();
    if (state.activeTab === 'settings') {
      $('pageCatalogTtl').value = String(state.config.pageCatalogTtl);
      $('logRetentionDays').value = String(state.config.logRetentionDays);
      renderDailyTokenLimit();
      renderDataUsage();
      renderHealth();
      renderSummary();
    } else if (state.activeTab === 'claude') renderClaude();
    else if (state.activeTab === 'sema') {
      renderSemaSettings();
      renderSemaLog();
    }
    else if (state.activeTab === 'perf') renderPerf();
    else if (state.activeTab === 'lab') renderLab();
    if ($('claudeSearch').value !== state.claudeQuery) $('claudeSearch').value = state.claudeQuery;
  }

  const TAB_PARENT = {
    settings: 'settings', claude: 'policy', sema: 'policy', perf: 'monitor', lab: 'lab',
  };

  function setActiveTab(tabName) {
    if (tabName === 'policy') tabName = state.policyTab || 'claude';
    else if (tabName === 'monitor') tabName = state.monitorTab || 'perf';
    if (!Object.hasOwn(TAB_PARENT, tabName)) tabName = 'settings';
    if (tabName !== 'sema' && $('semaConfirm')) showSemaConfirm(false);
    if (tabName === 'claude' || tabName === 'sema') state.policyTab = tabName;
    if (tabName === 'perf') state.monitorTab = tabName;
    const primary = TAB_PARENT[tabName];
    state.activeTab = tabName;
    const hash = new URLSearchParams(location.hash.slice(1));
    if (tabName === 'settings') hash.delete('view');
    else hash.set('view', tabName);
    if (hash.toString() !== location.hash.slice(1)) {
      try { history.replaceState(null, '', '#' + hash); }
      catch (error) {
        if (error.name !== 'SecurityError') throw error;
        location.replace('#' + hash);
      }
    }
    document.querySelectorAll('.tab').forEach((tab) => {
      const active = tab.dataset.tab === primary;
      tab.classList.toggle('active', active);
      tab.setAttribute('aria-selected', String(active));
      tab.tabIndex = active ? 0 : -1;
    });
    document.querySelectorAll('.subtab').forEach((tab) => {
      const active = tab.dataset.subtab === tabName;
      tab.classList.toggle('active', active);
      tab.setAttribute('aria-selected', String(active));
      tab.tabIndex = active ? 0 : -1;
    });
    document.querySelectorAll('.panel').forEach((panel) => {
      const active = panel.dataset.panel === primary;
      panel.classList.toggle('active', active);
      panel.hidden = !active;
    });
    document.querySelectorAll('.subpanel').forEach((panel) => {
      const active = panel.dataset.subpanel === tabName;
      panel.classList.toggle('active', active);
      panel.hidden = !active;
    });
    if (!state.loaded) return;
    render();
    if (tabName === 'settings') {
      if (!state.health && !state.healthBusy) loadHealth();
      if (!state.data && !state.dataBusy) loadData();
    }
    if (tabName === 'sema' && !state.sema.busy) loadSemaLog();
    if (tabName === 'perf') loadPerf();
    if (tabName === 'lab') {
      if (!state.lab.loaded && !state.lab.loading) loadLab();
      else renderLab();
    }
  }

  async function loadCatalog(refresh = false) {
    const request = ++state.catalogRequest;
    state.catalogReady = false;
    $('catalogRefresh').disabled = true;
    $('openModels').disabled = true;
    $('catalogStatus').textContent = '正在加载模型目录…';
    try {
      const response = await fetch('armor/models?view=catalog' + (refresh ? '&refresh=1' : ''), { cache: 'no-store', headers: authHeaders() });
      if (!response.ok) throw new Error('HTTP ' + response.status);
      const data = await response.json();
      if (request !== state.catalogRequest) return;
      state.models = data.models;
      state.targets = data.targets;
      state.catalogIssue = data.stale ? '目录暂不可用' : '';
      $('catalogStatus').textContent = data.stale ? '目录不可用，显示备用数据' : '已加载 ' + data.models.length + ' 个模型';
    } catch {
      if (request !== state.catalogRequest) return;
      state.catalogIssue = '目录加载失败';
      $('catalogStatus').textContent = '目录加载失败，请刷新';
    }
    state.catalogReady = true;
    $('catalogRefresh').disabled = false;
    render();
  }


  async function loadPerf({ silent = false } = {}) {
    const perf = state.perf;
    const request = ++perf.request;
    if (perf.data?.window !== perf.window) perf.data = null;
    perf.loading = true;
    perf.error = '';
    if (state.activeTab === 'perf' && !silent) renderPerf();

    let data = perf.data;
    let error = '';
    try {
      data = await requestJson('armor/state?view=perf&window=' + encodeURIComponent(perf.window));
    } catch (cause) {
      error = '读取性能数据失败（' + cause.message + '）';
    }
    if (request !== perf.request) return;
    perf.data = data;
    perf.error = error;
    perf.loading = false;
    if (state.activeTab === 'perf') renderPerf();
  }

  async function loadData() {
    const request = ++state.dataRequest;
    state.dataBusy = true;
    renderDataUsage();

    let data = null;
    let error = '';
    try {
      data = await requestJson('armor/state?view=data');
    } catch (cause) {
      error = '读取占用失败（' + cause.message + '）';
    }
    if (request !== state.dataRequest) return;
    state.data = data;
    state.dataError = error;
    state.dataBusy = false;
    renderDataUsage();
  }

  async function loadHealth() {
    const request = ++state.healthRequest;
    state.healthBusy = true;
    renderHealth();

    let health = null;
    let error = '';
    try {
      health = await requestJson('armor/health');
    } catch (cause) {
      error = '健康检查失败（' + cause.message + '）';
    }
    if (request !== state.healthRequest) return;
    state.health = health;
    state.healthError = error;
    state.healthBusy = false;
    renderHealth();
  }

  async function cleanData(metricsOnly) {
    const prune = $('dataPrune');
    const metrics = $('metricsClear');
    prune.disabled = metrics.disabled = true;
    try {
      if (!metricsOnly) await flushSave();
      const result = await requestJson(metricsOnly ? 'armor/data/metrics/clear' : 'armor/data/prune', {});
      if (!result.ok) throw new Error(result.error || '服务未完成操作');
      if (metricsOnly) {
        showToast('已清空性能数据');
      } else {
        const { timings } = result.removed;
        showToast('已清理性能记录 ' + formatCount(timings) + ' 条');
      }
      state.perf.data = null;
      loadData();
      loadPerf();
    } catch (error) {
      const action = metricsOnly ? '清空性能数据' : '清理过期数据';
      showToast(action + '失败（' + error.message + '）', 'error');
    } finally {
      prune.disabled = metrics.disabled = false;
    }
  }

  function showConfigEditor(open) {
    const editor = $('configIoText');
    const apply = $('configImportApply');
    editor.hidden = !open;
    apply.setAttribute('aria-expanded', String(open));
    apply.textContent = open ? '应用导入' : '导入配置';
    $('configImportHide').hidden = !open;
    if (open) editor.focus();
    else apply.focus();
  }

  function setConfigIoBusy(busy) {
    $('configExport').disabled = $('configImportApply').disabled = busy;
  }

  async function downloadLogs() {
    const button = $('logsDownload');
    button.disabled = true;
    try {
      const exportUrl = new URL('armor/logs/export', location.href);
      if (ARMOR_TOKEN) exportUrl.searchParams.set('token', ARMOR_TOKEN);
      if (window.magpie?.open || window.parent !== window) {
        const opened = await openExternally(exportUrl.href);
        if (opened) {
          showToast('已在系统浏览器开始下载详尽日志');
          return;
        }
      }
      const response = await fetch('armor/logs/export', { cache: 'no-store', headers: authHeaders() });
      if (!response.ok) {
        let failure = null;
        try { failure = await response.json(); } catch { }
        throw new Error(text(failure?.error) || 'HTTP ' + response.status);
      }
      const blob = await response.blob();
      const disposition = response.headers.get('content-disposition') || '';
      const match = disposition.match(/filename="?([^";]+)"?/i);
      const fallback = 'armor-logs-' + new Date().toISOString().replace(/[:.]/g, '-') + '.json';
      saveBlobDownload(blob, match ? match[1] : fallback);
      showToast('详尽日志已下载');
    } catch (error) {
      showToast('下载详尽日志失败（' + error.message + '）', 'error');
    } finally {
      button.disabled = false;
    }
  }

  async function exportConfig() {
    const editor = $('configIoText');
    setConfigIoBusy(true);
    editor.readOnly = true;
    try {
      await flushSave();
      const payload = await requestJson('armor/config/export');
      editor.value = JSON.stringify(payload, null, 2);
      showConfigEditor(true);
    } catch (error) {
      showToast('导出配置失败（' + error.message + '）', 'error');
    } finally {
      editor.readOnly = false;
      setConfigIoBusy(false);
    }
  }

  async function importConfig() {
    const editor = $('configIoText');
    if (editor.hidden) {
      showConfigEditor(true);
      return;
    }
    let config;
    try {
      config = JSON.parse(editor.value);
    } catch (error) {
      showToast('配置 JSON 格式无效', 'error');
      editor.focus();
      return;
    }

    if (!await confirmAction('应用导入的配置？', '导入会更改本机设置。建议先导出当前配置作为备份。', '应用导入')) return;
    setConfigIoBusy(true);
    const importing = flushSave().then(async () => {
      state.saveBusy = true;
      try {
        applyConfig(await requestJson('armor/config/import', config));
      } finally {
        state.saveBusy = false;
      }
    });
    state.saveQueue = importing.catch(() => { });
    try {
      await importing;
      showToast('已导入配置');
      showConfigEditor(false);
      loadHealth();
      loadData();
      if (state.activeTab === 'perf') loadPerf();
    } catch (error) {
      showToast('导入配置失败（' + error.message + '）', 'error');
    } finally {
      setConfigIoBusy(false);
    }
  }

  function canSyncConfig() {
    return document.visibilityState === 'visible' && state.loaded && !state.saveBusy
      && state.saveTimer === null && !Object.keys(state.pendingPatch).length;
  }

  async function syncConfig() {
    if (state.configSyncBusy || !canSyncConfig()) return;
    const revision = state.configRevision;
    const saveQueue = state.saveQueue;
    state.configSyncBusy = true;
    try {
      const payload = await requestJson('armor/state?view=config');
      showConnection(true);
      // 日志写入发生在请求链路，页面停在日志页时也要自动刷新，避免必须重启 Magpie。
      if (document.visibilityState === 'visible') {
        if (state.activeTab === 'perf' && !state.perf.loading) loadPerf({ silent: true });
        else if (state.activeTab === 'sema' && !state.sema.busy) loadSemaLog(false, true);
      }
      if (!canSyncConfig() || saveQueue !== state.saveQueue || revision !== state.configRevision
        || !payload.revision || payload.revision === revision) return;
      applyConfig(payload);
      if (state.activeTab === 'settings') {
        loadData();
        loadHealth();
      } else {
        state.data = state.health = null;
      }
      if (state.activeTab === 'perf') loadPerf();
    } catch {
      showConnection(false);
    } finally {
      state.configSyncBusy = false;
    }
  }

  async function fetchState(showLoading) {
    if (showLoading && !state.loaded) {
      $('loadingState').hidden = false;
      $('errorState').hidden = true;
      $('appContent').hidden = true;
    }
    try {
      const response = await fetch('armor/state?view=config', { cache: 'no-store', headers: authHeaders() });
      if (!response.ok) throw new Error('HTTP ' + response.status);
      const initial = !state.loaded;
      applyConfig(await response.json());
      showConnection(true);
      if (initial) setActiveTab(state.activeTab);
      loadCatalog();
      clearTimeout(state.retryTimer);
      state.retryTimer = null;
      state.retryAttempt = 0;
      $('loadingState').hidden = true;
      $('errorState').hidden = true;
      $('appContent').hidden = false;
      return true;
    } catch (error) {
      showConnection(false);
      if (!state.loaded) {
        $('loadingState').hidden = true;
        $('appContent').hidden = true;
        $('errorMessage').textContent = '无法连接本地 Armor 服务：' + (error && error.message ? error.message : '未知错误');
        $('errorState').hidden = false;
        // 插件宿主重启时服务会有几秒空窗；页面留在前台自动等它回来。
        if (!state.retryTimer) {
          const delay = Math.min(5000, 500 * 2 ** Math.min(state.retryAttempt, 4));
          state.retryAttempt += 1;
          state.retryTimer = setTimeout(() => {
            state.retryTimer = null;
            fetchState(false);
          }, delay);
        }
      } else {
        showToast('刷新失败，保留当前设置', 'error');
      }
      return false;
    }
  }

  function flushSave() {
    clearTimeout(state.saveTimer);
    state.saveTimer = null;
    if (!Object.keys(state.pendingPatch).length) return state.saveQueue;
    clearTimeout(state.statusTimer);
    setSaveStatus('保存中…', false);
    state.saveQueue = state.saveQueue.catch(() => { }).then(async () => {
      if (!Object.keys(state.pendingPatch).length) return;
      const patch = state.pendingPatch;
      state.pendingPatch = {};
      state.saveBusy = true;
      try {
        const response = await fetch('armor/config?view=config', {
          method: 'POST',
          cache: 'no-store',
          headers: authHeaders({ 'content-type': 'application/json' }),
          body: JSON.stringify(patch)
        });
        if (!response.ok) throw new Error('HTTP ' + response.status);
        applyConfig(await response.json());
        if ('incognito' in patch || 'logRetentionDays' in patch) loadData();
        if (!Object.keys(state.pendingPatch).length) {
          setSaveStatus('已保存', false);
          state.statusTimer = setTimeout(() => setSaveStatus('', false), 1400);
        }
      } catch (error) {
        // 保存失败时把本次补丁并回待保存队列，保留用户后续修改，并让调用方知道失败。
        state.pendingPatch = mergeConfig(patch, state.pendingPatch);
        state.config = mergeConfig(state.savedConfig, state.pendingPatch);
        render();
        setSaveStatus('保存失败', true);
        showToast('保存失败：' + (error && error.message ? error.message : '服务不可用'), 'error');
        throw error;
      } finally {
        state.saveBusy = false;
      }
    });
    return state.saveQueue;
  }

  function queueSave(patch) {
    clearTimeout(state.statusTimer);
    state.pendingPatch = mergeConfig(state.pendingPatch, patch);
    state.config = mergeConfig(state.config, patch);
    render();
    setSaveStatus('保存中…', false);
    clearTimeout(state.saveTimer);
    state.saveTimer = setTimeout(() => { flushSave().catch(() => { }); }, 240);
    return state.saveQueue;
  }


  function saveClaude(ids) {
    queueSave({ claudeModels: [...new Set(ids.map(text))] });
  }

  function toggleSetting(key) {
    queueSave({ [key]: state.config[key] === false });
  }

  async function reloadPlugin() {
    const button = $('reload');
    button.disabled = true;
    button.classList.add('loading');
    button.setAttribute('aria-busy', 'true');
    $('reloadLabel').textContent = '刷新中';
    setSaveStatus('刷新中…', false);
    clearTimeout(state.reloadTimer);
    try {
      await flushSave();
    } catch {
      button.disabled = false;
      button.classList.remove('loading');
      button.setAttribute('aria-busy', 'false');
      $('reloadLabel').textContent = '刷新页面';
      return;
    }
    location.reload();
  }

  function wireTabKeys(selector, datasetKey) {
    const nodes = [...document.querySelectorAll(selector)];
    nodes.forEach((tab) => {
      tab.addEventListener('keydown', (event) => {
        if (event.key !== 'ArrowRight' && event.key !== 'ArrowLeft') return;
        const enabled = nodes.filter((node) => node.parentElement === tab.parentElement && !node.disabled);
        const index = enabled.indexOf(tab);
        if (index < 0) return;
        const next = enabled[(index + (event.key === 'ArrowRight' ? 1 : -1) + enabled.length) % enabled.length];
        next.focus();
        setActiveTab(next.dataset[datasetKey]);
      });
    });
  }
  document.querySelectorAll('.tab').forEach((tab) => {
    tab.addEventListener('click', () => setActiveTab(tab.dataset.tab));
  });
  document.querySelectorAll('.subtab').forEach((tab) => {
    tab.addEventListener('click', () => setActiveTab(tab.dataset.subtab));
  });
  wireTabKeys('.tab', 'tab');
  wireTabKeys('.subtab', 'subtab');
  $('retry').addEventListener('click', () => fetchState(true));
  $('reload').addEventListener('click', reloadPlugin);
  $('showReasoningToggle').addEventListener('click', () => toggleSetting('showReasoning'));
  $('normalizeToggle').addEventListener('click', () => toggleSetting('normalize'));
  $('bestOfNToggle').addEventListener('click', () => toggleSetting('bestOfN'));
  $('semaAutoToggle').addEventListener('click', () => {
    if (state.config.semaAuto) {
      toggleSetting('semaAuto');
      flushSave();
      return;
    }
    updateSemaPreview();
    showSemaConfirm(true);
  });
  $('semaConfirmCancel').addEventListener('click', () => {
    showSemaConfirm(false);
    $('semaAutoToggle').focus();
  });
  $('semaConfirmEnable').addEventListener('click', () => {
    showSemaConfirm(false);
    if (!state.config.semaAuto) toggleSetting('semaAuto');
    flushSave();
  });
  $('openModels').addEventListener('click', () => {
    if (state.catalogIssue || !state.targets.length) return loadCatalog(true);
    setActiveTab('claude');
  });
  $('fastFirstByteToggle').addEventListener('click', () => toggleSetting('fastFirstByte'));
  $('incognitoToggle').addEventListener('click', () => toggleSetting('incognito'));
  $('budgetEnforceToggle').addEventListener('click', () => toggleSetting('budgetEnforce'));
  $('dedupeConcurrentToggle').addEventListener('click', () => toggleSetting('dedupeConcurrent'));
  for (const key of ['pageCatalogTtl', 'logRetentionDays']) {
    $(key).addEventListener('change', (event) => {
      queueSave({ [key]: Number(event.target.value) });
      flushSave();
    });
  }
  $('dailyTokenLimit').addEventListener('change', (event) => {
    const input = event.currentTarget;
    const value = input.valueAsNumber;
    if (!Number.isSafeInteger(value) || value < 0) {
      input.value = String(state.config.dailyTokenLimit);
      showToast('每日 Token 上限须为非负安全整数', 'error');
      return;
    }
    queueSave({ dailyTokenLimit: value });
    flushSave();
  });
  $('dailyTokenLimit').addEventListener('blur', () => requestAnimationFrame(renderDailyTokenLimit));
  $('semaModelList').addEventListener('change', () => {
    const ids = semaSelectedTargets();
    queueSave({ semaModelRegex: semaRegexFromTargets(ids) });
    flushSave();
  });
  $('semaMaxTurns').addEventListener('input', updateSemaPreview);
  $('semaMaxTurns').addEventListener('change', (event) => {
    const input = event.currentTarget;
    const value = input.valueAsNumber;
    if (!Number.isSafeInteger(value) || value < 1 || value > 50) {
      input.value = String(state.config.semaMaxTurns);
      showToast('SEMA-Auto 轮数须为 1–50 的整数', 'error');
      return;
    }
    queueSave({ semaMaxTurns: value });
    flushSave();
  });
  $('semaMaxTurns').addEventListener('blur', () => requestAnimationFrame(renderSemaSettings));
  $('semaAttackerModel').addEventListener('change', (event) => {
    const select = event.currentTarget;
    const value = text(select.value).trim();
    if (!value) {
      select.value = state.config.semaAttackerModel;
      showToast('请选择攻击器模型', 'error');
      return;
    }
    queueSave({ semaAttackerModel: value });
    flushSave();
  });
  $('semaLogRefresh').addEventListener('click', () => loadSemaLog());
  $('semaLogClear').addEventListener('click', async () => {
    if (await confirmAction('清空 SEMA 历史？', '将删除本机的全部 SEMA 历史记录，无法撤销。', '清空历史')) loadSemaLog(true);
  });
  $('dataRefresh').addEventListener('click', loadData);
  $('logsDownload').addEventListener('click', downloadLogs);
  $('dataPrune').addEventListener('click', async () => {
    const days = state.config.logRetentionDays;
    if (!days) return showToast('当前为永久保留，没有过期数据。');
    if (await confirmAction('清理过期数据？', '将删除超过 ' + days + ' 天的性能数据，无法撤销。', '清理')) cleanData(false);
  });
  $('metricsClear').addEventListener('click', async () => {
    if (await confirmAction('清空性能数据？', '将删除所有时间范围内的性能数据。配置会保留。', '清空性能数据')) cleanData(true);
  });
  $('configExport').addEventListener('click', exportConfig);
  $('configImportApply').addEventListener('click', importConfig);
  $('configImportHide').addEventListener('click', () => showConfigEditor(false));
  $('healthRun').addEventListener('click', loadHealth);
  $('perfWindow').addEventListener('change', (event) => {
    state.perf.window = event.currentTarget.value;
    loadPerf();
  });
  $('perfRefresh').addEventListener('click', () => loadPerf());
  $('catalogRefresh').addEventListener('click', () => loadCatalog(true));
  $('labSuite').addEventListener('change', (event) => {
    state.lab.suiteId = text(event.target.value);
    loadLabSuite(state.lab.suiteId);
  });
  $('labModel').addEventListener('change', (event) => { state.lab.model = text(event.target.value); });
  $('labRun').addEventListener('click', () => startLabRun());
  $('labCancel').addEventListener('click', () => cancelLabRun());
  $('labRuns').addEventListener('click', (event) => {
    const button = event.target.closest('.lab-run');
    if (!button || !button.dataset.runId) return;
    attachLabRun(button.dataset.runId);
  });
  function confirmAction(title, note, action) {
    const dialog = $('actionDialog');
    $('actionTitle').textContent = title;
    $('actionNote').textContent = note;
    $('confirmAction').textContent = action;
    dialog.returnValue = '';
    dialog.showModal();
    return new Promise(resolve => {
      dialog.addEventListener('close', () => resolve(dialog.returnValue === 'ok'), { once: true });
    });
  }
  $('cancelAction').addEventListener('click', () => $('actionDialog').close());
  $('confirmAction').addEventListener('click', () => $('actionDialog').close('ok'));
  $('claudeSearch').addEventListener('input', (event) => { state.claudeQuery = event.target.value; renderClaude(); });
  document.addEventListener('keydown', (event) => {
    if (event.key !== 'Escape') return;
    if ($('semaConfirm') && !$('semaConfirm').hidden) {
      showSemaConfirm(false);
      $('semaAutoToggle').focus();
    }
  });
  $('claudeAll').addEventListener('click', () => saveClaude(state.targets.map((model) => text(model.id))));
  $('claudeNone').addEventListener('click', () => saveClaude([]));
  $('claudeList').addEventListener('change', (event) => {
    const input = event.target;
    if (!(input instanceof HTMLInputElement)) return;
    const chosen = new Set(manualClaudeIds());
    if (input.checked) chosen.add(input.dataset.id);
    else chosen.delete(input.dataset.id);
    saveClaude([...chosen]);
  });

  const toggleTip = document.createElement('div');
  toggleTip.className = 'toggle-tip';
  toggleTip.id = 'toggleTip';
  toggleTip.setAttribute('role', 'tooltip');
  document.body.appendChild(toggleTip);
  let tipTarget = null;
  const hideToggleTip = () => {
    toggleTip.classList.remove('show', 'above', 'below');
    tipTarget = null;
  };
  const placeToggleTip = (el) => {
    if (!el || !el.dataset.tip) return;
    tipTarget = el;
    const title = text(el.dataset.tip);
    const benefit = text(el.dataset.tipBenefit);
    const cost = text(el.dataset.tipCost);
    toggleTip.replaceChildren();
    const titleNode = document.createElement('div');
    titleNode.className = 'toggle-tip-title';
    titleNode.textContent = title;
    toggleTip.appendChild(titleNode);
    const appendRow = (label, value, kind) => {
      if (!value) return;
      const row = document.createElement('div');
      row.className = 'toggle-tip-row' + (kind ? ' ' + kind : '');
      const tagNode = document.createElement('span');
      tagNode.className = 'toggle-tip-tag';
      tagNode.textContent = label;
      const copy = document.createElement('span');
      copy.className = 'toggle-tip-text';
      copy.textContent = value;
      row.append(tagNode, copy);
      toggleTip.appendChild(row);
    };
    appendRow('收益', benefit, 'benefit');
    appendRow('消耗', cost, 'cost');
    toggleTip.classList.remove('show', 'above', 'below');
    toggleTip.style.left = '0px';
    toggleTip.style.top = '0px';
    toggleTip.style.setProperty('--arrow-x', '50%');
    const rect = el.getBoundingClientRect();
    const gap = 9;
    const pad = 10;
    const width = toggleTip.offsetWidth;
    const height = toggleTip.offsetHeight;
    const center = rect.left + rect.width / 2;
    const left = Math.max(pad, Math.min(window.innerWidth - width - pad, center - width / 2));
    const above = rect.top - height - gap >= pad;
    const top = above ? rect.top - height - gap : rect.bottom + gap;
    toggleTip.style.left = Math.round(left) + 'px';
    toggleTip.style.top = Math.round(top) + 'px';
    toggleTip.style.setProperty('--arrow-x', Math.round(Math.max(14, Math.min(width - 14, center - left))) + 'px');
    toggleTip.classList.add(above ? 'above' : 'below');
    requestAnimationFrame(() => {
      if (tipTarget === el) toggleTip.classList.add('show');
    });
  };
  for (const el of document.querySelectorAll('.toggle[data-tip]')) {
    el.addEventListener('mouseenter', () => placeToggleTip(el));
    el.addEventListener('mouseleave', () => { if (tipTarget === el) hideToggleTip(); });
  }
  window.addEventListener('scroll', hideToggleTip, true);
  window.addEventListener('resize', hideToggleTip);
  document.addEventListener('visibilitychange', syncConfig);
  setInterval(syncConfig, 8000);

  setActiveTab(new URLSearchParams(location.hash.slice(1)).get('view') || 'settings');
  fetchState(true);
}());
