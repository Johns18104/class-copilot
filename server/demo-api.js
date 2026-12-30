/**
 * 对外只读演示接口（仅演示模式存在，供扣子等公开演示智能体 / 第三方演示调用）：
 * - GET  /api/demo/openapi.json     OpenAPI 3.0 描述（每个只读工具一个 POST 路径 + draft_preview，供「自定义插件」导入）
 * - POST /api/demo/tool             { name, args } 通用入口
 * - POST /api/demo/tool/<工具名>     body 即 args（OpenAPI 里每个工具对应的路径）
 *
 * 边界：
 * - 只读内存演示库（虚构示范班），不触达真实数据；
 * - 白名单 = 只读工具 + draft_preview（只校验并返回草稿摘要 / 预览，不落库、不创建任何东西）；
 * - 不提供 draft_* 写草稿工具、不提供 /api/mcp、不提供任何业务写接口（演示实例其余非 GET 请求 403）；
 * - 按 IP 限流（默认 240 次/分钟，CC_DEMO_RATE_MAX 可调）。
 */
import { fail } from './http.js';
import { normalizeDraft, DRAFT_KINDS } from './drafts.js';

const RATE_WINDOW_MS = 60 * 1000;
const DEFAULT_RATE_MAX = 240;

function rateMax() {
  const n = Number(process.env.CC_DEMO_RATE_MAX);
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : DEFAULT_RATE_MAX;
}

function plainObject(v) {
  return v && typeof v === 'object' && !Array.isArray(v) ? v : {};
}

function parseArgs(v) {
  if (typeof v === 'string') {
    try { return plainObject(JSON.parse(v)); } catch { return {}; }
  }
  return plainObject(v);
}

function shortDesc(desc) {
  const s = String(desc || '').trim();
  const cut = s.search(/[：。]/);
  const head = cut > 0 ? s.slice(0, cut) : s;
  return head.length > 60 ? head.slice(0, 58) + '…' : head;
}

/* ---------- draft_preview 精简入参（扁平字段，方便扣子等平台自动生成参数表单） ---------- */
const PREVIEW_SCHEMA = {
  type: 'object',
  properties: {
    kind: {
      type: 'string',
      enum: ['collect_task', 'material_task', 'mail_notice', 'treehole_note', 'namecheck_batch'],
      description: '草稿类型：collect_task 收集任务 / material_task 纸质材料任务 / mail_notice 邮件通知 / treehole_note 树洞备注 / namecheck_batch 名单核查录入',
    },
    title: { type: 'string', description: '任务名称（collect_task / material_task 用）' },
    description: { type: 'string', description: '任务说明（collect_task 用）' },
    deadline: { type: 'string', description: '截止时间（collect_task 用 ISO 8601；material_task 用文字，如 12月31日）' },
    allowTypes: { type: 'array', items: { type: 'string', enum: ['doc', 'sheet', 'slide', 'image', 'archive'] }, description: '允许上传的类型（collect_task 用）' },
    maxMb: { type: 'integer', minimum: 1, maximum: 100, description: '单文件上限 MB（collect_task 用）' },
    type: { type: 'string', enum: ['collect', 'distribute', 'other'], description: '纸质任务类型（material_task 用）：collect 收集 / distribute 发放 / other 其他' },
    notice: { type: 'string', description: '说明（material_task 用）' },
    autoCloseAt: { type: 'string', description: '自动关闭时间 ISO 8601（material_task 用，可选）' },
    statuses: {
      type: 'array',
      description: '自定义状态（material_task 用，可选）',
      items: {
        type: 'object',
        properties: {
          label: { type: 'string' },
          color: { type: 'string', enum: ['slate', 'blue', 'green', 'yellow', 'orange', 'red', 'purple'] },
          isDone: { type: 'boolean' },
        },
        required: ['label'],
      },
    },
    subject: { type: 'string', description: '邮件主题（mail_notice 用）' },
    body: { type: 'string', description: '邮件正文（mail_notice 用）' },
    targets: { type: 'array', items: { type: 'string' }, description: '收件人姓名或学号（mail_notice 用；不填表示全班）' },
    postId: { type: 'integer', minimum: 1, description: '树洞留言编号（treehole_note 用）' },
    note: { type: 'string', description: '内部备注（treehole_note 用）' },
    markStatus: { type: 'string', enum: ['read', 'done'], description: '标记状态（treehole_note 用）' },
    taskId: { type: 'integer', minimum: 1, description: '名单核查任务编号（namecheck_batch 用）' },
    names: { type: 'array', items: { type: 'string' }, description: '识别出的姓名列表，可写「张三」或「张三 M2026001」（namecheck_batch 用）' },
  },
  required: ['kind'],
  additionalProperties: false,
};

