// 解锁后的管理界面：左栏显示变量库列表，右边显示所选变量库的详情。
import { call, idleFor } from './api.js';
import { brand, glyph, h, labeled, mount, run, toast } from './dom.js';
import { icon } from './icons.js';
import { nameDialog, settingsDialog } from './dialogs.js';
import { vaultView } from './vaultview.js';

const IDLE_LIMIT = 5 * 60 * 1000;

export function manageView(st, apply) {
  let rev = st.rev;
  let vaults = [];
  let selId = null;
  let view = null; // 当前详情：{ key, load, render, dropFile? }
  let loaded = false;

  const list = h('nav', { class: 'env-list', 'aria-label': '变量库' });
  const listTitle = h('h2');
  const create = labeled('plus', '新建', { class: 'small', 'aria-label': '新建变量库', onclick: () => createVault() });
  const main = h('section', { class: 'vars' });
  const countdown = h('b', { class: 'mono' });
  const lock = labeled('lock', '锁定', { class: 'small' });
  lock.onclick = () => run(lock, '', null, async () => apply(await call('/api/lock')));
  const a = st.account;
  const el = h('div', { class: 'sheet' },
    h('header', { class: 'top' }, brand(),
      h('span', { class: 'autolock', title: '5 分钟没有操作会自动锁定' }, icon('timer', 16), countdown, h('span', { text: '后自动锁定' })),
      lock),
    h('aside', { class: 'rail' },
      h('div', { class: 'rail-head' }, listTitle, create),
      list,
      h('div', { class: 'me' },
        h('dl', {},
          h('dt', { text: '账号' }), h('dd', { text: a.email }),
          h('dt', { text: '这台电脑' }), h('dd', { text: a.deviceName }),
          h('dt', { text: '服务器' }), h('dd', { text: a.server.replace(/^https?:\/\//, '') })),
        labeled('settings', '口令与退出', { class: 'wide small', onclick: () => settingsDialog(a, apply) }))),
    main);

  const tick = () => {
    const s = Math.max(0, Math.ceil((IDLE_LIMIT - idleFor()) / 1000));
    countdown.textContent = `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
  };
  tick();
  const timer = setInterval(tick, 1000);

  const ctx = { main, vaults: () => vaults, reload: () => refresh(), select: (id) => select(id) };

  async function refresh() {
    try {
      vaults = (await call('/api/vaults/list')).vaults;
      if (!vaults.some((x) => x.id === selId)) selId = vaults[0]?.id ?? null;
      if (view?.key !== selId) view = selId ? { key: selId, ...vaultView(ctx, selId) } : null;
      await view?.load();
    } catch (e) {
      if (!e.fatal && e.code !== 'locked' && e.code !== 'revoked') toast(e.message, 'error');
      return;
    }
    loaded = true;
    render();
  }

  function select(id) {
    selId = id;
    view = null;
    refresh();
  }

  async function createVault() {
    let created = null;
    const ok = await nameDialog('新建变量库', '变量库名', '', '新建变量库', async (name) => {
      created = await call('/api/vaults/create', { name });
      return true;
    });
    if (ok && created) {
      toast('已新建变量库。');
      select(created.id);
    }
  }

  // 把 .env 文件拖到右侧任意位置即可开始导入。
  main.addEventListener('dragover', (ev) => {
    if (!view?.dropFile || !ev.dataTransfer?.types.includes('Files')) return;
    ev.preventDefault();
    main.classList.add('dropping');
  });
  main.addEventListener('dragleave', (ev) => { if (!main.contains(ev.relatedTarget)) main.classList.remove('dropping'); });
  main.addEventListener('drop', async (ev) => {
    main.classList.remove('dropping');
    const file = ev.dataTransfer?.files[0];
    if (!view?.dropFile || !file) return;
    ev.preventDefault();
    if (file.size > 4 << 20) return toast('这个文件超过 4 MB，不像是 .env 文件。', 'error');
    view.dropFile(await file.text());
  });

  function renderRail() {
    listTitle.textContent = `${vaults.length} 个变量库`;
    mount(list, vaults.map((x) => {
      const on = selId === x.id;
      return h('button', {
        type: 'button', class: on ? 'env on' : 'env', 'aria-current': on ? 'true' : null, onclick: () => select(x.id),
      }, icon('vault', 16), h('span', { class: 'env-name', text: x.name }), h('span', { class: 'count', text: String(x.count) }));
    }), vaults.length === 0 && loaded && h('p', { class: 'mute small rail-empty', text: '还没有变量库。' }));
  }

  function renderMain() {
    if (!loaded) return mount(main, h('p', { class: 'mute pad', text: '正在读取……' }));
    if (view) return view.render();
    return mount(main, h('div', { class: 'blank' }, glyph('file', 96),
      h('h1', { text: '先建一个变量库' }),
      h('p', { text: '变量库保存变量，例如“OpenAI”“博客生产”。建好后在手机上决定哪些电脑可以使用它。' }),
      labeled('plus', '新建变量库', { class: 'primary big', onclick: createVault })));
  }

  function render() {
    renderRail();
    renderMain();
  }
  render();

  return {
    el,
    focus: refresh,
    dispose: () => clearInterval(timer),
    update(next) {
      if (next.rev !== rev) {
        rev = next.rev;
        refresh();
      }
    },
  };
}
