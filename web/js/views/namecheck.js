import { api, apiUpload } from '../api.js';
import { h, mount, toast, fmtTime, copyText, openModal, isDemo, writable, ownerOnly } from '../ui.js';

/**
 * 名单核查（M4.4）：复刻旧版「名单核查」玩法并接入班级名单与账号体系。
 * 多任务制：每个核对事项一个任务（各自名单快照）。
 * 录入：截图识别（自配 OpenAI 兼容视觉 API / 或复制 WorkBuddy 识图提示词让本机识图后粘贴文本）、粘贴文本、上传 Excel/CSV。
 * 结果：已核对 / 还差 / 重名待人工确认（按学号点选）/ 名单外人员 / 录入记录 / 复制结果 / 导出老师表格 / 生成微信催办提示词。
 * 截图只在本机浏览器缩放后发给自己配置的 API；工作台不保存截图与上传的表格文件，只保存核对任务数据。
 */

const LS = { sel: 'cc_nc_sel', group: 'cc_nc_group_v1', reason: 'cc_nc_reason_v1', exp: 'cc_nc_exp_v1' };
const CN_NAME = /^[\u4e00-\u9fa5]{2,4}$/;
const PANES = [['pImg', '📷 截图识别'], ['pText', '📝 粘贴文本'], ['pExcel', '📊 上传 Excel']];

function copyMsg(text, tip) {
  copyText(text).then((ok) => toast(ok ? (tip || '已复制 ✔') : '复制失败，请手动选择文本复制', ok ? 'ok' : 'err'));
}

function confirmDlg(title, bodyText, onYes, yesText = '确定') {
  openModal((m, close) => {
    m.appendChild(h('h2', { text: title }));
    m.appendChild(h('p', { class: 'desc nc-prewrap', text: bodyText }));
    m.appendChild(h('div', { class: 'action-row nc-modal-actions' },
      h('button', { class: 'btn btn-ghost', type: 'button', onClick: close }, '取消'),
      h('button', { class: 'btn btn-primary', type: 'button', onClick: () => { close(); onYes(); } }, yesText)
    ));
  });
}

function loadExpPrefs() {
  try {
    const p = JSON.parse(localStorage.getItem(LS.exp));
    if (p && typeof p === 'object') return { col: p.col || '核对状态', on: p.on || '已核查', off: p.off || '未核查' };
  } catch { /* ignore */ }
  return { col: '核对状态', on: '已核查', off: '未核查' };
}

function saveBlob(blob, name) {
  const u = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = u; a.download = name;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(u), 4000);
}

function statBox(ref, label, cls = '') {
  return h('div', { class: 'nc-stat ' + cls }, ref, h('span', { text: label }));
}

