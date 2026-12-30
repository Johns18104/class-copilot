/**
 * 名单核查（M4.4）：复刻旧版「名单核查」的玩法，接入班级工作台的班级名单与账号体系。
 * - 多任务制：每个核对事项一个任务，各自快照一份名单（姓名 + 学号）
 * - 录入：截图识图（自配兼容 OpenAI 的视觉 API 代理调用 / 或复制提示词给本机 WorkBuddy 识图后粘贴文本）、
 *   粘贴文本、上传 Excel/CSV（服务端零依赖解析，见 xlsx.js）
 * - 比对：学号精确对上 → 直接记；名单内姓名唯一 → 直接记；同名多人且无学号 → 进「重名待确认」；
 *   名单外的名字 → 进「名单外」，由人决定加入名单或忽略；重复录入只累计新增
 * - 全员核对完成自动关闭，可手动关闭 / 重新开启 / 清除统计 / 替换或重置名单
 * 纯函数操作 task 对象（结构见 newTask），路由层负责读库、校验与审计。
 */
import crypto from 'node:crypto';
import { fail } from './http.js';

export const NC_TITLE_MAX = 60;
export const NC_NOTE_MAX = 60;
export const NC_BATCH_KEEP = 30;

/* ===================== 基础工具 ===================== */

export function genPersonId() {
  return 'p' + crypto.randomBytes(6).toString('hex');
}

