/**
 * 匿名树洞（M4.3）纯逻辑：复刻旧「班级匿名树洞」的玩法。
 * - 同学免登录匿名投递（2–1000 字），可勾选「同时展示到班级墙」；
 * - 勾选上墙时随机生成「形容词 + 水果」可爱昵称（与墙上现有昵称避开），无头像、无身份信息；
 * - 每封新留言按班级「通知邮箱」发一封提醒邮件（正文含留言内容与是否上墙 / 昵称，还原旧版邮件）；
 * - 隐私约定：数据库不存姓名 / 学号 / IP / 设备，IP 只在内存里做 60 秒冷却。
 */

import { mailBrandFooterText } from './mail.js';

export const TREEHOLE_MIN_LEN = 2;
export const TREEHOLE_MAX_LEN = 1000;
export const TREEHOLE_COOLDOWN_MS = 60 * 1000;
export const TREEHOLE_WALL_LIMIT = 200;
export const TREEHOLE_STATUS_LABELS = { unread: '未读', read: '已读', done: '已处理' };

/* ---------- 关怀分级（关键词规则：本地计算、不外发，只是提示不是心理诊断） ---------- */
const CRISIS_RE = /(不想活|活不下去|自杀|轻生|结束生命|死了算了|伤害自己|自残|割腕|跳楼|安眠药|上吊|想死|去死|活着没意思|不想醒来)/;
const CONCERN_RE = /(崩溃|绝望|抑郁|睡不着|失眠|焦虑|难受|想哭|压力好大|压力很大|撑不住|好累|孤独|迷茫|失恋|吵架|难过|心累|喘不过气|怀疑人生)/;

/**
 * 树洞留言关怀分级：
 * - crisis 高度关注：出现自伤 / 轻生相关表达；
 * - concern 留意：情绪低落、求助类表达；
 * - normal 一般。
 * 纯关键词匹配，可能漏判误判；只做提醒，不是心理诊断。
 */
export function treeholeCare(content) {
  const s = String(content || '');
  if (CRISIS_RE.test(s)) {
    return {
      level: 'crisis', label: '高度关注',
      tip: '出现自伤/轻生相关表达，建议尽快线下关注，必要时联系辅导员或学校心理中心（仅为关键词提示，不是心理诊断）',
    };
  }
  if (CONCERN_RE.test(s)) {
    return { level: 'concern', label: '留意', tip: '情绪低落相关表达，建议找机会关心一下（仅为关键词提示，不是心理诊断）' };
  }
  return { level: 'normal', label: '一般', tip: '' };
}

/* ---------- 班级墙昵称：随机「形容词 + 水果」（沿用旧版词表） ---------- */
const NICK_ADJ = ['开心的', '愤怒的', '害羞的', '打盹的', '好奇的', '圆滚滚的', '爱笑的', '发呆的',
  '冒泡的', '元气满满的', '软乎乎的', '亮晶晶的', '慢悠悠的', '蹦蹦跳跳的', '眨眼的', '毛茸茸的',
  '甜甜的', '悄悄的', '努力搬砖的', '深夜清醒的', '刚睡醒的', '想喝奶茶的'];
const NICK_FRUIT = ['火龙果', '芒果', '橘子', '西瓜', '桃子', '柚子', '草莓', '蓝莓', '猕猴桃',
  '哈密瓜', '荔枝', '柠檬', '樱桃', '菠萝', '椰子', '柿子', '石榴', '甜瓜', '苹果', '杨梅'];

export function genNick(taken) {
  const used = taken instanceof Set ? taken : new Set(taken || []);
  for (let i = 0; i < 30; i++) {
    const n = NICK_ADJ[Math.floor(Math.random() * NICK_ADJ.length)]
      + NICK_FRUIT[Math.floor(Math.random() * NICK_FRUIT.length)];
    if (!used.has(n)) return n;
  }
  return NICK_ADJ[0] + NICK_FRUIT[0];
}