export async function renderNamecheck(el, { cls } = {}) {
  const demo = isDemo();
  const selKey = `${LS.sel}_${(cls && cls.id) || 0}`;
  const state = {
    tasks: [], selId: Number(localStorage.getItem(selKey)) || null,
    ai: { configured: false, baseUrl: '', model: '', hasKey: false },
    defaults: { wechatGroup: '' }, prompts: { workbuddyOcr: '', workbuddyOcrDup: '' },
    activePane: 'pImg',
  };
  let images = [];
  let recognizing = false;
  let excelParsed = null;
  let expPrefs = loadExpPrefs();

  const curTask = () => state.tasks.find((t) => t.id === state.selId) || null;

  /* ======================= 骨架 ======================= */
  const hero = h('div', { class: 'panel hero' },
    h('div', { class: 'hero-title', text: '名单核查' }),
    h('div', { class: 'hero-meta', text: '多任务制：截图 / 文本 / Excel 识别 → 对照班级名单 → 可反复补充；全员核对自动关闭，重名按学号人工确认。' })
  );

  /* ---------- ① 任务 ---------- */
  const taskCnt = h('span', { class: 'nc-cnt' });
  const taskListEl = h('div', { class: 'nc-tasks' });
  const btnNew = h('button', { class: 'btn btn-primary btn-sm', type: 'button' }, '＋ 新建核对任务');
  const tasksPanel = h('div', { class: 'panel' },
    h('h2', {}, '① 核对任务 ', taskCnt),
    h('p', { class: 'desc', text: '每个核对事项建一个任务（如「承诺书接龙扣1」），互相独立、各自记名单和进度。全员核对完成自动关闭，也可以随时手动关闭；名单有重名时按学号请人工确认。' }),
    taskListEl,
    ...writable(...ownerOnly(h('div', { class: 'action-row nc-mt' }, btnNew)))
  );

  /* ---------- ② 录入 ---------- */
  const curTaskLabel = h('span', { class: 'nc-cnt' });
  const rosterHint = h('div', { class: 'nc-group-title' });
  const rosterChips = h('div', { class: 'nc-chips' });
  const btnImportExcel = h('button', { class: 'btn btn-ghost btn-sm', type: 'button' }, '📊 从 Excel 导入替换');
  const btnImportText = h('button', { class: 'btn btn-ghost btn-sm', type: 'button' }, '📝 从文本导入替换');
  const btnResetRoster = h('button', { class: 'btn btn-ghost btn-sm', type: 'button' }, '↺ 恢复班级名单');
  const btnClearStats = h('button', { class: 'btn btn-ghost btn-sm', type: 'button' }, '🧹 清除当前统计');
  const rosterExcelInput = h('input', { type: 'file', accept: '.xlsx,.xlsm,.csv', hidden: true });

  const paneTabs = {};
  const paneEls = {};
  const tabsBar = h('div', { class: 'seg-tabs nc-tabs' }, PANES.map(([key, label]) => {
    const b = h('button', { class: 'seg-tab nc-tab', type: 'button', 'data-pane': key, onClick: () => switchPane(key) }, label);
    paneTabs[key] = b;
    return b;
  }));

  // 截图识别
  const imgFiles = h('input', { type: 'file', accept: 'image/*', multiple: true, hidden: true });
  const dropzone = h('div', { class: 'nc-dropzone', role: 'button', tabindex: '0' },
    h('div', { text: '点击选择截图（可多张），或直接 Ctrl/⌘+V 粘贴截图到这里' }),
    h('div', { class: 'nc-drop-sub' }, '识别结果会合并累计进当前任务——可以分多次截图反复补充；', h('br'),
      '🔒 截图只在本机浏览器缩放后发给你自己配置的识图 API（或交给本机 WorkBuddy），工作台不保存截图文件。')
  );
  const thumbsEl = h('div', { class: 'nc-thumbs' });
  const btnOcr = h('button', { class: 'btn btn-primary btn-sm', type: 'button' }, '🤖 AI 识别并记入当前任务');
  const btnWbOcr = h('button', { class: 'btn btn-ghost btn-sm', type: 'button' }, '📋 复制 WorkBuddy 识图提示词');
  const btnAiCfg = h('button', { class: 'btn btn-ghost btn-sm', type: 'button' }, '⚙ 识图 API 设置');
  const aiStatus = h('div', { class: 'hint nc-ai-status' });
  const wbHint = h('div', { class: 'hint nc-wb-hint hidden' });

  const aiBaseInput = h('input', { class: 'nc-input', type: 'text', placeholder: '兼容 OpenAI 的 base URL，如 https://api.openai.com/v1', autocomplete: 'off', maxlength: '300' });
  const aiModelInput = h('input', { class: 'nc-input', type: 'text', placeholder: '视觉模型，如 gpt-4o-mini / qwen-vl-max / glm-4v', autocomplete: 'off', maxlength: '100' });
  const aiKeyInput = h('input', { class: 'nc-input', type: 'password', autocomplete: 'new-password', maxlength: '500' });
  const btnAiSave = h('button', { class: 'btn btn-primary btn-sm', type: 'button' }, '保存设置');
  const btnAiClear = h('button', { class: 'btn btn-danger-ghost btn-sm', type: 'button' }, '清除设置');
  const btnAiClose = h('button', { class: 'btn btn-ghost btn-sm', type: 'button' }, '收起');
  const aiPanel = h('div', { class: 'nc-ai-panel hidden' },
    h('div', { class: 'nc-ai-grid' },
      h('div', { class: 'nc-field' }, h('label', { class: 'field-label', text: 'API 地址（Base URL）' }), aiBaseInput),
      h('div', { class: 'nc-field' }, h('label', { class: 'field-label', text: '模型' }), aiModelInput),
      h('div', { class: 'nc-field' }, h('label', { class: 'field-label', text: 'API Key' }), aiKeyInput)
    ),
    h('div', { class: 'hint' }, '支持 OpenAI 兼容的 /chat/completions 视觉模型（如通义千问 VL、智谱 GLM-4V、GPT-4o 等，以各服务商文档为准）。Key 只保存在本机数据库，保存后接口不再回显，留空表示不修改。'),
    h('div', { class: 'action-row nc-mt' }, btnAiSave, btnAiClear, btnAiClose)
  );

  const pImg = h('div', { class: 'nc-pane' }, dropzone, imgFiles, thumbsEl,
    h('div', { class: 'action-row nc-mt' }, btnOcr, btnWbOcr, ...ownerOnly(btnAiCfg)),
    aiStatus, wbHint, ...ownerOnly(aiPanel)
  );

  // 粘贴文本
  const txtInput = h('textarea', { class: 'nc-textarea', rows: '4', placeholder: '粘贴含姓名的文本，例如：\n扣1的有：张一、李二、王三…\n或一行一个名字；也支持「姓名 学号」（如 张一 M20250101）' });
  const btnText = h('button', { class: 'btn btn-primary btn-sm', type: 'button' }, '比对并记入当前任务');
  const pText = h('div', { class: 'nc-pane hidden' }, txtInput,
    h('div', { class: 'hint' }, '也可粘贴本机 WorkBuddy 识图后的结果：每行「姓名」或「姓名 学号」；姓名间用顿号 / 逗号 / 空格分隔都可以。'),
    h('div', { class: 'action-row nc-mt' }, btnText)
  );

  // 上传 Excel
  const excelInput = h('input', { type: 'file', accept: '.xlsx,.xlsm,.csv', hidden: true });
  const excelDropzone = h('div', { class: 'nc-dropzone', role: 'button', tabindex: '0' },
    h('div', { text: '点击选择 Excel / CSV 文件' }),
    h('div', { class: 'nc-drop-sub' }, '自动识别「姓名」列作为已核对名单；有「学号」列会一并读取，重名时按学号精确区分。旧版 .xls 请先用 Excel / WPS 另存为 .xlsx 或 .csv。')
  );
  const excelHint = h('div', { class: 'hint' });
  const btnExcel = h('button', { class: 'btn btn-primary btn-sm', type: 'button', disabled: true }, '用这份 Excel 比对并记入');
  const pExcel = h('div', { class: 'nc-pane hidden' }, excelDropzone, excelInput, excelHint,
    h('div', { class: 'action-row nc-mt' }, btnExcel)
  );

  paneEls.pImg = pImg; paneEls.pText = pText; paneEls.pExcel = pExcel;

  const inputPanel = h('div', { class: 'panel' },
    h('h2', {}, '② 录入核对情况 ', curTaskLabel),
    h('div', { class: 'nc-roster-box' }, rosterHint, rosterChips, rosterExcelInput,
      h('div', { class: 'action-row nc-mt' }, ...ownerOnly(btnImportExcel, btnImportText, btnResetRoster, btnClearStats))
    ),
    tabsBar, pImg, pText, pExcel
  );

  /* ---------- ③ 结果 ---------- */
  const resultTime = h('span', { class: 'nc-cnt' });
  const stTotal = h('b', { text: '0' });
  const stFound = h('b', { text: '0' });
  const stMiss = h('b', { text: '0' });
  const dupList = h('div', {});
  const dupGroup = h('div', { class: 'nc-group nc-dup-group hidden' }, h('div', { class: 'nc-group-title', text: '⚠️ 重名待人工确认（识别到同名多人，请按学号点选确认）' }), dupList);
  const missingChips = h('div', { class: 'nc-chips' });
  const gMissing = h('div', { class: 'nc-group' }, h('div', { class: 'nc-group-title', text: demo ? '还差（还没核对）' : '还差（还没核对）—— 点名字可手动标记已核对' }), missingChips);
  const foundChips = h('div', { class: 'nc-chips' });
  const gFound = h('div', { class: 'nc-group' }, h('div', { class: 'nc-group-title', text: '已核对' }), foundChips);
  const extraCnt = h('b', { text: '0' });
  const extraChips = h('div', { class: 'nc-chips' });
  const gExtra = h('div', { class: 'nc-group' },
    h('div', { class: 'nc-group-title' }, '🤔 识别到、但不在名单里的名字（', extraCnt, demo ? '）—— 演示模式只读，不能加入名单或忽略。' : '）——请抽空人工确认：是真实名单外人员点「＋加入名单」；是识别误差点「忽略」。确认完之前会一直留在这里，不会消失。'),
    extraChips
  );
  const emptyEl = h('div', { class: 'nc-done-empty hidden', text: '全员核对完成 🎉' });
  const batchLog = h('div', { class: 'nc-batchlog hidden' });
  const resultText = h('textarea', { class: 'nc-result-text', rows: '4', readonly: true, spellcheck: 'false' });

  const btnCopyResult = h('button', { class: 'btn btn-primary btn-sm', type: 'button' }, '📋 一键复制核查结果');
  const btnExportTable = h('button', { class: 'btn btn-ghost btn-sm', type: 'button' }, '📊 导出老师表格');
  const btnCloseTask = h('button', { class: 'btn btn-danger-ghost btn-sm', type: 'button' }, '手动关闭任务');
  const btnReopenTask = h('button', { class: 'btn btn-ghost btn-sm hidden', type: 'button' }, '↺ 重新开启');
  const btnCopyFound = h('button', { class: 'btn btn-ghost btn-sm', type: 'button' }, '📋 复制已核对名单');
  const btnCopyMissing = h('button', { class: 'btn btn-ghost btn-sm', type: 'button' }, '📋 复制未核对名单');
  const exportInfo = h('div', { class: 'nc-export-info hidden' });

  const reasonInput = h('input', { class: 'nc-input', type: 'text', placeholder: '例：扣1 / 交承诺书 / 填问卷', maxlength: '60', autocomplete: 'off' });
  const groupInput = h('input', { class: 'nc-input', type: 'text', placeholder: '默认：班级微信群', maxlength: '60', autocomplete: 'off' });
  const btnGenPrompt = h('button', { class: 'btn btn-primary btn-sm', type: 'button' }, '✨ 生成 WorkBuddy 提醒提示词');
  const promptText = h('textarea', { class: 'nc-prompt-text', rows: '7', spellcheck: 'false' });
  const btnCopyPrompt = h('button', { class: 'btn btn-primary btn-sm', type: 'button' }, '📋 复制提示词（粘贴发给 WorkBuddy 即可代发）');
  const promptBox = h('div', { class: 'nc-prompt-box hidden' }, promptText, h('div', { class: 'action-row nc-mt' }, btnCopyPrompt));

  const remindBox = h('div', { class: 'nc-remind' },
    h('div', { class: 'nc-group-title', text: '催办还没核对的同学（生成 WorkBuddy 微信提醒提示词）' }),
    h('div', { class: 'nc-remind-fields' },
      h('div', { class: 'nc-inline-field' }, h('label', { text: '原因' }), reasonInput),
      h('div', { class: 'nc-inline-field' }, h('label', { text: '群名' }), groupInput)
    ),
    h('div', { class: 'action-row' }, btnGenPrompt),
    promptBox
  );

  const resultPanel = h('div', { class: 'panel' },
    h('h2', {}, '③ 当前任务结果 ', resultTime),
    h('div', { class: 'nc-stats' },
      statBox(stTotal, '名单人数'),
      statBox(stFound, '已核对', 'is-ok'),
      statBox(stMiss, '还差', 'is-miss')
    ),
    dupGroup, gMissing, gFound, gExtra, emptyEl, batchLog, resultText,
    h('div', { class: 'action-row nc-mt' }, btnCopyResult, ...writable(btnExportTable, ...ownerOnly(btnCloseTask, btnReopenTask))),
    h('div', { class: 'action-row nc-mt' }, btnCopyFound, btnCopyMissing),
    exportInfo, ...writable(...ownerOnly(remindBox))
  );

  const noTaskPanel = h('div', { class: 'panel' }, h('div', { class: 'empty', text: '还没有核对任务，点上面「＋ 新建核对任务」开始。' }));

  mount(el, hero, tasksPanel, ...writable(inputPanel), resultPanel, noTaskPanel);

  /* ======================= 工具 ======================= */
  function orderedTasks() {
    const open = state.tasks.filter((t) => t.status === 'open').sort((a, b) => b.id - a.id);
    const closed = state.tasks.filter((t) => t.status !== 'open').sort((a, b) => String(b.closedAt || '').localeCompare(String(a.closedAt || '')));
    return [...open, ...closed];
  }

  function setSel(id) {
    state.selId = id;
    if (id) localStorage.setItem(selKey, String(id)); else localStorage.removeItem(selKey);
  }

  function applyTask(task) {
    if (!task) return;
    const i = state.tasks.findIndex((t) => t.id === task.id);
    if (i >= 0) state.tasks[i] = task; else state.tasks.unshift(task);
    paintTasks();
    paintCur();
  }

  function switchPane(key) {
    state.activePane = key;
    for (const [k, b] of Object.entries(paneTabs)) b.classList.toggle('active', k === key);
    for (const [k, p] of Object.entries(paneEls)) p.classList.toggle('hidden', k !== key);
  }

  /* ======================= 加载 ======================= */
  async function load() {
    try {
      const data = await api('/api/namecheck');
      state.tasks = data.tasks || [];
      state.ai = data.ai || state.ai;
      state.defaults = data.defaults || { wechatGroup: '' };
      state.prompts = data.prompts || state.prompts;
      if (!state.tasks.some((t) => t.id === state.selId)) {
        const pick = orderedTasks().find((t) => t.status === 'open') || orderedTasks()[0] || null;
        setSel(pick ? pick.id : null);
      }
      if (!groupInput.value && !localStorage.getItem(LS.group)) groupInput.value = state.defaults.wechatGroup || '';
      if (!groupInput.value) groupInput.value = localStorage.getItem(LS.group) || '';
      if (!reasonInput.value) reasonInput.value = localStorage.getItem(LS.reason) || '';
      updateAiUI();
      paintTasks();
      paintCur();
    } catch (e) {
      toast(e.message || '加载失败', 'err');
      mount(taskListEl, h('div', { class: 'empty', text: e.message || '加载失败' }));
    }
  }

  /* ======================= ① 任务列表 ======================= */
  const STATUS_BADGE = {
    open: ['进行中', 'badge badge-brand'],
    pending: ['⚠️ 待确认', 'badge badge-warn'],
    done: ['✅ 已完成', 'badge badge-ok'],
    closed: ['已关闭', 'badge'],
  };

  function paintTasks() {
    const open = state.tasks.filter((t) => t.status === 'open');
    const closed = state.tasks.filter((t) => t.status !== 'open');
    taskCnt.textContent = `进行中 ${open.length} · 已关闭 ${closed.length}`;
    const list = orderedTasks();
    if (!list.length) {
      mount(taskListEl, h('div', { class: 'empty', text: '还没有任务，点下面按钮新建一个。' }));
      return;
    }
    mount(taskListEl, list.map((t) => {
      const pending = t.pending.length;
      const key = t.status === 'open' ? (pending ? 'pending' : 'open') : t.status;
      const [label, badgeCls] = STATUS_BADGE[key] || STATUS_BADGE.open;
      const delBtn = h('button', { class: 'nc-task-del', type: 'button', title: '删除任务' }, '🗑');
      if (!demo) delBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        confirmDlg('删除任务', `确定删除「${t.title}」？该任务的名单、核对记录将一并清除（不可恢复，其他任务不受影响）。`, async () => {
          try {
            await api(`/api/namecheck/tasks/${t.id}`, { method: 'DELETE' });
            state.tasks = state.tasks.filter((x) => x.id !== t.id);
            if (state.selId === t.id) {
              const pick = orderedTasks().find((x) => x.status === 'open') || null;
              setSel(pick ? pick.id : null);
            }
            paintTasks(); paintCur();
            toast('任务已删除');
          } catch (err) { toast(err.message || '删除失败', 'err'); }
        }, '删除');
      });
      const row = h('div', { class: 'nc-task' + (t.id === state.selId ? ' is-sel' : ''), role: 'button', tabindex: '0' },
        h('span', { class: badgeCls, text: label }),
        h('span', { class: 'nc-task-title', text: t.title }),
        h('span', { class: 'nc-task-prog' }, h('b', { text: String(t.stats.found) }), `/${t.stats.total} 人` + (pending ? ` · ⚠️${pending}个重名待确认` : '')),
        ...writable(...ownerOnly(delBtn))
      );
      row.addEventListener('click', () => {
        setSel(t.id);
        promptBox.classList.add('hidden');
        paintTasks(); paintCur();
      });
      return row;
    }));
  }

  function openNewTaskModal() {
    const input = h('input', { class: 'nc-input', type: 'text', maxlength: '60', placeholder: '例：承诺书接龙扣1 / 填问卷核对' });
    const submit = async (close) => {
      const title = input.value.trim();
      if (!title) { toast('先给任务起个名字'); return; }
      try {
        const res = await api('/api/namecheck/tasks', { method: 'POST', body: { title } });
        close();
        setSel(res.task.id);
        state.tasks.unshift(res.task);
        paintTasks(); paintCur();
        const dups = res.dupNames || [];
        toast(`任务「${title}」已创建，名单默认取自班级名单（${res.task.roster.length} 人）` + (dups.length ? `；⚠️ 名单中有重名：${dups.join('、')}，出现该名字将需按学号人工确认` : ''));
      } catch (e) { toast(e.message || '创建失败', 'err'); }
    };
    let closeFn = null;
    openModal((m, close) => {
      closeFn = close;
      m.appendChild(h('h2', { text: '新建核对任务' }));
      m.appendChild(h('p', { class: 'desc', text: '给这次核对起个名字；名单默认使用当前班级名单（姓名 + 学号），创建后也可以导入 Excel / 文本替换。' }));
      m.appendChild(input);
      m.appendChild(h('div', { class: 'action-row nc-modal-actions' },
        h('button', { class: 'btn btn-ghost', type: 'button', onClick: close }, '取消'),
        h('button', { class: 'btn btn-primary', type: 'button', onClick: () => submit(close) }, '创建')
      ));
    });
    setTimeout(() => { input.focus(); input.addEventListener('keydown', (e) => { if (e.key === 'Enter' && closeFn) { e.preventDefault(); submit(closeFn); } }); }, 30);
  }

  /* ======================= ② 当前任务渲染 ======================= */
  function paintCur() {
    const t = curTask();
    inputPanel.hidden = !t;
    resultPanel.hidden = !t;
    noTaskPanel.hidden = !!t;
    if (!t) return;
    curTaskLabel.textContent = `当前：${t.title}` + (t.status === 'done' ? '（✅ 已完成自动关闭）' : t.status === 'closed' ? '（已关闭）' : '');
    const lastBatch = t.batches.length ? t.batches[t.batches.length - 1].time : t.createdAt;
    resultTime.textContent = '更新于 ' + fmtTime(lastBatch);

    const dups = t.dupNames || [];
    mount(rosterHint, '本任务名单（点名字 = 手动标记已核对/取消）' + (dups.length ? ' —— ' : ''));
    if (dups.length) {
      rosterHint.appendChild(h('span', { class: 'nc-warn-text', text: `⚠️ 名单中有重名：${dups.map((n) => `${n}×${t.roster.filter((p) => p.name === n).length}`).join('、')}，识别到这些名字时会进入「重名待确认」，请按学号点选` }));
    }

    paintRoster(t);
    paintResult(t);

    const closed = t.status !== 'open';
    btnOcr.disabled = closed || recognizing;
    btnText.disabled = closed;
    btnExcel.disabled = closed || !excelParsed;
    btnNew.disabled = false;
    updateAiUI();
  }

  function paintRoster(t) {
    if (!t.roster.length) {
      mount(rosterChips, h('div', { class: 'empty', text: '本任务名单还是空的：可点下方「从 Excel 导入替换」或「从文本导入替换」加入名单。' }));
      return;
    }
    mount(rosterChips, t.roster.map((p) => {
      const on = t.checked.includes(p.id);
      const dup = t.roster.filter((x) => x.name === p.name).length > 1;
      const del = h('span', { class: 'nc-chip-del', title: '从本任务名单移除', text: '✕' });
      del.addEventListener('click', (e) => {
        e.stopPropagation();
        confirmDlg('移除名单', `从任务「${t.title}」的名单中移除 ${p.name}${p.sid ? `(${p.sid})` : ''}？`, async () => {
          try {
            const res = await api(`/api/namecheck/tasks/${t.id}/roster/remove`, { method: 'POST', body: { personId: p.id } });
            applyTask(res.task);
            toast('已从本任务名单移除');
          } catch (err) { toast(err.message || '移除失败', 'err'); }
        }, '移除');
      });
      const chip = h('span', { class: 'nc-chip ' + (on ? 'is-on' : 'is-off'), role: 'button', tabindex: '0' },
        h('span', { text: p.name }),
        p.sid ? h('span', { class: 'nc-sid', text: p.sid }) : null,
        dup ? h('span', { class: 'nc-sid', text: '⚠️重名' }) : null,
        on ? ' ✓' : '',
        del
      );
      chip.addEventListener('click', () => toggle(t, p.id));
      return chip;
    }));
  }

  async function toggle(t, personId) {
    if (t.status !== 'open') { toast('任务已关闭，先「重新开启」再修改'); return; }
    try {
      const res = await api(`/api/namecheck/tasks/${t.id}/toggle`, { method: 'POST', body: { personId } });
      applyTask(res.task);
      if (res.autoClosed) toast(`🎉「${t.title}」全员核对完成，已自动关闭！`);
    } catch (e) { toast(e.message || '操作失败', 'err'); }
  }

  function paintResult(t) {
    const found = t.roster.filter((p) => t.checked.includes(p.id));
    const missing = t.roster.filter((p) => !t.checked.includes(p.id));
    stTotal.textContent = String(t.roster.length);
    stFound.textContent = String(found.length);
    stMiss.textContent = String(missing.length);

    // 重名待确认
    const pending = t.pending || [];
    dupGroup.classList.toggle('hidden', !pending.length);
    mount(dupList, pending.map((name) => {
      const persons = t.roster.filter((p) => p.name === name);
      const chips = h('div', { class: 'nc-chips' }, persons.map((p) => {
        const on = t.checked.includes(p.id);
        const c = h('span', { class: 'nc-chip ' + (on ? 'is-on' : 'is-dup'), role: 'button', tabindex: '0' },
          h('span', { text: p.name }),
          p.sid ? h('span', { class: 'nc-sid', text: p.sid }) : h('span', { class: 'nc-sid', text: '（无学号）' }),
          on ? ' ✓' : ''
        );
        if (!demo) c.addEventListener('click', () => {
          if (t.status !== 'open') { toast('任务已关闭，先「重新开启」再修改'); return; }
          if (!on) toggle(t, p.id);
          else toast(`${p.name}${p.sid ? `(${p.sid})` : ''} 已核对；如需取消到「已核对/还没核对」列表里点他`);
        });
        return c;
      }));
      if (!demo) {
        const ig = h('span', { class: 'nc-chip is-extra', role: 'button', tabindex: '0', text: '忽略，稍后处理' });
        ig.addEventListener('click', async () => {
          try {
            const res = await api(`/api/namecheck/tasks/${t.id}/dup`, { method: 'POST', body: { name } });
            applyTask(res.task);
          } catch (e) { toast(e.message || '操作失败', 'err'); }
        });
        chips.appendChild(ig);
      }
      return h('div', { class: 'nc-dup-item' },
        h('div', { class: 'nc-dup-title', text: `「${name}」在名单里出现 ${persons.length} 次，识别结果无法区分是谁，请按学号点选：` }),
        chips
      );
    }));

    // 还差 / 已核对
    gMissing.classList.toggle('hidden', !missing.length);
    gFound.classList.toggle('hidden', !found.length);
    mount(missingChips, missing.map((p) => {
      const c = h('span', { class: 'nc-chip is-off', role: demo ? null : 'button', tabindex: demo ? null : '0' }, h('span', { text: p.name }), p.sid ? h('span', { class: 'nc-sid', text: p.sid }) : null);
      if (!demo) c.addEventListener('click', () => toggle(t, p.id));
      return c;
    }));
    mount(foundChips, found.map((p) => {
      const c = h('span', { class: 'nc-chip is-on', role: demo ? null : 'button', tabindex: demo ? null : '0' }, h('span', { text: p.name }), p.sid ? h('span', { class: 'nc-sid', text: p.sid }) : null, ' ✓');
      if (!demo) c.addEventListener('click', () => toggle(t, p.id));
      return c;
    }));

    // 名单外
    gExtra.classList.toggle('hidden', !t.extras.length);
    extraCnt.textContent = `${t.extras.length} 个`;
    mount(extraChips, t.extras.map((name) => {
      if (demo) return h('span', { class: 'nc-chip is-extra' }, h('b', { text: name }));
      const add = h('span', { class: 'nc-exbtn', title: '把此人加入本任务名单', text: '＋加入名单' });
      add.addEventListener('click', (e) => {
        e.stopPropagation();
        if (t.status !== 'open') { toast('任务已关闭，先「重新开启」再修改'); return; }
        api(`/api/namecheck/tasks/${t.id}/extras`, { method: 'POST', body: { name, action: 'add' } })
          .then((res) => { applyTask(res.task); toast(`已把「${name}」加入本任务名单，记得点他一下标记是否已核对`); })
          .catch((err) => toast(err.message || '操作失败', 'err'));
      });
      const ig = h('span', { class: 'nc-exbtn is-warn', title: '认为是识别误差，从列表移除', text: '忽略' });
      ig.addEventListener('click', (e) => {
        e.stopPropagation();
        api(`/api/namecheck/tasks/${t.id}/extras`, { method: 'POST', body: { name, action: 'ignore' } })
          .then((res) => applyTask(res.task))
          .catch((err) => toast(err.message || '操作失败', 'err'));
      });
      return h('span', { class: 'nc-chip is-extra' }, h('b', { text: name }), add, ig);
    }));

    emptyEl.classList.toggle('hidden', !(!missing.length && t.roster.length));

    // 录入记录（新→旧，最近 6 次）
    batchLog.classList.toggle('hidden', !t.batches.length);
    if (t.batches.length) {
      mount(batchLog, h('div', { class: 'nc-batch-title', text: '录入记录（新→旧，最近 6 次）' }));
      const rows = t.batches.slice().reverse().slice(0, 6);
      for (const b of rows) {
        const line = h('div', { class: 'nc-batch-line' },
          `· ${fmtTime(b.time)}（${b.source}）`,
          b.added.length ? h('span', {}, '新增 ', h('b', { text: `${b.added.length} 人` }), `：${b.added.join('、')}`) : '无新增',
          b.dup.length ? `；已在册 ${b.dup.length} 人` : ''
        );
        batchLog.appendChild(line);
      }
    }

    resultText.value = t.resultText || '';
    btnCloseTask.classList.toggle('hidden', t.status !== 'open');
    btnReopenTask.classList.toggle('hidden', t.status === 'open');
    btnGenPrompt.disabled = !missing.length;
    if (!missing.length) promptBox.classList.add('hidden');
  }

  /* ======================= 名单操作 ======================= */
  async function replaceRoster(list, srcLabel) {
    const t = curTask(); if (!t) return;
    const seen = new Set(); const dups = new Set();
    list.forEach((p) => { if (seen.has(p.name)) dups.add(p.name); seen.add(p.name); });
    confirmDlg('替换名单',
      `把任务「${t.title}」的名单替换为${srcLabel}导入的 ${list.length} 人？已核对的记录会按学号/姓名尽量保留，不在新名单的人会被忽略。${dups.size ? `⚠️ 注意：新名单中有重名：${[...dups].join('、')}，识别到这些名字时需要按学号人工确认。` : ''}`,
      async () => {
        try {
          const res = await api(`/api/namecheck/tasks/${t.id}/roster/replace`, { method: 'POST', body: { roster: list, source: srcLabel } });
          applyTask(res.task);
          toast(`本任务名单已替换为 ${res.rosterCount} 人` + (res.dupNames && res.dupNames.length ? `；⚠️ 有重名：${res.dupNames.join('、')}` : ''));
        } catch (e) { toast(e.message || '替换失败', 'err'); }
      }, '替换名单');
  }

  btnResetRoster.addEventListener('click', () => {
    const t = curTask(); if (!t) return;
    confirmDlg('恢复班级名单', `把任务「${t.title}」的名单恢复为当前班级名单？已核对的记录会按学号/姓名保留下来。`, async () => {
      try {
        const res = await api(`/api/namecheck/tasks/${t.id}/roster/reset`, { method: 'POST' });
        const kept = res.task.checked.length;
        applyTask(res.task);
        toast(`已恢复为班级名单 ${res.rosterCount} 人` + (kept ? `，已核对的 ${kept} 人记录已保留` : ''));
      } catch (e) { toast(e.message || '恢复失败', 'err'); }
    });
  });

  btnClearStats.addEventListener('click', () => {
    const t = curTask(); if (!t) return;
    const n = t.checked.length; const ex = t.extras.length;
    confirmDlg('清除当前统计',
      `把任务「${t.title}」的核对统计清零？已核对的 ${n} 人将全部改回「未核对」${ex ? `，${ex} 个名单外识别项也会清掉` : ''}。名单本身不变。${t.status !== 'open' ? '任务会重新开启，可继续录入。' : ''}`,
      async () => {
        try {
          const res = await api(`/api/namecheck/tasks/${t.id}/clear`, { method: 'POST' });
          applyTask(res.task);
          toast('统计已清零，全部改回未核对');
        } catch (e) { toast(e.message || '清除失败', 'err'); }
      }, '清零');
  });

  function openTextImportModal() {
    let candidates = [];
    let seq = 0; let timer = null;
    const ta = h('textarea', { class: 'nc-textarea', rows: '5', placeholder: '粘贴含姓名的文本，每行一个名字，或「姓名 学号」；也可以是不带学号的姓名列表（顿号 / 逗号 / 空格分隔）' });
    const cnt = h('span', { class: 'nc-cnt', text: '0' });
    const okBtn = h('button', { class: 'btn btn-primary', type: 'button', disabled: true }, '导入并替换本任务名单');
    let closeModal = null;
    openModal((m, close) => {
      closeModal = close;
      m.appendChild(h('h2', { text: '从文本导入名单（替换本任务名单）' }));
      m.appendChild(ta);
      m.appendChild(h('div', { class: 'hint' }, '识别到 ', cnt, ' 个名字'));
      m.appendChild(h('div', { class: 'action-row nc-modal-actions' },
        h('button', { class: 'btn btn-ghost', type: 'button', onClick: close }, '取消'),
        okBtn
      ));
    });
    ta.addEventListener('input', () => {
      const my = ++seq;
      clearTimeout(timer);
      timer = setTimeout(async () => {
        try {
          const res = await api('/api/namecheck/text/parse', { method: 'POST', body: { text: ta.value } });
          if (my !== seq) return;
          candidates = res.candidates || [];
          cnt.textContent = String(candidates.length);
          okBtn.disabled = !candidates.length;
        } catch { /* 忽略输入过程中的解析抖动 */ }
      }, 180);
    });
    okBtn.addEventListener('click', () => {
      if (!candidates.length) return;
      const list = candidates.slice();
      if (closeModal) closeModal();
      replaceRoster(list, '文本');
    });
    setTimeout(() => ta.focus(), 30);
  }
  btnImportText.addEventListener('click', openTextImportModal);

  function buildRosterFromColumn(parsed, i) {
    const seen = new Set(); const names = []; const si = parsed.sidCol;
    parsed.dataRows.forEach((r) => {
      const nm = String((r || [])[i] ?? '').trim().replace(/[\s\u00b7]+/g, '');
      if (!nm || !CN_NAME.test(nm)) return;
      const sid = si >= 0 ? String((r || [])[si] ?? '').trim() : '';
      const key = nm + '|' + sid.toUpperCase();
      if (seen.has(key)) return; // 同一人重复行跳过；同名不同学号的重名同学保留
      seen.add(key);
      names.push({ name: nm, sid });
    });
    return names;
  }

  function openColumnModal(parsed, onOk) {
    const sel = h('select', { class: 'nc-select' }, parsed.headers.map((hd, i) => h('option', { value: String(i) }, `第${i + 1}列：${hd}`)));
    sel.value = String(parsed.nameCol >= 0 ? parsed.nameCol : 0);
    const preview = h('div', { class: 'nc-preview' });
    const paint = () => {
      const i = Number(sel.value);
      const rows = parsed.dataRows.slice(0, 8).map((r) => String((r || [])[i] ?? '').trim()).filter(Boolean);
      preview.textContent = '预览：' + (rows.join('、') || '（该列为空）');
    };
    paint();
    sel.addEventListener('change', paint);
    openModal((m, close) => {
      m.appendChild(h('h2', { text: '选择「姓名」所在列' }));
      m.appendChild(h('p', { class: 'desc', text: `检测到工作表「${parsed.sheetName}」共 ${parsed.dataRows.length} 行，请确认哪一列是姓名：` }));
      m.appendChild(sel);
      m.appendChild(preview);
      m.appendChild(h('div', { class: 'action-row nc-modal-actions' },
        h('button', { class: 'btn btn-ghost', type: 'button', onClick: close }, '取消'),
        h('button', { class: 'btn btn-primary', type: 'button', onClick: () => {
          const i = Number(sel.value);
          const list = buildRosterFromColumn(parsed, i);
          close();
          if (!list.length) { toast('该列没有识别到姓名，请换一列', 'err'); return; }
          onOk(list);
        } }, '确定')
      ));
    });
  }

  rosterExcelInput.addEventListener('change', async () => {
    const f = rosterExcelInput.files && rosterExcelInput.files[0];
    if (!f) return;
    rosterExcelInput.value = '';
    try {
      const parsed = await apiUpload('/api/namecheck/excel/parse', f);
      openColumnModal(parsed, (list) => replaceRoster(list, 'Excel'));
    } catch (e) { toast('Excel 解析失败：' + (e.message || '未知错误'), 'err'); }
  });
  btnImportExcel.addEventListener('click', () => rosterExcelInput.click());

  /* ======================= 截图识别 ======================= */
  dropzone.addEventListener('click', () => imgFiles.click());
  dropzone.addEventListener('keydown', (e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); imgFiles.click(); } });
  dropzone.addEventListener('dragover', (e) => { e.preventDefault(); dropzone.classList.add('is-drag'); });
  dropzone.addEventListener('dragleave', () => dropzone.classList.remove('is-drag'));
  dropzone.addEventListener('drop', (e) => {
    e.preventDefault(); dropzone.classList.remove('is-drag');
    addImageFiles([...(e.dataTransfer?.files || [])]);
  });
  imgFiles.addEventListener('change', () => { addImageFiles([...(imgFiles.files || [])]); imgFiles.value = ''; });

  function downscale(img, maxSide = 1600, quality = 0.85) {
    let w = img.naturalWidth || img.width; let hh = img.naturalHeight || img.height;
    const scale = Math.min(1, maxSide / Math.max(w, hh));
    w = Math.max(1, Math.round(w * scale)); hh = Math.max(1, Math.round(hh * scale));
    const cv = document.createElement('canvas'); cv.width = w; cv.height = hh;
    cv.getContext('2d').drawImage(img, 0, 0, w, hh);
    return cv.toDataURL('image/jpeg', quality);
  }

  function addImageFiles(files) {
    if (!curTask()) { toast('先新建或选择一个核对任务'); return; }
    const list = [...files].filter((f) => f && String(f.type || '').startsWith('image/'));
    if (!list.length) return;
    for (const f of list) {
      // 用 FileReader 读成 dataURL（CSP img-src 已允许 data:；blob: 会被拦）
      const reader = new FileReader();
      reader.onerror = () => toast('无法读取这张图片', 'err');
      reader.onload = () => {
        const img = new Image();
        img.onload = () => {
          try {
            images.push({ dataUrl: downscale(img), status: '待识别' });
          } catch { toast('图片处理失败，请换一张试试', 'err'); }
          renderThumbs();
          if (curTask() && curTask().status === 'open') toast('已添加截图，点「AI 识别并记入当前任务」开始');
        };
        img.onerror = () => toast('无法读取这张图片', 'err');
        img.src = String(reader.result || '');
      };
      reader.readAsDataURL(f);
    }
  }

  function renderThumbs() {
    mount(thumbsEl, images.map((im, idx) => {
      const rm = h('span', { class: 'nc-thumb-rm', title: '移除', text: '✕' });
      rm.addEventListener('click', () => { images.splice(idx, 1); renderThumbs(); });
      return h('div', { class: 'nc-thumb' },
        h('img', { src: im.dataUrl, alt: '' }),
        rm,
        h('span', { class: 'nc-thumb-st', text: im.status })
      );
    }));
    if (!recognizing) btnOcr.textContent = '🤖 AI 识别并记入当前任务';
  }

  document.addEventListener('paste', onPasteDoc);
  function onPasteDoc(e) {
    if (!el.isConnected) { document.removeEventListener('paste', onPasteDoc); return; }
    const items = [...(e.clipboardData?.items || [])].filter((i) => String(i.type || '').startsWith('image/'));
    if (!items.length || !curTask()) return;
    if (state.activePane !== 'pImg') switchPane('pImg');
    addImageFiles(items.map((i) => i.getAsFile()).filter(Boolean));
  }

  function updateAiUI() {
    aiStatus.textContent = state.ai.configured
      ? `已配置识图 API：${state.ai.model}（${state.ai.baseUrl}）；只有点「AI 识别」时才会把截图发到该地址。`
      : '未配置识图 API：自己填一个 OpenAI 兼容的视觉模型，或复制 WorkBuddy 识图提示词让本机 WorkBuddy 识图后把名字粘贴到「粘贴文本」。';
    aiKeyInput.placeholder = state.ai.hasKey ? '已保存（留空表示不修改）' : '填 API Key（只保存在本机数据库）';
    btnAiCfg.textContent = state.ai.configured ? '⚙ 识图 API 设置（已配置）' : '⚙ 识图 API 设置';
  }

  btnAiCfg.addEventListener('click', () => {
    const show = aiPanel.classList.contains('hidden');
    aiPanel.classList.toggle('hidden', !show);
    if (show) {
      aiBaseInput.value = state.ai.baseUrl || '';
      aiModelInput.value = state.ai.model || '';
      aiKeyInput.value = '';
      aiBaseInput.focus();
    }
  });
  btnAiClose.addEventListener('click', () => aiPanel.classList.add('hidden'));

  btnAiSave.addEventListener('click', async () => {
    btnAiSave.disabled = true;
    try {
      const res = await api('/api/namecheck/ai', { method: 'PUT', body: { baseUrl: aiBaseInput.value.trim(), model: aiModelInput.value.trim(), apiKey: aiKeyInput.value.trim() } });
      state.ai = res.ai;
      aiKeyInput.value = '';
      updateAiUI();
      toast('识图 API 设置已保存');
      aiPanel.classList.add('hidden');
    } catch (e) { toast(e.message || '保存失败', 'err'); }
    finally { btnAiSave.disabled = false; }
  });
  btnAiClear.addEventListener('click', () => {
    if (!state.ai.hasKey && !state.ai.baseUrl) { toast('还没有保存识图 API 设置'); return; }
    confirmDlg('清除识图 API 设置', '确定清除已保存的识图 API 设置（包括 API Key）？清除后「AI 识别」不可用，仍可用 WorkBuddy 识图。', async () => {
      try {
        const res = await api('/api/namecheck/ai', { method: 'DELETE' });
        state.ai = res.ai;
        aiBaseInput.value = ''; aiModelInput.value = ''; aiKeyInput.value = '';
        updateAiUI();
        toast('已清除识图 API 设置');
        aiPanel.classList.add('hidden');
      } catch (e) { toast(e.message || '清除失败', 'err'); }
    }, '清除');
  });

  btnWbOcr.addEventListener('click', () => {
    const t = curTask();
    const prompt = (t && t.dupNames && t.dupNames.length) ? state.prompts.workbuddyOcrDup : state.prompts.workbuddyOcr;
    copyText(prompt || '').then((ok) => {
      if (!ok) { toast('复制失败，请手动选择文本复制', 'err'); return; }
      wbHint.classList.remove('hidden');
      wbHint.textContent = '已复制 WorkBuddy 识图提示词：发给本机 WorkBuddy 并附上截图，它回复姓名列表后，把列表粘贴到「粘贴文本」页签点「比对并记入当前任务」。提示词也可直接作为发给 WorkBuddy 的消息。';
      toast('WorkBuddy 识图提示词已复制 ✔', 'ok');
    });
  });

  btnOcr.addEventListener('click', async () => {
    const t = curTask();
    if (!t) { toast('先新建或选择一个核对任务'); return; }
    if (t.status !== 'open') { toast('任务已关闭，先「重新开启」再录入'); return; }
    if (!images.length) { toast('请先粘贴或选择截图'); return; }
    if (!state.ai.configured) {
      aiPanel.classList.remove('hidden');
      toast('还没有配置识图 API：可填自己的 API，或复制 WorkBuddy 识图提示词识图后粘贴文本', 'err');
      return;
    }
    if (recognizing) return;
    recognizing = true;
    btnOcr.disabled = true;
    const hasDup = (t.dupNames || []).length > 0;
    const total = images.length;
    let collected = [];
    try {
      for (let i = 0; i < images.length; i++) {
        btnOcr.textContent = `AI 识别中…（第 ${i + 1}/${total} 张${hasDup ? '，含学号' : ''}）`;
        images[i].status = '识别中…';
        renderThumbs();
        btnOcr.textContent = `AI 识别中…（第 ${i + 1}/${total} 张${hasDup ? '，含学号' : ''}）`;
        try {
          const res = await api('/api/namecheck/ocr', { method: 'POST', body: { images: [images[i].dataUrl], askSid: hasDup } });
          const r = (res.results || [])[0] || { ok: false, error: '没有返回结果' };
          if (r.ok) {
            images[i].status = `识别到 ${r.count} 人`;
            collected = collected.concat(r.names || []);
          } else {
            images[i].status = '识别失败';
            toast('识别失败：' + (r.error || '请重试'), 'err');
          }
        } catch (err) {
          images[i].status = '识别失败';
          toast('识别失败：' + (err.message || '请重试'), 'err');
        }
        renderThumbs();
      }
      if (collected.length) {
        await applyPresent(collected, total > 1 ? `${total}张截图` : '截图');
      } else {
        toast('这次没有识别到可核对的名字');
      }
      images = [];
      renderThumbs();
    } finally {
      recognizing = false;
      btnOcr.disabled = !curTask() || curTask().status !== 'open';
      btnOcr.textContent = '🤖 AI 识别并记入当前任务';
    }
  });

  /* ======================= 文本 / Excel 比对 ======================= */
  async function applyPresent(candidates, srcLabel, opts = {}) {
    const t = curTask(); if (!t) return;
    if (t.status !== 'open') { toast('任务已关闭，先「重新开启」再录入'); return; }
    try {
      const body = candidates ? { candidates, source: srcLabel } : opts;
      const res = await api(`/api/namecheck/tasks/${t.id}/present`, { method: 'POST', body });
      const r = res.result;
      applyTask(res.task);
      let msg;
      if (r.added.length) msg = `✅ 新增核对 ${r.added.length} 人：${r.added.join('、')}${r.dup.length ? `（另有 ${r.dup.length} 人已在册）` : ''}`;
      else if (r.newPending.length) msg = `⚠️ 识别到重名（${r.newPending.join('、')}），已列入「重名待确认」，请按学号点选确认`;
      else msg = `没有新增——识别到的名单内人员都已在册${r.matched ? `（${r.matched} 人重复）` : ''}`;
      if (r.newPending.length && r.added.length) msg += `；⚠️ 另有重名待确认：${r.newPending.join('、')}`;
      if (r.extras.length) {
        const show = r.extras.slice(0, 3).join('、') + (r.extras.length > 3 ? ' 等' : '');
        msg += `；🤔 另识别到 ${r.extras.length} 个不在名单的名字（${show}），见下方「名单外」区，请人工确认`;
      }
      toast(msg);
      if (r.autoClosed) toast(`🎉「${t.title}」全员核对完成，已自动关闭！`);
      return true;
    } catch (e) { toast(e.message || '比对失败', 'err'); return false; }
  }

  btnText.addEventListener('click', () => {
    const t = curTask(); if (!t) { toast('先新建或选择一个核对任务'); return; }
    if (t.status !== 'open') { toast('任务已关闭，先「重新开启」再录入'); return; }
    const txt = txtInput.value;
    if (!txt.trim()) { toast('请先粘贴文本'); return; }
    applyPresent(null, '', { text: txt, source: '文本' }).then((ok) => { if (ok) txtInput.value = ''; });
  });

  excelDropzone.addEventListener('click', () => excelInput.click());
  excelDropzone.addEventListener('keydown', (e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); excelInput.click(); } });
  excelInput.addEventListener('change', async () => {
    const f = excelInput.files && excelInput.files[0];
    if (!f) return;
    excelInput.value = '';
    try {
      const parsed = await apiUpload('/api/namecheck/excel/parse', f);
      excelParsed = { ...parsed, filename: f.name };
      const i = parsed.nameCol; const si = parsed.sidCol;
      if (i < 0) {
        mount(excelHint, '已解析 ', h('b', { text: f.name }), `：工作表「${parsed.sheetName}」共 ${parsed.dataRows.length} 行，但没有识别到「姓名」列（表头需含「姓名 / 名字 / 学生」），请在表格里改好表头后重新上传。`);
        btnExcel.disabled = true;
        return;
      }
      mount(excelHint, '已解析 ', h('b', { text: f.name }), `：工作表「${parsed.sheetName}」共 ${parsed.dataRows.length} 行，疑似姓名列：第 ${i + 1} 列（${parsed.headers[i] || ''}）` + (si >= 0 ? `；学号列：第 ${si + 1} 列（${parsed.headers[si] || ''}），将按学号精确区分重名` : ''));
      const t = curTask();
      btnExcel.disabled = !(excelParsed && t && t.status === 'open');
    } catch (e) {
      toast('Excel 解析失败：' + (e.message || '未知错误'), 'err');
      excelParsed = null; mount(excelHint); btnExcel.disabled = true;
    }
  });
  btnExcel.addEventListener('click', () => {
    const t = curTask();
    if (!t || t.status !== 'open') { toast('任务已关闭或未选择'); return; }
    if (!excelParsed) return;
    const i = excelParsed.nameCol; const si = excelParsed.sidCol;
    const cands = (excelParsed.dataRows || []).map((r) => {
      const nm = String((r || [])[i] ?? '').trim();
      if (!CN_NAME.test(nm)) return null;
      return { name: nm, sid: si >= 0 ? String((r || [])[si] ?? '').trim() : '' };
    }).filter(Boolean);
    if (!cands.length) { toast('姓名列没有识别到名字'); return; }
    applyPresent(cands, 'Excel');
  });

  /* ======================= 关闭 / 重开 / 结果复制 ======================= */
  btnCloseTask.addEventListener('click', () => {
    const t = curTask(); if (!t) return;
    const missing = t.stats.missing;
    const pending = t.pending.length;
    confirmDlg('手动关闭任务', `确定关闭「${t.title}」？还差 ${missing} 人未核对${pending ? `，另有 ${pending} 个重名待确认` : ''}。关闭后不能再录入（可随时重新开启）。`, async () => {
      try {
        const res = await api(`/api/namecheck/tasks/${t.id}/close`, { method: 'POST' });
        applyTask(res.task);
        toast('任务已关闭');
      } catch (e) { toast(e.message || '关闭失败', 'err'); }
    }, '关闭任务');
  });
  btnReopenTask.addEventListener('click', () => {
    const t = curTask(); if (!t) return;
    confirmDlg('重新开启', `重新开启「${t.title}」？将恢复为进行中，可继续录入。`, async () => {
      try {
        const res = await api(`/api/namecheck/tasks/${t.id}/reopen`, { method: 'POST' });
        applyTask(res.task);
        toast('任务已重新开启');
      } catch (e) { toast(e.message || '开启失败', 'err'); }
    }, '重新开启');
  });

  btnCopyResult.addEventListener('click', () => {
    const t = curTask(); if (!t) return;
    copyMsg(resultText.value, '核查结果已复制 ✔');
  });
  btnCopyFound.addEventListener('click', () => {
    const t = curTask(); if (!t) return;
    const list = t.roster.filter((p) => t.checked.includes(p.id)).map((p) => p.name + (p.sid ? `(${p.sid})` : ''));
    copyMsg(list.join('\n') || '（暂无已核对人员）', list.length ? `已复制已核对 ${list.length} 人 ✔` : '暂无已核对人员');
  });
  btnCopyMissing.addEventListener('click', () => {
    const t = curTask(); if (!t) return;
    const list = t.roster.filter((p) => !t.checked.includes(p.id)).map((p) => p.name + (p.sid ? `(${p.sid})` : ''));
    copyMsg(list.join('\n') || '（全部核对完成）', list.length ? `已复制未核对 ${list.length} 人 ✔` : '全部核对完成');
  });

  /* ======================= 导出老师表格 ======================= */
  function showExportInfo(info) {
    exportInfo.classList.remove('hidden');
    const names = info.notInExcel || [];
    const show = names.slice(0, 5).join('、') + (names.length > 5 ? ' 等' : '');
    mount(exportInfo,
      h('div', {}, '✅ 已生成并下载：', h('b', { text: info.filename || '' })),
      h('div', {}, `表格 ${info.totalRows} 行：匹配 ${info.matchedRows} 行${info.bySid ? `（其中学号精确匹配 ${info.bySid} 行）` : ''}、未匹配 ${info.unmatched} 行（已标黄）；名单内未出现在表里的人 ${names.length} 人${names.length ? `：${show}` : ''}`),
      h('div', { class: 'hint' }, '同目录下生成的 xlsx 已保留原表内容，最后一列「' + (info.colName || '核对状态') + '」为核对结果；未匹配行整行淡黄底色，请人工确认。')
    );
  }

  btnExportTable.addEventListener('click', () => {
    const t = curTask(); if (!t) return;
    let file = null; let parsed = null;
    const colInput = h('input', { class: 'nc-input', type: 'text', value: expPrefs.col, maxlength: '30' });
    const onInput = h('input', { class: 'nc-input', type: 'text', value: expPrefs.on, maxlength: '30' });
    const offInput = h('input', { class: 'nc-input', type: 'text', value: expPrefs.off, maxlength: '30' });
    const fileSpan = h('span', { class: 'nc-file-name', text: '未选择' });
    const hint = h('div', { class: 'hint' });
    const pickInput = h('input', { type: 'file', accept: '.xlsx,.xlsm,.csv', hidden: true });
    const pickBtn = h('button', { class: 'btn btn-ghost btn-sm', type: 'button' }, '📂 选择原始信息 Excel / CSV…');
    const goBtn = h('button', { class: 'btn btn-primary', type: 'button', disabled: true }, '生成并下载');
    let closeFn = null;
    openModal((m, close) => {
      closeFn = close;
      m.appendChild(h('h2', { text: '导出老师表格（核对状态反填）' }));
      m.appendChild(h('p', { class: 'desc', text: '选择老师给的原始表格（.xlsx / .csv，表头要有「姓名」列，有「学号」列会按学号精确匹配）。生成的文件在原表末尾新增一列核对状态，匹配不上的行整行标黄。' }));
      m.appendChild(h('div', { class: 'nc-field' }, h('label', { class: 'field-label', text: '原始信息表格' }), h('div', { class: 'action-row' }, pickBtn, fileSpan), pickInput, hint));
      m.appendChild(h('div', { class: 'nc-field' }, h('label', { class: 'field-label', text: '新增列标题' }), colInput));
      m.appendChild(h('div', { class: 'form-grid' },
        h('div', { class: 'nc-field' }, h('label', { class: 'field-label', text: '已核对显示为' }), onInput),
        h('div', { class: 'nc-field' }, h('label', { class: 'field-label', text: '未核对显示为' }), offInput)
      ));
      m.appendChild(h('div', { class: 'action-row nc-modal-actions' },
        h('button', { class: 'btn btn-ghost', type: 'button', onClick: close }, '取消'),
        goBtn
      ));
    });
    pickBtn.addEventListener('click', () => pickInput.click());
    pickInput.addEventListener('change', async () => {
      const f = pickInput.files && pickInput.files[0];
      if (!f) return;
      pickInput.value = '';
      try {
        parsed = await apiUpload('/api/namecheck/excel/parse', f);
        file = f;
        fileSpan.textContent = `${f.name}（${parsed.dataRows.length} 行）`;
        if (parsed.nameCol < 0) {
          hint.textContent = `工作表「${parsed.sheetName}」：没有自动识别到「姓名」列（表头含「姓名 / 名字 / 学生」或内容是 2–4 个汉字），请换一份带姓名列的表格。`;
          goBtn.disabled = true;
          return;
        }
        hint.textContent = `工作表「${parsed.sheetName}」；自动识别姓名列：第 ${parsed.nameCol + 1} 列` + (parsed.headers[parsed.nameCol] ? `（${parsed.headers[parsed.nameCol]}）` : '') + (parsed.sidCol >= 0 ? `；学号列：第 ${parsed.sidCol + 1} 列（${parsed.headers[parsed.sidCol] || ''}）` : '');
        goBtn.disabled = false;
      } catch (e) {
        file = null; parsed = null; goBtn.disabled = true;
        fileSpan.textContent = '未选择';
        toast('Excel 解析失败：' + (e.message || '未知错误'), 'err');
      }
    });
    goBtn.addEventListener('click', async () => {
      if (!parsed || !file) return;
      const col = colInput.value.trim() || '核对状态';
      const vOn = onInput.value.trim() || '已核查';
      const vOff = offInput.value.trim() || '未核查';
      expPrefs = { col, on: vOn, off: vOff };
      localStorage.setItem(LS.exp, JSON.stringify(expPrefs));
      goBtn.disabled = true;
      goBtn.textContent = '生成中…';
      try {
        const qs = new URLSearchParams({ filename: file.name, col, on: vOn, off: vOff });
        const res = await fetch(`/api/namecheck/tasks/${t.id}/export-excel?${qs.toString()}`, {
          method: 'POST', credentials: 'same-origin',
          headers: { 'Content-Type': 'application/octet-stream' },
          body: file,
        });
        if (!res.ok) {
          let msg = `导出失败（${res.status}）`;
          try { const d = await res.json(); if (d && d.error) msg = d.error; } catch { /* ignore */ }
          throw new Error(msg);
        }
        const hdr = res.headers.get('X-Nc-Export');
        let info = null;
        try { info = hdr ? JSON.parse(decodeURIComponent(hdr)) : null; } catch { info = null; }
        const blob = await res.blob();
        const filename = (info && info.filename) || `${file.name.replace(/\.(xlsx|xlsm|csv|tsv)$/i, '')}_核对状态.xlsx`;
        saveBlob(blob, filename);
        if (!info) info = { filename, totalRows: 0, matchedRows: 0, unmatched: 0, bySid: 0, notInExcel: [], colName: col };
        if (closeFn) closeFn();
        showExportInfo(info);
        toast('已生成并下载：' + filename);
      } catch (e) {
        toast('导出失败：' + (e.message || '未知错误'), 'err');
      } finally {
        goBtn.disabled = !parsed;
        goBtn.textContent = '生成并下载';
      }
    });
  });

  /* ======================= 催办提示词 ======================= */
  groupInput.addEventListener('input', () => localStorage.setItem(LS.group, groupInput.value.trim()));
  reasonInput.addEventListener('input', () => localStorage.setItem(LS.reason, reasonInput.value.trim()));
  btnGenPrompt.addEventListener('click', async () => {
    const t = curTask(); if (!t) return;
    if (!t.stats.missing) { toast('没有未核对的同学，不需要提醒'); return; }
    try {
      const res = await api(`/api/namecheck/tasks/${t.id}/remind`, { method: 'POST', body: { group: groupInput.value.trim(), reason: reasonInput.value.trim() } });
      if (!res.hasTargets) { toast('没有未核对的同学，不需要提醒'); return; }
      promptText.value = res.prompt;
      promptBox.classList.remove('hidden');
      promptBox.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
    } catch (e) { toast(e.message || '生成失败', 'err'); }
  });
  btnCopyPrompt.addEventListener('click', () => copyMsg(promptText.value, '提示词已复制，粘贴发给 WorkBuddy 即可 ✔'));

  /* ======================= 事件绑定 ======================= */
  btnNew.addEventListener('click', openNewTaskModal);

  await load();
}