export function createDemoApiHandlers({ tools, store, config, version }) {
  const readNames = new Set(tools.readOnlyNames || []);
  const defs = new Map((tools.definitions || []).map((d) => [d.name, d]));
  const buckets = new Map();

  function rateOk(ip) {
    const now = Date.now();
    const key = ip || 'unknown';
    let b = buckets.get(key);
    if (!b || now - b.start >= RATE_WINDOW_MS) {
      b = { start: now, count: 0 };
      buckets.set(key, b);
      if (buckets.size > 5000) {
        for (const [k, v] of buckets) if (now - v.start >= RATE_WINDOW_MS) buckets.delete(k);
      }
    }
    b.count += 1;
    return b.count <= rateMax();
  }

  function previewDraft(args) {
    const a = parseArgs(args);
    const kind = String(a.kind || '').trim();
    if (!kind) fail(400, 'draft_preview 需要 kind（collect_task / material_task / mail_notice / treehole_note / namecheck_batch）');
    const payload = { ...a };
    delete payload.kind;
    const classes = store.listClasses();
    if (!classes.length) fail(500, '演示数据未初始化');
    const classId = classes[0].id;
    const { payload: clean, summary } = normalizeDraft({ kind, payload, store, classId });
    return {
      kind, kindLabel: DRAFT_KINDS[kind] || kind, summary, payload: clean,
      applied: false,
      nextStep: '这是只读演示：草稿只做预览，没有保存、也不会创建任务或发送通知；真实使用时请在 Class Copilot 本机版网页「待确认」里点确认才会生效。',
    };
  }

  function execute(name, args, ctx) {
    if (!rateOk(ctx.ip)) fail(429, '演示接口请求过于频繁，请稍后再试');
    const tool = String(name || '');
    if (tool === 'draft_preview') return { ok: true, result: previewDraft(args) };
    if (!readNames.has(tool)) {
      fail(404, `演示接口不提供工具「${tool.slice(0, 40)}」：只开放只读工具与 draft_preview（清单见 /api/demo/openapi.json）`);
    }
    try {
      const result = tools.call(tool, parseArgs(args));
      return { ok: true, result };
    } catch (err) {
      if (err && err.agentError) fail(400, err.message);
      throw err;
    }
  }

  function baseUrlOf(ctx) {
    if (config.appUrl) return config.appUrl;
    const xfProto = String(ctx.req.headers['x-forwarded-proto'] || '').split(',')[0].trim();
    const xfHost = String(ctx.req.headers['x-forwarded-host'] || '').split(',')[0].trim();
    const proto = xfProto || (ctx.secure ? 'https' : 'http');
    const host = xfHost || ctx.req.headers.host || `127.0.0.1:${config.port}`;
    return `${proto}://${host}`;
  }

  function buildOpenApi(ctx) {
    const paths = {};
    for (const name of tools.readOnlyNames || []) {
      const def = defs.get(name) || { name, description: '', inputSchema: { type: 'object', properties: {}, additionalProperties: false } };
      const schema = def.inputSchema || { type: 'object', properties: {}, additionalProperties: false };
      const hasProps = !!(schema.properties && Object.keys(schema.properties).length);
      paths[`/api/demo/tool/${name}`] = {
        post: {
          operationId: name,
          summary: shortDesc(def.description),
          description: def.description,
          requestBody: {
            required: hasProps,
            content: { 'application/json': { schema } },
          },
          responses: {
            200: {
              description: '成功：{ ok: true, result: ... }（数据来自虚构示范班，只读）',
              content: { 'application/json': { schema: { type: 'object', additionalProperties: true } } },
            },
          },
        },
      };
    }
    paths['/api/demo/tool/draft_preview'] = {
      post: {
        operationId: 'draft_preview',
        summary: '草稿预览：校验并返回中文摘要（不保存、不执行）',
        description: '按 kind 校验草稿参数并返回摘要与参数预览，演示「智能体只出草稿、真人确认才生效」；本接口不会保存草稿，也不会创建任务或发送通知。',
        requestBody: {
          required: true,
          content: { 'application/json': { schema: PREVIEW_SCHEMA } },
        },
        responses: {
          200: {
            description: '成功：{ ok: true, result: { kind, kindLabel, summary, payload, applied: false } }',
            content: { 'application/json': { schema: { type: 'object', additionalProperties: true } } },
          },
        },
      },
    };
    return {
      openapi: '3.0.3',
      info: {
        title: 'Class Copilot 只读演示接口',
        version,
        description: 'Class Copilot 班级工作台的公开只读演示（虚构示范班，数据均为演示用虚构内容）。只开放只读工具与 draft_preview；无登录、无任何写入。仅供比赛演示与智能体插件调用。',
      },
      servers: [{ url: baseUrlOf(ctx) }],
      paths,
    };
  }

  return {
    'GET /api/demo/openapi.json': async (ctx) => buildOpenApi(ctx),
    'POST /api/demo/tool': async (ctx) => {
      const b = plainObject(ctx.body);
      if (!b.name) fail(400, '请求体需要 { name, args }：name 为工具名，args 为参数对象');
      return execute(b.name, b.args, ctx);
    },
    'POST /api/demo/tool/:tool': async (ctx) => execute(ctx.params.tool, ctx.body, ctx),
  };
}
