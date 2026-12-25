/**
 * 纸质材料收发统计：三种任务类型（收集 / 发放 / 其他）的默认状态与提醒文案。
 * 旧看板的实际模型：状态挂在每个任务上（各自一套），含 名称 + 颜色 + 是否「计入已交/已发」。
 */

export const MATERIAL_COLORS = ['slate', 'green', 'orange', 'purple', 'red', 'yellow', 'blue'];

export const MATERIAL_TYPES = {
  collect: {
    key: 'collect',
    label: '收集',
    doneLabel: '计入已交',
    pendingWord: '未交',
    remindTitle: '【纸质材料收集提醒 · ',
    remindFooter: '请以上同学尽快把材料交给班长，有疑问随时联系我，谢谢配合～',
  },
  distribute: {
    key: 'distribute',
    label: '发放',
    doneLabel: '计入已发',
    pendingWord: '未发',
    remindTitle: '【纸质材料发放提醒 · ',
    remindFooter: '请以上同学尽快找班长领取，有疑问随时联系我，谢谢配合～',
  },
  other: {
    key: 'other',
    label: '其他',
    doneLabel: '',
    pendingWord: '未标记',
    remindTitle: '【纸质材料提醒 · ',
    remindFooter: '请以上同学尽快处理，有疑问随时联系我，谢谢配合～',
  },
};

/** 新建任务时写入的内置状态（内置状态不可修改、不可删除） */
export function materialDefaultStatuses(type) {
  if (type === 'collect') {
    return [
      { key: 's_done', label: '已交', color: 'green', isDone: true },
      { key: 's_missing', label: '未交', color: 'slate', isDone: false },
    ];
  }
  if (type === 'distribute') {
    return [
      { key: 's_given', label: '已发', color: 'green', isDone: true },
      { key: 's_not_given', label: '未发', color: 'slate', isDone: false },
    ];
  }
  return [];
}

/** 未点选同学的默认落点：收集=未交，发放=未发，其他=无（未标记） */
export function materialDefaultKey(type) {
  if (type === 'collect') return 's_missing';
  if (type === 'distribute') return 's_not_given';
  return '';
}

export function materialRemindText({ type, title, groups, groupName }) {
  const meta = MATERIAL_TYPES[type] || MATERIAL_TYPES.other;
  const lines = [];
  const shellGroups = [];
  for (const g of groups || []) {
    if (!g.names || !g.names.length) continue;
    lines.push(`（此处开始@${g.label}的同学）`);
    shellGroups.push(`【${g.label}】${g.names.join('、')}`);
  }
  if (!lines.length) {
    return {
      hasTargets: false,
      body: '',
      prompt: `任务「${title}」中，当前勾选的状态下没有需要提醒的同学，都是好消息。`,
    };
  }
  const body = [
    `${meta.remindTitle}${title}】`,
    '',
    ...lines,
    '',
    meta.remindFooter,
    '（本条通知由 WorkBuddy 发送）',
  ].join('\n');
  const target = groupName ? `「${groupName}」微信群` : '班级微信群';
  const prompt = [
    `请把下面这条通知发到${target}，并真实 @ 以下同学（按分组）：`,
    ...shellGroups,
    '（要真实 @ 提醒，不是纯文本 @。正文里每个「（此处开始@××的同学）」占位行，发送时替换为真实 @ 对应分组的同学。）',
    '',
    '———— 通知正文 ————',
    body,
    '———— 正文结束 ————',
  ].join('\n');
  return { hasTargets: true, body, prompt };
}
