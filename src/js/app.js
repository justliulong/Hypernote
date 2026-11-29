'use strict';

/* ═══════════════════════════════════════════════════════
   app.js — 主控制器
   ═══════════════════════════════════════════════════════ */

const App = {
  vaultPath: null,
  vaultName: null,
  tree: [],
  prefs: {
    theme: 'dark',
    fontSize: 13.5,
    lineHeight: 1.65,
    tabSize: 2,
    wordWrap: false,
    minimap: false,
    livePreview: true,
    autoSave: false,
    syncScroll: true,
    sidebarWidth: 262,
    splitRatio: 0.5,
    trashInsteadOfDelete: true,
    pasteImageDir: 'assets',
    gitAutoSync: false,
    aiProtocol: 'openai',
    aiBaseUrl: '',
    aiApiKey: '',
    aiModel: '',
  },
  savedContent: new Map(),   // rel -> 磁盘上的内容（用于外部改动比对）
  mode: 'split',             // edit | split | preview
  splitDir: 'right',         // right | bottom
  _fsTimer: null,
  _pendingFs: new Set(),
  _lastSaveAt: 0,
  _lastSavedRel: null,
  _autoSaveTimer: null,

  /* ═══ 启动 ═══════════════════════════════════════════ */
  async init() {
    Icons.hydrate();

    // 读偏好设置
    const prefRes = await window.notesAPI.getPrefs();
    if (prefRes.success) {
      const p = prefRes.prefs || {};
      Object.assign(this.prefs, {
        theme: p.theme || this.prefs.theme,
        fontSize: p.fontSize || this.prefs.fontSize,
        tabSize: p.tabSize ?? this.prefs.tabSize,
        wordWrap: p.wordWrap ?? this.prefs.wordWrap,
        minimap: p.minimap ?? this.prefs.minimap,
        livePreview: p.livePreview ?? this.prefs.livePreview,
        autoSave: p.autoSave ?? this.prefs.autoSave,
        syncScroll: p.syncScroll ?? this.prefs.syncScroll,
        sidebarWidth: p.sidebarWidth || this.prefs.sidebarWidth,
        splitRatio: p.splitRatio || this.prefs.splitRatio,
        trashInsteadOfDelete: p.trashInsteadOfDelete ?? this.prefs.trashInsteadOfDelete,
        pasteImageDir: p.pasteImageDir || this.prefs.pasteImageDir,
        gitAutoSync: p.gitAutoSync ?? this.prefs.gitAutoSync,
        aiProtocol: p.aiProtocol === 'anthropic' ? 'anthropic' : (p.aiProtocol || this.prefs.aiProtocol),
        aiBaseUrl: p.aiBaseUrl ?? this.prefs.aiBaseUrl,
        aiApiKey: p.aiApiKey ?? this.prefs.aiApiKey,
        aiModel: p.aiModel ?? this.prefs.aiModel,
      });
    }

    // 恢复界面状态
    this.mode = this.loadUiState('mode', 'split');
    this.splitDir = this.loadUiState('splitDir', 'right');

    await Theme.init();

    Tabs.init();
    FileTree.init();
    Search.init();
    Preview.init();

    this.applyLayout();
    this.bindChrome();
    this.bindKeys();
    this.bindIpc();

    await Editor.init(this.prefs);
    if (Editor.ready) Editor.setTheme(Theme.resolved);

    Status.setMessage('就绪');

    // 主进程可能已经恢复了上次的笔记库
    await this.restoreVault();

    // 启动时命令行传入的笔记（文件关联 / `hypernote 某篇.html`）。
    // 主动来取而不是等主进程推送 —— 初始化到这里已经花了不少时间，
    // 推送模式会因为监听器注册太晚而丢消息。
    const pending = await window.notesAPI.takePendingFile();
    if (pending?.success && pending.path) {
      if (FileTree.findNode(pending.path)) await this.openFile(pending.path);
      else Toast.warn(`找不到笔记 ${pending.path}`);
    }

    // 一个标签页都没有时展示欢迎页
    if (!Tabs.tabs.length) this.showWelcome(true);
  },

  async restoreVault() {
    const prefRes = await window.notesAPI.getPrefs();
    const last = prefRes.success ? prefRes.prefs.lastVault : null;
    if (!last) return;
    const res = await window.notesAPI.openRecentVault(last);
    if (res.success) this.onVaultOpened(res);
  },

  /* ═══ 界面状态持久化（localStorage，不受主进程影响） ═══ */
  uiKey(key) { return `notes.ui.${this.vaultPath || 'global'}.${key}`; },
  loadUiState(key, fallback) {
    try {
      const raw = localStorage.getItem(this.uiKey(key));
      return raw === null ? fallback : JSON.parse(raw);
    } catch { return fallback; }
  },
  saveUiState(key, value) {
    try { localStorage.setItem(this.uiKey(key), JSON.stringify(value)); } catch { /* 忽略 */ }
  },

  /* ═══ 布局 ═══════════════════════════════════════════ */
  applyLayout() {
    document.body.dataset.mode = this.mode;
    document.body.dataset.split = this.splitDir;
    $$('#layout-switch .icon-btn').forEach((b) => b.classList.toggle('active', b.dataset.mode === this.mode));
    this.applyPaneSizes();
    Editor.layout();
    Preview.onLayoutChanged?.();
  },

  setMode(mode) {
    if (!['edit', 'split', 'preview'].includes(mode)) return;
    this.mode = mode;
    this.saveUiState('mode', mode);
    this.applyLayout();
  },

  cycleMode() {
    const order = ['edit', 'split', 'preview'];
    this.setMode(order[(order.indexOf(this.mode) + 1) % order.length]);
    Status.setMessage(`布局：${{ edit: '仅编辑', split: '分屏', preview: '仅预览' }[this.mode]}`);
  },

  setSplitDir(dir) {
    this.splitDir = dir;
    this.saveUiState('splitDir', dir);
    this.applyLayout();
    Status.setMessage(`预览位置：${dir === 'right' ? '右侧' : '下方'}`);
  },

  /** 把保存的宽度 / 比例应用到面板 */
  applyPaneSizes() {
    const sidebar = $('#sidebar');
    const previewPane = $('#pane-preview');
    const w = Math.max(180, Math.min(this.prefs.sidebarWidth || 262, window.innerWidth * 0.5));
    sidebar.style.width = `${w}px`;

    if (this.mode === 'split' && previewPane) {
      const ratio = Math.max(0.15, Math.min(this.prefs.splitRatio || 0.5, 0.85));
      previewPane.style.flex = `0 0 ${(ratio * 100).toFixed(2)}%`;
    } else if (previewPane) {
      previewPane.style.flex = '1 1 0';
    }
    if (Editor.ready) Editor.layout();
  },

  /* ═══ 侧边栏 / 分屏 拖拽 ═══════════════════════════ */
  bindResizers() {
    this.makeResizer($('#resizer-sidebar'), {
      axis: 'x',
      onMove: (delta, startValue) => {
        const w = Math.max(180, Math.min(startValue + delta, window.innerWidth * 0.5));
        $('#sidebar').style.width = `${w}px`;
      },
      onEnd: () => {
        this.prefs.sidebarWidth = parseInt($('#sidebar').style.width, 10) || 262;
        window.notesAPI.setPref('sidebarWidth', this.prefs.sidebarWidth);
        Editor.layout();
      },
    });

    this.makeResizer($('#resizer-split'), {
      axis: this.splitDir === 'right' ? 'x' : 'y',
      onMove: (delta) => {
        const panes = $('#panes');
        const rect = panes.getBoundingClientRect();
        const total = this.splitDir === 'right' ? rect.width : rect.height;
        const other = this.splitDir === 'right' ? $('#pane-editor').getBoundingClientRect().width
                                                : $('#pane-editor').getBoundingClientRect().height;
        const ratio = Math.max(0.15, Math.min((other + delta) / total, 0.85));
        $('#pane-preview').style.flex = `0 0 ${(ratio * 100).toFixed(2)}%`;
        this.prefs.splitRatio = ratio;
        Editor.layout();
      },
      onEnd: () => window.notesAPI.setPref('splitRatio', this.prefs.splitRatio),
    });
  },

  makeResizer(node, { axis, onMove, onEnd }) {
    if (!node) return;
    let dragging = false;
    let start = 0;

    node.addEventListener('mousedown', (e) => {
      dragging = true;
      start = axis === 'x' ? e.clientX : e.clientY;
      node.classList.add('dragging');
      document.body.style.cursor = axis === 'x' ? 'col-resize' : 'row-resize';
      document.body.style.userSelect = 'none';
      e.preventDefault();
    });

    const move = (e) => {
      if (!dragging) return;
      const delta = (axis === 'x' ? e.clientX : e.clientY) - start;
      onMove(delta, start);
    };
    const up = () => {
      if (!dragging) return;
      dragging = false;
      node.classList.remove('dragging');
      document.body.style.cursor = '';
      document.body.style.userSelect = '';
      onEnd?.();
    };

    document.addEventListener('mousemove', rafThrottle(move));
    document.addEventListener('mouseup', up);
  },

  /* ═══ 顶栏 / 侧栏按钮绑定 ═══════════════════════════ */
  bindChrome() {
    this.bindResizers();

    $('#btn-app-menu').addEventListener('click', (e) => this.showAppMenu(e.currentTarget));
    $('#btn-ai')?.addEventListener('click', () => AI.toggle());
    $('#btn-theme').addEventListener('click', () => {
      const next = Theme.cycle();
      Toast.info(`主题：${{ dark: '暗色', light: '浅色', system: '跟随系统' }[next]}`, { timeout: 1500 });
    });
    $('#btn-open-vault').addEventListener('click', () => this.openVault());
    $('#btn-open-vault-welcome').addEventListener('click', () => this.openVault());
    $('#btn-new-note').addEventListener('click', () => this.createNote({}));
    $('#btn-new-folder').addEventListener('click', () => this.createFolder({}));
    $('#btn-refresh').addEventListener('click', () => this.refreshVault());
    $('#btn-search').addEventListener('click', () => Search.toggle());
    $('#btn-git')?.addEventListener('click', () => this.showGit());
    $('#btn-collapse-all').addEventListener('click', () => {
      const allOpen = $$('.tree-row.folder.open', FileTree.container).length > 0;
      allOpen ? FileTree.collapseAll() : FileTree.expandAll();
    });
    $('#btn-sidebar-toggle').addEventListener('click', () => this.toggleSidebar());

    // 布局模式切换
    $$('#layout-switch .icon-btn').forEach((btn) => {
      btn.addEventListener('click', () => this.setMode(btn.dataset.mode));
    });
    // 分屏方向：双击分屏按钮切换左右 / 上下
    $('#layout-btn-split')?.addEventListener('dblclick', () => {
      this.setSplitDir(this.splitDir === 'right' ? 'bottom' : 'right');
    });

    // 左右分屏方向下拉
    $('#btn-split-dir')?.addEventListener('click', (e) => {
      Menu.open([
        { label: '预览在右侧', icon: 'columns', checked: this.splitDir === 'right', onSelect: () => this.setSplitDir('right') },
        { label: '预览在下方', icon: 'split-bottom', checked: this.splitDir === 'bottom', onSelect: () => this.setSplitDir('bottom') },
      ], { anchor: e.currentTarget, align: 'end' });
    });

    // 侧栏空白处右键
    $('#sidebar').addEventListener('contextmenu', (e) => {
      if (e.target.closest('.tree-row')) return;
      e.preventDefault();
      FileTree.showRootContextMenu(e);
    });
    // 点击空白处取消选中
    $('#file-tree').addEventListener('click', (e) => {
      if (!e.target.closest('.tree-row')) FileTree.select(null);
    });
    // 记住文件树滚动位置
    $('#sidebar-scroll').addEventListener('scroll', rafThrottle(() => FileTree.saveScroll()));
  },

  showAppMenu(anchor) {
    const hasVault = !!this.vaultPath;
    const hasFile = !!Tabs.activePath;
    const recents = this.recentFiles().slice(0, 6);
    Menu.open([
      { type: 'label', label: '笔记库' },
      { label: '打开文件夹…', icon: 'folder', hint: 'Ctrl+O', onSelect: () => this.openVault() },
      { label: '刷新', icon: 'refresh', hint: 'F5', disabled: !hasVault, onSelect: () => this.refreshVault() },
      { label: '在文件管理器中显示', icon: 'folder-reveal', disabled: !hasVault, onSelect: () => window.notesAPI.revealVault() },
      ...(recents.length ? [
        { separator: true },
        { type: 'label', label: '最近笔记' },
        ...recents.map((rel) => ({ label: PathUtil.base(rel), icon: 'file', title: rel, onSelect: () => this.openFile(rel) })),
      ] : []),
      { separator: true },
      { type: 'label', label: '新建' },
      { label: '新建笔记', icon: 'file-plus', hint: 'Ctrl+N', disabled: !hasVault, onSelect: () => this.createNote({}) },
      { label: '新建文件夹', icon: 'folder-plus', hint: 'Ctrl+Shift+N', disabled: !hasVault, onSelect: () => this.createFolder({}) },
      { separator: true },
      { type: 'label', label: '当前笔记' },
      { label: '大纲', icon: 'list', disabled: !hasFile, onSelect: () => this.showOutline() },
      { label: '反向链接', icon: 'link', disabled: !hasFile, onSelect: () => this.showBacklinks() },
      { label: '历史版本', icon: 'history', disabled: !hasFile, onSelect: () => this.showHistory() },
      { label: '复制笔记链接', icon: 'clipboard-copy', disabled: !hasFile, onSelect: () => this.copyNoteLink() },
      { label: '导出：单文件 HTML', icon: 'file-down', disabled: !hasFile, onSelect: () => this.exportInline() },
      { label: '导出：PDF', icon: 'file-output', disabled: !hasFile, onSelect: () => this.exportPdfNote() },
      { separator: true },
      { type: 'label', label: '工具' },
      { label: 'Git 同步…', icon: 'git', disabled: !hasVault, onSelect: () => this.showGit() },
      { label: 'AI 助手…', icon: 'sparkles', hint: 'Ctrl+I', onSelect: () => AI.toggle() },
      { label: '插入组件…', icon: 'plus', disabled: !hasFile, onSelect: () => Templates.open() },
      { label: '快速打开笔记…', icon: 'search', hint: 'Ctrl+P', disabled: !hasVault, onSelect: () => this.openQuickOpen() },
      { label: '命令面板…', icon: 'command', hint: 'Ctrl+Shift+P', onSelect: () => this.openPalette() },
      { label: '查找全部…', icon: 'search', hint: 'Ctrl+Shift+F', disabled: !hasVault, onSelect: () => Search.toggle(true) },
      { separator: true },
      { label: '设置…', icon: 'settings', hint: 'Ctrl+,', onSelect: () => this.openSettings() },
      { label: '键盘快捷键', icon: 'keyboard', onSelect: () => this.showShortcuts() },
      { label: '关于', icon: 'info', onSelect: () => showAbout() },
    ], { anchor, align: 'start' });
  },

  toggleSidebar() {
    const sidebar = $('#sidebar');
    const hidden = sidebar.classList.toggle('hidden');
    $('#resizer-sidebar').classList.toggle('hidden', hidden);
    $('#btn-sidebar-toggle').classList.toggle('active', !hidden);
    Editor.layout();
  },

  /* ═══ 笔记库 ═════════════════════════════════════════ */
  async openVault() {
    const res = await window.notesAPI.openVault();
    if (res.canceled) return;
    if (!res.success) { Toast.error(`打开失败：${res.error}`); return; }
    this.onVaultOpened(res);
    Toast.ok(`已打开 ${res.vaultName}`);
  },

  onVaultOpened(res) {
    this.vaultPath = res.vaultPath;
    this.vaultName = res.vaultName;
    this.tree = res.tree;

    // 切换笔记库后重置展开状态与滚动位置
    FileTree.init();
    FileTree.render(this.tree);

    $('#vault-name').textContent = this.vaultName;
    $('#vault-name').classList.remove('hidden');
    $('#vault-empty').classList.add('hidden');
    $('#welcome-vault-name').textContent = res.vaultPath;
    Status.setVault(res.vaultPath);

    this.applyPaneSizes();
    this.updateWindowTitle();
  },

  async refreshVault({ silent = false } = {}) {
    if (!this.vaultPath) return;
    const res = await window.notesAPI.refreshVault();
    if (!res.success) { if (!silent) Toast.error(`刷新失败：${res.error}`); return; }
    this.tree = res.tree;
    FileTree.render(this.tree);
    if (FileTree.active) FileTree.setActive(FileTree.active);
    if (!silent) Status.setMessage('文件列表已刷新');
  },

  /** 文件树变动后的统一收尾：刷新树、恢复选中、同步标签 */
  async afterTreeChange({ select = null, expand = null, renameTab = null } = {}) {
    if (expand) FileTree.expanded.add(expand);
    await this.refreshVault({ silent: true });

    if (renameTab) {
      const [oldRel, newRel] = renameTab;
      const inside = (p) => p === oldRel || p.startsWith(`${oldRel}/`);
      const affected = Tabs.tabs.map((t) => t.path).filter(inside);
      const wasActive = !!Tabs.activePath && inside(Tabs.activePath);

      // 文件重命名 → 迁移那个标签；文件夹重命名 → 迁移里面所有已打开的标签
      for (const oldPath of affected) {
        await this.migrateTab(oldPath, newRel + oldPath.slice(oldRel.length));
      }
      Tabs.render();
      if (wasActive && Tabs.activePath) {
        Tabs.setActive(Tabs.activePath);
        if (Editor.isDirty(Tabs.activePath)) this.markDirty(Tabs.activePath);
      }
    }

    if (select) {
      FileTree.select(select);
      FileTree.setActive(select);
    }
  },

  /**
   * 把一个已打开的标签迁移到新路径。保留未保存的编辑内容、光标位置，
   * 并把磁盘上的新内容记为「已保存」的基线。
   */
  async migrateTab(oldRel, newRel) {
    const tab = Tabs.tabs.find((t) => t.path === oldRel);
    if (!tab) return false;

    const oldModel = Editor.models.get(oldRel);
    const unsaved = oldModel ? oldModel.getValue() : null;
    const wasDirty = oldModel ? Editor.isDirty(oldRel) : false;
    const viewState = Editor._viewStates.get(oldRel) || null;
    const savedOnDisk = this.savedContent.get(oldRel) ?? null;

    // 先让编辑器松开旧 model，避免对正在使用的 model 调 saveViewState/dispose
    if (Editor.activePath === oldRel) {
      Editor.activePath = null;
      Editor.instance?.setModel(null);
    }
    if (oldModel) {
      Editor._viewStates.delete(oldRel);
      Editor._savedVersion.delete(oldRel);
      Editor.models.delete(oldRel);
      oldModel.dispose();
    }
    this.savedContent.delete(oldRel);

    tab.path = newRel;
    tab.name = PathUtil.base(newRel);
    if (Tabs.activePath === oldRel) Tabs.activePath = newRel;
    if (viewState) Editor._viewStates.set(newRel, viewState);

    // 磁盘上的新路径：改名后的文件内容 = 上次保存的版本
    const res = await window.notesAPI.readFile(newRel);
    const disk = res.success ? res.content : (savedOnDisk ?? unsaved ?? '');
    const model = Editor.getModel(newRel, disk);
    Editor.markSaved(newRel);                       // 磁盘内容作为保存点
    if (wasDirty && unsaved !== null && unsaved !== disk) {
      Editor._suppressChange = true;                // 恢复未保存的修改，但别触发脏状态联动
      model.setValue(unsaved);
      Editor._suppressChange = false;
    }
    this.savedContent.set(newRel, disk);
    return true;
  },

  /** 图片文件：不进文本编辑器（二进制读成文本只会是乱码），走查看器 + 预览展示 */
  async openImageFile(rel) {
    if (!rel) return;
    if (Tabs.has(rel)) { Tabs.setActive(rel); return; }
    const wasMaximized = this.mode === 'preview';
    await Tabs.add(rel);   // activateFile：空的 Monaco 模型（已 markSaved）+ 图片查看器 + 预览包装页
    if (wasMaximized) this.setMode('preview');
  },

  /* ═══ 打开 / 激活文件 ════════════════════════════════ */
  /**
   * 打开一篇笔记。keepPreview 为 true 时（如仅预览模式下的搜索定位），
   * 不切回分屏，而是直接把预览滚动到目标行。
   */
  async openFile(rel, { line = null, endLine = null, keepPreview = false } = {}) {
    if (!rel) return;
    // 图片文件：不进文本编辑器（二进制读成文本只会是乱码），走查看器
    if (PathUtil.isImage(rel)) return this.openImageFile(rel);

    if (Tabs.has(rel)) {
      Tabs.setActive(rel);
      if (line) {
        if (keepPreview && this.mode === 'preview') Preview.scrollToLine(line);
        else Editor.revealLine(line, endLine);
      }
      return;
    }

    const res = await window.notesAPI.readFile(rel);
    if (!res.success) {
      Toast.error(`打开失败：${res.error}`);
      return;
    }

    Editor.getModel(rel, res.content);
    Editor.markSaved(rel);
    this.savedContent.set(rel, res.content);

    const wasMaximized = this.mode === 'preview';
    await Tabs.add(rel);
    if (wasMaximized && !keepPreview) this.setMode('split');
    if (line) {
      if (keepPreview && this.mode === 'preview') setTimeout(() => Preview.scrollToLine(line), 300);
      else setTimeout(() => Editor.revealLine(line, endLine), 80);
    }
  },

  /** 标签激活后的联动（由 Tabs.setActive 调用） */
  activateFile(rel) {
    this.hideWelcome();
    Editor.setActiveModel(rel, this.savedContent.get(rel) ?? '');
    // 图片标签：编辑区被查看器覆盖，空的 Monaco 模型不会产生未保存状态
    if (PathUtil.isImage(rel)) Editor.markSaved(rel);
    Preview.setTarget(rel);
    FileTree.setActive(rel);
    Status.setFile(rel);
    Tabs.markDirty(rel);
    this.updateWindowTitle();
    this.pushRecent(rel);
    if (PathUtil.isImage(rel)) this.showImageViewer(rel);
    else this.hideImageViewer();
  },

  /* ═══ 图片查看器（编辑区叠层） ═══════════════════════ */
  showImageViewer(rel) {
    const v = $('#image-viewer');
    if (!v) return;
    const url = `${window.notesAPI.previewOrigin}/${rel.split('/').map(encodeURIComponent).join('/')}`;
    const img = el('img', { src: url, alt: '' });
    const dims = el('span', { class: 'iv-dims' });
    img.addEventListener('load', () => { dims.textContent = `${img.naturalWidth} × ${img.naturalHeight} px`; });
    img.addEventListener('error', () => { dims.textContent = '（无法加载图片）'; });
    const dir = PathUtil.dir(rel);
    v.replaceChildren(
      img,
      el('div', { class: 'iv-cap' }, [
        el('b', { text: PathUtil.base(rel) }),
        dir ? el('span', { text: ` — ${dir}/` }) : null,
        el('span', { class: 'mono', text: '' }),
        dims,
      ]),
      el('p', { class: 'iv-hint', text: '图片是普通文件：编辑请用外部图像工具，文件树右键可定位到所在目录' }),
    );
    v.classList.remove('hidden');
  },

  hideImageViewer() {
    $('#image-viewer')?.classList.add('hidden');
  },

  /* ═══ 最近打开 ═══════════════════════════════════════ */
  pushRecent(rel) {
    if (!rel) return;
    const list = this.loadUiState('recentFiles', []).filter((p) => p !== rel);
    list.unshift(rel);
    this.saveUiState('recentFiles', list.slice(0, 12));
  },

  recentFiles() {
    return this.loadUiState('recentFiles', []).filter((p) => FileTree.findNode(p));
  },

  onModelChanged(model) {
    if (!model) return;
    const path = model.uri?.path?.replace(/^\//, '') || null;
    if (path) Status.setLanguage(path);
  },

  showWelcome(force = false) {
    const welcome = $('#welcome');
    if (Tabs.tabs.length && !force) { welcome.classList.add('hidden'); return; }
    if (Tabs.tabs.length) return;
    welcome.classList.remove('hidden');
    this.hideImageViewer();
    Preview.clear();
    Status.clearFile();
    this.updateWindowTitle();
  },

  hideWelcome() {
    $('#welcome').classList.add('hidden');
  },

  activePath() {
    return Tabs.activePath;
  },

  /* ═══ 脏状态 / 保存 ══════════════════════════════════ */
  isDirty(rel) {
    return rel ? Editor.isDirty(rel) : false;
  },

  anyDirty() {
    return Tabs.tabs.some((t) => Editor.isDirty(t.path));
  },

  markDirty(rel) {
    Tabs.markDirty(rel);
    FileTree.updateDirtyMark(rel);
    Status.setDirty(this.anyDirty());
    this.updateWindowTitle();
    this.scheduleAutoSave();
  },

  /** 磁盘内容变化后同步基线 */
  syncSavedState(rel, content) {
    this.savedContent.set(rel, content);
    Editor.markSaved(rel);
    Tabs.markDirty(rel);
    FileTree.updateDirtyMark(rel);
    Status.setDirty(this.anyDirty());
    this.updateWindowTitle();
  },

  scheduleAutoSave() {
    if (!this.prefs.autoSave) return;
    clearTimeout(this._autoSaveTimer);
    this._autoSaveTimer = setTimeout(() => {
      for (const tab of Tabs.tabs) {
        if (Editor.isDirty(tab.path)) this.save(tab.path, { silent: true });
      }
    }, 1500);
  },

  async save(rel = this.activePath(), { silent = false } = {}) {
    if (!rel) return false;
    if (!Editor.isDirty(rel)) {
      if (!silent) Status.setMessage('没有需要保存的修改');
      return true;
    }

    const content = Editor.getValue(rel);
    const res = await window.notesAPI.saveFile(rel, content);
    if (!res.success) {
      Toast.error(`保存失败：${res.error}`);
      return false;
    }

    // 记录时间，供文件监听忽略「自己刚写入」触发的事件
    this._lastSaveAt = Date.now();
    this._lastSavedRel = rel;
    this.syncSavedState(rel, content);
    // 关闭实时预览时，保存后才刷新预览
    if (!this.prefs.livePreview && rel === Preview.target) Preview.update();
    // Git 自动备份（开启后保存即触发，延迟合并成一串编辑的一次提交）
    this.scheduleGitBackup();
    if (!silent) Toast.ok(`已保存 ${PathUtil.base(rel)}`, { timeout: 1400 });
    Status.setMessage(`已保存 ${PathUtil.base(rel)}`);
    return true;
  },

  saveActive() { return this.save(this.activePath()); },

  async saveAll() {
    const dirty = Tabs.tabs.filter((t) => Editor.isDirty(t.path));
    if (!dirty.length) { Status.setMessage('没有需要保存的修改'); return; }
    let ok = 0;
    for (const tab of dirty) if (await this.save(tab.path, { silent: true })) ok++;
    if (ok === dirty.length) Toast.ok(`已保存 ${ok} 个文件`);
    else Toast.warn(`已保存 ${ok}/${dirty.length} 个文件`);
  },

  /* ═══ 快速打开（Ctrl+P 文件切换器） ══════════════════ */
  flattenFiles() {
    const out = [];
    (function walk(nodes) {
      for (const n of nodes || []) {
        if (n.type === 'folder') walk(n.children);
        else out.push(n.path);
      }
    })(this.tree);
    return out;
  },

  openQuickOpen() {
    if (!this.vaultPath) { Toast.warn('先打开一个笔记文件夹'); return; }
    const files = this.flattenFiles();
    if (!files.length) { Toast.info('笔记库里还没有笔记'); return; }
    const openSet = new Set(Tabs.tabs.map((t) => t.path));
    const items = files.map((rel) => ({
      label: PathUtil.base(rel),
      keywords: rel,
      icon: Fmt.iconName(rel),
      hint: PathUtil.dir(rel) || null,
      run: () => this.openFile(rel),
    }));
    // 打开中的排前面，其余按名称排序；大库只渲染前 200 条
    items.sort((a, b) => {
      const ao = openSet.has(a.keywords) ? 0 : 1;
      const bo = openSet.has(b.keywords) ? 0 : 1;
      return ao !== bo ? ao - bo : a.label.localeCompare(b.label, 'zh');
    });
    Palette.open(items.slice(0, 200), { placeholder: '打开笔记…（模糊匹配文件名 / 路径）' });
  },

  /* ═══ 粘贴图片落盘 ═══════════════════════════════════ */
  async handleImagePaste(file) {
    if (!this.vaultPath || !Tabs.activePath) { Toast.warn('先打开一篇笔记'); return; }
    const noteRel = Tabs.activePath;
    const dirName = this.prefs.pasteImageDir || 'assets';
    const imgDirRel = PathUtil.join(PathUtil.dir(noteRel), dirName);

    const ext = (file.name.match(/\.\w{2,5}$/) || ['.png'])[0].toLowerCase();
    const stamp = (() => {
      const d = new Date();
      const p = (n) => String(n).padStart(2, '0');
      return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`;
    })();
    const imgRel = PathUtil.join(imgDirRel, `${PathUtil.stem(noteRel)}-${stamp}${ext}`);

    try {
      const dataUrl = await new Promise((resolve, reject) => {
        const fr = new FileReader();
        fr.onload = () => resolve(String(fr.result));
        fr.onerror = () => reject(fr.error);
        fr.readAsDataURL(file);
      });
      const res = await window.notesAPI.saveBinary(imgRel, dataUrl.split(',')[1]);
      if (!res.success) { Toast.error(`图片保存失败：${res.error}`); return; }

      const src = PathUtil.relTo(noteRel, imgRel);
      Editor.insertText(`<img src="${src}" alt="">`);
      Toast.ok(`已保存图片 ${imgRel}`, { timeout: 2000 });
      await this.afterTreeChange({ select: noteRel });
    } catch (err) {
      Toast.error(`图片处理失败：${err?.message || err}`);
    }
  },

  /* ═══ 大纲 ═══════════════════════════════════════════ */
  showOutline(rel = this.activePath()) {
    if (!rel) { Toast.warn('先打开一篇笔记'); return; }
    const text = Editor.getValue(rel) || '';
    const items = [];
    const isMd = PathUtil.ext(rel) === 'md';
    text.split('\n').forEach((line, i) => {
      if (isMd) {
        // Markdown 标题：# ~ ######
        const m = line.match(/^(#{1,6})\s+(.+?)\s*#*\s*$/);
        if (!m) return;
        const plain = m[2].replace(/[*_`~]/g, '').trim();
        if (plain) items.push({ level: m[1].length, text: plain, line: i + 1 });
        return;
      }
      const m = line.match(/^\s*<h([1-6])(?:\s[^>]*)?>([\s\S]*?)<\/h\1>\s*$/i);
      if (!m) return;
      const plain = m[2].replace(/<[^>]*>/g, '').replace(/\s+/g, ' ').trim();
      if (plain) items.push({ level: Number(m[1]), text: plain, line: i + 1 });
    });
    if (!items.length) {
      Toast.info(isMd ? '这篇笔记里没有 # 标题' : '这篇笔记里没有 <h1>–<h6> 标题');
      return;
    }

    Modal.open({
      title: `大纲 — ${PathUtil.base(rel)}`,
      icon: 'list',
      width: 520,
      body: el('div', { class: 'modal-list' }, items.map((it) => el('div', {
        class: 'list-row',
        style: `padding-left:${(it.level - 1) * 18 + 8}px`,
        onclick: () => {
          Modal.closeTop();
          // 仅预览模式下直接滚动预览到标题位置
          if (this.mode === 'preview') Preview.scrollToLine(it.line);
          else Editor.revealLine(it.line);
        },
      }, [
        el('span', { class: 'list-badge', text: `H${it.level}` }),
        el('span', { class: 'list-text', text: it.text }),
        el('span', { class: 'hint mono', text: `:${it.line}` }),
      ]))),
      footer: [el('button', { class: 'btn btn-primary', text: '关闭', onclick: () => Modal.closeTop() })],
    });
  },

  /* ═══ 反向链接 ═══════════════════════════════════════ */
  async showBacklinks(rel = this.activePath()) {
    if (!rel) { Toast.warn('先打开一篇笔记'); return; }
    const entry = Modal.open({
      title: `反向链接 — ${PathUtil.base(rel)}`,
      icon: 'link',
      width: 520,
      body: el('div', { class: 'palette-empty', text: '正在查找引用…' }),
      footer: [el('button', { class: 'btn btn-primary', text: '关闭', onclick: () => Modal.closeTop() })],
    });
    const body = entry.modal.querySelector('.modal-body');

    // 用文件名搜全文，再逐个核对链接是否真的指向这篇
    const res = await window.notesAPI.search(PathUtil.base(rel), {});
    if (!res.success) { body.textContent = `查找失败：${res.error}`; return; }

    const links = [];
    for (const item of res.results.slice(0, 60)) {
      if (item.path === rel) continue;
      const fr = await window.notesAPI.readFile(item.path);
      if (!fr.success) continue;
      const lines = findRefsTo(fr.content, item.path, rel);
      if (lines.length) links.push({ ...item, lines });
    }

    if (!links.length) {
      body.replaceChildren(el('div', { class: 'palette-empty', text: '没有其他笔记引用它' }));
      return;
    }
    body.replaceChildren(el('div', { class: 'modal-list' }, links.map((l) => el('div', {
      class: 'list-row',
      title: l.path,
      onclick: () => { Modal.closeTop(); this.openFile(l.path, { line: l.lines[0], keepPreview: this.mode === 'preview' }); },
    }, [
      Icons.el('file-code'),
      el('span', { class: 'list-text', text: l.name }),
      el('span', { class: 'hint mono', text: l.lines.map((n) => `:${n}`).join(' ') }),
    ]))));
  },

  /* ═══ 本地历史 ═══════════════════════════════════════ */
  async showHistory(rel = this.activePath()) {
    if (!rel) { Toast.warn('先打开一篇笔记'); return; }
    const entry = Modal.open({
      title: `历史版本 — ${PathUtil.base(rel)}`,
      icon: 'history',
      width: 460,
      body: el('div', { class: 'palette-empty', text: '读取历史…' }),
      footer: [el('button', { class: 'btn btn-primary', text: '关闭', onclick: () => Modal.closeTop() })],
    });
    const body = entry.modal.querySelector('.modal-body');

    const res = await window.notesAPI.historyList(rel);
    if (!res.success) { body.textContent = `读取失败：${res.error}`; return; }
    if (!res.versions.length) {
      body.textContent = '还没有历史版本。每次保存前的旧版本会自动存档（保留最近 50 份）。';
      return;
    }

    body.replaceChildren(el('div', { class: 'modal-list' }, res.versions.map((v) => el('div', { class: 'list-row' }, [
      el('span', { class: 'list-text mono', text: fmtStamp(v.ts) }),
      el('button', {
        class: 'btn btn-ghost btn-sm', text: '查看',
        onclick: async () => {
          const r = await window.notesAPI.historyRead(rel, v.ts);
          if (!r.success) { Toast.error(`读取失败：${r.error}`); return; }
          showSnapshotPreview(rel, fmtStamp(v.ts), r.content);
        },
      }),
      el('button', {
        class: 'btn btn-ghost btn-sm', text: '恢复',
        onclick: () => this.restoreHistoryVersion(rel, v.ts),
      }),
    ]))));
  },

  async restoreHistoryVersion(rel, ts) {
    const dirty = Editor.isDirty(rel) && Tabs.has(rel);
    const ok = await askConfirm({
      title: '恢复历史版本',
      icon: 'history',
      message: `把 <code>${escapeHtml(PathUtil.base(rel))}</code> 恢复到 ${fmtStamp(ts)} 的版本吗？`,
      detail: dirty
        ? '注意：当前标签有未保存的修改，恢复会<b>覆盖这些修改</b>（当前内容会先存入历史）。'
        : '当前内容会先存入历史，之后仍可找回。',
      confirmLabel: '恢复',
    });
    if (!ok) return;

    const r = await window.notesAPI.historyRead(rel, ts);
    if (!r.success) { Toast.error(`读取失败：${r.error}`); return; }
    const res = await window.notesAPI.saveFile(rel, r.content);
    if (!res.success) { Toast.error(`恢复失败：${res.error}`); return; }

    this.savedContent.set(rel, r.content);
    Editor.refreshModel(rel, r.content);
    Editor.markSaved(rel);
    Tabs.markDirty(rel);
    Status.setDirty(this.anyDirty());
    if (rel === Preview.target) Preview.refresh();
    Modal.closeTop();
    Toast.ok(`已恢复到 ${fmtStamp(ts)}`);
  },

  /* ═══ Git 同步 ═══════════════════════════════════════ */
  /** Git 同步面板：仓库状态、提交、推送、拉取、远程配置、自动备份 */
  async showGit() {
    if (!this.vaultPath) { Toast.warn('先打开一个笔记文件夹'); return; }

    const entry = Modal.open({
      title: 'Git 同步',
      icon: 'git',
      width: 600,
      body: el('div', { class: 'palette-empty', text: '读取仓库状态…' }),
      footer: [el('button', { class: 'btn btn-primary', text: '关闭', onclick: () => Modal.closeTop() })],
    });
    const body = entry.modal.querySelector('.modal-body');
    const res = await window.notesAPI.gitStatus();

    // git 命令不存在
    if (!res.success || res.gitMissing) {
      body.replaceChildren(el('div', { class: 'palette-empty' }, [
        Icons.el('alert-triangle', 'icon icon-lg'),
        el('p', { text: '没有找到 git 命令。' }),
        el('p', { class: 'hint', text: '请先安装 Git（https://git-scm.com），然后重启 Hypernote。' }),
      ]));
      return;
    }

    // 还不是仓库：初始化入口
    if (!res.isRepo) {
      body.replaceChildren(el('div', { class: 'palette-empty' }, [
        Icons.el('git', 'icon icon-lg'),
        el('p', { text: '当前笔记文件夹还不是 Git 仓库。' }),
        el('p', { class: 'hint', text: '初始化后即可提交、推送、拉取 —— 配上远程仓库（GitHub / Gitee / 自建）就能远程备份、多端同步。' }),
        el('button', {
          class: 'btn btn-primary',
          text: '初始化 Git 仓库',
          onclick: async (e) => {
            e.currentTarget.disabled = true;
            const r = await window.notesAPI.gitInit();
            if (!r.success) { Toast.error(`初始化失败：${r.error}`); e.currentTarget.disabled = false; return; }
            Toast.ok('已初始化 Git 仓库');
            Modal.closeTop();
            this.showGit();
          },
        }),
      ]));
      return;
    }

    /* ── 摘要行 ── */
    const stateText = [];
    stateText.push(`分支 ${res.branch}`);
    if (res.remote) {
      if (res.ahead) stateText.push(`本地领先 ${res.ahead} 个提交`);
      if (res.behind) stateText.push(`落后远程 ${res.behind} 个提交`);
      if (res.hasUpstream && !res.ahead && !res.behind) stateText.push('与远程一致');
    } else {
      stateText.push('未配置远程仓库');
    }
    const summary = el('div', { class: 'setting-info', style: 'margin-bottom:12px' }, [
      el('b', {}, [
        Icons.el('git', 'icon icon-sm'),
        ` ${res.branch}`,
      ]),
      el('span', { text: stateText.join(' · ') }),
    ]);

    /* ── 分支对齐提示（远程改名 / 本地跟踪失效） ── */
    let alignNotice = null;
    if (res.remote && !res.hasUpstream && (res.remoteHeads || []).length && res.branch !== 'HEAD'
        && !res.remoteHeads.includes(res.branch)) {
      const target = res.remoteHeads[0];
      alignNotice = el('div', { class: 'git-align' }, [
        el('div', { class: 'setting-info', style: 'flex:1' }, [
          el('b', { text: `远程分支是 ${res.remoteHeads.join(' / ')}，本地分支却是 ${res.branch}` }),
          el('span', { text: '一键把本地分支改名为远程分支、重新建立跟踪并拉齐内容，之后提交 / 推送 / 自动备份都会走它' }),
        ]),
        el('button', {
          class: 'btn btn-primary btn-sm',
          text: `切换到 ${target}`,
          onclick: async (e) => {
            e.currentTarget.disabled = true;
            const r = await window.notesAPI.gitAlignBranch(target);
            if (!r.success) { Toast.error(`对齐失败：${r.error}`, { timeout: 8000 }); e.currentTarget.disabled = false; return; }
            Toast.ok(`已切换到 ${r.branch} 分支并与远程对齐`);
            Modal.closeTop();
            this.showGit();
          },
        }),
      ]);
    }

    /* ── 改动列表 ── */
    const STATUS_LABEL = { M: '改', A: '增', D: '删', R: '移', C: '复', U: '冲', '??': '新' };
    const changesNode = el('div', { class: 'modal-list', style: 'max-height:200px;overflow:auto;border:1px solid var(--border);border-radius:8px;padding:4px 0' });
    if (res.changes.length) {
      for (const c of res.changes.slice(0, 80)) {
        changesNode.appendChild(el('div', { class: 'list-row', title: c.path }, [
          el('span', { class: 'list-badge', text: STATUS_LABEL[c.status] || c.status }),
          el('span', { class: 'list-text mono', text: c.path }),
        ]));
      }
      if (res.changes.length > 80) {
        changesNode.appendChild(el('div', { class: 'list-row' }, [
          el('span', { class: 'hint', text: `… 还有 ${res.changes.length - 80} 个改动` }),
        ]));
      }
    } else {
      changesNode.appendChild(el('div', { class: 'list-row' }, [
        el('span', { class: 'hint', text: '没有未提交的改动' }),
      ]));
    }

    /* ── 提交 / 推送 / 拉取 ── */
    const msgInput = el('input', {
      type: 'text', spellcheck: 'false', placeholder: '提交说明（留空则用「同步笔记」）', style: 'flex:1',
      onkeydown: (e) => {
        e.stopPropagation();
        if (e.key === 'Enter') { e.preventDefault(); doCommit(false); }
        else if (e.key === 'Escape') { e.preventDefault(); Modal.closeTop(); }
      },
    });
    const commitBtn = el('button', { class: 'btn btn-primary btn-sm', text: '提交' });
    const commitPushBtn = el('button', { class: 'btn btn-ghost btn-sm', text: '提交并推送' });
    const pullBtn = el('button', { class: 'btn btn-ghost btn-sm', text: '拉取远程' });
    // doCommit 在下方才定义，这里的 Enter 处理用函数引用包裹避免时序问题

    const doCommit = async (alsoPush) => {
      commitBtn.disabled = true;
      commitPushBtn.disabled = true;
      const r = await window.notesAPI.gitCommit(msgInput.value);
      if (!r.success) { Toast.error(`提交失败：${r.error}`); commitBtn.disabled = commitPushBtn.disabled = false; return; }
      if (r.nothing) {
        Toast.info('没有需要提交的改动');
        commitBtn.disabled = commitPushBtn.disabled = false;
        if (alsoPush) doPush();
        return;
      }
      Toast.ok('已提交');
      if (alsoPush) { doPush(); return; }
      Modal.closeTop();
      this.showGit();
    };

    const doPush = async () => {
      commitPushBtn.disabled = true;
      Status.setMessage('Git：正在推送…');
      const r = await window.notesAPI.gitPush();
      commitPushBtn.disabled = false;
      if (!r.success) {
        Toast.error(`推送失败：${r.error}`, { timeout: 8000 });
        if (r.needAlign) { Modal.closeTop(); this.showGit(); }   // 刷新面板，显示「切换对齐」按钮
        return;
      }
      Toast.ok('已推送到远程');
      Status.setMessage('Git：已推送');
      Modal.closeTop();
      this.showGit();
    };

    commitBtn.addEventListener('click', () => doCommit(false));
    commitPushBtn.addEventListener('click', () => doCommit(true));
    pullBtn.addEventListener('click', async () => {
      pullBtn.disabled = true;
      pullBtn.textContent = '拉取中…';
      const r = await window.notesAPI.gitPull();
      pullBtn.disabled = false;
      pullBtn.textContent = '拉取远程';
      if (!r.success) { Toast.error(`拉取失败：${r.error}`, { timeout: 8000 }); return; }
      Toast.ok('已拉取远程更新');
      Status.setMessage('Git：已拉取');
      await this.refreshVault({ silent: true });
      Modal.closeTop();
      this.showGit();
    });

    /* ── 远程仓库配置 ── */
    const remoteInput = el('input', {
      type: 'text', spellcheck: 'false', value: res.remote || '',
      placeholder: 'https://github.com/you/notes.git 或 git@github.com:you/notes.git', style: 'flex:1',
    });
    const remoteSaveBtn = el('button', { class: 'btn btn-ghost btn-sm', text: '保存' });
    remoteSaveBtn.addEventListener('click', async () => {
      const r = await window.notesAPI.gitSetRemote(remoteInput.value);
      if (!r.success) { Toast.error(`保存失败：${r.error}`); return; }
      Toast.ok('远程地址已保存');
      Modal.closeTop();
      this.showGit();
    });

    /* ── 自动备份开关 ── */
    const autoSwitch = el('button', { class: 'switch', role: 'switch', 'aria-checked': String(!!this.prefs.gitAutoSync) });
    autoSwitch.addEventListener('click', async () => {
      const next = autoSwitch.getAttribute('aria-checked') !== 'true';
      autoSwitch.setAttribute('aria-checked', String(next));
      this.prefs.gitAutoSync = next;
      await window.notesAPI.setPref('gitAutoSync', next);
      if (next) Toast.info('已开启自动备份：每次保存后自动提交并推送', { timeout: 3000 });
    });

    body.replaceChildren(
      summary,
      ...(alignNotice ? [alignNotice] : []),
      changesNode,
      el('div', { class: 'setting', style: 'margin-top:12px' }, [msgInput, commitBtn, commitPushBtn, pullBtn]),
      el('div', { class: 'setting' }, [
        el('div', { class: 'setting-info' }, [el('b', { text: '远程仓库（origin）' }), el('span', { text: '推送到这里就完成了云备份' })]),
      ]),
      el('div', { class: 'setting' }, [remoteInput, remoteSaveBtn]),
      el('div', { class: 'setting' }, [
        el('div', { class: 'setting-info' }, [
          el('b', { text: '自动备份' }),
          el('span', { text: '保存后自动提交并推送到远程（多端同步建议开启）' }),
        ]),
        autoSwitch,
      ]),
      el('p', {
        class: 'hint',
        style: 'margin-top:8px;line-height:1.6',
        text: '提示：HTTPS 远程需要认证时，请先在终端推送一次保存凭据；SSH 远程需配置好密钥。拉取使用 --rebase --autostash，本地未提交的改动不会被覆盖。',
      }),
    );
  },

  /** 自动备份调度：保存后延迟几秒，把这一串编辑合并成一次提交 */
  scheduleGitBackup() {
    if (!this.prefs.gitAutoSync || !this.vaultPath) return;
    clearTimeout(this._gitBackupTimer);
    this._gitBackupTimer = setTimeout(async () => {
      const res = await window.notesAPI.gitAutoBackup();
      if (res.success && res.committed) {
        this._gitAutoWarned = false;
        Status.setMessage(res.pushed ? `Git：已自动备份并推送（${res.branch}）` : `Git：已自动提交（${res.branch}）`);
      } else if (res.success && res.pushed) {
        Status.setMessage('Git：已推送远程更新');
      } else if (!res.success && res.error && res.error !== 'not-repo') {
        if (!this._gitAutoWarned) {
          this._gitAutoWarned = true;
          Toast.warn(`Git 自动备份失败：${res.error}`, {
            timeout: 9000,
            action: { label: '打开 Git 面板', onClick: () => this.showGit() },
          });
        }
      }
    }, 5000);
  },

  /* ═══ 导出 ═══════════════════════════════════════════ */
  async exportInline(rel = this.activePath()) {
    if (!rel) { Toast.warn('先打开一篇笔记'); return; }
    if (Editor.isDirty(rel)) await this.save(rel, { silent: true });
    const res = await window.notesAPI.readFile(rel);
    if (!res.success) { Toast.error(`读取失败：${res.error}`); return; }

    Toast.info('正在内联本地资源…', { timeout: 2500 });
    const html = await inlineAssets(rel, res.content);
    const out = await window.notesAPI.saveAs(`${PathUtil.stem(rel)}.standalone.html`, html);
    if (out.canceled) return;
    if (!out.success) { Toast.error(`导出失败：${out.error}`); return; }
    Toast.ok('已导出单文件 HTML');
    window.notesAPI.openPath(out.path);
  },

  async exportPdfNote(rel = this.activePath()) {
    if (!rel) { Toast.warn('先打开一篇笔记'); return; }
    if (Editor.isDirty(rel)) await this.save(rel, { silent: true });   // PDF 从磁盘渲染
    Toast.info('正在渲染 PDF…', { timeout: 6000 });
    const res = await window.notesAPI.exportPdf(rel);
    if (res.canceled) return;
    if (!res.success) { Toast.error(`导出失败：${res.error}`); return; }
    Toast.ok('已导出 PDF');
    window.notesAPI.openPath(res.path);
  },

  async copyNoteLink(rel = this.activePath()) {
    if (!rel) return;
    const url = `${window.notesAPI.previewOrigin}/${rel.split('/').map(encodeURIComponent).join('/')}`;
    try {
      await navigator.clipboard.writeText(url);
      Toast.ok('笔记链接已复制（预览中可点击跳转）', { timeout: 1800 });
    } catch {
      Toast.error('复制失败');
    }
  },

  /* ═══ 新建 / 重命名 / 删除 ═══════════════════════════ */
  async createNote({ dir = '' } = {}) {
    if (!this.vaultPath) { Toast.warn('先打开一个笔记文件夹'); return; }

    const name = await askText({
      title: '新建笔记',
      icon: 'file-plus',
      label: '文件名',
      value: '未命名.html',
      hint: dir ? `将创建在 ${dir}/` : '将创建在笔记库根目录',
      validate: (v) => {
        if (!v) return '文件名不能为空';
        if (/[\\/:*?"<>|]/.test(v)) return '文件名不能包含 \\ / : * ? " < > |';
        return null;
      },
    });
    if (!name) return;

    const fileName = PathUtil.ensureHtml(name);
    const rel = PathUtil.join(dir, fileName);
    const title = PathUtil.stem(fileName);

    const res = await window.notesAPI.createFile(rel, this.noteTemplate(title));
    if (!res.success) { Toast.error(`创建失败：${res.error}`); return; }

    await this.afterTreeChange({ select: rel, expand: dir || null });
    await this.openFile(rel);
    Toast.ok(`已创建 ${fileName}`);
  },

  async createFolder({ dir = '' } = {}) {
    if (!this.vaultPath) { Toast.warn('先打开一个笔记文件夹'); return; }

    const name = await askText({
      title: '新建文件夹',
      icon: 'folder-plus',
      label: '文件夹名',
      value: '新建文件夹',
      hint: dir ? `将创建在 ${dir}/` : '将创建在笔记库根目录',
      validate: (v) => {
        if (!v) return '名称不能为空';
        if (/[\\/:*?"<>|]/.test(v)) return '名称不能包含 \\ / : * ? " < > |';
        return null;
      },
    });
    if (!name) return;

    const rel = PathUtil.join(dir, name);
    const res = await window.notesAPI.createFolder(rel);
    if (!res.success) { Toast.error(`创建失败：${res.error}`); return; }

    FileTree.expanded.add(rel);
    if (dir) FileTree.expanded.add(dir);
    FileTree.persistExpanded();
    await this.afterTreeChange({ select: rel, expand: rel });
    Toast.ok(`已创建文件夹 ${name}`);
  },

  async duplicate(rel) {
    const res = await window.notesAPI.duplicateEntry(rel);
    if (!res.success) { Toast.error(`复制失败：${res.error}`); return; }
    await this.afterTreeChange({ select: res.path });
    Toast.ok(`已复制为 ${PathUtil.base(res.path)}`);
  },

  async deleteEntry(rel, isFolder = false) {
    if (!rel) return;
    const name = PathUtil.base(rel);
    const useTrash = this.prefs.trashInsteadOfDelete !== false;

    let ok;
    if (isFolder) {
      const node = FileTree.findNode(rel);
      const count = node ? countFiles(node) : 0;
      ok = await askConfirm({
        title: '删除文件夹',
        icon: 'trash',
        danger: true,
        message: `确定要删除文件夹 <code>${escapeHtml(name)}</code> 吗？`,
        detail: count
          ? `其中包含 <span class="mono">${count}</span> 个文件，将会${useTrash ? '<b>移入系统回收站</b>' : '<b>一并删除且无法撤销</b>'}。`
          : '该文件夹是空的。',
        confirmLabel: '删除',
      });
    } else {
      ok = await askConfirm({
        title: '删除笔记',
        icon: 'trash',
        danger: true,
        message: `确定要删除 <code>${escapeHtml(rel)}</code> 吗？`,
        detail: useTrash ? '将移入系统回收站，需要时可以在回收站恢复。' : '此操作不可撤销。',
        confirmLabel: '删除',
      });
    }
    if (!ok) return;

    const res = await window.notesAPI.deleteEntry(rel);
    if (!res.success) {
      // 主进程对非空文件夹返回 needsConfirm，这里在上层已经确认过了，直接强制删
      if (res.needsConfirm) {
        const retry = await askConfirm({
          title: '删除非空文件夹',
          icon: 'alert-triangle',
          danger: true,
          message: `文件夹 <code>${escapeHtml(name)}</code> 不为空。`,
          detail: '确认后将连同里面的所有内容一起删除。',
          confirmLabel: '确认删除',
        });
        if (!retry) return;
        // 用文件树里已知的子项逐个删除，再删目录本身
        const node = FileTree.findNode(rel);
        const files = collectFiles(node);
        for (const f of files) await window.notesAPI.deleteEntry(f);
        await window.notesAPI.deleteEntry(rel);
      } else {
        Toast.error(`删除失败：${res.error}`);
        return;
      }
    }

    // 关闭被删除文件（及其子文件）的标签
    const prefix = rel + '/';
    for (const tab of Tabs.tabs.slice()) {
      if (tab.path === rel || tab.path.startsWith(prefix)) Tabs.close(tab.path, { force: true });
    }
    this.savedContent.delete(rel);

    await this.afterTreeChange({ select: null });
    Toast.ok(`已删除 ${name}${useTrash ? '（已移入回收站）' : ''}`);
  },

  async reveal(rel) {
    const res = await window.notesAPI.revealEntry(rel);
    if (!res.success) Toast.error(`无法显示：${res.error}`);
  },

  async copyPath(rel) {
    const full = `${this.vaultPath}/${rel}`;
    try {
      await navigator.clipboard.writeText(full);
      Toast.ok('路径已复制', { timeout: 1400 });
    } catch {
      Toast.error('复制失败');
    }
  },

  async openExternal(rel) {
    const abs = `${this.vaultPath}/${rel}`;
    if (Editor.isDirty(rel)) await this.save(rel, { silent: true });
    const res = await window.notesAPI.openPath(abs);
    if (!res.success) Toast.error(`打开失败：${res.error}`);
  },

  findInTree(rel) { return !!FileTree.findNode(rel); },

  /* ═══ 新建笔记模板 ═══════════════════════════════════ */
  noteTemplate(title) {
    return `<!DOCTYPE html>
<html lang="zh-CN">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>${title}</title>
  <style>
    :root { color-scheme: light dark; }
    body {
      max-width: 720px;
      margin: 48px auto;
      padding: 0 24px;
      font-family: system-ui, -apple-system, 'Noto Sans CJK SC', sans-serif;
      font-size: 16px;
      line-height: 1.75;
      color: #2b2b33;
      background: #fff;
    }
    h1 {
      font-size: 28px;
      margin: 0 0 8px;
      padding-bottom: 12px;
      border-bottom: 2px solid #89b4fa;
    }
    .meta { color: #8c8fa1; font-size: 13px; margin-bottom: 32px; }
    @media (prefers-color-scheme: dark) {
      body { color: #cdd6f4; background: #1e1e2e; }
      .meta { color: #7f849c; }
    }
  </style>
</head>
<body>
  <h1>${title}</h1>
  <p class="meta">${new Date().toLocaleDateString('zh-CN')}</p>

  <p>在这里开始写你的笔记。这里可以用完整的 HTML、CSS 和 JavaScript。</p>
</body>
</html>
`;
  },

  /* ═══ 关闭保护 ═══════════════════════════════════════ */
  async confirmCloseDirty(rel) {
    const name = PathUtil.base(rel);
    return new Promise((resolve) => {
      const entry = Modal.open({
        title: '未保存的修改',
        icon: 'alert-triangle',
        body: el('p', { html: `<code>${escapeHtml(name)}</code> 有未保存的修改，关闭后将会丢失。` }),
        footer: [
          el('button', { class: 'btn btn-ghost', text: '取消', onclick: () => { Modal.close(entry); resolve(false); } }),
          el('button', { class: 'btn btn-ghost', text: '不保存', onclick: () => { Modal.close(entry); resolve(true); } }),
          el('button', {
            class: 'btn btn-primary', text: '保存并关闭',
            onclick: async () => { Modal.close(entry); await this.save(rel, { silent: true }); resolve(true); },
          }),
        ],
        onClose: () => resolve(false),
      });
    });
  },

  async handleBeforeClose() {
    const dirty = Tabs.tabs.filter((t) => Editor.isDirty(t.path));
    if (!dirty.length) { window.notesAPI.readyToClose(true); return; }

    const names = dirty.map((t) => PathUtil.base(t.path));
    const preview = names.slice(0, 5).map((n) => `<code>${escapeHtml(n)}</code>`).join('、');

    const entry = Modal.open({
      title: '还有未保存的修改',
      icon: 'alert-triangle',
      danger: true,
      body: el('p', {
        html: `${names.length} 个文件尚未保存${names.length > 5 ? `（${preview} 等）` : `：${preview}`}。`,
      }),
      footer: [
        el('button', { class: 'btn btn-ghost', text: '取消', onclick: () => Modal.close(entry) }),
        el('button', {
          class: 'btn btn-ghost', text: '放弃修改并退出',
          onclick: () => { Modal.close(entry); window.notesAPI.readyToClose(true); },
        }),
        el('button', {
          class: 'btn btn-primary', text: '全部保存并退出',
          onclick: async () => { Modal.close(entry); await this.saveAll(); window.notesAPI.readyToClose(true); },
        }),
      ],
    });
  },

  /* ═══ 设置 / 快捷键 / 关于 ═══════════════════════════ */
  openSettings() {
    const mkSwitch = (key, label, desc, onChange) => {
      const btn = el('button', { class: 'switch', role: 'switch', 'aria-checked': String(!!this.prefs[key]) });
      btn.addEventListener('click', async () => {
        const next = btn.getAttribute('aria-checked') !== 'true';
        btn.setAttribute('aria-checked', String(next));
        this.prefs[key] = next;
        await window.notesAPI.setPref(key, next);
        onChange?.(next);
      });
      return el('div', { class: 'setting' }, [
        el('div', { class: 'setting-info' }, [el('b', { text: label }), el('span', { text: desc })]),
        btn,
      ]);
    };

    const mkNumber = (key, label, desc, opts, apply) => {
      const input = el('input', {
        type: 'text',
        value: String(this.prefs[key]),
        style: 'width:64px;text-align:center',
      });
      input.addEventListener('change', async () => {
        const v = Number(input.value);
        if (!Number.isFinite(v) || v < opts.min || v > opts.max) {
          input.value = String(this.prefs[key]);
          Toast.warn(`请输入 ${opts.min}–${opts.max} 之间的数值`);
          return;
        }
        this.prefs[key] = v;
        await window.notesAPI.setPref(key, v);
        apply(v);
      });
      return el('div', { class: 'setting' }, [
        el('div', { class: 'setting-info' }, [el('b', { text: label }), el('span', { text: desc })]),
        input,
      ]);
    };

    const mkText = (key, label, desc, { validate = null, apply = null, inputType = 'text', style = 'width:200px' } = {}) => {
      const input = el('input', { type: inputType, value: String(this.prefs[key] ?? ''), spellcheck: 'false', style });
      input.addEventListener('change', async () => {
        const v = input.value.trim();
        const err = validate ? validate(v) : (v ? null : '不能为空');
        if (err) { Toast.warn(err); input.value = String(this.prefs[key] ?? ''); return; }
        this.prefs[key] = v;
        await window.notesAPI.setPref(key, v);
        apply?.(v);
      });
      return el('div', { class: 'setting' }, [
        el('div', { class: 'setting-info' }, [el('b', { text: label }), el('span', { text: desc })]),
        input,
      ]);
    };

    const mkSection = (label) => el('div', { class: 'settings-group', text: label });

    // ── AI 服务配置 ──
    const AI_PRESETS = {
      deepseek: { label: 'DeepSeek', protocol: 'openai', baseUrl: 'https://api.deepseek.com', model: 'deepseek-chat' },
      zhipu: { label: '智谱 GLM', protocol: 'openai', baseUrl: 'https://open.bigmodel.cn/api/paas/v4', model: 'glm-4-flash' },
      openai: { label: 'OpenAI', protocol: 'openai', baseUrl: 'https://api.openai.com/v1', model: 'gpt-4o-mini' },
      openrouter: { label: 'OpenRouter', protocol: 'openai', baseUrl: 'https://openrouter.ai/api/v1', model: 'openai/gpt-4o-mini' },
      ollama: { label: 'Ollama（本机）', protocol: 'openai', baseUrl: 'http://127.0.0.1:11434/v1', model: 'qwen2.5:7b' },
      anthropic: { label: 'Anthropic Claude', protocol: 'anthropic', baseUrl: 'https://api.anthropic.com', model: 'claude-sonnet-4-5' },
      custom: { label: '自定义', protocol: App.prefs.aiProtocol || 'openai', baseUrl: '', model: '' },
    };
    const aiRefs = {};
    const mkAiInput = (key, type, style) => {
      const input = el('input', {
        type, value: String(App.prefs[key] ?? ''), spellcheck: 'false', style,
        onchange: async () => {
          const v = input.value.trim();
          App.prefs[key] = v;
          await window.notesAPI.setPref(key, v);
        },
      });
      aiRefs[key] = input;
      return input;
    };
    const applyPreset = async (key) => {
      const p = AI_PRESETS[key];
      if (!p || key === 'custom') return;
      App.prefs.aiProtocol = p.protocol;
      App.prefs.aiBaseUrl = p.baseUrl;
      App.prefs.aiModel = p.model;
      for (const [k, v] of [['aiProtocol', p.protocol], ['aiBaseUrl', p.baseUrl], ['aiModel', p.model]]) {
        await window.notesAPI.setPref(k, v);
        if (aiRefs[k]) aiRefs[k].value = v;
      }
    };
    const presetSelect = el('select', {
      class: 'ai-ctx', title: '常用服务预设',
      onchange: (e) => applyPreset(e.target.value),
    }, [
      el('option', { value: '', text: '选择预设…' }),
      ...Object.entries(AI_PRESETS).map(([k, p]) => el('option', { value: k, text: p.label })),
    ]);
    const protocolSelect = el('select', {
      class: 'ai-ctx', title: 'API 协议',
      onchange: async (e) => {
        App.prefs.aiProtocol = e.target.value;
        await window.notesAPI.setPref('aiProtocol', e.target.value);
      },
    }, [
      el('option', { value: 'openai', text: 'OpenAI 兼容' }),
      el('option', { value: 'anthropic', text: 'Anthropic' }),
    ]);
    protocolSelect.value = App.prefs.aiProtocol || 'openai';

    const testBtn = el('button', { class: 'btn btn-ghost btn-sm', text: '测试连接' });
    const testStatus = el('span', { class: 'ai-test-status', text: '' });
    testBtn.addEventListener('click', async () => {
      testBtn.disabled = true;
      testStatus.textContent = '连接中…';
      testStatus.className = 'ai-test-status';
      const res = await window.notesAPI.aiTest();
      testBtn.disabled = false;
      if (res.success) {
        testStatus.textContent = `连接成功${res.reply ? `：${res.reply}` : ''}`;
        testStatus.classList.add('ok');
      } else {
        testStatus.textContent = res.error;
        testStatus.classList.add('fail');
      }
    });

    const mkSelectRow = (label, desc, node) => el('div', { class: 'setting' }, [
      el('div', { class: 'setting-info' }, [el('b', { text: label }), el('span', { text: desc })]),
      node,
    ]);

    const themeRow = el('div', { class: 'setting' }, [
      el('div', { class: 'setting-info' }, [
        el('b', { text: '主题' }),
        el('span', { text: '暗色 / 浅色 / 跟随系统' }),
      ]),
      el('div', { class: 'segmented' },
        [['light', 'sun', '浅色'], ['dark', 'moon', '暗色'], ['system', 'palette', '跟随系统']].map(([mode, icon, title]) => {
          const btn = el('button', {
            class: `icon-btn ${Theme.mode === mode ? 'active' : ''}`,
            title,
            onclick: async (e) => {
              await Theme.set(mode);
              $$('.icon-btn', e.currentTarget.parentElement).forEach((b) => b.classList.remove('active'));
              e.currentTarget.classList.add('active');
            },
          }, [Icons.el(icon)]);
          return btn;
        })),
    ]);

    Modal.open({
      title: '设置',
      icon: 'settings',
      width: 520,
      body: el('div', {}, [
        themeRow,
        mkNumber('fontSize', '字号', '编辑器字体大小（px）', { min: 10, max: 24 },
          (v) => Editor.updateOptions({ fontSize: v })),
        mkNumber('tabSize', '缩进宽度', 'Tab 等于几个空格', { min: 2, max: 8 },
          (v) => { Editor.models.forEach((m) => m.updateOptions({ tabSize: v })); Editor.updateOptions({ tabSize: v }); }),
        mkSwitch('wordWrap', '自动换行', '长行在编辑器里折行显示',
          (v) => Editor.updateOptions({ wordWrap: v ? 'on' : 'off' })),
        mkSwitch('minimap', '代码缩略图', '在编辑器右侧显示 minimap',
          (v) => Editor.updateOptions({ minimap: { enabled: v } })),
        mkSwitch('livePreview', '实时预览', '编辑时自动刷新预览（关闭后需手动刷新或保存）',
          (v) => { if (v && Preview.target) Preview.update(); }),
        mkSwitch('syncScroll', '滚动同步', '分屏时编辑器和预览一起滚动',
          (v) => { Preview.syncScroll = v; Preview.updateControls(); }),
        mkSwitch('autoSave', '自动保存', '停止输入 1.5 秒后自动写入磁盘'),
        mkSwitch('gitAutoSync', 'Git 自动备份', '保存后自动提交并推送到远程仓库（需先在「Git 同步」面板初始化仓库并配置远程地址）'),
        mkSwitch('trashInsteadOfDelete', '删除进回收站', '删除的文件移入系统回收站，而不是直接删除（关闭后删除不可恢复）'),
        mkText('pasteImageDir', '图片粘贴目录', '粘贴截图时，相对当前笔记保存的文件夹名', {
          validate: (v) => (/[\\/:*?"<>|]/.test(v) ? '文件夹名不能包含 \\ / : 等字符' : null),
        }),
        mkSection('AI 助手'),
        mkSelectRow('服务预设', '自动填入地址与模型，API Key 需自行填写', presetSelect),
        mkSelectRow('API 协议', '绝大多数服务用 OpenAI 兼容协议', protocolSelect),
        mkSelectRow('服务地址', 'DeepSeek 填 https://api.deepseek.com；Ollama 填 http://127.0.0.1:11434/v1', mkAiInput('aiBaseUrl', 'text', 'width:200px')),
        mkSelectRow('API Key', '存储在本机设置里；本地模型可留空', mkAiInput('aiApiKey', 'password', 'width:200px')),
        mkSelectRow('模型', '如 deepseek-chat / glm-4-flash / gpt-4o-mini', mkAiInput('aiModel', 'text', 'width:200px')),
        mkSelectRow('测试', '发一条最小请求验证配置是否可用', el('div', { style: 'display:flex;align-items:center;gap:8px' }, [testBtn, testStatus])),
      ]),
      footer: [
        el('button', {
          class: 'btn btn-ghost', text: '恢复默认',
          onclick: async () => {
            Object.assign(this.prefs, {
              fontSize: 13.5, tabSize: 2, wordWrap: false, minimap: false,
              livePreview: true, autoSave: false, syncScroll: true,
              trashInsteadOfDelete: true, pasteImageDir: 'assets',
              gitAutoSync: false,
            });
            for (const k of ['fontSize', 'tabSize', 'wordWrap', 'minimap', 'livePreview', 'autoSave', 'syncScroll', 'trashInsteadOfDelete', 'pasteImageDir', 'gitAutoSync']) {
              await window.notesAPI.setPref(k, this.prefs[k]);
            }
            Preview.syncScroll = true;
            Preview.updateControls();
            Editor.updateOptions({
              fontSize: 13.5, tabSize: 2, wordWrap: 'off', minimap: { enabled: false },
            });
            Modal.closeTop();
            Toast.ok('已恢复默认设置');
          },
        }),
        el('button', { class: 'btn btn-primary', text: '完成', onclick: () => Modal.closeTop() }),
      ],
    });
  },

  showShortcuts() {
    const rows = [
      ['快速打开笔记', 'Ctrl+P'],
      ['命令面板', 'Ctrl+Shift+P'],
      ['AI 助手', 'Ctrl+I'],
      ['打开笔记文件夹', 'Ctrl+O'],
      ['新建笔记', 'Ctrl+N'],
      ['新建文件夹', 'Ctrl+Shift+N'],
      ['保存', 'Ctrl+S'],
      ['全部保存', 'Ctrl+Alt+S'],
      ['关闭当前标签', 'Ctrl+W'],
      ['下一个标签', 'Ctrl+Tab'],
      ['查找全部', 'Ctrl+Shift+F'],
      ['切换布局', 'Ctrl+E'],
      ['侧边栏开关', 'Ctrl+B'],
      ['编辑器字号缩放', 'Ctrl+滚轮'],
      ['格式化文档', 'Alt+Shift+F'],
      ['跳到预览元素的源码', 'Ctrl+点击预览'],
      ['重命名（文件树上）', 'F2'],
      ['删除（文件树上）', 'Delete'],
      ['刷新', 'F5'],
      ['设置', 'Ctrl+,'],
    ];
    Modal.open({
      title: '键盘快捷键',
      icon: 'keyboard',
      width: 460,
      body: el('div', {}, rows.map(([label, combo]) => el('div', { class: 'setting' }, [
        el('div', { class: 'setting-info' }, [el('b', { text: label })]),
        el('span', { class: 'mono', text: Key.display(combo) }),
      ]))),
      footer: [el('button', { class: 'btn btn-primary', text: '好', onclick: () => Modal.closeTop() })],
    });
  },

  /* ═══ 命令面板 ═══════════════════════════════════════ */
  openPalette() {
    const hasVault = !!this.vaultPath;
    const hasFile = !!Tabs.activePath;
    const cmds = [
      { label: 'AI 助手…', icon: 'sparkles', hint: 'Ctrl+I', run: () => AI.toggle() },
      { label: '插入组件…', icon: 'plus', disabled: !hasFile, run: () => Templates.open() },
      { label: '快速打开笔记…', icon: 'search', hint: 'Ctrl+P', disabled: !hasVault, run: () => this.openQuickOpen() },
      { label: '打开笔记文件夹', icon: 'folder', hint: 'Ctrl+O', run: () => this.openVault() },
      { label: '新建笔记', icon: 'file-plus', hint: 'Ctrl+N', disabled: !hasVault, run: () => this.createNote({}) },
      { label: '新建文件夹', icon: 'folder-plus', hint: 'Ctrl+Shift+N', disabled: !hasVault, run: () => this.createFolder({}) },
      { label: '保存', icon: 'save', hint: 'Ctrl+S', disabled: !hasFile, run: () => this.saveActive() },
      { label: '全部保存', icon: 'save', hint: 'Ctrl+Alt+S', run: () => this.saveAll() },
      { label: '查找全部', icon: 'search', hint: 'Ctrl+Shift+F', disabled: !hasVault, run: () => Search.toggle(true) },
      { label: 'Git 同步…', icon: 'git', disabled: !hasVault, run: () => this.showGit() },
      { label: '刷新文件列表', icon: 'refresh', hint: 'F5', disabled: !hasVault, run: () => this.refreshVault() },
      { separator: true },
      { label: '大纲：当前笔记', icon: 'list', disabled: !hasFile, run: () => this.showOutline() },
      { label: '反向链接：当前笔记', icon: 'link', disabled: !hasFile, run: () => this.showBacklinks() },
      { label: '历史版本：当前笔记', icon: 'history', disabled: !hasFile, run: () => this.showHistory() },
      { label: '复制笔记链接', icon: 'clipboard-copy', disabled: !hasFile, run: () => this.copyNoteLink() },
      { label: '导出：单文件 HTML', icon: 'file-down', disabled: !hasFile, run: () => this.exportInline() },
      { label: '导出：PDF', icon: 'file-output', disabled: !hasFile, run: () => this.exportPdfNote() },
      { separator: true },
      { label: '布局：仅编辑', icon: 'code', run: () => this.setMode('edit') },
      { label: '布局：左右分屏', icon: 'columns', run: () => { this.setSplitDir('right'); this.setMode('split'); } },
      { label: '布局：上下分屏', icon: 'split-bottom', run: () => { this.setSplitDir('bottom'); this.setMode('split'); } },
      { label: '布局：仅预览', icon: 'eye', run: () => this.setMode('preview') },
      { label: '预览：弹出到独立窗口', icon: 'maximize', disabled: !hasFile, run: () => Preview.toggleDetachWindow() },
      { label: '预览：刷新', icon: 'refresh', disabled: !hasFile, run: () => Preview.refresh() },
      { label: '预览：从磁盘重新读取…', icon: 'refresh', disabled: !hasFile, run: () => Preview.reloadFromDisk() },
      { label: '预览：定位元素（点预览跳源码）', icon: 'crosshair', disabled: !hasFile, run: () => Preview.setJumpMode(true) },
      {
        label: `预览：滚动同步（当前${this.prefs.syncScroll ? '开' : '关'}）`,
        icon: 'link',
        run: () => Preview.toggleSyncScroll(),
      },
      { separator: true },
      { label: '文件树：全部展开', icon: 'chevrons-up-down', disabled: !hasVault, run: () => FileTree.expandAll() },
      { label: '文件树：全部折叠', icon: 'chevrons-up-down', disabled: !hasVault, run: () => FileTree.collapseAll() },
      { label: '格式化文档', icon: 'code', disabled: !hasFile, hint: 'Alt+Shift+F', run: () => Editor.format() },
      { label: '标签：关闭当前', icon: 'x', hint: 'Ctrl+W', disabled: !hasFile, run: () => Tabs.close(Tabs.activePath) },
      { label: '标签：关闭全部', icon: 'x', run: () => Tabs.closeAll() },
      { separator: true },
      { label: `主题：切换（当前${Theme.label}）`, icon: Theme.iconName, run: () => Theme.cycle() },
      { label: '侧边栏：显示/隐藏', icon: 'panel-left', hint: 'Ctrl+B', run: () => this.toggleSidebar() },
      { label: '设置…', icon: 'settings', hint: 'Ctrl+,', run: () => this.openSettings() },
      { label: '键盘快捷键', icon: 'keyboard', run: () => this.showShortcuts() },
      { label: '关于 Hypernote', icon: 'info', run: () => showAbout() },
    ].filter((c) => !c.disabled || c.separator);

    Palette.open(cmds.map((c) => (
      c.separator
        ? { separator: true }
        : { label: c.label, icon: c.icon, hint: c.hint, run: () => c.run() }
    )));
  },

  /* ═══ 快捷键 ═════════════════════════════════════════ */
  bindKeys() {
    document.addEventListener('keydown', (e) => {
      // 模态打开时交给模态处理
      if (Modal.stack.length) return;

      // 搜索框内只处理退出
      const inSearch = e.target === Search.input;
      if (inSearch && !['Escape', 'Enter'].includes(e.key)) return;

      // 文件树键盘导航
      const inTree = document.activeElement?.closest?.('#file-tree');
      if (inTree && FileTree.onKeyDown(e)) return;

      const inInput = /^(INPUT|TEXTAREA)$/.test(e.target.tagName) || e.target.isContentEditable;

      if (Key.match(e, 'Ctrl+P')) { e.preventDefault(); this.openQuickOpen(); return; }
      if (Key.match(e, 'Ctrl+Shift+P')) { e.preventDefault(); this.openPalette(); return; }
      if (Key.match(e, 'Ctrl+I')) { e.preventDefault(); AI.toggle(); return; }
      if (Key.match(e, 'Ctrl+F')) {
        // 仅预览模式、或焦点在预览区（含 iframe 内）时：查找预览页面内容；
        // 其他情况不拦截，交给编辑器自带的查找。
        const inPreview = App.mode === 'preview'
          || !!document.activeElement?.closest?.('.pane-preview')
          || document.activeElement === $('#preview-frame');
        if (inPreview) { e.preventDefault(); Preview.openFind(); }
        return;
      }
      if (Key.match(e, 'Ctrl+Shift+F')) { e.preventDefault(); Search.toggle(); return; }
      if (Key.match(e, 'Ctrl+O')) { e.preventDefault(); this.openVault(); return; }
      if (Key.match(e, 'Ctrl+Shift+N')) { e.preventDefault(); this.createFolder({}); return; }
      if (Key.match(e, 'Ctrl+Alt+S')) { e.preventDefault(); this.saveAll(); return; }
      if (Key.match(e, 'Ctrl+E')) { e.preventDefault(); this.cycleMode(); return; }
      if (Key.match(e, 'Ctrl+B')) { e.preventDefault(); this.toggleSidebar(); return; }
      if (Key.match(e, 'Ctrl+,')) { e.preventDefault(); this.openSettings(); return; }
      if (Key.match(e, 'Ctrl+W')) {
        if (Tabs.activePath) { e.preventDefault(); Tabs.close(Tabs.activePath); }
        return;
      }
      if (Key.match(e, 'Ctrl+Tab')) { e.preventDefault(); Tabs.cycle(e.shiftKey ? -1 : 1); return; }
      if (e.key === 'F5') { e.preventDefault(); this.refreshVault(); return; }

      // 以下在输入框里不触发
      if (inInput) return;
      if (Key.match(e, 'Ctrl+N')) { e.preventDefault(); this.createNote({}); return; }
      if (Key.match(e, 'Ctrl+S')) { e.preventDefault(); this.saveActive(); return; }
      if (e.key === 'Escape') {
        if (Menu.node) { Menu.close(); return; }
        if (AI.open) { AI.close(); return; }
        if (Search.active) Search.toggle(false);
      }
    });
  },

  /* ═══ 主进程事件 ═════════════════════════════════════ */
  bindIpc() {
    // 第二个实例传来的打开请求（此时窗口已加载完，推送是安全的）
    window.notesAPI.onOpenFile((rel) => {
      if (FileTree.findNode(rel)) this.openFile(rel);
      else Toast.warn(`找不到笔记 ${rel}`);
    });
    window.notesAPI.onFsChanged((info) => this.onFsChanged(info));
    window.notesAPI.onBeforeClose(() => this.handleBeforeClose());
    window.notesAPI.onJumpSource((data) => Preview.handleJump(data));
    window.notesAPI.onPrefsChanged((p) => {
      if (!p) return;
      if (p.theme && p.theme !== Theme.mode) Theme.set(p.theme);
    });
  },

  /** 外部改动（别的程序改了文件） */
  onFsChanged(info) {
    if (!this.vaultPath) return;
    const rel = String(info?.filename || '').replace(/\\/g, '/');
    // 不关心的文件（隐藏文件 / 不支持的类型）直接忽略
    if (rel && !/\.(html?|css|js|mjs|json|svg|png|jpe?g|gif|webp|md|txt|pdf)$/i.test(rel)) return;
    if (rel) this._pendingFs.add(rel);
    clearTimeout(this._fsTimer);
    this._fsTimer = setTimeout(() => this._flushFsChanges(), 250);
  },

  async _flushFsChanges() {
    const changed = new Set(this._pendingFs);
    this._pendingFs.clear();

    // 自己刚保存会触发 watcher，只忽略那一个文件，别的文件照常处理
    if (Date.now() - (this._lastSaveAt || 0) < 800 && this._lastSavedRel) {
      for (const f of Array.from(changed)) {
        if (this.sameFile(this._lastSavedRel, f)) changed.delete(f);
      }
    }

    await this.refreshVault({ silent: true });

    // 只重读这次真正变化的文件，而不是把所有打开的标签都读一遍
    const touched = (rel) => changed.size === 0 || Array.from(changed).some((f) => this.sameFile(rel, f));

    for (const tab of Tabs.tabs.slice()) {
      if (!touched(tab.path)) continue;
      if (!Editor.isDirty(tab.path)) {
        const res = await window.notesAPI.readFile(tab.path);
        if (!res.success) continue;
        if (res.content !== this.savedContent.get(tab.path)) {
          Editor.refreshModel(tab.path, res.content);
          this.syncSavedState(tab.path, res.content);
          if (tab.path === Preview.target) Preview.refresh();
        }
      } else {
        Toast.warn(`${PathUtil.base(tab.path)} 在外部被修改，但你本地有未保存的改动`, {
          action: {
            label: '用磁盘版本覆盖',
            onClick: () => Preview.refresh({ fromDisk: true, force: true }),
          },
        });
      }
    }
  },

  /** watcher 报的文件名可能只是 basename，宽松匹配 */
  sameFile(rel, filename) {
    if (!filename) return true;
    return rel === filename || rel.endsWith(`/${filename}`) || PathUtil.base(rel) === filename;
  },

  /* ═══ 窗口标题 / 状态栏 ══════════════════════════════ */
  updateWindowTitle() {
    const rel = Tabs.activePath;
    const dirty = rel ? Editor.isDirty(rel) : false;
    const name = rel ? PathUtil.base(rel) : (this.vaultName || 'Hypernote');
    document.title = `${dirty ? '● ' : ''}${name}${rel ? ' — ' : ''}${this.vaultName && rel ? 'Hypernote' : ''}`.trim();
  },
};

/* ═══════════════════════════════════════════════════════
   Status — 状态栏
   ═══════════════════════════════════════════════════════ */
const Status = {
  init() {},

  setVault(p) {
    const node = $('#status-vault');
    node.title = p;
    node.querySelector('.text').textContent = p;
  },

  setFile(rel) {
    $('#status-file').textContent = rel;
    this.setLanguage(rel);
  },

  clearFile() {
    $('#status-file').textContent = '';
    $('#status-lang').textContent = '';
    $('#status-cursor').textContent = '';
    this.setDirty(false);
  },

  setLanguage(rel) {
    const ext = PathUtil.ext(rel);
    const label = { html: 'HTML', htm: 'HTML', css: 'CSS', js: 'JavaScript', mjs: 'JavaScript', json: 'JSON', md: 'Markdown', svg: 'SVG' }[ext] || ext.toUpperCase();
    $('#status-lang').textContent = label;
  },

  setCursor(line, col, total) {
    $('#status-cursor').textContent = `行 ${line}，列 ${col}${total ? ` / 共 ${total} 行` : ''}`;
  },

  setDirty(dirty) {
    const pill = $('#status-saved');
    pill.className = `status-pill ${dirty ? 'dirty' : 'saved'}`;
    pill.querySelector('.text').textContent = dirty ? '未保存' : '已保存';
  },

  setMessage(text) {
    const node = $('#status-message');
    if (!node) return;
    node.textContent = text;
    node.style.opacity = '1';
    clearTimeout(this._msgTimer);
    this._msgTimer = setTimeout(() => { node.style.opacity = '0.35'; }, 2600);
  },
};

/* ═══════════════════════════════════════════════════════
   辅助
   ═══════════════════════════════════════════════════════ */
function countFiles(node) {
  return collectFiles(node).length;
}

function collectFiles(node) {
  if (!node) return [];
  if (node.type === 'file') return [node.path];
  return (node.children || []).flatMap(collectFiles);
}

/** 在 HTML 源码里找所有指向 toRel 的 href/src 引用，返回命中行号列表 */
function findRefsTo(content, fromRel, toRel) {
  const lines = content.split('\n');
  const hits = [];
  const re = /(?:href|src)\s*=\s*(["'])([^"']+)\1/gi;
  for (let i = 0; i < lines.length; i++) {
    re.lastIndex = 0;
    let m;
    while ((m = re.exec(lines[i]))) {
      let ref = m[2].split('#')[0].split('?')[0];
      if (!ref || /^(https?:|data:|notes:|blob:|\/\/|mailto:)/i.test(ref)) continue;
      try { ref = decodeURIComponent(ref); } catch { /* 保持原样 */ }
      if (PathUtil.resolveRel(PathUtil.dir(fromRel), ref) === toRel) { hits.push(i + 1); break; }
    }
  }
  return hits;
}

/** 时间戳 20250101-093000 → 2025-01-01 09:30:00 */
function fmtStamp(ts) {
  if (!/^\d{8}-\d{6}$/.test(ts || '')) return ts;
  return `${ts.slice(0, 4)}-${ts.slice(4, 6)}-${ts.slice(6, 8)} ${ts.slice(9, 11)}:${ts.slice(11, 13)}:${ts.slice(13, 15)}`;
}

/** 历史快照预览（只读 iframe，允许脚本以渲染图表） */
function showSnapshotPreview(rel, label, content) {
  const iframe = el('iframe', { class: 'snapshot-frame', sandbox: 'allow-scripts' });
  Modal.open({
    title: `${PathUtil.base(rel)} — ${label}`,
    icon: 'history',
    width: 720,
    body: iframe,
    footer: [el('button', { class: 'btn btn-primary', text: '关闭', onclick: () => Modal.closeTop() })],
  });
  iframe.src = 'data:text/html;charset=utf-8,' + encodeURIComponent(content);
}

/** 把笔记里指向库内文件的 img/script/link 内联成 data URL / 内联代码，方便单文件分享 */
async function inlineAssets(rel, htmlText) {
  const doc = new DOMParser().parseFromString(htmlText, 'text/html');
  const dir = PathUtil.dir(rel);
  const cache = new Map();

  const fetchInside = async (ref) => {
    const clean = (ref || '').split('?')[0].split('#')[0];
    if (!clean || /^(https?:|data:|notes:|blob:|\/\/)/i.test(clean)) return null;
    const target = PathUtil.resolveRel(dir, (() => { try { return decodeURIComponent(clean); } catch { return clean; } })());
    if (!FileTree.findNode(target)) return null;      // 不在库内的引用不动
    if (cache.has(target)) return cache.get(target);
    cache.set(target, null);                          // 占位防循环
    try {
      const r = await fetch(PathUtil.toPreviewUrl(target));
      const blob = await r.blob();
      const dataUrl = await new Promise((resolve, reject) => {
        const fr = new FileReader();
        fr.onload = () => resolve(String(fr.result));
        fr.onerror = () => reject(fr.error);
        fr.readAsDataURL(blob);
      });
      cache.set(target, { blob, dataUrl });
      return cache.get(target);
    } catch {
      return null;
    }
  };

  for (const img of Array.from(doc.querySelectorAll('img[src]'))) {
    const hit = await fetchInside(img.getAttribute('src'));
    if (hit) img.setAttribute('src', hit.dataUrl);
  }
  for (const script of Array.from(doc.querySelectorAll('script[src]'))) {
    const hit = await fetchInside(script.getAttribute('src'));
    if (!hit) continue;
    script.removeAttribute('src');
    script.textContent = await hit.blob.text();
  }
  for (const linkEl of Array.from(doc.querySelectorAll('link[href]'))) {
    const relAttr = (linkEl.getAttribute('rel') || '').toLowerCase();
    const typeAttr = (linkEl.getAttribute('type') || '').toLowerCase();
    if (!relAttr.includes('stylesheet') && typeAttr !== 'text/css' && !linkEl.getAttribute('href').endsWith('.css')) continue;
    const hit = await fetchInside(linkEl.getAttribute('href'));
    if (!hit) continue;
    const style = doc.createElement('style');
    style.textContent = await hit.blob.text();
    linkEl.replaceWith(style);
  }
  return '<!DOCTYPE html>\n' + doc.documentElement.outerHTML;
}

/* ═══════════════════════════════════════════════════════
   启动
   ═══════════════════════════════════════════════════════ */

// Monaco 切换 model 时会用 CancellationTokenSource 取消挂起的语言服务请求
// （HTML 校验、格式化等）。这个取消信号偶尔会以「未处理的 Promise 拒绝」冒出来，
// 它是控制流标记，不是错误。这里只过滤这一种字符串，其余未处理拒绝照常抛给控制台，
// 免得把真正的问题一起盖掉。
window.addEventListener('unhandledrejection', (event) => {
  const reason = event.reason;
  const message = reason?.message ?? String(reason ?? '');
  if (message === 'Canceled' || message === 'Canceled: Canceled') {
    event.preventDefault();
    console.debug('[monaco] 已忽略被取代的语言服务请求（正常现象）');
  }
});

window.addEventListener('DOMContentLoaded', () => {
  Status.init();
  App.init().catch((err) => {
    console.error('初始化失败', err);
    Toast.error(`初始化失败：${err.message}`);
  });
});

// 关闭前保存文件树滚动位置
window.addEventListener('beforeunload', () => {
  FileTree.saveScroll();
});
