/* audio.js — 朗讀：播放列、點句播放、標示目前唸到哪一句
 *
 * 每章一個音檔，前半整章中文、後半整章英文；audio/index.json 記每一句的起訖秒數、每個漢字的開始秒數
 * （由 tools/build_audio.py 產生）。目前是試用版：本機，或網址帶 ?audio=trial 時才出現，
 * 例如 https://…/?audio=trial#/1/1
 */
(function (global) {
  'use strict';

  const t = (k, v) => global.I18N.t(k, v);
  const ENABLED = ['localhost', '127.0.0.1'].includes(location.hostname)
    || new URLSearchParams(location.search).get('audio') === 'trial';
  const REST = 0.35;               // 跳到別處（重複、中英切換）之前先停一下（秒）；要小於音檔的句間空白
  const MODES = ['zh', 'en', 'both'];
  const RATES = [0.6, 0.8, 1, 1.25];
  const PREF = 'analects-audio';

  const pref = (() => {
    let p = {};
    try { p = JSON.parse(localStorage.getItem(PREF)) || {}; } catch (e) { /* 略過 */ }
    return { mode: MODES.includes(p.mode) ? p.mode : 'zh', rate: RATES.includes(p.rate) ? p.rate : 1 };
  })();
  const savePref = () => { try { localStorage.setItem(PREF, JSON.stringify(pref)); } catch (e) { /* 略過 */ } };

  let indexReady = null;
  function loadIndex(build) {
    if (!indexReady) {
      indexReady = !ENABLED ? Promise.resolve({})
        : fetch(`audio/index.json?v=${build}`).then((r) => (r.ok ? r.json() : {})).catch(() => ({}));
    }
    return indexReady;
  }

  const el = (tag, cls, txt) => {
    const e = document.createElement(tag);
    if (cls) e.className = cls;
    if (txt != null) e.textContent = txt;
    return e;
  };

  class Player {
    /**
     * entry：audio/index.json 裡這一章的資料
     * regions：每一句在投影片上的可點區塊（順序與音檔的句子相同），由 region() 建立
     */
    constructor(entry, regions, build, onError) {
      this.entry = entry;
      this.regions = regions;
      this.onError = onError;
      this.repeat = false;
      this.pos = 0;                 // 目前是播放清單的第幾段
      this.started = false;         // 音檔位置是否已經對到目前這段
      this.audio = new Audio();
      this.audio.preload = 'metadata';
      this.audio.src = `audio/${entry.file}?v=${entry.hash || build}`;
      this.audio.addEventListener('timeupdate', () => this.tick());   // 分頁在背景時靠這個
      this.audio.addEventListener('ended', () => this.finish());
      this.audio.addEventListener('play', () => { this.render(); this.watch(true); });
      this.audio.addEventListener('pause', () => { this.watch(false); this.render(); });
      this.audio.addEventListener('error', () => this.onError(t('audioFail')));
      this.bar = this.buildBar();
      regions.forEach((r, i) => r.el.addEventListener('click', () => this.playSentence(i)));
      this.makeList();
      this.render();
    }

    /** 依「中文／英文／中英對照」排出播放清單 */
    makeList() {
      const seg = (lang, i) => ({ lang, i, s: this.entry[lang][i][0], e: this.entry[lang][i][1] });
      const langs = pref.mode === 'both' ? ['zh', 'en'] : [pref.mode];
      this.list = this.regions.flatMap((_, i) => langs.map((l) => seg(l, i)));
    }

    get cur() { return this.list[this.pos]; }

    go(pos, play) {
      this.pos = Math.max(0, Math.min(pos, this.list.length - 1));
      this.audio.currentTime = this.cur.s;
      this.started = true;
      this.render();
      if (play) this.play();
    }

    play() {
      if (!this.started) return this.go(this.pos, true);
      this.audio.playbackRate = pref.rate;
      this.audio.play().catch((e) => { if (e.name !== 'AbortError') this.onError(t('audioFail')); });
    }

    toggle() { if (this.audio.paused) this.play(); else this.audio.pause(); }
    playSentence(i) { this.go(this.list.findIndex((x) => x.i === i), true); }

    /** 上一句／下一句：以句子為單位（中英對照時一次跳過一整句） */
    step(d) {
      const i = Math.max(0, Math.min(this.cur.i + d, this.regions.length - 1));
      this.go(this.list.findIndex((x) => x.i === i), !this.audio.paused);
    }

    setMode(m) {
      const i = this.cur.i, playing = !this.audio.paused;
      pref.mode = m; savePref();
      this.makeList();
      this.go(this.list.findIndex((x) => x.i === i), playing);
    }

    setRate(r) { pref.rate = r; savePref(); this.audio.playbackRate = r; }

    /** 目前唸到這句的第幾個漢字；不在唸中文時是 -1 */
    charNow() {
      const c = this.cur, times = this.entry.chars && this.entry.chars[c.i], now = this.audio.currentTime;
      if (!this.started || c.lang !== 'zh' || !times || now > c.e) return -1;
      let k = -1;
      while (k + 1 < times.length && times[k + 1] <= now + 0.02) k++;
      return k;
    }

    /** 播放中每 30 毫秒對一次位置；不用 requestAnimationFrame，視窗被遮住時它會慢到每秒一兩次 */
    watch(on) {
      clearInterval(this.timer);
      if (on) this.timer = setInterval(() => this.tick(), 30);
    }

    tick() {
      if (this.dead) return;
      this.advance();
      this.regions[this.cur.i].char(this.charNow());
    }

    advance() {
      const a = this.audio, c = this.cur;
      if (a.paused || a.seeking || a.currentTime < c.e) return;
      const next = this.list[this.pos + 1], rested = a.currentTime >= c.e + REST;
      if (this.repeat && !(next && next.i === c.i)) {    // 中英對照時，重複的是「中文＋英文」這一整句
        if (rested) this.go(this.list.findIndex((x) => x.i === c.i));
        return;
      }
      if (!next) return this.finish();
      // 音檔裡緊接著的下一句：讓它自然播過去，保留原本的停頓；否則才跳過去
      const follows = next.lang === c.lang && next.i === c.i + 1;
      if (!follows) { if (rested) this.go(this.pos + 1); return; }
      if (a.currentTime >= next.s - 0.1) { this.pos++; this.render(); }
    }

    finish() {
      this.audio.pause();
      this.pos = 0;
      this.started = false;
      this.render();
    }

    buildBar() {
      const bar = el('section', 'audio-bar');
      bar.setAttribute('aria-label', t('audio'));
      const btn = (cls, icon, label, fn) => {
        const b = el('button', cls, icon);
        b.type = 'button'; b.title = label; b.setAttribute('aria-label', label);
        b.addEventListener('click', fn);
        return b;
      };
      const ctl = el('div', 'au-ctl');
      ctl.appendChild(btn('au-btn', '⏮\uFE0E', t('audioPrev'), () => this.step(-1)));
      this.playBtn = btn('au-btn au-play', '', '', () => this.toggle());
      ctl.appendChild(this.playBtn);
      ctl.appendChild(btn('au-btn', '⏭\uFE0E', t('audioNext'), () => this.step(1)));
      this.repBtn = btn('au-btn au-text', t('audioRepeat'), t('audioRepeatHint'), () => { this.repeat = !this.repeat; this.render(); });
      ctl.appendChild(this.repBtn);
      bar.appendChild(ctl);

      const modes = el('div', 'lang-switch');
      this.modeBtns = MODES.map((m) => {
        const b = el('button', '', t({ zh: 'audioZh', en: 'audioEn', both: 'audioBoth' }[m]));
        b.type = 'button';
        b.addEventListener('click', () => this.setMode(m));
        modes.appendChild(b);
        return b;
      });
      bar.appendChild(modes);

      const rate = el('select', 'au-rate');
      rate.title = t('audioRate'); rate.setAttribute('aria-label', t('audioRate'));
      RATES.forEach((r) => { const o = el('option', null, `${r}×`); o.value = r; o.selected = r === pref.rate; rate.appendChild(o); });
      rate.addEventListener('change', () => this.setRate(Number(rate.value)));
      bar.appendChild(rate);
      this.count = el('span', 'au-count');
      bar.appendChild(this.count);
      if (this.entry.trial) bar.appendChild(el('span', 'au-trial', t('audioTrial')));
      return bar;
    }

    render() {
      if (this.dead) return;
      const playing = !this.audio.paused, label = t(playing ? 'audioPause' : 'audioPlay');
      this.playBtn.textContent = playing ? '⏸\uFE0E' : '▶\uFE0E';
      this.playBtn.title = label; this.playBtn.setAttribute('aria-label', label);
      this.repBtn.classList.toggle('on', this.repeat);
      this.repBtn.setAttribute('aria-pressed', String(this.repeat));
      this.modeBtns.forEach((b, i) => {
        b.classList.toggle('active', MODES[i] === pref.mode);
        b.setAttribute('aria-pressed', String(MODES[i] === pref.mode));
      });
      this.count.textContent = `${this.cur.i + 1} / ${this.regions.length}`;
      const on = this.started ? this.cur.i : -1;
      const key = `${on}${this.cur.lang}`;
      if (key === this.marked) return;
      this.regions.forEach((r, i) => r.show(i === on ? this.cur.lang : null));
      if (on >= 0 && parseInt(this.marked, 10) !== on) this.reveal(this.regions[on].el);
      this.marked = key;
    }

    /** 目前這句不在畫面裡（或被播放列擋住）才捲動 */
    reveal(r) {
      const b = r.getBoundingClientRect(), bottom = this.bar.getBoundingClientRect().top;
      if (b.top < 0 || b.bottom > bottom) r.scrollIntoView({ block: 'center', behavior: 'smooth' });
    }

    destroy() {
      this.dead = true;
      this.watch(false);
      this.audio.pause();
      this.audio.removeAttribute('src');
      this.bar.remove();
    }
  }

  /**
   * 投影片上的一句：整塊可以點；唸到時，正在唸的語言加淡底色，中文再標出目前這個字。
   * box：整句範圍；zh、en：文字範圍；chars：每個漢字的範圍（單位都是英吋）
   */
  function region(label, box, zh, en, chars, slideW, slideH) {
    const pct = (v) => `${v * 100}%`;
    const place = (e, r, W, H, x0, y0) => {
      e.style.left = pct((r.x - x0) / W); e.style.top = pct((r.y - y0) / H);
      e.style.width = pct(r.w / W); e.style.height = pct(r.h / H);
      return e;
    };
    const btn = place(el('button', 'say'), box, slideW, slideH, 0, 0);
    btn.type = 'button';
    btn.setAttribute('aria-label', label);
    const inner = (cls, r) => btn.appendChild(place(el('span', cls), r, box.w, box.h, box.x, box.y));
    const marks = { zh: inner('say-hl', zh), en: en && inner('say-hl', en) };
    const cursor = inner('say-ch', chars[0]);
    let shown = -1;
    const char = (k) => {
      if (k === shown) return;
      // 同一句往右移才滑動；剛出現時直接就位，不從上次的位置飛過來
      cursor.classList.toggle('jump', shown < 0 || k < shown);
      if (k >= 0) place(cursor, chars[k], box.w, box.h, box.x, box.y);
      cursor.classList.toggle('on', k >= 0);
      shown = k;
    };
    return {
      el: btn,
      count: chars.length,
      show(lang) {
        for (const l of ['zh', 'en']) if (marks[l]) marks[l].classList.toggle('on', l === lang);
        if (lang !== 'zh') char(-1);
      },
      char,
    };
  }

  global.AnalectsAudio = { loadIndex, Player, region };
})(window);
