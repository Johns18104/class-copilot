import { api } from '../api.js';
import { h, mount, toast } from '../ui.js';

/**
 * 匿名树洞 · 同学投递页（#/t/<班级公开编号>，免登录）与班级墙（#/t/<班级公开编号>/wall，免登录）。
 * 复刻旧「班级匿名树洞」：完全匿名、可勾选「同时展示到班级墙」（随机形容词+水果昵称，无头像无身份信息）、
 * 不勾选则仅班长可见；系统不记录姓名、学号、IP 或设备信息。
 */

function pubErrorCard(message) {
  return h('div', { class: 'auth-wrap' },
    h('div', { class: 'card' },
      h('div', { class: 'eyebrow', text: '匿名树洞' }),
      h('h1', { text: '页面打不开' }),
      h('p', { class: 'sub', text: message || '请使用班长发的匿名树洞链接打开本页。' })
    )
  );
}

const loadingCard = () => h('div', { class: 'auth-wrap' }, h('div', { class: 'card' }, h('div', { class: 'empty', text: '加载中…' })));

export async function viewTreeholePublic(root, { publicId } = {}) {
  document.title = '匿名树洞 · 班级工作台';
  if (!publicId) { mount(root, pubErrorCard()); return; }
  mount(root, loadingCard());

  let info;
  try {
    info = await api(`/api/t/${encodeURIComponent(publicId)}`);
  } catch (e) {
    mount(root, pubErrorCard(e.message));
    return;
  }

  const wallHref = `#/t/${encodeURIComponent(publicId)}/wall`;
  const clsLine = [info.school, info.college, info.grade, info.className].filter(Boolean).join(' · ');
  const body = h('div');

  mount(root,
    h('div', { class: 'auth-wrap' },
      h('div', { class: 'card card-wide th-pub-card' },
        h('div', { class: 'eyebrow', text: '匿名树洞' }),
        h('h1', { text: '🌳 匿名树洞' }),
        h('p', { class: 'sub', text: '有什么想说的，悄悄放进来' + (clsLine ? ` · ${clsLine}` : '') }),
        body,
        h('div', { class: 'th-pub-foot' },
          h('span', { text: '请遵守法律法规与校规校纪，留言内容文明友善 🌱 · ' }),
          h('a', { href: wallHref, target: '_blank', rel: 'noopener' }, '看看班级墙 →')
        )
      )
    )
  );

  function renderDone(res) {
    const hint = res && res.share && res.nick
      ? h('div', { class: 'fb-done-sub' },
          '你的留言已带上昵称「', h('b', { text: res.nick }), '」出现在 ',
          h('a', { href: wallHref, target: '_blank', rel: 'noopener' }, '班级墙'), '，去围观吧～')
      : h('div', { class: 'fb-done-sub', text: '这条只有班长能看到。想再说说的话，可以继续投。' });
    mount(body,
      h('div', { class: 'fb-done fb-done-ok th-pub-done' },
        h('div', { class: 'fb-done-title', text: '🌳 已投进树洞，谢谢你。' }),
        hint
      ),
      h('div', { class: 'action-row th-pub-again' },
        h('button', { class: 'btn btn-ghost', type: 'button', onClick: () => renderForm() }, '再写一条')
      )
    );
  }

  function renderForm() {
    const ta = h('textarea', {
      class: 'th-pub-text', rows: '7', maxlength: String(info.maxLen),
      placeholder: '可以是建议、心事、吐槽，或者只是想说说的话……', spellcheck: 'false',
    });
    // 蜜罐：正常用户看不到也不会填；被自动填写时服务端会静默丢弃
    const hp = h('input', { class: 'th-hp', type: 'text', name: 'website', tabindex: '-1', autocomplete: 'off', 'aria-hidden': 'true' });
    const shareChk = h('input', { type: 'checkbox', id: 'thShareChk' });
    const count = h('span', { class: 'th-pub-count', text: `0 / ${info.maxLen}` });
    const errEl = h('div', { class: 'fb-err hidden' });
    const btn = h('button', { class: 'btn btn-primary th-pub-btn', type: 'button' }, '投进树洞');

    ta.addEventListener('input', () => {
      if (ta.value.length > info.maxLen) ta.value = ta.value.slice(0, info.maxLen);
      count.textContent = `${ta.value.length} / ${info.maxLen}`;
    });

    btn.addEventListener('click', async () => {
      errEl.classList.add('hidden');
      const content = ta.value.trim();
      if (content.length < info.minLen) {
        errEl.textContent = '想说的太少啦，多写两句吧';
        errEl.classList.remove('hidden');
        return;
      }
      btn.disabled = true;
      btn.textContent = '投递中…';
      try {
        const res = await api(`/api/t/${encodeURIComponent(publicId)}/posts`, {
          method: 'POST', body: { content, share: shareChk.checked, website: hp.value },
        });
        toast('已投进树洞');
        renderDone(res);
      } catch (e) {
        errEl.textContent = e.message || '提交失败，请稍后再试';
        errEl.classList.remove('hidden');
        toast(e.message || '提交失败，请稍后再试', 'err');
        btn.disabled = false;
        btn.textContent = '投进树洞';
      }
    });

    mount(body,
      h('div', { class: 'th-privacy' },
        '🔒 ', h('b', { text: '完全匿名' }),
        '：不登录、不留名，系统不记录任何身份信息。', h('br'),
        '留言会匿名转达给班长，认真看每一条。'
      ),
      ta,
      hp,
      h('label', { class: 'th-share-opt', for: 'thShareChk' },
        shareChk,
        h('span', {},
          '同时展示到 ', h('a', { href: wallHref, target: '_blank', rel: 'noopener' }, '班级墙'),
          '（会生成可爱昵称如「开心的芒果」，无头像、无任何身份信息；不勾选则仅班长可见）'
        )
      ),
      h('div', { class: 'th-pub-row' }, count, btn),
      errEl
    );
  }

  renderForm();
}

