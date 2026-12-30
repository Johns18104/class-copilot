/**
 * 演示模式（?demo=1）的虚构示例世界。
 *
 * 安全边界：
 * - 全部数据在进程内 SQLite 内存库（openMemoryDb）里现造，不读也不写 DATA_DIR 下的真实数据库；
 * - 上传文件放在演示专用的内存 Map 里，不碰本地 uploads 也不碰 S3；
 * - 配合 createApi({ demo: true })：自动以演示管理员身份只读浏览，所有非 GET 请求一律 403，不触发任何外发。
 */
import crypto from 'node:crypto';
import { openMemoryDb } from './db.js';
import { createStore } from './store.js';
import { createApi } from './api.js';
import { createLimiter } from './ratelimit.js';
import { hashPassword, newSessionToken } from './security.js';

const DAY = 24 * 60 * 60 * 1000;
const HOUR = 60 * 60 * 1000;

/** 演示文件存储：进程内 Map（不落盘、不上传对象存储） */
function createMemoryStorage() {
  const objects = new Map();
  return {
    mode: 'memory',
    label: '演示内存存储',
    keyOf: (classId, storedName, ext) => `${classId}/${storedName}.${ext}`,
    async put(key, buf) { objects.set(key, Buffer.from(buf)); },
    async get(key) { const b = objects.get(key); return b ? Buffer.from(b) : null; },
    async del(key) { objects.delete(key); },
  };
}

/** 生成一份极简但结构完整的示例 PDF（英文占位文字，虚构内容） */
function samplePdf(title, lines) {
  const esc = (s) => String(s).replace(/[\\()]/g, (c) => '\\' + c);
  const content = [
    'BT /F1 18 Tf 60 760 Td (' + esc(title) + ') Tj ET',
    ...lines.map((line, i) => `BT /F1 11 Tf 60 ${725 - i * 18} Td (${esc(line)}) Tj ET`),
  ].join('\n');
  const objs = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] /Resources << /Font << /F1 4 0 R >> >> /Contents 5 0 R >>',
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
    `<< /Length ${Buffer.byteLength(content, 'latin1')} >>\nstream\n${content}\nendstream`,
  ];
  let out = '%PDF-1.4\n';
  const offsets = [0];
  objs.forEach((body, i) => {
    offsets.push(Buffer.byteLength(out, 'latin1'));
    out += `${i + 1} 0 obj\n${body}\nendobj\n`;
  });
  const xrefOffset = Buffer.byteLength(out, 'latin1');
  out += `xref\n0 ${objs.length + 1}\n0000000000 65535 f \n`;
  for (let i = 1; i <= objs.length; i++) out += `${String(offsets[i]).padStart(10, '0')} 00000 n \n`;
  out += `trailer\n<< /Size ${objs.length + 1} /Root 1 0 R >>\nstartxref\n${xrefOffset}\n%%EOF\n`;
  return Buffer.from(out, 'latin1');
}

const ROSTER = [
  ['S2025001', '林小满', 'lin.xiaoman@example.com', '13800000001'],
  ['S2025002', '周予安', 'zhou.yuan@example.com', '13800000002'],
  ['S2025003', '陈星野', 'chen.xingye@example.com', '13800000003'],
  ['S2025004', '赵一诺', 'zhao.yinuo@example.com', '13800000004'],
  ['S2025005', '沈知夏', 'shen.zhixia@example.com', '13800000005'],
  ['S2025006', '许嘉树', 'xu.jiashu@example.com', '13800000006'],
  ['S2025007', '苏晚晴', 'su.wanqing@example.com', '13800000007'],
  ['S2025008', '顾言', 'gu.yan@example.com', '13800000008'],
  ['S2025009', '宋清和', 'song.qinghe@example.com', '13800000009'],
  ['S2025010', '唐可欣', 'tang.kexin@example.com', '13800000010'],
  ['S2025011', '江叙', 'jiang.xu@example.com', '13800000011'],
  ['S2025012', '叶知秋', 'ye.zhiqiu@example.com', '13800000012'],
];
const DORMS = ['1 号楼 201', '1 号楼 202', '1 号楼 203', '2 号楼 305', '2 号楼 306', '2 号楼 307', '3 号楼 401', '3 号楼 402', '3 号楼 403', '3 号楼 404', '4 号楼 501', '4 号楼 502'];

