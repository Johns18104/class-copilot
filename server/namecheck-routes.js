/**
 * 名单核查（M4.4）路由：
 * - 任务：列表 / 新建（快照班级名单）/ 删除 / 关闭 / 重新开启 / 清除统计
 * - 录入与名单：toggle 点选、present 比对合并、roster replace/reset/remove、extras add/ignore、dup dismiss
 * - 识图：AI 配置（OpenAI 兼容视觉 API，key 只存本机不回传）、OCR 代理、WorkBuddy 识图提示词由前端生成
 * - 表格：Excel/CSV 零依赖解析（xlsx.js）、老师表格导出（核对状态反填 + 未匹配行标黄）
 * 隐私：截图只在本机浏览器缩放后发给自己配置的 API（不存库、不落盘、不写日志）；任务只保存姓名 / 学号 / 核对状态。
 */
import { fail, readBinary } from './http.js';
import { parseTable, buildXlsx } from './xlsx.js';
import {
  NC_TITLE_MAX, NC_NOTE_MAX, cleanCandidates, cleanRosterList, rosterFromClass, newTaskObject, publicTask,
  toggleCheck, applyPresent, applyNamecheckBatch, replaceRoster, removePerson, addExtraToRoster, removeExtra, dismissDup,
  closeManual, reopen, clearStats, buildRemind, guessNameCol, guessSidCol, buildExportAOA,
  ocrSystemPrompt, ocrUserText, parseNamesJson, taskStatus, pendingDupNames, dupNamesIn,
  extractCandidatesFromText, workbuddyOcrPrompt,
} from './namecheck.js';

const EXCEL_MAX = 8 * 1024 * 1024;
const OCR_MAX_IMAGES = 8;
const OCR_MAX_DATAURL = 2_600_000;
const IMG_DATAURL_RE = /^data:image\/(png|jpeg|jpg|webp|gif);base64,[A-Za-z0-9+/=\r\n]+$/;

function aiPublic(cfg) {
  const hasKey = !!(cfg && cfg.apiKey);
  return {
    configured: !!(cfg && cfg.baseUrl && cfg.model && cfg.apiKey),
    baseUrl: (cfg && cfg.baseUrl) || '',
    model: (cfg && cfg.model) || '',
    hasKey,
  };
}

