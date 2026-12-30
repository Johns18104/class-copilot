/**
 * 智能体草稿：校验 → 摘要 → 确认执行。
 *
 * - 草稿只是「建议」：确认前不改任何业务数据；智能体（MCP）只能写 agent_drafts；
 * - 校验与网页普通接口共用 task-input.js；确认执行复用同一份创建逻辑；
 * - 草稿 payload 只存名单 id / 姓名等必要信息，不存邮箱、手机号；
 * - 两级确认：普通管理员只能提交（submitted），超管批准（approve）后才执行；超管自己的草稿确认即执行。
 */
import { fail } from './http.js';
import { MATERIAL_TYPES } from './material.js';
import { ALLOW_TYPE_LABELS, collectTaskInput, materialTaskInput, createMaterialTaskFromInput } from './task-input.js';
import { EMAIL_RE } from './mail.js';
import { applyNamecheckBatch, cleanCandidates, extractCandidatesFromText, previewPresent } from './namecheck.js';

export const DRAFT_KINDS = {
  collect_task: '新建收集任务',
  material_task: '新建纸质材料任务',
  mail_notice: '发送邮件通知',
  treehole_note: '树洞处理备注',
  namecheck_batch: '名单核查录入',
};

export const DRAFT_STATUS_LABELS = {
  pending: '待确认',
  submitted: '待超管审批',
  confirmed: '已确认',
  rejected: '已驳回',
  dismissed: '已忽略',
};

const TREEHOLE_STATUS_LABELS = { read: '已读', done: '已处理', unread: '未读' };