/**
 * 构建演示世界（异步：需要把示例文件写进内存存储）。
 * 返回可直接挂到 HTTP 路由上的 demo Api 实例。
 */
export async function createDemoWorld({ config, version }) {
  const db = openMemoryDb();
  const store = createStore(db);
  const storage = createMemoryStorage();
  const now = Date.now();
  const iso = (offsetMs) => new Date(now + offsetMs).toISOString();
  const raw = store.raw;
  const auditAt = (id, at) => raw.prepare('UPDATE audit_log SET created_at = ? WHERE id = ?').run(at, id);

  /* ---------------- 班级 / 管理员 / 名单 ---------------- */
  const classId = store.createClass({
    name: '软件工程 2 班（演示班）', school: '星河理工大学', college: '计算机学院', grade: '2025 级', term: '2025–2026 学年 第二学期',
  });
  const userId = store.createUser({
    classId, username: 'demo', displayName: '演示管理员', passwordHash: hashPassword('Demo-only-2026!'), role: 'owner',
  });
  const actor = { id: userId, name: '演示管理员' };
  store.updateClassSettings(classId, { wechatGroup: '星河理工大学软件 2 班班级群', notifyEmail: 'class-demo@example.com' });
  store.importRoster(classId, ROSTER.map(([studentNo, name, email, phone]) => ({ studentNo, name, email, phone })));
  const roster = store.listRoster(classId);
  const byName = new Map(roster.map((r) => [r.name, r]));
  const rid = (name) => byName.get(name).id;

  /* ---------------- 文档收集：任务与文件 ---------------- */
  async function putFile(taskId, studentName, originalName, ext, buf) {
    const storedName = crypto.randomBytes(8).toString('hex');
    await storage.put(storage.keyOf(classId, storedName, ext), buf);
    return store.addCollectFile({
      taskId, classId, rosterId: rid(studentName), originalName, storedName, ext,
      mime: ext === 'pdf' ? 'application/pdf' : 'text/plain; charset=utf-8',
      size: buf.length, sha256: crypto.createHash('sha256').update(buf).digest('hex'),
    });
  }
  const pdfFor = (who, kind) => samplePdf(kind, [
    `Student: ${who}   (fictional sample for the Class Copilot demo)`,
    'Class: Software Engineering Class 2 (Demo)',
    'All names, numbers and contents on this page are made up.',
    'This file lives only in the demo server memory and is never written to disk.',
  ]);

  const t1 = store.createCollectTask({
    classId, createdBy: userId, pinned: 1,
    title: '2025–2026 学年奖学金申请表',
    description: '请填写《奖学金申请表》后转为 PDF 上传，文件命名：姓名-奖学金申请表。如有获奖证明请合并到同一个 PDF 里。',
    deadline: iso(5 * DAY), allowTypes: 'doc,image', maxMb: 10,
  });
  raw.prepare('UPDATE collect_tasks SET pinned = 1, created_at = ? WHERE id = ?').run(iso(-9 * DAY), t1);
  for (const name of ['林小满', '周予安', '陈星野', '赵一诺']) {
    await putFile(t1, name, `${name}-奖学金申请表.pdf`, 'pdf', pdfFor(name, 'Scholarship Application Form'));
  }

  const t2 = store.createCollectTask({
    classId, createdBy: userId,
    title: '暑期社会实践登记表',
    description: '填写完整后上传 Word 或 PDF；需要盖章的原件下学期开学后交纸质版。',
    deadline: iso(12 * DAY), allowTypes: 'doc,sheet', maxMb: 20,
  });
  raw.prepare('UPDATE collect_tasks SET created_at = ? WHERE id = ?').run(iso(-4 * DAY), t2);
  await putFile(t2, '沈知夏', '沈知夏-暑期社会实践登记表.pdf', 'pdf', pdfFor('沈知夏', 'Summer Practice Registration Form'));
  await putFile(t2, '许嘉树', '许嘉树-暑期社会实践登记表.pdf', 'pdf', pdfFor('许嘉树', 'Summer Practice Registration Form'));
  await putFile(t2, '苏晚晴', '苏晚晴-实践单位接收说明.txt', 'txt', Buffer.from('暑期社会实践接收说明（演示用虚构文本）\n实践单位：星河市图书馆\n实践时间：7 月 6 日 – 7 月 24 日\n', 'utf8'));

  const t3 = store.createCollectTask({
    classId, createdBy: userId,
    title: '期末成绩复核回执（已截止）',
    description: '对成绩有疑问的同学请上传复核回执；本任务已截止。',
    deadline: iso(-6 * DAY), allowTypes: 'doc,image', maxMb: 5,
  });
  raw.prepare("UPDATE collect_tasks SET status = 'closed', closed_at = ?, created_at = ? WHERE id = ?").run(iso(-6 * DAY), iso(-16 * DAY), t3);
  await putFile(t3, '顾言', '顾言-成绩复核回执.pdf', 'pdf', pdfFor('顾言', 'Grade Review Receipt'));
  await putFile(t3, '宋清和', '宋清和-成绩复核回执.pdf', 'pdf', pdfFor('宋清和', 'Grade Review Receipt'));

  // 通知记录（提醒未交）：已发送 / 部分成功
  const job1 = store.createNotifyJob({
    classId, taskId: t1, channel: 'wechat', kind: 'remind', token: newSessionToken(), baseUrl: '',
    groupName: '星河理工大学软件 2 班班级群',
    message: '【奖学金申请表】还没交的同学请尽快提交，谢谢配合～',
    targets: ['林小满', '周予安', '陈星野', '赵一诺', '沈知夏', '许嘉树'].map((name) => ({ rosterId: rid(name), name, studentNo: byName.get(name).studentNo, email: byName.get(name).email })),
    createdBy: userId, createdByName: '演示管理员',
  });
  store.updateNotifyJob(job1, {
    status: 'sent', executed_at: iso(-3 * DAY), attempts: 1,
    receipt: JSON.stringify({ detail: '已在群「星河理工大学软件 2 班班级群」内真实 @ 6 位同学并发送提醒正文', failed: [] }),
  });
  raw.prepare('UPDATE notify_jobs SET created_at = ?, confirmed_at = ? WHERE id = ?').run(iso(-3 * DAY), iso(-3 * DAY), job1);

  const job2 = store.createNotifyJob({
    classId, taskId: t2, channel: 'wechat', kind: 'remind', token: newSessionToken(), baseUrl: '',
    groupName: '星河理工大学软件 2 班班级群',
    message: '【暑期社会实践登记表】未交的同学请尽快上传～',
    targets: ['沈知夏', '许嘉树', '苏晚晴', '顾言'].map((name) => ({ rosterId: rid(name), name, studentNo: byName.get(name).studentNo, email: byName.get(name).email })),
    createdBy: userId, createdByName: '演示管理员',
  });
  store.updateNotifyJob(job2, {
    status: 'partial', executed_at: iso(-1 * DAY), attempts: 1,
    receipt: JSON.stringify({ detail: '已发送 3 人', failed: [{ name: '顾言', reason: '群成员列表里没有找到该同学' }] }),
  });
  raw.prepare('UPDATE notify_jobs SET created_at = ?, confirmed_at = ? WHERE id = ?').run(iso(-1 * DAY), iso(-1 * DAY), job2);

  /* ---------------- 纸质材料收发统计 ---------------- */
  const m1 = store.createMaterialTask({
    classId, type: 'collect', title: '实验报告纸质本（第 3 次）',
    notice: '请于本周五前交到班长处（实验楼 A 座 302），写清姓名学号。', deadline: '12 月 31 日前',
  });
  raw.prepare('UPDATE material_tasks SET pinned_at = ?, created_at = ? WHERE id = ?').run(iso(-3 * DAY), iso(-3 * DAY), m1);
  const m1Statuses = store.listMaterialStatuses(m1);
  const sDone = m1Statuses.find((s) => s.key === 's_done');
  store.addMaterialStatus(m1, { key: 's_mail', label: '已邮寄', color: 'orange', isDone: true });
  const sMail = store.listMaterialStatuses(m1).find((s) => s.key === 's_mail');
  for (const name of ['林小满', '周予安', '陈星野', '赵一诺', '沈知夏']) store.setMaterialMark({ taskId: m1, rosterId: rid(name), statusId: sDone.id, operator: '学习委员' });
  for (const name of ['许嘉树', '苏晚晴']) store.setMaterialMark({ taskId: m1, rosterId: rid(name), statusId: sMail.id, operator: '学习委员' });

  const m2 = store.createMaterialTask({
    classId, type: 'distribute', title: '学生证领取', notice: '未领取的同学到 3 号楼 401 找生活委员领取。', deadline: '',
  });
  raw.prepare('UPDATE material_tasks SET created_at = ? WHERE id = ?').run(iso(-7 * DAY), m2);
  const m2Statuses = store.listMaterialStatuses(m2);
  const sGiven = m2Statuses.find((s) => s.key === 's_given');
  for (const name of ROSTER.slice(0, 9).map((r) => r[1])) store.setMaterialMark({ taskId: m2, rosterId: rid(name), statusId: sGiven.id, operator: '生活委员' });

  const m3 = store.createMaterialTask({
    classId, type: 'other', title: '班级文化衫尺码登记（已截止）', notice: '尺码登记已截止，未登记的同学请联系体育委员。', deadline: '',
  });
  raw.prepare("UPDATE material_tasks SET state = 'closed', closed_at = ?, created_at = ? WHERE id = ?").run(iso(-10 * DAY), iso(-15 * DAY), m3);
  store.addMaterialStatus(m3, { key: 's_reg', label: '已登记', color: 'blue', isDone: false });
  store.addMaterialStatus(m3, { key: 's_need', label: '待补尺码', color: 'yellow', isDone: false });
  const m3Statuses = store.listMaterialStatuses(m3);
  const sReg = m3Statuses.find((s) => s.key === 's_reg');
  for (const name of ROSTER.slice(0, 8).map((r) => r[1])) store.setMaterialMark({ taskId: m3, rosterId: rid(name), statusId: sReg.id, operator: '体育委员' });

  /* ---------------- 邮件通知：发件账号 / 发送记录 / 信息确认 ---------------- */
  store.addMailAccount({
    classId, label: '班级通知邮箱（演示）', host: 'smtp.example.com', port: 465, secure: true,
    username: 'class-demo@example.com', password: 'demo-only-not-a-real-password', fromName: '软件 2 班班委', enabled: true,
  });

  const mkSend = ({ kind, subject, body, status, createdAt, campaignId = null }) => {
    const items = roster.map((r, i) => ({ rosterId: r.id, name: r.name, email: r.email, status: 'pending' }));
    const sendId = store.createMailSend({
      classId, kind, channel: 'smtp', subject, body, campaignId, items,
      createdBy: userId, createdByName: '演示管理员',
    });
    raw.prepare('UPDATE mail_sends SET created_at = ? WHERE id = ?').run(createdAt, sendId);
    const rows = store.listMailSendItems(sendId);
    rows.forEach((it, i) => {
      const fail = status === 'partial' && i === rows.length - 1;
      store.updateMailSendItem(it.id, fail
        ? { status: 'failed', error: '550 Mailbox not found（演示用虚构错误）' }
        : { status: 'ok', via: '班级通知邮箱（演示）', resp: `250 OK (queued as demo-${sendId}-${i + 1})` });
    });
    store.recountMailSend(sendId);
    store.updateMailSend(sendId, { status, finishedAt: createdAt });
    return sendId;
  };
  mkSend({
    kind: 'notice', subject: '【通知】本周五下午召开班会', status: 'done', createdAt: iso(-8 * DAY),
    body: '各位同学：本周五 14:00 在 B301 召开班会，请大家准时参加。',
  });
  mkSend({
    kind: 'notice', subject: '【通知】奖学金申请材料提交说明', status: 'partial', createdAt: iso(-5 * DAY),
    body: '请需要申请奖学金的同学在本周日 22:00 前把申请表上传到班级工作台。',
  });

  const campHeaders = ['姓名', '学号', '手机号', '宿舍', '邮箱'];
  const campFields = [null, null, { type: 'phone', required: true }, { type: 'text', required: true }, { type: 'email', required: false }];
  const recipients = roster.map((r, i) => ({
    rosterId: r.id, name: r.name, studentNo: r.studentNo, email: r.email,
    origRow: [r.name, r.studentNo, r.phone, DORMS[i], r.email], token: crypto.randomBytes(18).toString('base64url'),
  }));
  const camp = store.createConfirmCampaign({
    classId, title: '2025–2026 学年学生信息核对',
    intro: '请核对下面与你相关的信息，手机号 / 宿舍有误请直接修改后提交。',
    deadline: '1 月 10 日 18:00', headers: campHeaders, fields: campFields,
    createdBy: userId, createdByName: '演示管理员', recipients,
  });
  raw.prepare('UPDATE confirm_campaigns SET created_at = ? WHERE id = ?').run(iso(-6 * DAY), camp.campaignId);
  const campSend = mkSend({
    kind: 'confirm', subject: '【请确认】2025–2026 学年学生信息核对', status: 'done', createdAt: iso(-6 * DAY),
    body: '请打开专属链接核对你的信息，有误直接修改后提交。', campaignId: camp.campaignId,
  });
  store.updateConfirmRecipientsSendId(camp.campaignId, campSend);
  const campRecipients = store.listConfirmRecipients(camp.campaignId);
  campRecipients.forEach((rc, i) => {
    const orig = rc.origRow;
    if (i < 5) store.saveConfirmResponse(rc.recipientId, { choice: 'ok', row: orig });
    else if (i < 7) {
      const row = [...orig];
      row[3] = i === 5 ? '2 号楼 308' : '4 号楼 503';
      store.saveConfirmResponse(rc.recipientId, { choice: 'change', comment: i === 5 ? '上个月刚换了宿舍' : '原先填错了楼栋', row });
    }
  });

  /* ---------------- 匿名树洞 ---------------- */
  const thSeed = [
    ['最近期末周压力好大，图书馆座位也难抢，晚上还睡不着，有没有同学知道早上几点去比较稳？', 'unread', '', false, '', -2 * HOUR],
    ['想谢谢上周在食堂帮我捡校园卡的同学，虽然不知道你是谁～', 'unread', '', true, '温柔的蜜桃', -6 * HOUR],
    ['实验报告数据怎么都跑不出来，怀疑人生中，求好心人指点。', 'read', '已私下回复：建议检查数据格式和空值。', false, '', -1 * DAY],
    ['推荐一下学校东门新开的螺蛳粉，加酸笋真的绝了！', 'done', '', true, '快乐的杨桃', -2 * DAY],
    ['有点想家了，大家多久回一次家呀？', 'read', '', false, '', -3 * DAY],
    ['每周三晚上的操场跑步局有人一起吗，配速 6 分左右～', 'unread', '', true, '元气橘子', -4 * DAY],
  ];
  for (const [content, status, note, share, nick, offset] of thSeed) {
    const id = store.createTreeholePost(classId, { content, share, nick });
    if (status !== 'unread' || note) store.updateTreeholePost(classId, id, { status, note });
    raw.prepare('UPDATE treehole_posts SET created_at = ?, updated_at = ? WHERE id = ?').run(iso(offset), iso(offset), id);
  }

  /* ---------------- 名单核查 ---------------- */
  const ncRoster = ROSTER.map(([sid, name], i) => ({ id: `p${i + 1}`, name, sid }));
  const nc1 = store.createNamecheckTask(classId, { title: '承诺书接龙扣1（演示）', roster: ncRoster, createdAt: iso(-2 * DAY) });
  store.saveNamecheckTask(classId, nc1, {
    title: '承诺书接龙扣1（演示）', roster: ncRoster,
    checked: ncRoster.slice(0, 7).map((p) => p.id),
    dupPending: [], extras: ['李明轩'],
    batches: [
      { time: iso(-1 * DAY), source: '截图', added: ['林小满', '周予安', '陈星野', '赵一诺'], dup: [] },
      { time: iso(-5 * HOUR), source: '文本', added: ['沈知夏', '许嘉树', '苏晚晴'], dup: ['林小满'] },
    ],
    closedAt: null, autoClosed: false, updatedAt: iso(-5 * HOUR),
  });
  const nc2 = store.createNamecheckTask(classId, { title: '新生入学资格材料复核（演示）', roster: ncRoster, createdAt: iso(-8 * DAY) });
  store.saveNamecheckTask(classId, nc2, {
    title: '新生入学资格材料复核（演示）', roster: ncRoster,
    checked: ncRoster.map((p) => p.id), dupPending: [], extras: [],
    batches: [{ time: iso(-4 * DAY), source: 'Excel', added: ncRoster.map((p) => p.name), dup: [] }],
    closedAt: iso(-4 * DAY), autoClosed: true, updatedAt: iso(-4 * DAY),
  });

  /* ---------------- 操作日志（最近操作有内容可看） ---------------- */
  const audits = [
    ['setup.initialise', '初始化班级「软件工程 2 班（演示班）」，导入名单 12 人', -20 * DAY],
    ['roster.import', '导入名单：新增 12 人，已存在 0 人', -20 * DAY],
    ['collect.task.create', '新建收集任务「2025–2026 学年奖学金申请表」', -9 * DAY],
    ['notify.create', '发起提醒（微信群）：奖学金申请表，提醒 6 人', -3 * DAY],
    ['notify.receipt', 'WorkBuddy 回执：已在群内提醒 6 人', -3 * DAY],
    ['material.task.create', '新建纸质材料任务「实验报告纸质本（第 3 次）」', -3 * DAY],
    ['mail.account.add', '新增发件账号「班级通知邮箱（演示）」', -10 * DAY],
    ['mail.notice.send', '发送邮件通知「【通知】本周五下午召开班会」，共 12 人', -8 * DAY],
    ['mail.notice.send', '发送邮件通知「【通知】奖学金申请材料提交说明」，共 12 人', -5 * DAY],
    ['mail.confirm.create', '创建信息确认「2025–2026 学年学生信息核对」，共 12 人', -6 * DAY],
    ['treehole.post', '收到新的匿名来信（展示到班级墙）', -6 * HOUR],
    ['treehole.update', '处理匿名树洞：标记为已读并填写内部备注', -1 * DAY],
    ['namecheck.task.create', '新建核对任务「承诺书接龙扣1（演示）」', -2 * DAY],
    ['namecheck.task.close', '核对任务「新生入学资格材料复核（演示）」全员完成自动关闭', -4 * DAY],
  ];
  for (const [action, detail, offset] of audits) {
    store.audit(classId, actor, action, detail);
    const last = raw.prepare('SELECT MAX(id) AS id FROM audit_log').get().id;
    auditAt(last, iso(offset));
  }

  const api = createApi({
    store, config, storage, version, demo: true,
    limiters: {
      account: createLimiter({ windowMs: 15 * 60 * 1000, maxFails: 5, lockMs: 10 * 60 * 1000 }),
      ip: createLimiter({ windowMs: 15 * 60 * 1000, maxFails: 30, lockMs: 10 * 60 * 1000 }),
    },
  });

  return { api, store, storage };
}
