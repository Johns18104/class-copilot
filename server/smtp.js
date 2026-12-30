/**
 * 零依赖 SMTP 客户端（只用 node:net + node:tls + node:crypto）。
 *
 * 支持：
 *   - secure: true  → 465 端口隐式 TLS（QQ 邮箱、多数国内邮箱）
 *   - secure: false → 587 端口先明文 EHLO，再 STARTTLS 升级（Gmail 等）
 *   - 认证：AUTH LOGIN；服务器只声明 AUTH PLAIN 时用 AUTH PLAIN
 *   - 长连接复用：一个连接可以连续发多封邮件（整批只登录一次，避免频繁登录触发风控）
 *
 * 成功判定以 SMTP 服务器返回为准：RCPT TO 被接收 + DATA 完成后收到 250。
 */
import net from 'node:net';
import tls from 'node:tls';
import crypto from 'node:crypto';
import { MAIL_FROM_NAME } from './mail.js';

const CRLF = '\r\n';
const DAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const pad = (n) => String(n).padStart(2, '0');

/** RFC 5322 日期（带本地时区偏移） */
function rfc2822Date(d = new Date()) {
  const off = -d.getTimezoneOffset();
  const sign = off >= 0 ? '+' : '-';
  const hh = pad(Math.floor(Math.abs(off) / 60));
  const mm = pad(Math.abs(off) % 60);
  return `${DAYS[d.getDay()]}, ${d.getDate()} ${MONTHS[d.getMonth()]} ${d.getFullYear()} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())} ${sign}${hh}${mm}`;
}

/** 邮件头里的非 ASCII 文本用 RFC 2047 编码（=?UTF-8?B?...?=） */
function encodeWord(text) {
  const t = String(text || '');
  if (!t) return '';
  if (/^[\x20-\x7e]*$/.test(t) && !/=\?/.test(t)) return t;
  return `=?UTF-8?B?${Buffer.from(t, 'utf8').toString('base64')}?=`;
}

function b64Body(html) {
  const b = Buffer.from(String(html || ''), 'utf8').toString('base64');
  const out = [];
  for (let i = 0; i < b.length; i += 76) out.push(b.slice(i, i + 76));
  return out.join(CRLF);
}

/** 组装一封单收件人（纯 HTML 正文）的 RFC 5322 邮件原文（不含结尾的 . 终止行） */
export function buildMessage({ fromName, fromAddress, toAddress, subject, html, date }) {
  const domain = String(fromAddress || '').split('@')[1] || 'localhost';
  const fromHeader = fromName ? `${encodeWord(fromName)} <${fromAddress}>` : `<${fromAddress}>`;
  const headers = [
    `From: ${fromHeader}`,
    `To: <${toAddress}>`,
    `Subject: ${encodeWord(subject)}`,
    `Date: ${rfc2822Date(date || new Date())}`,
    `Message-ID: <${crypto.randomBytes(12).toString('hex')}@${domain}>`,
    'MIME-Version: 1.0',
    'Content-Type: text/html; charset=UTF-8',
    'Content-Transfer-Encoding: base64',
  ];
  return headers.join(CRLF) + CRLF + CRLF + b64Body(html) + CRLF;
}

/** 一封邮件（单个连接） */
export class SmtpConnection {
  constructor(account, { timeoutMs = 20000, rejectUnauthorized = true } = {}) {
    this.acc = account;
    this.timeoutMs = timeoutMs;
    this.rejectUnauthorized = rejectUnauthorized;
    this.sock = null;
    this.buf = '';
    this.lines = [];
    this.replies = [];
    this.waiter = null;
    this.err = null;
    this.ended = false;
    this.ehloLines = [];
    this.heloName = String(account.username || '').split('@')[1] || 'localhost';
  }

  _attach(sock) {
    this.sock = sock;
    sock.setEncoding('utf8');
    sock.on('data', (chunk) => this._onData(chunk));
    sock.on('error', (e) => this._fail(e));
    sock.on('timeout', () => this._fail(new Error('SMTP 连接超时')));
    sock.on('close', () => {
      this.ended = true;
      if (this.waiter) {
        const w = this.waiter;
        this.waiter = null;
        w.reject(new Error(this.err ? this.err.message : 'SMTP 连接已关闭'));
      }
    });
  }