/** ISO 时间 → 本地可读「12月31日 15:00」（不确定的输入原样截断返回） */
function fmtWhen(v) {
  const d = new Date(v);
  if (Number.isNaN(d.getTime())) return String(v || '').slice(0, 40);
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getMonth() + 1}月${d.getDate()}日 ${p(d.getHours())}:${p(d.getMinutes())}`;
}

function sidNorm(v) {
  return String(v ?? '').trim().toLowerCase().replace(/^m/, '').replace(/[\s-]/g, '');
}

/** 收件人解析：不传 / 'all' → 全班；数组里可写姓名、学号或 rosterId；同名必须带学号 */
export function resolveMailTargets(store, classId, targets) {
  const roster = store.listRoster(classId);
  if (roster.length === 0) fail(400, '班级名单还是空的，请先到「班级名单」导入同学名单');
  if (targets === undefined || targets === null || targets === '' || targets === 'all'
    || (targets && typeof targets === 'object' && !Array.isArray(targets) && targets.all === true)) {
    return roster.map((r) => r.id);
  }
  if (!Array.isArray(targets) || targets.length === 0) {
    fail(400, 'targets 需要是姓名 / 学号数组；不传或传 "all" 表示全班');
  }
  const byName = new Map();
  const byNo = new Map();
  for (const r of roster) {
    if (!byName.has(r.name)) byName.set(r.name, []);
    byName.get(r.name).push(r);
    if (r.studentNo) byNo.set(sidNorm(r.studentNo), r);
  }
  const ids = [];
  const unknown = [];
  const dup = [];
  for (const raw of targets) {
    let hit = null;
    if (typeof raw === 'number' && Number.isInteger(raw) && raw > 0) {
      hit = roster.find((r) => r.id === raw) || null;
    } else {
      const s = String(raw ?? '').trim();
      if (!s) continue;
      if (byNo.has(sidNorm(s))) hit = byNo.get(sidNorm(s));
      else if (byName.has(s)) {
        const list = byName.get(s);
        if (list.length === 1) hit = list[0];
        else { dup.push(s); continue; }
      }
    }
    if (!hit) { unknown.push(String(raw)); continue; }
    if (!ids.includes(hit.id)) ids.push(hit.id);
  }
  if (unknown.length) fail(400, `名单里找不到这些同学：${unknown.join('、')}（可以先用 search 工具或在网页名单页核对）`);
  if (dup.length) fail(400, `这些姓名在名单里重名，请改用学号指定：${dup.join('、')}`);
  if (!ids.length) fail(400, '请选择至少一位收件人');
  return ids;
}

/** 校验草稿 payload 并生成中文摘要；返回 { payload 干净值, summary } */
export function normalizeDraft({ kind, payload, store, classId }) {
  const p = payload && typeof payload === 'object' && !Array.isArray(payload) ? payload : {};
  if (kind === 'collect_task') {
    const input = collectTaskInput(p);
    const types = input.allowTypes.split(',').map((k) => ALLOW_TYPE_LABELS[k] || k).join('、');
    let summary = `新建文档收集任务「${input.title}」：${input.deadline ? `截止 ${fmtWhen(input.deadline)}` : '不设截止'}，允许 ${types}，单个文件 ≤ ${input.maxMb}MB`;
    if (input.description) summary += `，说明「${input.description.slice(0, 40)}${input.description.length > 40 ? '…' : ''}」`;
    return { payload: input, summary: summary.slice(0, 500) };
  }
  if (kind === 'material_task') {
    const input = materialTaskInput(p);
    const meta = MATERIAL_TYPES[input.type] || MATERIAL_TYPES.other;
    let summary = `新建纸质材料任务「${input.title}」（${meta.label}）`;
    if (input.deadline) summary += `，截止「${input.deadline}」`;
    if (input.autoCloseAt) summary += `，${fmtWhen(input.autoCloseAt)} 自动关闭`;
    if (input.statuses.length) {
      summary += `，自定义状态：${input.statuses.map((s) => s.label + (s.isDone ? `（${meta.doneLabel}）` : '')).join('、')}`;
    }
    if (input.notice) summary += `，说明「${input.notice.slice(0, 40)}${input.notice.length > 40 ? '…' : ''}」`;
    return { payload: input, summary: summary.slice(0, 500) };
  }
  if (kind === 'mail_notice') {
    const subject = String(p.subject ?? '').trim().slice(0, 120);
    if (!subject) fail(400, '请填写邮件主题（不超过 120 字）');
    const body = String(p.body ?? '').trim().slice(0, 5000);
    if (!body) fail(400, '请填写邮件正文（不超过 5000 字）');
    const rosterIds = resolveMailTargets(store, classId, p.targets);
    const roster = new Map(store.listRoster(classId).map((r) => [r.id, r]));
    const noEmail = rosterIds.map((id) => roster.get(id)).filter((r) => !r || !EMAIL_RE.test(String(r.email || '').trim())).map((r) => (r ? r.name : '?'));
    if (noEmail.length) fail(400, `这些同学没有邮箱（或邮箱格式不正确），请先到「班级名单」补全：${noEmail.join('、')}`);
    const rosterCount = store.listRoster(classId).length;
    const all = rosterIds.length === rosterCount;
    const summary = `向${all ? '全班' : ` ${rosterIds.length} 位同学`}发送邮件通知「${subject}」：${body.slice(0, 40)}${body.length > 40 ? '…' : ''}`;
    return { payload: { subject, body, rosterIds }, summary: summary.slice(0, 500) };
  }
  if (kind === 'treehole_note') {
    const postId = Number(p.postId);
    if (!Number.isInteger(postId) || postId <= 0) fail(400, '需要提供树洞留言编号 postId（可先用 treehole_unread 查看）');
    const post = store.getTreeholePost(classId, postId);
    if (!post) fail(404, `没有找到编号为 ${postId} 的树洞留言`);
    let note;
    if (p.note !== undefined && p.note !== null) {
      const s = String(p.note).trim();
      if (s.length > 500) fail(400, '备注最多 500 字');
      if (s) note = s;
    }
    const status = String(p.markStatus ?? p.status ?? '').trim();
    if (status && !['read', 'done'].includes(status)) fail(400, 'markStatus 只能是 read（已读）或 done（已处理）');
    if (note === undefined && !status) fail(400, '请至少填写备注 note，或标记状态 markStatus（read / done）');
    const parts = [];
    if (status) parts.push(`状态→${TREEHOLE_STATUS_LABELS[status]}`);
    if (note !== undefined) parts.push(`备注「${note.slice(0, 40)}${note.length > 40 ? '…' : ''}」`);
    const clean = { postId };
    if (note !== undefined) clean.note = note;
    if (status) clean.status = status;
    return { payload: clean, summary: `树洞留言 #${postId}：${parts.join('，')}`.slice(0, 500) };
  }
  if (kind === 'namecheck_batch') {
    const taskId = Number(p.taskId);
    if (!Number.isInteger(taskId) || taskId <= 0) fail(400, '需要提供核对任务编号 taskId（可先用 namecheck_summary 查看）');
    const task = store.getNamecheckTask(classId, taskId);
    if (!task) fail(404, `没有找到编号为 ${taskId} 的核对任务`);
    if (task.closedAt) fail(409, `核对任务「${task.title}」已关闭，请先在名单核查页重新开启再录入`);
    let raw = p.names !== undefined ? p.names : p.text;
    if (typeof raw === 'string') raw = extractCandidatesFromText(raw);
    const candidates = cleanCandidates(raw);
    if (!candidates.length) fail(400, '没有识别到可核对的名字（请把识图结果里的姓名逐行放进 names）');
    const { would } = previewPresent(task, candidates, '智能体识图', store.now());
    const preview = {
      total: would.total, foundBefore: would.foundBefore, foundAfter: would.foundAfter, missingAfter: would.missingAfter,
      added: would.added, already: would.already, extras: would.extras, pendingDup: would.pendingDup, autoClosed: would.autoClosed,
    };
    let summary = `名单核查「${task.title}」录入 ${candidates.length} 个名字：新增核对 ${preview.added} 人`;
    if (preview.already) summary += `、已核对过 ${preview.already} 人`;
    if (preview.extras) summary += `、名单外 ${preview.extras} 人`;
    if (preview.pendingDup) summary += `、待确认同名 ${preview.pendingDup} 个`;
    summary += preview.autoClosed ? '；录入后全员核对完成，将自动关闭' : `；录入后还差 ${preview.missingAfter} 人`;
    return { payload: { taskId, title: task.title, candidates, preview }, summary: summary.slice(0, 500) };
  }
  fail(400, `不支持的草稿类型：${String(kind).slice(0, 30)}`);
}

