'use strict';

/* ═══════════════════════════════════════════════════════
   preview.js — 预览面板

   内容通过 notes:// 协议提供（见 main.js），因此：
     · 完整 JavaScript / ECharts / D3 / Mermaid 等 CDN 库可用
     · 笔记目录内的相对路径图片、CSS、子页面可用
     · 预览的是编辑器里的实时内容，不必先保存
   ═══════════════════════════════════════════════════════ */

const Preview = {
  frame: null,
  emptyNode: null,
  labelName: null,
  labelDir: null,
  barActions: null,
  target: null,
  _seq: 0,
  _updateTimer: null,
  _cursorTimer: null,
  _rendered: null,        // 上一次真正推进预览的源码（内容没变就不重载）
  _contentHeight: 0,

  /* 编辑 ↔ 预览联动 */
  syncScroll: true,
  jumpMode: false,
  _frameReady: false,
  _remoteScrollUntil: 0,
  _lastSyncAt: 0,
  _lastSyncLine: 0,
  _hintShown: false,

  init() {
    this.frame = $('#preview-frame');
    this.emptyNode = $('#preview-empty');
    this.labelName = $('#preview-name');
    this.labelDir = $('#preview-dir');

    this._updateTimer = null;

    // 接收预览内容的 postMessage（链接跳转 / 高度上报 / 定位 / 滚动）
    window.addEventListener('message', (e) => this.onMessage(e));

    // 实时预览会频繁重载 iframe，每次加载完成都要重新和预览页握手
    this.frame?.addEventListener('load', () => this.onFrameLoad());

    $('#btn-preview-refresh')?.addEventListener('click', () => this.refresh());
    $('#btn-preview-detach')?.addEventListener('click', () => this.toggleDetachWindow());
    $('#btn-preview-external')?.addEventListener('click', () => this.openExternal());
    $('#btn-preview-sync')?.addEventListener('click', () => this.toggleSyncScroll());
    $('#btn-preview-jump')?.addEventListener('click', () => this.setJumpMode(!this.jumpMode));
    $('#btn-preview-live')?.addEventListener('click', () => this.toggleLivePreview());
    $('#btn-preview-find')?.addEventListener('click', () => this.openFind());

    this.syncScroll = App.prefs.syncScroll !== false;
    this.updateControls();

    window.notesAPI.onPreviewWindowClosed(() => this.updateDetachButton());
  },

  /* ─── 目标切换 ───────────────────────────────────────── */
  async setTarget(rel) {
    const ext = rel ? PathUtil.ext(rel) : '';
    const isMd = ext === 'md';
    const isImg = rel ? PathUtil.isImage(rel) : false;
    const isSvg = ext === 'svg';
    // html 与 md 走预览（md 由 notes:// 协议实时转换渲染）；图片 / svg 走包装页；其余清空
    if (!rel || (!PathUtil.isHtml(rel) && !isMd && !isImg && !isSvg)) { this.clear(); return; }
    const changed = this.target !== rel;
    this.target = rel;
    this.updateLabel();
    this.updateDetachButton();
    if (isImg || isSvg) {
      if (changed || !this.frame.src.includes(encodeURIComponent(`${window.notesAPI.previewOrigin}/${rel}`))) {
        this._frameReady = false;
        this.frame.src = this.imageDocUrl(rel);
      }
      // clear() 会隐藏 frame 并显示空状态——与 reload() 一样恢复
      this.frame.classList.remove('hidden');
      this.emptyNode?.classList.add('hidden');
      return;
    }
    const content = Editor.getValue(rel) ?? '';
    this.checkExternalResources(content);
    await this.pushBuffer();
    if (changed) {
      this._rendered = null;
      this.reload();
    }
  },

  /** 图片 / svg 的预览包装页：居中大图 + 文件名 + 像素尺寸 */
  imageDocUrl(rel) {
    const url = `${window.notesAPI.previewOrigin}/${rel.split('/').map(encodeURIComponent).join('/')}`;
    const name = PathUtil.base(rel);
    const dir = PathUtil.dir(rel);
    const html = `<!doctype html><html><head><meta charset="utf-8"><style>
      html,body{margin:0;height:100%}
      body{display:flex;flex-direction:column;align-items:center;justify-content:center;gap:14px;background:#eef1f6;font-family:system-ui,'Noto Sans CJK SC','PingFang SC','Microsoft YaHei',sans-serif}
      img{max-width:88%;max-height:78%;border-radius:8px;box-shadow:0 6px 28px rgba(15,23,42,.16);background:#fff}
      .cap{color:#5b6472;font-size:13px;text-align:center;line-height:1.6}
    </style></head><body>
    <img id="pv-img" src="${url}" alt="">
    <div class="cap">${escapeHtml(name)}${dir ? ' — ' + escapeHtml(dir) : ''} · <span id="pv-dims"></span></div>
    <script>
      var i = document.getElementById('pv-img');
      i.onload = function(){ document.getElementById('pv-dims').textContent = i.naturalWidth + ' × ' + i.naturalHeight; };
      i.onerror = function(){ document.getElementById('pv-dims').textContent = '（无法加载图片）'; };
    </script>
    </body></html>`;
    return 'data:text/html;charset=utf-8,' + encodeURIComponent(html);
  },

  updateLabel() {
    if (!this.target) return;
    if (this.labelName) this.labelName.textContent = PathUtil.base(this.target);
    if (this.labelDir) {
      const dir = PathUtil.dir(this.target);
      this.labelDir.textContent = dir ? `— ${dir}/` : '';
    }
  },

  clear() {
    this.target = null;
    this._seq++;
    this._frameReady = false;
    this._rendered = null;
    this._pendingScroll = null;
    clearTimeout(this._updateTimer);
    clearTimeout(this._cursorTimer);
    this.jumpMode = false;
    this.updateControls();
    if (this.frame) {
      this.frame.removeAttribute('src');
      this.frame.classList.add('hidden');
    }
    this.emptyNode?.classList.remove('hidden');
    if (this.labelName) this.labelName.textContent = '未选择笔记';
    if (this.labelDir) this.labelDir.textContent = '';
    window.notesAPI.clearLivePreview();
  },

  /* ─── 内容更新 ───────────────────────────────────────── */
  /** 把编辑器当前内容推给主进程（预览读到的是未保存的实时内容） */
  async pushBuffer() {
    if (!this.target) return;
    if (PathUtil.isImage(this.target)) return;   // 图片走查看器/包装页，没有文本缓冲
    const content = Editor.getValue(this.target) ?? '';
    await window.notesAPI.setLivePreview(this.target, content);
  },

  /**
   * 编辑器改动后调用。防抖时长随文档大小自适应 —— 长文档整页重载代价高，
   * 频率降下来，打字也不会一直闪。
   */
  scheduleUpdate() {
    if (!App.prefs.livePreview || !this.target) return;
    clearTimeout(this._updateTimer);
    const len = (Editor.getValue(this.target) || '').length;
    const wait = len > 200000 ? 1200 : len > 60000 ? 700 : 400;
    this._updateTimer = setTimeout(() => this.update(), wait);
  },

  /* ─── 外网可用性 ─────────────────────────────────────── */
  // 笔记引用 CDN 时，外网不通会让预览「静默地少东西」。
  // 这里检测到这种情况就明确告诉用户原因，而不是让人对着空白发呆。
  _netState: null,        // null=未检测 / true=可用 / false=不可用
  _netWarned: false,

  async checkExternalResources(html) {
    if (this._netWarned || !html) return;
    // 只在这篇笔记真的引用了外部 js/css 时才值得探测
    const usesExternal = /<(script|link)\b[^>]*\b(?:src|href)\s*=\s*["']https?:\/\//i.test(html);
    if (!usesExternal) return;

    this._netWarned = true;

    let state = this._netState;
    if (state === null) {
      const res = await window.notesAPI.diagnoseNetwork();
      state = !!(res.success && res.ok);
      this._netState = state;
      this._netDetail = res;
    }
    if (state) return;

    const d = this._netDetail || {};
    const hint = d.usingProxy && d.proxyHost
      ? `系统代理 ${d.proxyHost} 连不上`
      : '外网不可达';

    Toast.warn(`这篇笔记引用了外部 CDN，但当前${hint}，脚本无法加载`, {
      timeout: 9000,
      action: { label: '查看原因', onClick: () => this.showNetworkHelp() },
    });
  },

  showNetworkHelp() {
    const d = this._netDetail || {};
    const proxyLine = d.usingProxy && d.proxyHost
      ? `<p>检测到系统代理 <code>${d.proxyHost}</code>，但连接失败。如果这个代理没有在运行，请在系统设置里关掉它（GNOME：设置 → 网络 → 网络代理；KDE：系统设置 → 网络 → 代理）。</p>`
      : '<p>当前没有配置代理，是直连失败。</p>';

    Modal.open({
      title: '外网不可用',
      icon: 'alert-triangle',
      width: 520,
      body: el('div', {}, [
        el('p', {
          html: '这篇笔记通过 <code>&lt;script src="https://..."&gt;</code> 引用了外部库（ECharts、D3、Mermaid 之类）。预览是一个独立的浏览器页面，它需要能访问外网才能把这些库下载下来。',
        }),
        proxyLine,
        el('p', { html: `原始错误：<code>${escapeHtml(d.error || '未知')}</code>` }),
        el('p', { html: '如果你在浏览器里打开同样的 HTML 也是空白，那就是同一个问题；如果浏览器正常，多半是 DNS：检查 <code>/etc/resolv.conf</code> 里的 DNS 服务器是否可达。' }),
        el('p', { html: '<b>离线替代方案：</b>把用到的库下载到笔记库里，用相对路径引用，例如 <code>&lt;script src="资源/echarts.min.js"&gt;&lt;/script&gt;</code>。这样完全不需要联网。' }),
      ]),
      footer: [
        el('button', {
          class: 'btn btn-ghost', text: '重新检测',
          onclick: async () => {
            this._netState = null;
            this._netWarned = false;
            const res = await window.notesAPI.diagnoseNetwork();
            Modal.closeTop();
            if (res.success && res.ok) { Toast.ok('外网已恢复'); this._netState = true; this._netWarned = true; }
            else Toast.error('外网仍然不可用');
          },
        }),
        el('button', { class: 'btn btn-primary', text: '知道了', onclick: () => Modal.closeTop() }),
      ],
    });
  },

  async update() {
    if (!this.target) return;
    const content = Editor.getValue(this.target) ?? '';
    // 内容没变就不整页重载（例如撤销回到原样，或只移动了光标）
    if (this._frameReady && content === this._rendered) return;
    this._rendered = content;
    this.checkExternalResources(content);
    await this.pushBuffer();
    this.reload();
    window.notesAPI.reloadPreviewWindow();
  },

  /**
   * 重新加载预览。默认只用编辑器里的内容重载；fromDisk 才重新读磁盘。
   * 只有 force 时才会拿磁盘内容覆盖编辑器缓冲区，避免误丢未保存的修改。
   */
  async refresh({ fromDisk = false, force = false } = {}) {
    if (!this.target) return;
    if (fromDisk) {
      if (Editor.isDirty(this.target) && !force) {
        Toast.warn('编辑器里有未保存的修改，已用当前内容刷新预览', { timeout: 2800 });
      } else {
        const res = await window.notesAPI.readFile(this.target);
        if (res.success) {
          Editor.refreshModel(this.target, res.content);
          App.syncSavedState(this.target, res.content);
        }
      }
    }
    this._rendered = null;     // 手动刷新即使内容没变也要重载
    await this.update();
  },

  /** 明确地用磁盘版本覆盖编辑器（会二次确认） */
  async reloadFromDisk() {
    if (!this.target) return;
    if (Editor.isDirty(this.target)) {
      const ok = await askConfirm({
        title: '从磁盘重新读取',
        icon: 'alert-triangle',
        danger: true,
        message: `<code>${escapeHtml(PathUtil.base(this.target))}</code> 有未保存的修改。`,
        detail: '重新读取会用文件里的版本覆盖编辑器内容，未保存的修改将会丢失。',
        confirmLabel: '重新读取',
      });
      if (!ok) return;
    }
    await this.refresh({ fromDisk: true, force: true });
  },

  reload() {
    if (!this.target || !this.frame) return;
    this._frameReady = false;
    // 带递增参数强制重新导航（协议层已设 no-store）
    this.frame.src = `${PathUtil.toPreviewUrl(this.target)}?v=${++this._seq}`;
    this.frame.classList.remove('hidden');
    this.emptyNode?.classList.add('hidden');
  },

  /* ═══ 编辑 ↔ 预览联动 ══════════════════════════════════ */

  /** 只有在分屏、有预览目标、同步开启且 iframe 已就绪时才联动 */
  _linked() {
    return this.syncScroll && !!this.target && App.mode === 'split' && this._frameReady;
  },

  postToFrame(msg) {
    const win = this._frameReady ? this.frame?.contentWindow : null;
    if (!win) return;
    try {
      win.postMessage({ __notes: true, ...msg }, '*');
    } catch { /* iframe 正在导航，忽略 */ }
  },

  /** iframe 每次加载完成后重新握手：恢复定位模式、对齐滚动位置 */
  onFrameLoad() {
    if (!this.target) return;
    this._frameReady = true;
    this.postToFrame({ type: 'jump-mode', on: this.jumpMode });
    if (this._pendingScroll) {
      // 内容重载后补发定位（搜索结果 / 大纲跳转时目标可能还没加载完）
      const { line, at } = this._pendingScroll;
      this._pendingScroll = null;
      if (Date.now() - at < 5000) {
        this.postToFrame({ type: 'sync-scroll', line });
        this.postToFrame({ type: 'flash-source', line });
      }
    } else if (this._linked()) {
      const line = Editor.getTopVisibleLine();
      if (line) this.postToFrame({ type: 'sync-scroll', line });
    }
    // 查找栏开着时，新内容加载完从头重找一次（旧的选中态已随 reload 消失）
    if (this.findBar && !this.findBar.classList.contains('hidden') && this.findInput.value.trim()) {
      this.findSubmit({ reset: true });
    }
    this.maybeShowHint();
  },

  /** 首次进入分屏时提示一次「Ctrl+点击可定位」 */
  maybeShowHint() {
    if (this._hintShown || App.mode !== 'split') return;
    try {
      if (localStorage.getItem('notes.hint.jump')) return;
      localStorage.setItem('notes.hint.jump', '1');
    } catch { return; }
    this._hintShown = true;
    setTimeout(() => {
      Toast.info('按住 Ctrl 点击预览里的元素，可直接跳到对应源码', {
        timeout: 9000,
        action: { label: '试试定位', onClick: () => this.setJumpMode(true) },
      });
    }, 1500);
  },

  updateControls() {
    const syncBtn = $('#btn-preview-sync');
    syncBtn?.classList.toggle('active', this.syncScroll);
    if (syncBtn) syncBtn.title = this.syncScroll ? '滚动同步：开' : '滚动同步：关';

    const jumpBtn = $('#btn-preview-jump');
    jumpBtn?.classList.toggle('active', this.jumpMode);
    if (jumpBtn) {
      jumpBtn.title = this.jumpMode
        ? '定位模式：点击预览元素跳到源码（Esc 退出）'
        : '定位模式：点击后点预览里的元素可跳到对应源码（也可直接 Ctrl+点击）';
    }

    // 暂停 / 恢复实时刷新（和设置里的「实时预览」是同一个开关）
    const liveBtn = $('#btn-preview-live');
    if (liveBtn) {
      const paused = !App.prefs.livePreview;
      liveBtn.innerHTML = Icons.svg(paused ? 'play' : 'pause');
      liveBtn.classList.toggle('active', paused);
      liveBtn.title = paused ? '实时预览已暂停，点击恢复' : '实时预览：开（点击暂停）';
    }
  },

  toggleLivePreview() {
    const next = !App.prefs.livePreview;
    App.prefs.livePreview = next;
    window.notesAPI.setPref('livePreview', next);
    this.updateControls();
    Toast.info(next ? '实时预览：开' : '实时预览：已暂停，改动不再自动刷新', { timeout: 2200 });
    if (next && this.target) {
      this._rendered = null;
      this.update();
    }
  },

  /** 编辑器光标移动 → 预览里对应的元素描边（独立于滚动同步开关） */
  onEditorCursor(line) {
    if (!line || !this.target || App.mode !== 'split' || !this._frameReady) return;
    clearTimeout(this._cursorTimer);
    this._cursorTimer = setTimeout(() => {
      if (this.target && App.mode === 'split' && this._frameReady) {
        this.postToFrame({ type: 'cursor-line', line });
      }
    }, 220);
  },

  toggleSyncScroll() {
    this.syncScroll = !this.syncScroll;
    App.prefs.syncScroll = this.syncScroll;
    window.notesAPI.setPref('syncScroll', this.syncScroll);
    this.updateControls();
    Toast.info(this.syncScroll ? '滚动同步：开' : '滚动同步：关', { timeout: 1400 });
    if (this._linked()) {
      const line = Editor.getTopVisibleLine();
      if (line) this.postToFrame({ type: 'sync-scroll', line });
    }
  },

  setJumpMode(on) {
    this.jumpMode = !!on;
    this.updateControls();
    this.postToFrame({ type: 'jump-mode', on: this.jumpMode });
    if (this.jumpMode) {
      Status.setMessage('定位模式：点击预览里的元素，Esc 退出');
      Toast.info('点击预览里的任意元素，即可跳到对应源码', { timeout: 3000 });
    } else {
      Status.setMessage('');
    }
  },

  /** 编辑器滚动 → 预览跟随 */
  onEditorScroll() {
    if (!this._linked() || Date.now() < this._remoteScrollUntil) return;
    const line = Editor.getTopVisibleLine();
    if (!line) return;
    const now = Date.now();
    if (now - this._lastSyncAt < 50 || line === this._lastSyncLine) return;
    this._lastSyncAt = now;
    this._lastSyncLine = line;
    this.postToFrame({ type: 'sync-scroll', line });
  },

  /** 预览滚动 → 编辑器跟随 */
  syncEditorFromPreview(line) {
    if (!this._linked() || !line) return;
    this._remoteScrollUntil = Date.now() + 250;
    this._lastSyncLine = line;
    Editor.scrollToSourceLine(line);
  },

  /** 切换布局 / 模式后重新对齐一次 */
  onLayoutChanged() {
    // 定位模式只在分屏下有意义，切走布局时自动退出
    if (App.mode !== 'split' && this.jumpMode) this.setJumpMode(false);
    if (App.mode === 'split') this.maybeShowHint();
    if (!this._linked()) return;
    const line = Editor.getTopVisibleLine();
    if (line) this.postToFrame({ type: 'sync-scroll', line });
  },

  /**
   * 把预览滚动到指定源码行（仅预览模式下的搜索定位 / 大纲跳转用）。
   * iframe 还没就绪时记下目标，等加载完成后由 onFrameLoad 补发。
   */
  scrollToLine(line) {
    line = Number(line) || 0;
    if (!line || !this.target) return;
    if (this._frameReady) {
      // 已经就绪：立即定位，不要留下待处理目标（否则下次刷新会误跳回旧位置）
      this._pendingScroll = null;
      this.postToFrame({ type: 'sync-scroll', line });
      this.postToFrame({ type: 'flash-source', line });
    } else {
      // 正在重载：记下来，等 iframe 加载完由 onFrameLoad 补发
      this._pendingScroll = { line, at: Date.now() };
    }
  },

  /* ─── 预览页内查找（Ctrl+F / 预览栏按钮） ───────────── */
  openFind() {
    if (!this.target) { Toast.info('先打开一篇笔记再查找'); return; }
    if (PathUtil.isImage(this.target)) { Toast.info('图片没有文字内容，不需要查找'); return; }
    if (!this.findBar) this.buildFindBar();
    this.findBar.classList.remove('hidden');
    this.findInput.focus();
    this.findInput.select();
    // 重开时沿用上次关键词，从头找第一处
    if (this.findInput.value.trim()) this.findSubmit({ reset: true });
  },

  buildFindBar() {
    this.findInput = el('input', {
      type: 'text',
      placeholder: '在页面中查找…',
      spellcheck: 'false',
      oninput: () => this.findSubmit({ reset: true }),
      onkeydown: (e) => {
        e.stopPropagation();
        if (e.key === 'Enter') { e.preventDefault(); this.findSubmit({ backward: e.shiftKey }); }
        else if (e.key === 'Escape') { e.preventDefault(); this.closeFind(); }
      },
    });
    this.findCount = el('span', { class: 'find-count' });
    this.findBar = el('div', { class: 'find-bar hidden' }, [
      this.findInput,
      this.findCount,
      el('button', { class: 'icon-btn', title: '上一处 (Shift+Enter)', onclick: () => this.findSubmit({ backward: true }) }, [Icons.el('chevron-up')]),
      el('button', { class: 'icon-btn', title: '下一处 (Enter)', onclick: () => this.findSubmit({}) }, [Icons.el('chevron-down')]),
      el('button', { class: 'icon-btn', title: '关闭 (Esc)', onclick: () => this.closeFind() }, [Icons.el('x')]),
    ]);
    this.frame.parentElement.appendChild(this.findBar);
  },

  findSubmit({ backward = false, reset = false } = {}) {
    const q = this.findInput?.value.trim() || '';
    if (!this._frameReady) return;   // iframe 重载中：加载完成后 onFrameLoad 会自动重找
    this.postToFrame({ type: 'find', query: q, backward, reset });
  },

  closeFind() {
    this.findBar?.classList.add('hidden');
    this.postToFrame({ type: 'find-clear' });
    this.findInput?.blur();
  },

  /** 预览里点了元素 → 跳到对应源码 */
  handleJump(data) {
    if (!data) return;
    const line = Number(data.line) || 1;
    const end = Number(data.end) || 0;
    const rel = data.href ? PathUtil.fromPreviewUrl(data.href) : null;
    const active = Tabs.activePath;

    if (rel && rel !== active) {
      // 预览里已经导航到子页面（或来自独立预览窗口）：先在编辑器里打开它
      if (!App.findInTree(rel)) { Toast.warn(`笔记库中找不到 ${rel}`); return; }
      if (this.jumpMode) this.setJumpMode(false);
      App.openFile(rel, { line, endLine: end || null });
      return;
    }
    if (!active) return;

    if (this.jumpMode) this.setJumpMode(false);
    // 仅预览模式下定位：切回分屏展示源码（隐藏的编辑器无法定位）
    if (App.mode === 'preview') App.setMode('split');
    Editor.revealLine(line, end || null);
    this.postToFrame({ type: 'flash-source', line });
    Status.setMessage(`已定位到第 ${line} 行`);
  },

  /* ─── 独立预览窗口 ───────────────────────────────────── */
  async toggleDetachWindow() {
    const res = await window.notesAPI.isPreviewWindowOpen();
    if (res.open) {
      await window.notesAPI.closePreviewWindow();
      Toast.info('已关闭独立预览窗口');
    } else {
      if (!this.target) { Toast.warn('先打开一篇笔记再弹出预览'); return; }
      await this.pushBuffer();
      await window.notesAPI.openPreviewWindow(this.target, Editor.getValue(this.target) ?? '');
      Toast.ok('已在独立窗口打开预览');
      // 切到「仅编辑」，把界面让出来
      if (App.mode !== 'edit') App.setMode('edit');
    }
    setTimeout(() => this.updateDetachButton(), 300);
  },

  async updateDetachButton() {
    const btn = $('#btn-preview-detach');
    if (!btn) return;
    const res = await window.notesAPI.isPreviewWindowOpen();
    btn.classList.toggle('active', res.open);
    btn.title = res.open ? '关闭独立预览窗口' : '在独立窗口打开预览';
  },

  async openExternal() {
    if (!this.target) return;
    await this.pushBuffer();
    const abs = `${App.vaultPath}/${this.target}`;
    // 先确保磁盘内容是最新的，否则外部浏览器看到的是旧内容
    if (Editor.isDirty(this.target)) await App.save(this.target, { silent: true });
    const res = await window.notesAPI.openPath(abs);
    if (!res.success) Toast.error(`打开失败：${res.error || '未知错误'}`);
  },

  onThemeChanged() {
    // 预览内容自身配色由笔记决定，这里只处理空状态
  },

  /* ─── 来自预览内容的通信 ─────────────────────────────── */
  onMessage(event) {
    const data = event.data;
    if (!data || data.__notes !== true) return;

    if (data.type === 'open-note') {
      const rel = PathUtil.fromPreviewUrl(data.href);
      // 只允许打开笔记库内的 HTML
      if (!rel || !PathUtil.isHtml(rel)) return;
      const exists = App.findInTree(rel);
      if (!exists) { Toast.warn(`笔记库中找不到 ${rel}`); return; }
      App.openFile(rel);
      return;
    }

    if (data.type === 'jump-source') {
      this.handleJump(data);
      return;
    }

    if (data.type === 'scroll') {
      this.syncEditorFromPreview(Number(data.line) || 0);
      return;
    }

    if (data.type === 'jump-mode') {
      // 预览里按 Esc 退出定位模式
      if (!data.on) this.setJumpMode(false);
      return;
    }

    if (data.type === 'find-result') {
      const q = this.findInput?.value.trim() || '';
      if (!this.findCount) return;
      this.findCount.textContent = !q ? '' : (data.count ? `${data.index || 0}/${data.count}` : '无结果');
      this.findCount.classList.toggle('none', !!q && !data.count);
      return;
    }

    if (data.type === 'request-find') {
      // 用户在预览页面里按了 Ctrl+F —— 打开宿主侧的查找栏
      this.openFind();
      return;
    }

    if (data.type === 'resize') {
      this._contentHeight = data.height;
    }
  },
};