  _fail(e) {
    if (!this.err) this.err = e;
    if (this.waiter) {
      const w = this.waiter;
      this.waiter = null;
      w.reject(e);
    }
    try { if (this.sock) this.sock.destroy(); } catch { /* ignore */ }
  }

  _onData(chunk) {
    this.buf += chunk;
    let idx;
    while ((idx = this.buf.indexOf('\n')) >= 0) {
      const line = this.buf.slice(0, idx).replace(/\r$/, '');
      this.buf = this.buf.slice(idx + 1);
      this._onLine(line);
    }
  }

  _onLine(line) {
    this.lines.push(line);
    if (/^\d{3}-/.test(line)) return; // 多行响应还没结束
    const m = /^(\d{3})(?: |$)/.exec(line);
    const reply = { code: m ? Number(m[1]) : 0, lines: this.lines.slice(), text: this.lines.join(' ').slice(0, 320) };
    this.lines = [];
    if (this.waiter) {
      const w = this.waiter;
      this.waiter = null;
      w.resolve(reply);
    } else {
      this.replies.push(reply);
    }
  }

  _read(timeoutMs = this.timeoutMs) {
    if (this.replies.length) return Promise.resolve(this.replies.shift());
    if (this.err) return Promise.reject(this.err);
    if (this.ended) return Promise.reject(new Error('SMTP 连接已关闭'));
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        if (this.waiter) {
          this.waiter = null;
          this._fail(new Error('等待 SMTP 服务器响应超时'));
          reject(new Error('等待 SMTP 服务器响应超时'));
        }
      }, timeoutMs);
      this.waiter = {
        resolve: (r) => { clearTimeout(timer); resolve(r); },
        reject: (e) => { clearTimeout(timer); reject(e); },
      };
    });
  }

  _write(data) {
    return new Promise((resolve, reject) => {
      if (this.err) return reject(this.err);
      if (!this.sock || this.ended) return reject(new Error('SMTP 连接已关闭'));
      this.sock.write(data, (err) => (err ? reject(err) : resolve()));
    });
  }

  async _cmd(line, expect, timeoutMs) {
    if (line !== null) await this._write(line + CRLF);
    const r = await this._read(timeoutMs);
    if (expect && !expect.includes(r.code)) {
      const err = new Error(`SMTP ${r.code}：${r.text.slice(0, 200)}`);
      err.smtpCode = r.code;
      err.smtpText = r.text;
      throw err;
    }
    return r;
  }

  _tlsConnect(socketOrOpts, isUpgrade) {
    const acc = this.acc;
    const opts = {
      rejectUnauthorized: this.rejectUnauthorized,
      servername: net.isIP(acc.host) ? undefined : acc.host,
    };
    if (isUpgrade) opts.socket = socketOrOpts;
    else { opts.host = acc.host; opts.port = acc.port; }
    return new Promise((resolve, reject) => {
      const s = tls.connect(opts, () => resolve(s));
      s.once('error', reject);
    });
  }

  async connect() {
    const acc = this.acc;
    let sock;
    try {
      if (acc.secure) {
        sock = await this._tlsConnect(null, false);
        this._attach(sock);
      } else {
        sock = await new Promise((resolve, reject) => {
          const s = net.connect({ host: acc.host, port: acc.port }, () => resolve(s));
          s.once('error', reject);
        });
        this._attach(sock);
      }
      sock.setTimeout(this.timeoutMs);
      const greet = await this._read();
      if (greet.code !== 220) throw new Error(`SMTP 服务器未就绪（${greet.code}）：${greet.text.slice(0, 140)}`);
      await this._ehlo();

      if (!acc.secure) {
        await this._cmd('STARTTLS', [220]);
        const plain = this.sock;
        plain.removeAllListeners('data');
        plain.removeAllListeners('error');
        plain.removeAllListeners('close');
        plain.removeAllListeners('timeout');
        this.buf = '';
        this.lines = [];
        this.replies = [];
        this.err = null;
        this.ended = false;
        const upgraded = await this._tlsConnect(plain, true);
        this._attach(upgraded);
        upgraded.setTimeout(this.timeoutMs);
        await this._ehlo();
      }

      await this._auth();
      return this;
    } catch (e) {
      this.destroy();
      throw e;
    }
  }

  async _ehlo() {
    const r = await this._cmd(`EHLO ${this.heloName}`, [250]);
    this.ehloLines = r.lines.map((l) => l.replace(/^\d{3}[- ]/, ''));
    return r;
  }

  async _auth() {
    const cap = this.ehloLines.find((l) => /^AUTH\b/i.test(l)) || '';
    const mechs = cap.toUpperCase();
    if (/PLAIN/.test(mechs) && !/LOGIN/.test(mechs)) {
      const token = Buffer.from(`\u0000${this.acc.username}\u0000${this.acc.password}`, 'utf8').toString('base64');
      await this._cmd(`AUTH PLAIN ${token}`, [235]);
      return;
    }
    await this._cmd('AUTH LOGIN', [334]);
    await this._cmd(Buffer.from(this.acc.username, 'utf8').toString('base64'), [334]);
    await this._cmd(Buffer.from(this.acc.password, 'utf8').toString('base64'), [235]);
  }

  /**
   * 发一封邮件（纯 HTML 正文）。
   * - 普通单人邮件：信封收件人就是 toAddress；
   * - BCC 群发（传了 bccAddresses）：信封收件人只放 bccAddresses，不写进邮件头；toAddress 仅作为 To 头展示（通常填发件账号自己），不会真的投递给它。
   * 成功返回 { response }，失败抛错。
   */
  async sendMail({ toAddress, bccAddresses = [], subject, html }) {
    const acc = this.acc;
    const fromName = MAIL_FROM_NAME; // 发件人显示名统一为 ClassCopilot邮件通知（忽略账号旧的自定义显示名）
    const recipients = [];
    const source = Array.isArray(bccAddresses) && bccAddresses.length ? bccAddresses : [toAddress];
    for (const addr of source) {
      const a = String(addr || '').trim();
      if (a && !recipients.some((x) => x.toLowerCase() === a.toLowerCase())) recipients.push(a);
    }
    let inTransaction = false;
    try {
      await this._cmd(`MAIL FROM:<${acc.username}>`, [250]);
      inTransaction = true;
      for (const rcpt of recipients) await this._cmd(`RCPT TO:<${rcpt}>`, [250, 251]);
      await this._cmd('DATA', [354]);
      const raw = buildMessage({ fromName, fromAddress: acc.username, toAddress, subject, html });
      const stuffed = raw.split(CRLF).map((l) => (l.startsWith('.') ? '.' + l : l)).join(CRLF);
      await this._write(stuffed + '.' + CRLF);
      const r = await this._read(45000);
      inTransaction = false;
      if (r.code !== 250) {
        const err = new Error(`SMTP ${r.code}：${r.text.slice(0, 160)}`);
        err.smtpCode = r.code;
        throw err;
      }
      return { response: r.text.slice(0, 120) };
    } catch (e) {
      if (inTransaction) {
        try { await this._cmd('RSET', [250], 5000); } catch { this.destroy(); }
      } else if (!this.ended && this.err) {
        this.destroy();
      }
      throw e;
    }
  }

  /** 礼貌退出（失败也不影响调用方） */
  async quit() {
    try {
      if (this.sock && !this.ended) {
        this.sock.write('QUIT' + CRLF);
        await this._read(1500).catch(() => {});
      }
    } catch { /* ignore */ }
    this.destroy();
  }

  destroy() {
    try { if (this.sock) this.sock.destroy(); } catch { /* ignore */ }
    this.sock = null;
    this.ended = true;
  }
}

/** 检测一个 SMTP 账号能否登录（只做握手 + 登录，不发信） */
export async function verifyAccount(account, opts = {}) {
  const conn = new SmtpConnection(account, opts);
  try {
    await conn.connect();
    await conn.quit();
    return { ok: true };
  } catch (e) {
    conn.destroy();
    throw e;
  }
}