export function normName(s) {
  return String(s || '').toLowerCase().replace(/[\s\u00b7\u2022.\-_'’"]/g, '');
}

/** 学号等价比较：忽略大小写、空格、横线、前导 M */
export function sidEq(a, b) {
  const n = (x) => String(x || '').toUpperCase().replace(/[^A-Z0-9]/g, '').replace(/^M/, '');
  const sa = n(a);
  const sb = n(b);
  return !!sa && !!sb && sa === sb && sa.length >= 6;
}

export function editDist(a, b) {
  if (a === b) return 0;
  const m = a.length;
  const n = b.length;
  if (!m || !n) return Math.max(m, n);
  let prev = Array.from({ length: n + 1 }, (_, j) => j);
  let cur = new Array(n + 1);
  for (let i = 1; i <= m; i++) {
    cur[0] = i;
    for (let j = 1; j <= n; j++) {
      cur[j] = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
    }
    [prev, cur] = [cur, prev];
  }
  return prev[n];
}

/** 名字模糊匹配（旧版规则）：相同 / 包含 / 编辑距离容差（2 字名不允许容差） */
export function nameMatches(extracted, name) {
  const a = normName(extracted);
  const b = normName(name);
  if (!a || !b) return false;
  if (a === b) return true;
  if (a.includes(b) || b.includes(a)) return true;
  const d = editDist(a, b);
  const tolerance = b.length >= 3 ? 1 : 0;
  return d > 0 && d <= tolerance;
}

export function sameNameCount(task, name) {
  return task.roster.filter((p) => p.name === name).length;
}

export function dupNamesIn(roster) {
  const seen = new Set();
  const dups = new Set();
  for (const p of roster || []) {
    if (seen.has(p.name)) dups.add(p.name);
    seen.add(p.name);
  }
  return [...dups];
}

export const isFound = (task, p) => task.checked.includes(p.id);
export const personLabel = (p) => p.name + (p.sid ? `(${p.sid})` : '');

export function dupResolved(task, name) {
  return task.roster.filter((p) => p.name === name).every((p) => isFound(task, p));
}

export function pruneDupPending(task) {
  task.dupPending = (task.dupPending || []).filter((n) => !dupResolved(task, n) && sameNameCount(task, n) > 1);
}

/** 从班级名单（store.listRoster 的行）生成任务名单快照 */
export function rosterFromClass(rows) {
  return (rows || []).map((r) => ({ id: genPersonId(), name: String(r.name || r || '').trim(), sid: String(r.studentNo || r.sid || '').trim() }));
}

/** 客户端提交的人名候选规范化 */
export function cleanCandidates(list, max = 3000) {
  const out = [];
  for (const raw of Array.isArray(list) ? list : []) {
    if (out.length >= max) break;
    if (typeof raw === 'string') {
      const name = raw.trim().slice(0, 20);
      if (name) out.push({ name, sid: '' });
    } else if (raw && typeof raw === 'object') {
      const name = String(raw.name ?? '').trim().slice(0, 20);
      const sid = String(raw.sid ?? '').trim().slice(0, 32);
      if (name) out.push({ name, sid });
    }
  }
  return out;
}

export function cleanRosterList(list, max = 500) {
  const out = [];
  for (const raw of Array.isArray(list) ? list : []) {
    if (out.length >= max) break;
    const name = String((raw && raw.name) ?? raw ?? '').trim().slice(0, 30);
    const sid = String((raw && raw.sid) ?? '').trim().slice(0, 32);
    if (name) out.push({ name, sid });
  }
  return out;
}

const SID_TOKEN = /^[A-Za-z]?\d[A-Za-z0-9]{4,}$/;
const CN_NAME = /^[\u4e00-\u9fa5]{2,4}$/;

/**
 * 从文本里抽取「姓名 + 可选学号」候选：
 * - 兼容旧版：逗号 / 顿号 / 分号 / 冒号 / 空白分隔的名字列表（如「扣1的有：张三、李四」）
 * - 兼容本机 WorkBuddy 识图结果：每行「姓名」或「姓名 学号」，也支持「姓名（学号）」「姓名M20250101」
 */
export function extractCandidatesFromText(text) {
  const s = String(text || '').replace(/[（）()\[\]【】]/g, ' ');
  const tokens = s.split(/[\n\r\t,，、;；:：\s]+/).map((t) => t.replace(/^[\d\-—·.\s]+|[\s·]+$/g, '').trim()).filter(Boolean);
  const out = [];
  let pending = -1;
  const add = (name, sid) => {
    const i = out.findIndex((x) => x.name === name && x.sid.toUpperCase() === sid.toUpperCase());
    if (i >= 0) return i;
    out.push({ name, sid });
    return out.length - 1;
  };
  for (const tk of tokens) {
    const glued = tk.match(/^([\u4e00-\u9fa5]{2,4})([A-Za-z]?\d[A-Za-z0-9]{4,})$/);
    if (glued) { add(glued[1], glued[2]); pending = -1; continue; }
    if (CN_NAME.test(tk)) {
      pending = add(tk, '');
      continue;
    }
    if (SID_TOKEN.test(tk) && pending >= 0 && !out[pending].sid) {
      out[pending].sid = tk;
      pending = -1;
      continue;
    }
    pending = -1;
  }
  return out;
}

/* ===================== 任务对象 ===================== */

export function newTaskObject({ title, roster, createdAt }) {
  return {
    title,
    roster: roster || [],
    checked: [],
    dupPending: [],
    extras: [],
    batches: [],
    closedAt: null,
    autoClosed: false,
    createdAt,
    updatedAt: createdAt,
  };
}

export function taskStatus(task) {
  if (!task.closedAt) return 'open';
  return task.autoClosed ? 'done' : 'closed';
}

export function missingOf(task) {
  return task.roster.filter((p) => !isFound(task, p));
}

export function foundOf(task) {
  return task.roster.filter((p) => isFound(task, p));
}

export function pendingDupNames(task) {
  return (task.dupPending || []).filter((n) => sameNameCount(task, n) > 1 && !dupResolved(task, n));
}

/* ===================== 状态变更 ===================== */

export function checkAutoClose(task, nowIso) {
  if (task.closedAt || !task.roster.length) return false;
  if (missingOf(task).length) return false;
  task.closedAt = nowIso;
  task.autoClosed = true;
  task.dupPending = [];
  return true;
}

/** 点名字 / 点状态条：切换「已核对 / 未核对」 */
export function toggleCheck(task, personId, nowIso) {
  if (task.closedAt) throw new Error('closed');
  const p = task.roster.find((x) => x.id === personId);
  if (!p) return { found: false, autoClosed: false };
  if (isFound(task, p)) task.checked = task.checked.filter((x) => x !== personId);
  else {
    task.checked.push(personId);
    pruneDupPending(task);
  }
  const autoClosed = checkAutoClose(task, nowIso);
  task.updatedAt = nowIso;
  return { found: true, autoClosed };
}

/**
 * 增量比对核心（旧版 applyPresent 的移植）：
 * 1) 学号精确对上 → 记该人（重名自动区分）
 * 2) 名字在名单里唯一 → 直接记
 * 3) 名字在名单里同名多人且无学号区分 → 进「重名待确认」，不自动记
 * 4) 名单外识别项 → 进 extras
 */
export function applyPresent(task, candidates, sourceLabel, nowIso) {
  const cands = cleanCandidates(candidates);
  const toMark = new Set();
  const newPending = new Set();
  const groups = new Map();
  for (const p of task.roster) {
    const k = normName(p.name);
    if (!groups.has(k)) groups.set(k, []);
    groups.get(k).push(p);
  }
  for (const persons of groups.values()) {
    const rep = persons[0].name;
    const hitCands = cands.filter((c) => nameMatches(c.name, rep));
    if (!hitCands.length) continue;
    const bySid = new Set();
    for (const c of hitCands) {
      if (!c.sid) continue;
      for (const p of persons) if (p.sid && sidEq(c.sid, p.sid)) bySid.add(p.id);
    }
    if (bySid.size) { for (const id of bySid) toMark.add(id); continue; }
    if (persons.length === 1) { toMark.add(persons[0].id); continue; }
    const unresolved = persons.filter((p) => !isFound(task, p));
    if (!unresolved.length) continue;
    newPending.add(rep);
  }

  const extraNames = [];
  for (const c of cands) {
    const hitRoster = task.roster.some((p) => nameMatches(c.name, p.name));
    const hitSid = c.sid && task.roster.some((p) => p.sid && sidEq(c.sid, p.sid));
    if (!hitRoster && !hitSid && !extraNames.includes(c.name)) extraNames.push(c.name);
  }

  const added = [];
  const dup = [];
  for (const id of toMark) {
    const p = task.roster.find((x) => x.id === id);
    if (!p) continue;
    if (task.checked.includes(id)) dup.push(personLabel(p));
    else { task.checked.push(id); added.push(personLabel(p)); }
  }
  for (const x of extraNames) if (!task.extras.includes(x)) task.extras.push(x);
  for (const n of newPending) if (!task.dupPending.includes(n)) task.dupPending.push(n);
  task.batches.push({ time: nowIso, source: String(sourceLabel || '文本').slice(0, 20), added, dup });
  if (task.batches.length > NC_BATCH_KEEP) task.batches = task.batches.slice(-NC_BATCH_KEEP);
  pruneDupPending(task);
  const autoClosed = checkAutoClose(task, nowIso);
  task.updatedAt = nowIso;
  return {
    added, dup,
    newPending: [...newPending],
    extras: extraNames,
    matched: toMark.size,
    autoClosed,
  };
}

/**
 * 干跑预览（不改原 task）：把候选名单在副本上跑一遍 applyPresent，返回
 * 本次会新增核对 / 之前已核对过 / 名单外 / 待确认同名 / 录入后还差几人 / 是否自动关闭。
 */
export function previewPresent(task, candidates, sourceLabel, nowIso) {
  const copy = {
    ...task,
    roster: (task.roster || []).map((p) => ({ ...p })),
    checked: [...(task.checked || [])],
    dupPending: [...(task.dupPending || [])],
    extras: [...(task.extras || [])],
    batches: [],
  };
  const result = applyPresent(copy, candidates, sourceLabel, nowIso || new Date().toISOString());
  const total = copy.roster.length;
  const found = copy.checked.length;
  return {
    result,
    would: {
      total,
      foundBefore: (task.checked || []).length,
      foundAfter: found,
      missingAfter: Math.max(0, total - found),
      added: result.added.length,
      already: result.dup.length,
      extras: result.extras.length,
      pendingDup: result.newPending.length,
      autoClosed: result.autoClosed,
    },
  };
}

/**
 * 录入一批名单核查结果（与网页 `/present`、智能体草稿确认共用同一逻辑）：
 * 校验任务存在且未关闭 → applyPresent → 保存任务。返回 { result, task }。
 */
export function applyNamecheckBatch({ store, classId, taskId, candidates, source = '文本', nowIso }) {
  const id = Number(taskId);
  if (!Number.isInteger(id) || id <= 0) fail(400, '需要提供核对任务编号 taskId（可先用 namecheck_summary 查看）');
  const task = store.getNamecheckTask(classId, id);
  if (!task) fail(404, `没有找到编号为 ${id} 的核对任务`);
  if (task.closedAt) fail(409, `核对任务「${task.title}」已关闭，请先在名单核查页重新开启再录入`);
  const cands = cleanCandidates(candidates);
  if (!cands.length) fail(400, '没有识别到可核对的名字');
  const result = applyPresent(task, cands, String(source || '文本').slice(0, 20), nowIso || store.now());
  store.saveNamecheckTask(classId, task.id, task);
  return { result, task };
}

/** 替换名单（Excel / 文本导入）：已核对记录按学号精确保留，否则姓名唯一时保留 */
export function replaceRoster(task, list, nowIso) {
  const cleaned = cleanRosterList(list);
  const oldPeople = task.checked.map((id) => task.roster.find((p) => p.id === id)).filter(Boolean);
  task.roster = cleaned.map((p) => ({ id: genPersonId(), name: p.name, sid: p.sid || '' }));
  task.checked = task.roster.filter((p) => {
    if (p.sid && oldPeople.some((o) => o.sid && sidEq(o.sid, p.sid))) return true;
    return oldPeople.some((o) => o.name === p.name) && sameNameCount(task, p.name) === 1;
  }).map((p) => p.id);
  task.dupPending = [];
  if (task.closedAt && task.autoClosed && task.roster.length > task.checked.length) {
    task.closedAt = null;
    task.autoClosed = false;
  }
  task.updatedAt = nowIso;
  return { count: task.roster.length, dups: dupNamesIn(task.roster) };
}

export function removePerson(task, personId, nowIso) {
  const p = task.roster.find((x) => x.id === personId);
  if (!p) return null;
  task.roster = task.roster.filter((x) => x.id !== personId);
  task.checked = task.checked.filter((x) => x !== personId);
  pruneDupPending(task);
  if (task.closedAt && task.autoClosed && task.roster.length > task.checked.length) {
    task.closedAt = null;
    task.autoClosed = false;
  }
  task.updatedAt = nowIso;
  return p;
}

/** 名单外人员：加入本任务名单（未核对，需再点他一下） */
export function addExtraToRoster(task, name, nowIso) {
  if (task.closedAt) throw new Error('closed');
  if (!task.extras.includes(name)) return null;
  task.roster.push({ id: genPersonId(), name, sid: '' });
  task.extras = task.extras.filter((x) => x !== name);
  task.updatedAt = nowIso;
  return name;
}

export function removeExtra(task, name, nowIso) {
  if (!task.extras.includes(name)) return false;
  task.extras = task.extras.filter((x) => x !== name);
  task.updatedAt = nowIso;
  return true;
}

export function dismissDup(task, name, nowIso) {
  const before = task.dupPending.length;
  task.dupPending = task.dupPending.filter((x) => x !== name);
  if (task.dupPending.length === before) return false;
  task.updatedAt = nowIso;
  return true;
}

export function closeManual(task, nowIso) {
  if (task.closedAt) return false;
  task.closedAt = nowIso;
  task.autoClosed = false;
  task.updatedAt = nowIso;
  return true;
}

export function reopen(task, nowIso) {
  if (!task.closedAt) return false;
  task.closedAt = null;
  task.autoClosed = false;
  task.updatedAt = nowIso;
  return true;
}

export function clearStats(task, nowIso) {
  task.checked = [];
  task.dupPending = [];
  task.extras = [];
  task.batches = [];
  if (task.closedAt) { task.closedAt = null; task.autoClosed = false; }
  task.updatedAt = nowIso;
}

/* ===================== 文案：核查结果 / 微信提醒 / 识图 ===================== */

export function buildResultText(task) {
  const found = foundOf(task);
  const missing = missingOf(task);
  const pending = pendingDupNames(task);
  const lines = [];
  lines.push(`【名单核查 · ${task.title}】${task.closedAt ? (task.autoClosed ? '（已完成）' : '（已关闭）') : ''}`);
  lines.push(`应到 ${task.roster.length} 人，已核对 ${found.length} 人${missing.length ? `，还差 ${missing.length} 人。` : '。全部核对完成 ✅'}`);
  if (missing.length) lines.push(`还没核对（${missing.length}人）：` + missing.map(personLabel).join('、'));
  if (pending.length) lines.push(`⚠️ 重名待人工确认（识别到但无法区分是谁，名单内未核对者按学号区分）：` + pending.join('、'));
  if (task.extras.length) lines.push(`另有名单外识别到的名字（请人工核对）：` + task.extras.join('、'));
  return lines.join('\n');
}

export function buildRemind(task, { group = '', reason = '' } = {}) {
  const missing = missingOf(task);
  if (!missing.length) return { hasTargets: false, count: 0, body: '', prompt: '' };
  const g = String(group || '').trim() || '班级微信群';
  const why = String(reason || '').trim() || task.title;
  const names = missing.map(personLabel).join('、');
  const body = `关于「${task.title}」：还没有${why}的同学，看到消息请尽快处理；已完成的同学请忽略。有特殊情况请私聊班长。谢谢配合！`;
  const prompt = `请用微信桌面端把下面这条提醒消息发到微信群「${g}」，并真实@以下 ${missing.length} 位同学（发送时逐个用选人弹窗@：先输入@触发选人弹窗，再粘贴姓名点选；遇到搜不到或有歧义的名字先停下来问我，不要盲选）：\n\n`
    + `需要@的同学（${missing.length}人）：${names}\n\n`
    + `消息正文（正文开头逐个真实@上面这些同学，正文@直接粘贴即可）：\n${body}\n\n`
    + '发送前先把完整草稿给我确认；发送完成后截图回报。消息末尾带上「（本条由 WorkBuddy 发送）」。';
  return { hasTargets: true, count: missing.length, body, prompt };
}

/** 自配识图 API 的提示词（返回严格 JSON，便于解析） */
export function ocrSystemPrompt(askSid) {
  return '你是人名识别助手。从图片中提取所有出现的中文姓名（2-4个字的姓名）。忽略日期、标题、数字、英文等内容。如果图片里有人名列表、接龙、签到表、聊天记录，把每个姓名都提取出来，注意去重。'
    + (askSid ? '如果图片中每个人的名字旁边带学号（如 M20250101 这样的编号），把学号一并提取并对应到人。' : '')
    + '只输出JSON：{"names":[{"name":"张三","sid":"M20250101"}]}' + (askSid ? '，没有学号的人 sid 留空字符串。' : '，sid 字段统一为空字符串。') + '不要输出任何其他文字。';
}

export function ocrUserText(askSid) {
  return askSid
    ? '请提取这张图片中出现的所有人（含旁边的学号，如有），输出JSON {"names":[{"name":"...","sid":"..."}]}。'
    : '请提取这张图片中出现的所有人名，输出JSON {"names":[{"name":"...","sid":""}]}。';
}

export function parseNamesJson(s, askSid) {
  try {
    let t = String(s || '').replace(/```json|```/g, '').trim();
    const m = t.match(/\{[\s\S]*\}/) || t.match(/\[[\s\S]*\]/);
    if (!m) return [];
    const obj = JSON.parse(m[0]);
    const arr = Array.isArray(obj) ? obj : (obj.names || obj.result || obj.data || []);
    return arr.map((x) => {
      if (typeof x === 'string') return { name: x.trim(), sid: '' };
      return { name: String(x.name || '').trim(), sid: askSid ? String(x.sid || '').trim() : '' };
    }).filter((x) => /^[\u4e00-\u9fa5A-Za-z·\s]{2,6}$/.test(x.name));
  } catch { return []; }
}

/** 给本机 WorkBuddy 的识图提示词（截图不经过工作台；用户把提示词 + 截图发给 WorkBuddy，再把结果粘贴到「粘贴文本」） */
export function workbuddyOcrPrompt({ hasDup = false } = {}) {
  return '请识别我随后发给你的截图里出现的所有中文姓名（2-4 个字的姓名，去重；忽略日期、标题、数字、英文）。\n'
    + (hasDup ? '如果截图里名字旁边带学号（如 M20250101），请一并写出，方便我区分重名同学。\n' : '')
    + '只按下面格式逐行输出能明确辨认的姓名，不要编号、不要解释、不要输出任何其他文字；辨认不清的名字不要猜、直接跳过：\n'
    + '姓名\n'
    + '姓名 学号\n\n'
    + '（截图里若有人名列表、接龙、签到表或聊天记录，请把每个人名都提取出来。）识别完成后我会把结果粘贴回名单核查的「粘贴文本」里。';
}

/* ===================== 表格列猜测 / 老师表格匹配 ===================== */

export function guessNameCol(headers, dataRows) {
  let best = -1;
  let bestScore = -1;
  (headers || []).forEach((h, i) => {
    let s = 0;
    if (/姓名|名字|学生/.test(h)) s += 100;
    let cn = 0;
    let tot = 0;
    for (const r of (dataRows || []).slice(0, 40)) {
      const v = normName(String((r || [])[i] ?? ''));
      if (!v) continue;
      tot++;
      if (CN_NAME.test(v)) cn++;
    }
    if (tot) s += Math.round((cn / tot) * 50);
    if (s > bestScore) { bestScore = s; best = i; }
  });
  return bestScore > 0 ? best : -1;
}

export function guessSidCol(headers) {
  return (headers || []).findIndex((h) => /学号/.test(String(h)));
}

function matchRosterRow(task, name, sid) {
  let p = null;
  if (sid) p = task.roster.find((x) => x.sid && sidEq(x.sid, sid)) || null;
  if (p) return { p, bySid: true };
  if (name) {
    const cands = task.roster.filter((x) => nameMatches(x.name, name));
    if (cands.length === 1) return { p: cands[0], bySid: false };
    if (cands.length > 1) {
      const st = isFound(task, cands[0]);
      if (cands.every((c) => isFound(task, c) === st)) return { multi: cands, st, bySid: false };
      return null;
    }
  }
  return null;
}

/**
 * 把核对状态反填到老师给的原始表格（保留原表头与各行，新增一列核对状态）。
 * 匹配：先学号精确，其次姓名唯一；同名多态不一致 → 无法判定（视为未匹配，整行标黄）。
 */
export function buildExportAOA(task, parsed, { colName = '核对状态', vOn = '已核查', vOff = '未核查' } = {}) {
  const headers = parsed.headers || [];
  const dataRows = parsed.dataRows || [];
  const si = guessSidCol(headers);
  const ni = guessNameCol(headers, dataRows);
  if (ni < 0) throw new Error('没在表里找到「姓名」列');
  const unmatchedRows = [];
  const matchedIds = new Set();
  let bySid = 0;
  const rows = dataRows.map((r, idx) => {
    const name = String((r || [])[ni] ?? '').trim();
    const sid = si >= 0 ? String((r || [])[si] ?? '').trim() : '';
    const m = matchRosterRow(task, name, sid);
    let status = '';
    if (m && m.p) {
      status = isFound(task, m.p) ? vOn : vOff;
      matchedIds.add(m.p.id);
      if (m.bySid) bySid++;
    } else if (m && m.multi) {
      status = m.st ? vOn : vOff;
      for (const c of m.multi) matchedIds.add(c.id);
    } else {
      unmatchedRows.push(idx);
    }
    const out = [];
    for (let i = 0; i < headers.length; i++) out.push((r && r[i] != null) ? r[i] : '');
    out.push(status);
    return out;
  });
  const notInExcel = task.roster.filter((p) => !matchedIds.has(p.id)).map(personLabel);
  const aoa = [[...headers, colName], ...rows];
  return {
    aoa, unmatchedRows, matchedRows: dataRows.length - unmatchedRows.length, bySid, notInExcel,
    totalRows: dataRows.length, nameCol: ni, sidCol: si,
  };
}

/** 任务 → 给前端的结构（附带统计与结果文本） */
export function publicTask(task) {
  const found = foundOf(task);
  const missing = missingOf(task);
  const dupNames = dupNamesIn(task.roster);
  const pending = pendingDupNames(task);
  return {
    id: task.id,
    title: task.title,
    roster: task.roster.map((p) => ({ id: p.id, name: p.name, sid: p.sid || '' })),
    checked: [...task.checked],
    dupPending: [...(task.dupPending || [])],
    extras: [...(task.extras || [])],
    batches: (task.batches || []).map((b) => ({ time: b.time, source: b.source, added: [...(b.added || [])], dup: [...(b.dup || [])] })),
    status: taskStatus(task),
    autoClosed: !!task.autoClosed,
    createdAt: task.createdAt,
    closedAt: task.closedAt || null,
    updatedAt: task.updatedAt,
    stats: { total: task.roster.length, found: found.length, missing: missing.length, pendingCount: pending.length },
    dupNames,
    pending,
    resultText: buildResultText(task),
  };
}
