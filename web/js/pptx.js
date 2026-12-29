/* pptx.js — 用 PptxGenJS 把 layout ops 組成 .pptx
 * 投影片上：漢字＋注音是圖片；拼音、英文、頁尾是文字方塊（可在 PowerPoint 裡修改）。
 * 一份簡報可以放一章或多章（整篇合輯），頁碼連續編號。
 */
(function (global) {
  'use strict';

  const EXPORT_RATIO = 3;   // 匯出時注音圖固定 3 倍解析度（與命令列版相同），不隨螢幕改變

  // PptxGenJS 內含的 JSZip 每打包 16KB 就排程一次；載入時若沒有 setImmediate 會退回 setTimeout，
  // 每次至少等 4 毫秒，整篇要多花十幾秒。載入函式庫之前先補上快的版本。
  function polyfillSetImmediate() {
    if (global.setImmediate) return;
    const queue = [];
    const ch = new MessageChannel();
    ch.port1.onmessage = () => { const [fn, args] = queue.shift(); fn(...args); };
    global.setImmediate = (fn, ...args) => { queue.push([fn, args]); ch.port2.postMessage(0); };
  }

  function loadLib() {
    if (global.PptxGenJS) return Promise.resolve();
    polyfillSetImmediate();
    return new Promise((resolve, reject) => {
      const s = document.createElement('script');
      const v = (document.querySelector('meta[name="build-version"]') || {}).content || 'dev';
      s.src = `js/pptxgen.bundle.js?v=${v}`;
      s.onload = () => resolve();
      s.onerror = () => reject(new Error('PptxGenJS 載入失敗'));
      document.head.appendChild(s);
    });
  }

  function addOpsToSlide(pptx, slide, ops) {
    for (const op of ops) {
      if (op.t === 'rect') {
        const shape = op.radius ? pptx.ShapeType.roundRect : pptx.ShapeType.rect;
        const opt = { x: op.x, y: op.y, w: op.w, h: op.h,
          fill: op.fill ? { color: op.fill } : { type: 'none' },
          line: op.line ? { color: op.line, width: 0.75 } : { type: 'none' } };
        if (op.radius) opt.rectRadius = op.radius;
        slide.addShape(shape, opt);
      } else if (op.t === 'image') {
        slide.addImage({ data: op.canvas.toDataURL('image/png'), x: op.x, y: op.y, w: op.w, h: op.h });
      } else if (op.t === 'text') {
        slide.addText(op.text || '', {
          x: op.x, y: op.y, w: op.w, h: op.h,
          fontSize: op.size, color: op.warn ? 'B23B3B' : op.color,
          bold: !!op.bold, italic: !!op.italic,
          align: op.align || 'left', valign: op.valign || 'top',
          fontFace: op.cjk ? 'Microsoft JhengHei' : 'Calibri',
          margin: 0, wrap: true, lineSpacingMultiple: 1.0,
        });
      }
    }
  }

  /**
   * parts：[{ data: 章節物件, label: 頁尾文字 }, …]
   * onProgress(完成頁數, 總頁數)：每做完幾頁呼叫一次，並把畫面讓給瀏覽器更新（整篇可能上百頁）
   * 回傳 PptxGenJS 物件（呼叫端再決定 writeFile 或 write）
   */
  async function build(parts, renderer, onProgress) {
    await loadLib();
    const pptx = new PptxGenJS();
    pptx.defineLayout({ name: 'A4x3', width: 10, height: 7.5 });
    pptx.layout = 'A4x3';
    const all = [];
    for (const p of parts) for (const cfg of (p.data.slides || [])) all.push({ cfg, label: p.label });
    let lastPaint = 0;
    for (let i = 0; i < all.length; i++) {
      // 分頁在背景時不讓出：瀏覽器會把計時器放慢到每秒一次，反而拖很久
      if (onProgress && !document.hidden && Date.now() - lastPaint > 100) {
        onProgress(i, all.length);
        await new Promise((r) => setTimeout(r));
        lastPaint = Date.now();
      }
      // 倍率只在算這一頁時改：讓出畫面的空檔，使用者可能切到別章，預覽要用原本的倍率
      const prev = renderer.forceRatio;
      renderer.forceRatio = EXPORT_RATIO;
      try {
        const ops = AnalectsLayout.buildSlideOps(all[i].cfg, renderer, { label: all[i].label, idx: i + 1, total: all.length });
        addOpsToSlide(pptx, pptx.addSlide(), ops);
      } finally {
        renderer.forceRatio = prev;
      }
    }
    if (onProgress) onProgress(all.length, all.length);
    return pptx;
  }

  async function download(parts, renderer, filename, onProgress) {
    const pptx = await build(parts, renderer, onProgress);
    await pptx.writeFile({ fileName: filename || 'analects.pptx' });
  }

  global.AnalectsPptx = { build, download, addOpsToSlide, EXPORT_RATIO };
})(window);