function safeDownloadName(s, fallback) {
  const v = String(s || '').replace(/[\\/:*?"<>|\r\n]/g, '_').slice(0, 80);
  return v || fallback;
}

function asciiFallbackName(ext) {
  return `namecheck-export.${ext}`;
}

export function createNamecheckRoutes({ store, requireUser }) {
  const actorOf = (u) => ({ id: u.id, name: u.displayName });
  const taskIdParam = (ctx) => {
    const id = Number(ctx.params.id);
    if (!Number.isInteger(id) || id <= 0) fail(404, '核对任务不存在或已被删除');
    return id;
  };
  const loadTask = (u, ctx) => {
    const id = taskIdParam(ctx);
    const task = store.getNamecheckTask(u.classId, id);
    if (!task) fail(404, '核对任务不存在或已被删除');
    return task;
  };
  const save = (u, task) => {
    store.saveNamecheckTask(u.classId, task.id, task);
    return publicTask(task);
  };
  const requireOpen = (task) => {
    if (task.closedAt) fail(409, '任务已关闭，先「重新开启」再修改');
  };

  /** 单张图片调用用户配置的 OpenAI 兼容视觉接口 */
  async function ocrOne(cfg, dataUrl, askSid) {
    const timeout = Number(process.env.CC_OCR_TIMEOUT_MS) > 0 ? Number(process.env.CC_OCR_TIMEOUT_MS) : 60000;
    const endpoint = `${cfg.baseUrl.replace(/\/+$/, '')}/chat/completions`;
    let res;
    try {
      res = await fetch(endpoint, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${cfg.apiKey}` },
        body: JSON.stringify({
          model: cfg.model,
          temperature: 0,
          stream: false,
          messages: [
            { role: 'system', content: ocrSystemPrompt(askSid) },
            { role: 'user', content: [
              { type: 'text', text: ocrUserText(askSid) },
              { type: 'image_url', image_url: { url: dataUrl } },
            ] },
          ],
        }),
        signal: AbortSignal.timeout(timeout),
      });
    } catch (e) {
      const msg = e && (e.name === 'TimeoutError' || e.name === 'AbortError')
        ? '识图 API 请求超时（请检查网络或换更快的模型）'
        : `识图 API 请求失败：${(e && e.message) || '网络错误'}`;
      throw new Error(msg);
    }
    const raw = await res.text();
    let data = null;
    try { data = JSON.parse(raw); } catch { /* ignore */ }
    if (!res.ok) {
      const detail = (data && data.error && (data.error.message || data.error.code || data.error)) || raw || '';
      const text = typeof detail === 'string' ? detail : JSON.stringify(detail);
      throw new Error(`识图 API 返回 ${res.status}：${String(text).slice(0, 200)}`);
    }
    let content = data && data.choices && data.choices[0] && data.choices[0].message && data.choices[0].message.content;
    if (Array.isArray(content)) content = content.map((x) => (typeof x === 'string' ? x : (x && (x.text || x.content)) || '')).join('');
    if (typeof content !== 'string' || !content.trim()) throw new Error('识图 API 没有返回识别内容');
    const names = parseNamesJson(content, askSid);
    return { ok: true, names, count: names.length, raw: content.slice(0, 2000) };
  }

  return {
    /* ================= 总览 / 配置 ================= */
    'GET /api/namecheck': async (ctx) => {
      const u = requireUser(ctx);
      const tasks = store.listNamecheckTasks(u.classId).map(publicTask);
      const settings = store.getClassSettings(u.classId);
      return {
        ok: true,
        tasks,
        ai: aiPublic(store.getNamecheckAi(u.classId)),
        defaults: { wechatGroup: settings.wechatGroup || '' },
        prompts: { workbuddyOcr: workbuddyOcrPrompt({ hasDup: false }), workbuddyOcrDup: workbuddyOcrPrompt({ hasDup: true }) },
      };
    },

    'POST /api/namecheck/text/parse': async (ctx) => {
      requireUser(ctx);
      const text = String((ctx.body || {}).text ?? '').slice(0, 200000);
      const candidates = extractCandidatesFromText(text);
      return { ok: true, candidates: candidates.slice(0, 500), count: candidates.length };
    },

    'GET /api/namecheck/ai': async (ctx) => {
      const u = requireUser(ctx);
      return { ok: true, ai: aiPublic(store.getNamecheckAi(u.classId)) };
    },

    'PUT /api/namecheck/ai': async (ctx) => {
      const u = requireUser(ctx);
      const b = ctx.body || {};
      let baseUrl = String(b.baseUrl ?? '').trim();
      baseUrl = baseUrl.replace(/\/+$/, '').replace(/\/chat\/completions$/i, '').replace(/\/+$/, '');
      if (!baseUrl) fail(400, '请填写识图 API 地址（兼容 OpenAI 的 base URL，例如 https://api.openai.com/v1）');
      if (baseUrl.length > 300) fail(400, '识图 API 地址过长');
      let parsed;
      try { parsed = new URL(baseUrl); } catch { fail(400, '识图 API 地址格式不正确'); }
      if (!/^https?:$/.test(parsed.protocol)) fail(400, '识图 API 地址只支持 http:// 或 https:// 开头');
      const model = String(b.model ?? '').trim().slice(0, 100);
      if (!model) fail(400, '请填写模型名称（需要支持图片输入，如 gpt-4o-mini / qwen-vl-max / glm-4v 等）');
      const existing = store.getNamecheckAi(u.classId) || { apiKey: '' };
      let apiKey = String(b.apiKey ?? '').trim().slice(0, 500);
      if (!apiKey) apiKey = existing.apiKey || '';
      if (!apiKey) fail(400, '请填写 API Key');
      store.saveNamecheckAi(u.classId, { baseUrl, model, apiKey, updatedAt: store.now() });
      store.audit(u.classId, actorOf(u), 'namecheck.ai.save', `保存名单核查识图 API 设置（${baseUrl} · ${model}）`);
      return { ok: true, ai: aiPublic(store.getNamecheckAi(u.classId)) };
    },

    'DELETE /api/namecheck/ai': async (ctx) => {
      const u = requireUser(ctx);
      store.deleteNamecheckAi(u.classId);
      store.audit(u.classId, actorOf(u), 'namecheck.ai.delete', '清除名单核查识图 API 设置');
      return { ok: true, ai: aiPublic(null) };
    },

    /* ================= 任务 ================= */
    'POST /api/namecheck/tasks': async (ctx) => {
      const u = requireUser(ctx);
      const title = String((ctx.body || {}).title ?? '').trim().slice(0, NC_TITLE_MAX);
      if (!title) fail(400, '先给任务起个名字');
      const now = store.now();
      const roster = rosterFromClass(store.listRoster(u.classId));
      const task = newTaskObject({ title, roster, createdAt: now });
      task.id = store.createNamecheckTask(u.classId, { title, roster, createdAt: now });
      store.audit(u.classId, actorOf(u), 'namecheck.task.create', `新建核对任务「${title}」（名单 ${roster.length} 人）`);
      return { ok: true, task: publicTask(task), dupNames: dupNamesIn(roster) };
    },

    'DELETE /api/namecheck/tasks/:id': async (ctx) => {
      const u = requireUser(ctx);
      const task = loadTask(u, ctx);
      store.deleteNamecheckTask(u.classId, task.id);
      store.audit(u.classId, actorOf(u), 'namecheck.task.delete', `删除核对任务「${task.title}」`);
      return { ok: true };
    },

    'POST /api/namecheck/tasks/:id/toggle': async (ctx) => {
      const u = requireUser(ctx);
      const task = loadTask(u, ctx);
      requireOpen(task);
      const personId = String((ctx.body || {}).personId ?? '');
      if (!personId) fail(400, '缺少名单成员');
      try {
        const r = toggleCheck(task, personId, store.now());
        if (!r.found) fail(404, '名单里没有这个人');
        return { ok: true, autoClosed: r.autoClosed, task: save(u, task) };
      } catch (e) {
        if (e && e.message === 'closed') fail(409, '任务已关闭，先「重新开启」再修改');
        throw e;
      }
    },

    'POST /api/namecheck/tasks/:id/present': async (ctx) => {
      const u = requireUser(ctx);
      const task = loadTask(u, ctx);
      requireOpen(task);
      const b = ctx.body || {};
      let candidates = cleanCandidates(b.candidates);
      if (!candidates.length && typeof b.text === 'string') candidates = cleanCandidates(extractCandidatesFromText(b.text));
      if (!candidates.length) fail(400, '没有识别到可核对的名字');
      const source = String(b.source ?? '').trim().slice(0, 20) || '文本';
      const { result, task: saved } = applyNamecheckBatch({
        store, classId: u.classId, taskId: task.id, candidates, source, nowIso: store.now(),
      });
      return { ok: true, result, task: publicTask(saved) };
    },

    'POST /api/namecheck/tasks/:id/roster/replace': async (ctx) => {
      const u = requireUser(ctx);
      const task = loadTask(u, ctx);
      const b = ctx.body || {};
      const list = cleanRosterList(b.roster);
      if (!list.length) fail(400, '名单里没有识别到姓名');
      const source = String(b.source ?? '').trim().slice(0, 20) || '导入';
      const r = replaceRoster(task, list, store.now());
      store.audit(u.classId, actorOf(u), 'namecheck.roster.replace', `任务「${task.title}」名单替换为${source}导入的 ${r.count} 人`);
      return { ok: true, rosterCount: r.count, dupNames: r.dups, task: save(u, task) };
    },

    'POST /api/namecheck/tasks/:id/roster/reset': async (ctx) => {
      const u = requireUser(ctx);
      const task = loadTask(u, ctx);
      const list = rosterFromClass(store.listRoster(u.classId));
      if (!list.length) fail(400, '班级名单还是空的，请先到「班级名单」导入名单');
      const r = replaceRoster(task, list, store.now());
      store.audit(u.classId, actorOf(u), 'namecheck.roster.reset', `任务「${task.title}」名单恢复为班级名单 ${r.count} 人`);
      return { ok: true, rosterCount: r.count, dupNames: r.dups, task: save(u, task) };
    },

    'POST /api/namecheck/tasks/:id/roster/remove': async (ctx) => {
      const u = requireUser(ctx);
      const task = loadTask(u, ctx);
      const personId = String((ctx.body || {}).personId ?? '');
      const removed = removePerson(task, personId, store.now());
      if (!removed) fail(404, '名单里没有这个人');
      store.audit(u.classId, actorOf(u), 'namecheck.roster.remove', `任务「${task.title}」名单移出 ${removed.name}${removed.sid ? `(${removed.sid})` : ''}`);
      return { ok: true, removed: { name: removed.name, sid: removed.sid || '' }, task: save(u, task) };
    },

    'POST /api/namecheck/tasks/:id/extras': async (ctx) => {
      const u = requireUser(ctx);
      const task = loadTask(u, ctx);
      const b = ctx.body || {};
      const name = String(b.name ?? '').trim().slice(0, 30);
      const action = String(b.action ?? '');
      if (action === 'add') {
        requireOpen(task);
        try {
          const r = addExtraToRoster(task, name, store.now());
          if (!r) fail(404, '名单外列表里没有这个名字');
          return { ok: true, task: save(u, task) };
        } catch (e) {
          if (e && e.message === 'closed') fail(409, '任务已关闭，先「重新开启」再修改');
          throw e;
        }
      }
      if (action === 'ignore') {
        if (!removeExtra(task, name, store.now())) fail(404, '名单外列表里没有这个名字');
        return { ok: true, task: save(u, task) };
      }
      fail(400, '操作只能是 add 或 ignore');
    },

    'POST /api/namecheck/tasks/:id/dup': async (ctx) => {
      const u = requireUser(ctx);
      const task = loadTask(u, ctx);
      const name = String((ctx.body || {}).name ?? '').trim().slice(0, 30);
      if (!dismissDup(task, name, store.now())) fail(404, '重名待确认里没有这个名字');
      return { ok: true, task: save(u, task) };
    },

    'POST /api/namecheck/tasks/:id/close': async (ctx) => {
      const u = requireUser(ctx);
      const task = loadTask(u, ctx);
      const missing = task.roster.length - task.checked.length;
      const pending = pendingDupNames(task).length;
      if (!closeManual(task, store.now())) fail(409, '任务已经关闭');
      store.audit(u.classId, actorOf(u), 'namecheck.task.close', `手动关闭核对任务「${task.title}」（还差 ${missing} 人未核对${pending ? `，${pending} 个重名待确认` : ''}）`);
      return { ok: true, task: save(u, task) };
    },

    'POST /api/namecheck/tasks/:id/reopen': async (ctx) => {
      const u = requireUser(ctx);
      const task = loadTask(u, ctx);
      if (!reopen(task, store.now())) fail(409, '任务没有关闭，不需要重新开启');
      store.audit(u.classId, actorOf(u), 'namecheck.task.reopen', `重新开启核对任务「${task.title}」`);
      return { ok: true, task: save(u, task) };
    },

    'POST /api/namecheck/tasks/:id/clear': async (ctx) => {
      const u = requireUser(ctx);
      const task = loadTask(u, ctx);
      const n = task.checked.length;
      const ex = task.extras.length;
      clearStats(task, store.now());
      store.audit(u.classId, actorOf(u), 'namecheck.stats.clear', `清除核对任务「${task.title}」核对统计（原已核对 ${n} 人${ex ? `，名单外 ${ex} 项` : ''}）`);
      return { ok: true, task: save(u, task) };
    },

    'POST /api/namecheck/tasks/:id/remind': async (ctx) => {
      const u = requireUser(ctx);
      const task = loadTask(u, ctx);
      const b = ctx.body || {};
      const r = buildRemind(task, {
        group: String(b.group ?? '').trim().slice(0, NC_NOTE_MAX),
        reason: String(b.reason ?? '').trim().slice(0, NC_NOTE_MAX),
      });
      return { ok: true, ...r };
    },

    /* ================= 截图识别（服务端代理到自配视觉 API） ================= */
    'POST /api/namecheck/ocr': async (ctx) => {
      const u = requireUser(ctx);
      const cfg = store.getNamecheckAi(u.classId);
      if (!aiPublic(cfg).configured) {
        fail(400, '还没有配置识图 API：点「识图 API 设置」填好地址、模型和 Key，或复制 WorkBuddy 识图提示词让本机 WorkBuddy 识图后把结果粘贴到「粘贴文本」');
      }
      const b = ctx.body || {};
      const images = Array.isArray(b.images) ? b.images : [];
      if (!images.length) fail(400, '请先粘贴或选择截图');
      if (images.length > OCR_MAX_IMAGES) fail(400, `一次最多识别 ${OCR_MAX_IMAGES} 张截图，请分批`);
      for (const im of images) {
        if (typeof im !== 'string' || !IMG_DATAURL_RE.test(im)) fail(400, '截图格式不支持（只接受 png / jpeg / webp / gif 图片）');
        if (im.length > OCR_MAX_DATAURL) fail(400, '单张截图过大，请裁剪或压缩后再试');
      }
      const askSid = !!b.askSid;
      const results = [];
      for (const im of images) {
        try {
          const r = await ocrOne(cfg, im, askSid);
          results.push({ ok: true, names: r.names, count: r.count });
        } catch (e) {
          results.push({ ok: false, names: [], error: (e && e.message) || '识别失败' });
        }
      }
      return { ok: true, results };
    },

    /* ================= 表格解析 / 老师表格导出 ================= */
    'POST /api/namecheck/excel/parse': async (ctx) => {
      requireUser(ctx);
      const buf = await readBinary(ctx.req, EXCEL_MAX);
      if (!buf.length) fail(400, '文件是空的');
      const filename = String(ctx.url.searchParams.get('filename') || '').slice(0, 160);
      let parsed;
      try { parsed = parseTable(buf, filename); } catch (e) { fail(400, e.message || '表格解析失败'); }
      return {
        ok: true, ...parsed,
        nameCol: guessNameCol(parsed.headers, parsed.dataRows),
        sidCol: guessSidCol(parsed.headers),
      };
    },

    'POST /api/namecheck/tasks/:id/export-excel': async (ctx) => {
      const u = requireUser(ctx);
      const task = loadTask(u, ctx);
      const buf = await readBinary(ctx.req, EXCEL_MAX);
      if (!buf.length) fail(400, '请先选择原始信息表格（.xlsx / .csv）');
      const filename = String(ctx.url.searchParams.get('filename') || '').slice(0, 160);
      let parsed;
      try { parsed = parseTable(buf, filename); } catch (e) { fail(400, e.message || '表格解析失败'); }
      const q = ctx.url.searchParams;
      const colName = (String(q.get('col') || '').trim() || '核对状态').slice(0, 30);
      const vOn = (String(q.get('on') || '').trim() || '已核查').slice(0, 30);
      const vOff = (String(q.get('off') || '').trim() || '未核查').slice(0, 30);
      let r;
      try { r = buildExportAOA(task, parsed, { colName, vOn, vOff }); } catch (e) { fail(400, e.message || '导出失败'); }
      const fillRows = r.unmatchedRows.map((idx) => idx + 1); // +1 表头行
      const xbuf = buildXlsx({ sheetName: parsed.sheetName, aoa: r.aoa, fillRows });
      const base = filename.replace(/\.(xlsx|xlsm|csv|tsv)$/i, '').replace(/[\\/:*?"<>|\r\n]/g, '_').trim() || '表格';
      const dlName = `${base}_核对状态.xlsx`;
      const info = encodeURIComponent(JSON.stringify({
        filename: dlName, totalRows: r.totalRows, matchedRows: r.matchedRows, unmatched: r.unmatchedRows.length,
        bySid: r.bySid, notInExcel: r.notInExcel, colName, vOn, vOff,
      }));
      return {
        __raw: true, status: 200,
        headers: {
          'Content-Type': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
          'Content-Disposition': `attachment; filename="${asciiFallbackName('xlsx')}"; filename*=UTF-8''${encodeURIComponent(safeDownloadName(dlName, '名单核查_核对状态.xlsx'))}`,
          'X-Nc-Export': info,
        },
        body: xbuf,
      };
    },
  };
}
