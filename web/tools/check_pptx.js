#!/usr/bin/env node
/*
 * check_pptx.js — 部署前確認「下載 PPT」真的能用（CI 用）
 * =====================================================
 * PPT 不預先產生：老師按下載時才在瀏覽器裡組出來。
 * 這支程式用無頭 Chromium 打開網站，真的去按頁數最多那一章的「下載 PPT」，
 * 確認拿到的是有效的 PPTX、頁數正確。只測一章，全書完成後也不會變慢。
 *
 * 用法（先用任何 http server 把 web/ 開起來）：
 *   python3 -m http.server 8765 --directory web &
 *   node web/tools/check_pptx.js http://127.0.0.1:8765/
 */
'use strict';

const fs = require('fs');
const { chromium } = require('playwright');

const base = process.argv[2];
if (!base) {
  console.error('用法：node check_pptx.js <網站網址>');
  process.exit(2);
}

(async () => {
  const browser = await chromium.launch();
  const page = await browser.newPage({ acceptDownloads: true });
  const errors = [];
  page.on('pageerror', (e) => errors.push(String(e)));

  // 等 http server 起來
  let loaded = false;
  for (let i = 0; i < 60 && !loaded; i++) {
    try { await page.goto(base + 'index.html', { waitUntil: 'load' }); loaded = true; }
    catch (e) { await new Promise((r) => setTimeout(r, 250)); }
  }
  if (!loaded) throw new Error(`連不到 ${base}`);
  await page.waitForFunction(() => window.AnalectsApp && window.AnalectsApp.ready, null, { timeout: 30000 });
  const target = await page.evaluate(async () => {
    await AnalectsApp.ready;
    const s = AnalectsApp.store;
    const pages = (id) => s.official(id).slides.length;
    const id = s.order.reduce((a, b) => (pages(b) > pages(a) ? b : a));
    return { id, pages: pages(id), hash: `#/${s.meta[id].book}/${s.meta[id].ch}` };
  });

  await page.evaluate((h) => { location.hash = h; }, target.hash);
  const button = page.locator('.view-chapter .head-acts .btn-primary');
  await button.waitFor({ timeout: 30000 });
  const [dl] = await Promise.all([page.waitForEvent('download', { timeout: 60000 }), button.click()]);
  const buf = fs.readFileSync(await dl.path());
  await browser.close();

  if (errors.length) throw new Error('網頁出錯：\n  ' + errors.join('\n  '));
  if (buf.length < 1000 || buf.slice(0, 2).toString() !== 'PK') throw new Error(`${target.id} 產生的不是有效的 PPTX`);
  // ZIP 目錄裡的檔名沒有壓縮，直接數投影片
  const slides = new Set(buf.toString('latin1').match(/ppt\/slides\/slide\d+\.xml/g) || []);
  if (slides.size !== target.pages) throw new Error(`${target.id} 應有 ${target.pages} 頁，PPT 裡是 ${slides.size} 頁`);
  console.log(`✅ 下載 PPT：${target.id}，${slides.size} 頁，${(buf.length / 1024 / 1024).toFixed(1)} MB`);
})().catch((e) => { console.error('❌', e.message); process.exit(1); });