/** 归一化留言：统一换行、去控制字符、去首尾空白；超过 1000 字按旧版行为截断 */
export function normalizeTreeholeContent(raw) {
  const s = String(raw == null ? '' : raw)
    .replace(/\r\n?/g, '\n')
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, '')
    .trim();
  return s.slice(0, TREEHOLE_MAX_LEN).trim();
}

/** 校验（旧版文案）；返回错误文案，空串表示通过 */
export function validateTreeholeContent(content) {
  if (String(content || '').length < TREEHOLE_MIN_LEN) return '想说的太少啦，多写两句吧';
  return '';
}

/** 旧版邮件主题里的时间：中文可读时间（东八区，失败则退化为本地时间格式） */
export function treeholeTimeText(d = new Date()) {
  try {
    return d.toLocaleString('zh-CN', { timeZone: 'Asia/Shanghai' });
  } catch {
    const p = (n) => String(n).padStart(2, '0');
    return `${d.getFullYear()}/${d.getMonth() + 1}/${d.getDate()} ${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
  }
}

export function treeholeMailSubject(d = new Date()) {
  return `🌳 树洞新留言（${treeholeTimeText(d)}）`;
}

function escHtml(s) {
  return String(s == null ? '' : s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

/** 旧版邮件 HTML：开头提示 + 灰底留言框 + 上墙状态 / 昵称 */
export function treeholeMailHtml({ content, share, nick }) {
  return '<div style="font-family:-apple-system,\'PingFang SC\',sans-serif;max-width:600px;margin:0 auto;padding:18px;color:#1f2937;line-height:1.8;">'
    + '<p style="color:#9ca3af;font-size:13px;margin:0 0 10px;">匿名树洞收到一条新留言（系统未记录任何身份信息）：</p>'
    + '<div style="background:#f9fafb;border:1px solid #e5e7eb;border-radius:10px;padding:14px 16px;font-size:15px;">'
    + escHtml(content).replace(/\n/g, '<br/>')
    + '</div>'
    + '<p style="font-size:13px;color:' + (share ? '#059669' : '#9ca3af') + ';margin:10px 0 0;">'
    + (share
      ? '🌐 该留言已同步展示到「班级墙」，展示昵称：<b>' + escHtml(nick) + '</b>（无头像、无身份信息）'
      : '🔒 该留言仅发送给你，未展示到班级墙')
    + '</p>'
    + '<p style="color:#9ca3af;font-size:12px;margin:14px 0 0;">' + escHtml(mailBrandFooterText()) + '</p>'
    + '</div>';
}

const PLAIN_INTRO = '匿名树洞收到一条新留言（系统未记录任何身份信息）：';

/** WorkBuddy AI 邮箱通道（纯文本，落款由执行器追加 job.footer） */
export function treeholeMailPlain({ content, share, nick }) {
  const status = share
    ? `🌐 该留言已同步展示到「班级墙」，展示昵称：${nick}（无头像、无身份信息）`
    : '🔒 该留言仅发送给你，未展示到班级墙';
  return [PLAIN_INTRO, '', content, '', status].join('\n');
}

/** 直连 SMTP 发信时，把留档的纯文本（treeholeMailPlain 的输出）还原成旧版 HTML 邮件 */
export function treeholeMailHtmlFromPlain(plain) {
  const text = String(plain || '').replace(/\r\n?/g, '\n');
  if (!text.startsWith(PLAIN_INTRO + '\n\n')) {
    // 非预期格式：直接按段落转义展示，不丢内容
    return '<div style="font-family:-apple-system,\'PingFang SC\',sans-serif;max-width:600px;margin:0 auto;padding:18px;color:#1f2937;line-height:1.8;white-space:pre-wrap;">'
      + escHtml(text) + '</div>';
  }
  const lines = text.split('\n');
  const status = lines.length > 4 ? lines[lines.length - 1] : '';
  const content = lines.slice(2, Math.max(2, lines.length - 2)).join('\n');
  const share = status.startsWith('🌐');
  const m = /展示昵称：(.*?)（无头像/.exec(status);
  return treeholeMailHtml({ content, share, nick: m ? m[1] : '' });
}
