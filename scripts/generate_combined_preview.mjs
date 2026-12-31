// 将四张现有业务看板打包为一个可离线打开的综合预览。
import fs from 'node:fs/promises';
import path from 'node:path';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const { buildHtml: buildRevenueHtml } = require('./generators/generate_revenue_dashboard.js');
const { buildHtml: buildLaborCostHtml } = require('./generators/generate_labor_cost_dashboard.js');
const { buildProductivityHtml, buildNewcomerHtml } = require('./generators/generate_productivity_newcomer_dashboards.js');
const { buildDashboardComparisons } = require('../lib/dashboard_comparisons');
const root = fileURLToPath(new URL('..', import.meta.url));
const sourceDir = path.join(root, 'output');
const output = path.resolve(process.argv[2] || path.join(sourceDir, '湖南电销综合看板_预览.html'));
const publishedPath = process.argv[3];
const published = publishedPath ? JSON.parse((await fs.readFile(publishedPath,'utf8'))
  .match(/<script[^>]+type="application\/json"[^>]*>([^\r\n]+)<\/script>/)[1]) : null;

const definitions = [
  ['revenue', '创收分析', 'revenue_dashboard.html', payload => buildRevenueHtml(payload, undefined, undefined, { combinedPreview: true })],
  ['cost', '人力成本', 'labor_cost_dashboard.html', payload => buildLaborCostHtml(payload, { combinedPreview: true })],
  ['productivity', '产能分析', 'productivity_dashboard.html', payload => buildProductivityHtml(payload, { combinedPreview: true })],
  ['newcomer', '新人分析', 'newcomer_dashboard.html', payload => buildNewcomerHtml(payload, { combinedPreview: true })],
];
const assetTag = /<script\s+src=["']\.\/echarts\.min\.js["']\s*><\/script>/i;
const pages = await Promise.all(definitions.map(async ([id, label, filename, renderPreview]) => {
  const archivedPage = published?.pages.find(page=>page.id===id);
  if (published) assert.ok(archivedPage, '发布快照缺少页面：' + id);
  const html = archivedPage ? archivedPage.html : await fs.readFile(path.join(sourceDir, filename), 'utf8');
  const snapshot = html.match(/^\s*const (?:D|DATA)\s*=\s*(\{[^\r\n]+?\});/m);
  assert.ok(snapshot && (archivedPage ? html.includes('<!-- ECHARTS_ASSET -->') : assetTag.test(html)), '源看板缺少快照或图表组件：' + filename);
  const payload = JSON.parse(snapshot[1]);
  const { months, generatedAt } = payload;
  assert.ok(Array.isArray(months) && months.length && months.every(month => /^\d{4}-\d{2}$/.test(month)), filename);
  const previewHtml = archivedPage ? html : renderPreview(payload).replace(assetTag,'<!-- ECHARTS_ASSET -->');
  assert.ok(!/AI查询|AI数据分析师|\/api\/(?:ai|query)/.test(previewHtml), '预览包含 AI 入口：' + filename);
  return { id, label, months:[...new Set(months)].sort(), generatedAt, html:previewHtml, comparisons:buildDashboardComparisons(id,payload) };
}));
const chartLibrary = published?.chartLibrary ?? (await fs.readFile(path.join(sourceDir,'echarts.min.js'))).toString('base64');
const months = [...new Set(pages.flatMap(page=>page.months))].sort();
const defaultMonth = months.filter(month=>pages.every(page=>page.months.includes(month))).at(-1) || pages[0].months.at(-1);
// HTML 和 ECharts 各保存一份。转义尖括号以免内嵌快照提前结束 JSON 标签。
const packageData = JSON.stringify({ pages, months, defaultMonth, chartLibrary }).replace(/</g,'\\u003c');

const template = String.raw`<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>湖南电销综合看板</title>
<style>
  :root {
    color-scheme: light; --ink:#182b28; --muted:#556763; --line:#dbe3dc; --surface:#fffdf9;
    --background:#f4f6f2; --brand:#16483e; --strong:#11372f; --focus:#407962;
  }
  * { box-sizing:border-box; }
  body { margin:0; color:var(--ink); background:var(--background); font:14px/1.5 "Microsoft YaHei","PingFang SC",system-ui,sans-serif; }
  [hidden] { display:none !important; }
  button, select { font:inherit; }
  button { cursor:pointer; }
  button:focus-visible, select:focus-visible { outline:2px solid var(--focus); outline-offset:3px; }
  .container { width:min(1432px,calc(100% - 64px)); margin-inline:auto; }
  .masthead { background:#133c34; color:#fffefa; border-bottom:1px solid #2a5649; }
  .masthead-inner { display:flex; justify-content:space-between; align-items:center; gap:24px; padding:27px 0 24px; }
  h1 { font-size:clamp(24px,3.2vw,39px); line-height:1.2; margin:0; font-weight:750; letter-spacing:-.035em; }
  .project { margin:7px 0 0; color:#c8ddd2; font-size:13px; }
  .month-control { display:grid; gap:6px; flex:none; min-width:152px; }
  .month-control label { color:#d0e1d8; font-size:12px; }
  .month-control select { width:100%; padding:9px 33px 9px 12px; border:1px solid #cbdcd0; background:#f6faf6; border-radius:7px; color:var(--strong); font-weight:700; }
  .navigation { background:#fbfcf8; border-bottom:1px solid var(--line); }
  .tabs { display:flex; align-items:stretch; gap:6px; }
  .tab { appearance:none; background:transparent; border:0; border-bottom:3px solid transparent; border-radius:0; padding:13px 17px 10px;
    font-weight:650; color:var(--muted); white-space:nowrap; }
  .tab:hover { background:#eef3ee; color:var(--brand); }
  .tab[aria-selected="true"] { color:#153f34; border-bottom-color:#2f745e; background:#edf4ee; }
  .tab-month { display:block; margin-top:3px; color:#556763; font-size:11px; font-weight:550; white-space:nowrap; }
  .tab-month.missing { color:#8a4929; }
  .workspace { padding-top:19px; padding-bottom:32px; }
  .context { display:flex; flex-wrap:wrap; justify-content:space-between; align-items:center; gap:8px 24px; color:var(--muted); margin:0 0 13px; font-size:13px; }
  .context strong { color:var(--ink); font-weight:650; }
  .data-notices { margin:0 0 14px; padding:8px 12px 8px 31px; border:1px solid #eadbc5; border-radius:8px;
    background:#fff8ed; color:#704620; font-size:13px; }
  #view-frame { display:block; width:100%; height:310px; border:0; background:transparent; }
  .message { background:var(--surface); border:1px solid var(--line); border-radius:10px; padding:35px; min-height:135px; }
  .message h2 { margin:0 0 7px; font-size:21px; }
  .message p { margin:0 0 15px; color:var(--muted); }
  .message button { background:var(--brand); border:0; padding:8px 13px; color:#fff; border-radius:6px; }
  @media (max-width:680px) {
    .container { width:calc(100% - 28px); }
    .masthead-inner { padding:18px 0; gap:13px; align-items:end; }
    .month-control { min-width:103px; }
    .month-control select { padding:7px 7px; }
    .tabs { display:grid; grid-template-columns:repeat(4,minmax(0,1fr)); gap:0; }
    .tab { font-size:12px; padding:11px 3px 8px; white-space:normal; }
    .tab-month { font-size:10px; }
    .workspace { padding-top:12px; }
    .message { padding:22px; }
  }
</style>
</head>
<body>
<header class="masthead">
  <div class="container masthead-inner">
    <div><h1>湖南电销综合看板</h1><p class="project">湖南电销-账分</p></div>
    <div class="month-control"><label for="shared-month">统计月份</label><select id="shared-month"></select></div>
  </div>
</header>
<nav class="navigation" aria-label="看板导航"><div class="container tabs" id="tabs" role="tablist" aria-label="业务看板"></div></nav>
<main class="container workspace" id="view-panel" role="tabpanel">
  <div class="context"><strong id="month-scope"></strong><span id="source-time"></span></div>
  <ul class="data-notices" id="data-notices" aria-live="polite" hidden></ul>
  <div class="message" id="empty" role="status" hidden>
    <h2 id="empty-title"></h2><p id="empty-text"></p><button id="latest" type="button"></button>
  </div>
  <iframe id="view-frame" title="业务明细"></iframe>
</main>
<noscript><p class="container">请在启用 JavaScript 的浏览器中打开预览。</p></noscript>
<script id="preview-data" type="application/json">__PREVIEW_DATA__</script>
<script>
(() => {
  const {pages, months, defaultMonth, chartLibrary} = JSON.parse(document.getElementById('preview-data').textContent);
  const tabs = document.getElementById('tabs');
  const select = document.getElementById('shared-month');
  const panel = document.getElementById('view-panel');
  const frame = document.getElementById('view-frame');
  const empty = document.getElementById('empty');
  const latest = document.getElementById('latest');
  const notices = document.getElementById('data-notices');
  let active = Math.max(0, pages.findIndex(page => '#'+page.id === location.hash));
  let mounted = null;
  let mountId = 0;
  let ready = false;

  for (const month of months) select.add(new Option(month,month));
  select.value = defaultMonth;
  const buttons = pages.map((page,index) => {
    const button = document.createElement('button');
    button.type='button'; button.className='tab'; button.id='tab-'+page.id;
    button.setAttribute('role','tab'); button.setAttribute('aria-controls',panel.id);
    button.textContent=page.label;
    const coverage=document.createElement('span');
    coverage.className='tab-month';
    button.appendChild(coverage);
    button.addEventListener('click',()=>activate(index));
    button.addEventListener('keydown', event=>{
      let target;
      if(event.key==='ArrowLeft') target=(index-1+pages.length)%pages.length;
      if(event.key==='ArrowRight') target=(index+1)%pages.length;
      if(event.key==='Home') target=0;
      if(event.key==='End') target=pages.length-1;
      if(target!==undefined){ event.preventDefault(); activate(target); buttons[target].focus(); }
    });
    tabs.appendChild(button);
    return button;
  });

  function childBridge(id, initialMonth, comparisons) {
    const select = document.getElementById('monthSelect') || document.getElementById('month');
    const content = document.querySelector('.shell, .wrap') || document.body;
    const report = () => {
      const bounds=content.getBoundingClientRect();
      parent.postMessage({type:'dashboard-size',id,height:Math.ceil(bounds.bottom + window.scrollY + 2)},'*');
    };
    function showComparisons(month) {
      const entries=comparisons[month]?.indicators ?? [];
      for (const card of document.querySelectorAll('#kpis .kpi')) {
        const title=card.querySelector('.t, .kpi-title')?.textContent.trim();
        for (const line of card.querySelectorAll('.dashboard-comparison')) line.remove();
        for (const entry of entries.filter(entry=>entry.title===title)) {
          const line=document.createElement('p');
          line.className='dashboard-comparison '+entry.tone;
          line.textContent=entry.text;
          card.appendChild(line);
        }
      }
    }
    function showMonth(month) {
      if (select && select.value !== month && Array.from(select.options).some(option=>option.value===month)) {
        select.value=month;
        select.dispatchEvent(new Event('change',{bubbles:true}));
      }
      showComparisons(month);
      requestAnimationFrame(report);
    }
    window.addEventListener('message',event=>{
      const message=event.data;
      if(event.source===parent && message?.type==='dashboard-month' && message.id===id) showMonth(message.month);
    });
    document.addEventListener('dashboard-reveal', event => {
      if (!(event.target instanceof HTMLElement)) return;
      // 先同步新展开内容的高度，再让外层页面把该区域滚入视口。
      report();
      const bounds=event.target.getBoundingClientRect();
      parent.postMessage({type:'dashboard-reveal',id,top:bounds.top+window.scrollY,bottom:bounds.bottom+window.scrollY},'*');
    });
    new ResizeObserver(()=>requestAnimationFrame(report)).observe(content);
    showMonth(initialMonth);
    parent.postMessage({type:'dashboard-ready',id},'*');
  }

  const childStyles = '<style id="embedded-style">' +
    'html,body{background:transparent!important;min-height:0!important;overflow-x:hidden!important}' +
    '.shell,.wrap{width:100%!important;max-width:none!important;margin:0!important;padding:0!important}' +
    '.hero-top,.top>.row{display:none!important}' +
    '.hero,.top{background:transparent!important;box-shadow:none!important;border:0!important;padding:0!important;margin:0 0 14px!important}' +
    '.hero>.kpis,.top>.kpis{margin-top:0!important}' +
    '.panel,.kpi{box-shadow:none!important}' +
    'body,.wrap,.shell,.stack,.panel{min-width:0!important}' +
    '.dashboard-comparison{font:650 12px/1.45 "Microsoft YaHei","PingFang SC",sans-serif;color:#51635c;margin:0;padding:4px 7px;background:#edf2ee;border-radius:6px}' +
    '.dashboard-comparison.positive{color:#166244;background:#e7f3eb}' +
    '.dashboard-comparison.attention{color:#8d351b;background:#fae9df}' +
    '<'+'/style>';

  function mount(page,month) {
    ready=false; mounted=page.id; ++mountId;
    frame.style.height='310px';
    frame.title=page.label;
    const chartTag='<script src="data:application/javascript;base64,'+chartLibrary+'"><'+'/script>';
    const comparisonData=JSON.stringify(page.comparisons).replace(/</g,'\\u003c');
    const childScript='<script>('+childBridge.toString()+')('+mountId+','+JSON.stringify(month)+','+comparisonData+');<'+'/script>';
    frame.srcdoc=page.html
      .replace('<!-- ECHARTS_ASSET -->',()=>chartTag)
      .replace('</head>',()=>childStyles+'</head>')
      .replace('</body>',()=>childScript+'</body>');
  }
  function syncMonth() {
    frame.contentWindow?.postMessage({type:'dashboard-month',id:mountId,month:select.value},'*');
  }
  window.addEventListener('message',event=>{
    const message=event.data;
    if(event.source!==frame.contentWindow || message?.id!==mountId) return;
    if(message.type==='dashboard-ready') { ready=true; if(!frame.hidden) syncMonth(); }
    if(message.type==='dashboard-size' && !frame.hidden && Number.isFinite(message.height)) {
      const height=Math.max(250,Math.min(15000,message.height));
      if(frame.style.height!==height+'px') frame.style.height=height+'px';
    }
    if(message.type==='dashboard-reveal' && !frame.hidden && Number.isFinite(message.top) && Number.isFinite(message.bottom)) {
      const frameTop=frame.getBoundingClientRect().top;
      const top=frameTop+message.top, bottom=frameTop+message.bottom;
      const margin=12;
      const distance=top<margin ? top-margin : Math.max(0,bottom-window.innerHeight+margin);
      if(distance) window.scrollBy({top:distance,behavior:'smooth'});
    }
  });

  function render() {
    const page=pages[active], month=select.value;
    pages.forEach((entry,index)=>{
      const badge=buttons[index].querySelector('.tab-month');
      badge.textContent='截至 '+entry.months.at(-1);
      badge.classList.toggle('missing',!entry.months.includes(month));
      if (!entry.months.includes(month)) badge.title=month+' 暂无数据';
      else badge.removeAttribute('title');
    });
    document.getElementById('month-scope').textContent='数据覆盖 '+page.months[0]+' 至 '+page.months.at(-1);
    document.getElementById('source-time').textContent='快照生成于 '+page.generatedAt;
    notices.replaceChildren(...(page.comparisons[month]?.notices ?? []).map(text=>{
      const item=document.createElement('li'); item.textContent=text; return item;
    }));
    notices.hidden=notices.childElementCount===0;
    if(!page.months.includes(month)){
      frame.hidden=true; empty.hidden=false;
      document.getElementById('empty-title').textContent=page.label+'在 '+month+' 暂无数据';
      document.getElementById('empty-text').textContent=page.label+'数据截至 '+page.months.at(-1)+'，可切换到已有数据的月份。';
      latest.textContent='切换至 '+page.months.at(-1);
      return;
    }
    frame.hidden=false; empty.hidden=true;
    if(mounted!==page.id) mount(page,month);
    else if(ready) syncMonth();
  }
  function activate(index) {
    active=index;
    buttons.forEach((button,i)=>{
      button.setAttribute('aria-selected',String(i===index));
      button.tabIndex=i===index?0:-1;
    });
    panel.setAttribute('aria-labelledby',buttons[index].id);
    render();
  }
  select.addEventListener('change',render);
  latest.addEventListener('click',()=>{select.value=pages[active].months.at(-1);render();});
  activate(active);
})();
</script>
</body>
</html>`;

await fs.mkdir(path.dirname(output),{recursive:true});
await fs.writeFile(output,template.replace('__PREVIEW_DATA__',()=>packageData),'utf8');
console.log(JSON.stringify({output,pages:pages.map(({label,months})=>[label,months.at(-1)]),defaultMonth,bytes:(await fs.stat(output)).size}));
