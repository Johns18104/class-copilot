/**
 * 任务入参校验（纯函数）：网页普通接口与智能体草稿共用同一套口径。
 * 校验失败抛 HttpError（fail(400, 中文提示)）。
 */
import crypto from 'node:crypto';
import { fail } from './http.js';
import { MATERIAL_TYPES, MATERIAL_COLORS } from './material.js';

/** 收集任务允许的文件类别（键存库） */
export const ALLOW_TYPE_LABELS = { doc: '文档', sheet: '表格', slide: '演示', image: '图片', archive: '压缩包' };
export const ALLOW_TYPE_KEYS = Object.keys(ALLOW_TYPE_LABELS);
export const DEFAULT_ALLOW_TYPES = ['doc', 'sheet', 'image'];

export function parseAllowTypes(input) {
  const list = Array.isArray(input) ? input : String(input ?? '').split(',');
  const keys = [];
  for (const raw of list) {
    const k = String(raw || '').trim();
    if (ALLOW_TYPE_LABELS[k] && !keys.includes(k)) keys.push(k);
  }
  return keys;
}

export function parseDeadline(input) {
  if (input === null || input === undefined || input === '') return null;
  const d = new Date(input);
  if (Number.isNaN(d.getTime())) fail(400, '截止时间格式不正确');
  return d.toISOString();
}

export function parseMaxMb(input) {
  const n = Number(input);
  if (!Number.isFinite(n) || n < 1 || n > 100) fail(400, '单个文件大小上限请填 1–100 之间的数字（MB）');
  return Math.round(n);
}

/** 文档收集任务入参 → 干净字段（allowTypes 为逗号分隔字符串，与库字段一致） */
export function collectTaskInput(b = {}) {
  const title = String(b.title ?? '').trim().slice(0, 80);
  if (!title) fail(400, '请填写任务名称');
  const description = String(b.description ?? '').trim().slice(0, 1000);
  const deadline = parseDeadline(b.deadline);
  const allowTypes = parseAllowTypes(b.allowTypes ?? DEFAULT_ALLOW_TYPES);
  if (!allowTypes.length) fail(400, '至少选择一种允许的文件类型');
  const maxMb = b.maxMb === undefined || b.maxMb === '' ? 20 : parseMaxMb(b.maxMb);
  return { title, description, deadline, allowTypes: allowTypes.join(','), maxMb };
}

/** 纸质材料任务自动关闭时间：closeMode=auto 时必须有 future 时间；草稿工具直接传 autoCloseAt 也按自动关闭处理 */
export function parseMaterialAutoClose(b = {}) {
  const wantsAuto = b.closeMode === 'auto' || (b.closeMode === undefined && !!b.autoCloseAt);
  if (!wantsAuto) return null;
  if (!b.autoCloseAt) fail(400, '请选择自动关闭时间，或改回手动关闭');
  const d = new Date(b.autoCloseAt);
  if (Number.isNaN(d.getTime())) fail(400, '自动关闭时间格式不正确');
  if (d.getTime() <= Date.now() - 60000) fail(400, '自动关闭时间需要晚于现在');
  return d.toISOString();
}

/** 新建纸质任务时可附带的自定义状态（内置状态由 store.createMaterialTask 自动写入） */
export function parseMaterialStatuses(type, raw) {
  if (raw === undefined || raw === null) return [];
  if (!Array.isArray(raw)) fail(400, 'statuses 需要是数组（每项 { label, color?, isDone? }）');
  if (raw.length > 20) fail(400, '自定义状态最多 20 个');
  const out = [];
  for (const item of raw) {
    const it = typeof item === 'string' ? { label: item } : (item && typeof item === 'object' ? item : {});
    const label = String(it.label ?? '').trim().slice(0, 20);
    if (!label) fail(400, '自定义状态需要填写名称（1–20 字）');
    const color = String(it.color || 'slate');
    if (!MATERIAL_COLORS.includes(color)) fail(400, `状态颜色只能是：${MATERIAL_COLORS.join(' / ')}`);
    out.push({ label, color, isDone: type === 'other' ? false : !!it.isDone });
  }
  return out;
}

/** 纸质材料任务入参 → 干净字段（含自定义状态列表） */
export function materialTaskInput(b = {}) {
  const type = String(b.type || 'collect');
  if (!MATERIAL_TYPES[type]) fail(400, '任务类型只能是 收集 / 发放 / 其他');
  const title = String(b.title ?? '').trim().slice(0, 80);
  if (!title) fail(400, '请填写任务名称');
  const notice = String(b.notice ?? '').trim().slice(0, 500);
  const deadline = String(b.deadline ?? '').trim().slice(0, 60);
  const autoCloseAt = parseMaterialAutoClose(b);
  const statuses = parseMaterialStatuses(type, b.statuses);
  return { type, title, notice, deadline, autoCloseAt, statuses };
}

/** 按已校验的纸质材料任务入参建任务：createMaterialTask 自带内置状态，再补自定义状态 */
export function createMaterialTaskFromInput(store, classId, input) {
  const taskId = store.createMaterialTask({
    classId, type: input.type, title: input.title, notice: input.notice,
    deadline: input.deadline, autoCloseAt: input.autoCloseAt,
  });
  for (const s of input.statuses || []) {
    store.addMaterialStatus(taskId, { key: 'c_' + crypto.randomBytes(5).toString('hex'), label: s.label, color: s.color, isDone: !!s.isDone });
  }
  return taskId;
}