export async function viewTreeholeWall(root, { publicId } = {}) {
  document.title = '班级墙 · 匿名树洞';
  if (!publicId) { mount(root, pubErrorCard()); return; }
  mount(root, loadingCard());

  let data;
  try {
    data = await api(`/api/t/${encodeURIComponent(publicId)}/wall`);
  } catch (e) {
    mount(root, pubErrorCard(e.message));
    return;
  }

  const backHref = `#/t/${encodeURIComponent(publicId)}`;
  const clsLine = [data.school, data.className].filter(Boolean).join(' · ');
  let posts = Array.isArray(data.posts) ? data.posts : [];

  const listEl = h('div', { class: 'th-wall-list' });

  function paint() {
    if (!posts.length) {
      mount(listEl, h('div', { class: 'th-wall-empty' },
        h('div', { text: '🌳 树洞还很安静，还没有人分享留言。' }),
        h('div', { class: 'th-wall-empty-sub' }, '想去说一句？', h('a', { href: backHref }, '点这里回树洞'))
      ));
      return;
    }
    mount(listEl, posts.map((p) => h('div', { class: 'th-wall-post' },
      h('div', { class: 'th-wall-top' }, h('span', { class: 'th-wall-nick', text: p.nick || '匿名的水果' })),
      h('div', { class: 'th-wall-content', text: p.content || '' }),
      h('div', { class: 'th-wall-date', text: p.at || '' })
    )));
  }

  mount(root,
    h('div', { class: 'auth-wrap' },
      h('div', { class: 'card card-wide th-wall-card' },
        h('div', { class: 'eyebrow', text: clsLine ? `匿名树洞 · ${clsLine}` : '匿名树洞' }),
        h('h1', { text: '🌿 班级墙' }),
        h('p', { class: 'sub', text: '同学们匿名投进树洞、并愿意分享出来的建议与心声' }),
        h('p', { class: 'th-wall-note' },
          '🍉 每条留言由系统随机生成一个「水果昵称」（如「开心的芒果」），',
          h('b', { text: '没有头像、没有任何身份信息' }),
          '，作者只有自己知道。'
        ),
        listEl,
        h('div', { class: 'th-wall-back' },
          h('a', { class: 'btn btn-ghost', href: backHref }, '🌳 我也去树洞说一句')
        ),
        h('div', { class: 'th-pub-foot th-pub-foot-center', text: '只展示作者勾选「展示到班级墙」的留言，其余仅班长可见。' })
      )
    )
  );

  paint();
}