/**
 * 确认/批准草稿后真正执行（调用方负责状态流转与审计）。
 * mailNotice: mail-routes 暴露的 sendNotice({ classId, actor, subject, body, rosterIds, baseUrl })。
 */
export function confirmDraft({ store, mailNotice, classId, draft, actor, baseUrl }) {
  const p = draft.payload || {};
  if (draft.kind === 'collect_task') {
    if (store.rosterCount(classId) === 0) fail(400, '班级名单还是空的，请先到「班级名单」导入同学名单');
    const input = collectTaskInput({
      title: p.title, description: p.description, deadline: p.deadline,
      allowTypes: Array.isArray(p.allowTypes) ? p.allowTypes : p.allowTypes, maxMb: p.maxMb,
    });
    const taskId = store.createCollectTask({ classId, ...input, createdBy: actor.id ?? null });
    store.audit(classId, actor, 'collect.task.create', `新建收集任务「${input.title}」（来自智能体草稿 #${draft.id}）`);
    return { taskId, link: '#/collect', message: `已创建文档收集任务「${input.title}」（编号 ${taskId}）` };
  }
  if (draft.kind === 'material_task') {
    if (store.rosterCount(classId) === 0) fail(400, '班级名单还是空的，请先到「班级名单」导入同学名单');
    const input = materialTaskInput(p);
    const taskId = createMaterialTaskFromInput(store, classId, input);
    store.audit(classId, actor, 'material.task.create',
      `新建纸质材料任务「${input.title}」（${MATERIAL_TYPES[input.type].label}，来自智能体草稿 #${draft.id}）`);
    return { taskId, link: '#/material', message: `已创建纸质材料任务「${input.title}」（编号 ${taskId}）` };
  }
  if (draft.kind === 'mail_notice') {
    if (typeof mailNotice !== 'function') fail(500, '邮件通道未就绪');
    const out = mailNotice({
      classId, actor, subject: p.subject, body: p.body, rosterIds: p.rosterIds, baseUrl,
    });
    return {
      sendId: out.sendId, jobId: out.jobId, toSend: out.toSendCount, skipped: out.skipped.length, link: '#/mail',
      message: `已创建邮件通知「${p.subject}」：${out.toSendCount} 人进入发送队列` + (out.skipped.length ? `，${out.skipped.length} 人因 10 分钟内已发过同主题自动跳过` : ''),
    };
  }
  if (draft.kind === 'treehole_note') {
    const fields = {};
    if (p.note !== undefined) fields.note = p.note;
    if (p.status) fields.status = p.status;
    const n = store.updateTreeholePost(classId, p.postId, fields);
    if (!n) fail(404, '这条树洞留言不存在或已被删除');
    store.audit(classId, actor, 'treehole.update', `处理树洞 #${p.postId}（来自智能体草稿 #${draft.id}）`);
    return { postId: p.postId, link: '#/treehole', message: `树洞留言 #${p.postId} 已更新` };
  }
  if (draft.kind === 'namecheck_batch') {
    const { result, task } = applyNamecheckBatch({
      store, classId, taskId: p.taskId, candidates: p.candidates, source: '智能体识图',
    });
    let msg = `已录入名单核查「${task.title}」：新增核对 ${result.added.length} 人`;
    if (result.dup.length) msg += `、已核对过 ${result.dup.length} 人`;
    if (result.extras.length) msg += `、名单外 ${result.extras.length} 人`;
    if (result.newPending.length) msg += `、待确认同名 ${result.newPending.length} 个`;
    msg += result.autoClosed
      ? '；全员核对完成，任务已自动关闭'
      : `；还差 ${Math.max(0, task.roster.length - task.checked.length)} 人`;
    return { taskId: task.id, link: '#/namecheck', message: msg };
  }
  fail(400, `不支持的草稿类型：${String(draft.kind).slice(0, 30)}`);
}
