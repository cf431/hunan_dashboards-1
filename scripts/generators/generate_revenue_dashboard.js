const fs = require('fs');
const path = require('path');
const mysql = require('mysql2/promise');
const { loadDbConfig } = require('../../lib/dashboard_db_config');
const { ytdAchievement, revenueBandTrend, AMOUNT_BANDS, ratio, numberOrNull } = require('../../lib/dashboard_metric_rules');
const { latestDraftOrder, fetchActualAttendanceLabor, fetchActualDraftGroups, summarizeAttendance } = require('../../lib/dashboard_labor_scope');

const ROOT_DIR = path.resolve(__dirname, '..', '..');
const OUTPUT_DIR = path.join(ROOT_DIR, 'output');
const DOC_PATH = path.join(ROOT_DIR, 'docs', '创收分析标准文档.md');
const HTML_PATH = path.join(OUTPUT_DIR, 'revenue_dashboard.html');
const ECHARTS_SRC = path.join(ROOT_DIR, 'node_modules', 'echarts', 'dist', 'echarts.min.js');
const ECHARTS_OUT = path.join(OUTPUT_DIR, 'echarts.min.js');
const BIZ_TYPE = '湖南电销-账分';
const BIZ_TYPE_HEX = 'E6B996E58D97E794B5E994802DE8B4A6E58886';
const AMOUNT_RANGE_ORDER = ['2万以上', '5千-2万', '5千以内'];

function parseNumber(value) {
  const num = Number(value);
  return Number.isFinite(num) ? num : 0;
}

function daysInMonth(month) {
  const [year, mon] = month.split('-').map(Number);
  return new Date(year, mon, 0).getDate();
}

function ensureOutputAssets() {
  fs.mkdirSync(OUTPUT_DIR, { recursive: true });
  fs.copyFileSync(ECHARTS_SRC, ECHARTS_OUT);
}

function selectManagerRow(rows) {
  return [...rows].sort((a, b) => {
    const actualScoreA = a.actu_per === '实际' ? 1 : 0;
    const actualScoreB = b.actu_per === '实际' ? 1 : 0;
    if (actualScoreA !== actualScoreB) {
      return actualScoreB - actualScoreA;
    }
    const updateA = new Date(a.updateDate || a.creatDate || 0).getTime();
    const updateB = new Date(b.updateDate || b.creatDate || 0).getTime();
    return updateB - updateA;
  })[0];
}

function formatMoney(value) {
  return value == null ? '待补数据' : Number(value).toFixed(2);
}

function applyLaborScope(monthData, month, scope) {
  const days = daysInMonth(month);
  const kpis = monthData.kpis;
  kpis.daysInMonth = days;
  kpis.totalWorkingDays = scope.totalDays;
  kpis.avgLabor = scope.totalDays / days;
  kpis.frontlineAvgLabor = scope.frontlineDays / days;
  kpis.perCapitaRevenue = ratio(kpis.actualRevenue, kpis.avgLabor);
  for (const group of monthData.groups) {
    group.workingDays = scope.groups.get(group.group) ?? 0;
    group.avgLabor = group.workingDays / days;
    group.perCapitaRevenue = ratio(group.revenue, group.avgLabor);
  }
}

function buildClawbackTrend(rows) {
  return rows.map(row => {
    const amount = numberOrNull(row.clawback);
    const netRevenue = numberOrNull(row.netRevenue);
    return {
      month: row.businessMonth,
      amount,
      netRevenue,
      share: amount !== null && netRevenue !== null && netRevenue !== 0 ? amount / netRevenue : null,
    };
  });
}

async function fetchClawbackTrend(conn) {
  const [columns] = await conn.query(`
    SELECT LOWER(COLUMN_NAME) AS name
    FROM information_schema.COLUMNS
    WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME='dwa_gz_hndx_revenue_generation_all'
  `);
  const fields = new Set(columns.map(row => row.name));
  if (!fields.has('businessdate') || !fields.has('revenue_generation')) {
    console.warn('创收：提前结清源表或字段未取得，扣回趋势待补。');
    return [];
  }
  const filters = [];
  const params = [];
  if (fields.has('businesstype')) {
    filters.push('HEX(businesstype)=?');
    params.push(BIZ_TYPE_HEX);
  }
  if (fields.has('actu_per')) filters.push("actu_per='实际'");
  const [rows] = await conn.query(`
    SELECT LEFT(CAST(businessdate AS CHAR), 7) AS businessMonth,
           -SUM(CASE WHEN revenue_generation < 0 THEN revenue_generation ELSE 0 END) AS clawback,
           SUM(revenue_generation) AS netRevenue
    FROM dwa_gz_hndx_revenue_generation_all
    WHERE CAST(businessdate AS CHAR) REGEXP '^[0-9]{4}-[0-9]{2}'${filters.length ? ' AND ' + filters.join(' AND ') : ''}
    GROUP BY businessMonth
    ORDER BY businessMonth
  `, params);
  return buildClawbackTrend(rows);
}

function buildHtml(payload, managers, structures, { combinedPreview = false } = {}) {
  const managerMetrics = managers || new Map(payload.trend.map(row => [row.month, row]));
  const structureByMonth = structures || new Map(Object.entries(payload.monthly).map(([month, row]) => [month, row.structure]));
  payload.bandLabels = AMOUNT_BANDS.map(band => band.label);
  for (const month of payload.months) {
    const row = payload.monthly[month];
    if (managers || !Object.hasOwn(row.kpis, 'ytdAchievement')) row.kpis.ytdAchievement = ytdAchievement(month, managerMetrics);
    if (structures || !row.bandTrend) row.bandTrend = revenueBandTrend(month, structureByMonth);
  }
  return `<!DOCTYPE html>
<html lang="zh-CN">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>湖南电销创收分析看板</title>
  <script src="./echarts.min.js"></script>
  <style>
    :root {
      --bg: #f5efe5;
      --panel: rgba(255, 251, 245, 0.92);
      --panel-strong: #fffaf2;
      --line: rgba(110, 79, 46, 0.16);
      --text: #2b2118;
      --muted: #74614e;
      --accent: #b65a2a;
      --accent-deep: #7d3413;
      --accent-soft: #f4d4b3;
      --good: #1f7a4f;
      --warn: #d98b19;
      --shadow: 0 24px 60px rgba(78, 50, 24, 0.12);
      --radius: 24px;
    }

    * { box-sizing: border-box; }

    body {
      margin: 0;
      font-family: "Microsoft YaHei", "PingFang SC", sans-serif;
      color: var(--text);
      background:
        radial-gradient(circle at top left, rgba(182, 90, 42, 0.22), transparent 30%),
        radial-gradient(circle at top right, rgba(217, 139, 25, 0.18), transparent 28%),
        linear-gradient(160deg, #f7f2e8 0%, #efe4d4 100%);
      min-height: 100vh;
    }

    .shell {
      width: min(1440px, calc(100vw - 32px));
      margin: 24px auto 40px;
      display: grid;
      gap: 20px;
    }

    .hero, .panel {
      background: var(--panel);
      border: 1px solid var(--line);
      border-radius: var(--radius);
      box-shadow: var(--shadow);
      backdrop-filter: blur(14px);
    }

    .hero {
      padding: 28px 30px;
      display: grid;
      gap: 22px;
      overflow: hidden;
      position: relative;
    }

    .hero::after {
      content: "";
      position: absolute;
      inset: auto -80px -100px auto;
      width: 260px;
      height: 260px;
      border-radius: 50%;
      background: radial-gradient(circle, rgba(182, 90, 42, 0.18), transparent 70%);
    }

    .hero-top {
      display: flex;
      justify-content: space-between;
      gap: 24px;
      align-items: flex-start;
      flex-wrap: wrap;
    }

    .eyebrow {
      display: inline-flex;
      align-items: center;
      gap: 8px;
      padding: 8px 12px;
      border-radius: 999px;
      background: rgba(182, 90, 42, 0.09);
      color: var(--accent-deep);
      font-size: 13px;
      font-weight: 700;
      letter-spacing: 0.08em;
    }

    h1 {
      margin: 12px 0 8px;
      font-size: clamp(28px, 4vw, 46px);
      line-height: 1.05;
    }

    .subtitle {
      margin: 0;
      color: var(--muted);
      max-width: 760px;
      line-height: 1.6;
      font-size: 15px;
    }

    .control-card {
      min-width: 260px;
      background: var(--panel-strong);
      border: 1px solid var(--line);
      border-radius: 20px;
      padding: 18px;
      display: grid;
      gap: 12px;
      position: relative;
      z-index: 1;
    }

    .label {
      color: var(--muted);
      font-size: 12px;
      font-weight: 700;
      letter-spacing: 0.08em;
      text-transform: uppercase;
    }

    select {
      width: 100%;
      border: 1px solid rgba(125, 52, 19, 0.2);
      background: white;
      color: var(--text);
      border-radius: 14px;
      padding: 12px 14px;
      font-size: 15px;
      font-weight: 700;
      outline: none;
    }

    .meta {
      color: var(--muted);
      font-size: 13px;
      line-height: 1.5;
    }

    .kpis {
      display: grid;
      grid-template-columns: repeat(4, minmax(0, 1fr));
      gap: 14px;
    }

    .kpi {
      background: linear-gradient(180deg, rgba(255,255,255,0.82), rgba(255,250,242,0.96));
      border: 1px solid var(--line);
      border-radius: 20px;
      padding: 18px;
      display: grid;
      gap: 10px;
      min-height: 120px;
      transform: translateY(16px);
      opacity: 0;
      animation: rise 0.55s ease forwards;
    }

    .kpi:nth-child(2) { animation-delay: 0.05s; }
    .kpi:nth-child(3) { animation-delay: 0.1s; }
    .kpi:nth-child(4) { animation-delay: 0.15s; }
    .kpi:nth-child(5) { animation-delay: 0.2s; }
    .kpi:nth-child(6) { animation-delay: 0.25s; }

    .kpi-title {
      color: var(--muted);
      font-size: 13px;
      font-weight: 700;
    }

    .kpi-value {
      font-size: clamp(24px, 3vw, 34px);
      font-weight: 800;
      letter-spacing: -0.02em;
    }

    .kpi-foot {
      font-size: 13px;
      color: var(--muted);
    }

    .board {
      display: grid;
      grid-template-columns: 1.35fr 1fr;
      gap: 20px;
    }

    .stack {
      display: grid;
      gap: 20px;
    }

    .panel {
      padding: 20px;
    }

    .panel-head {
      display: flex;
      align-items: flex-end;
      justify-content: space-between;
      gap: 16px;
      margin-bottom: 14px;
      flex-wrap: wrap;
    }

    .panel-title {
      margin: 0;
      font-size: 20px;
    }

    .panel-subtitle {
      margin: 6px 0 0;
      font-size: 13px;
      color: var(--muted);
    }

    .chart {
      width: 100%;
      height: 360px;
    }

    .chart.tall {
      height: 420px;
    }

    .table-wrap {
      overflow: auto;
      border: 1px solid var(--line);
      border-radius: 18px;
      background: rgba(255,255,255,0.72);
    }

    table {
      width: 100%;
      border-collapse: collapse;
      font-size: 14px;
    }

    thead {
      background: rgba(244, 212, 179, 0.4);
    }

    th, td {
      padding: 12px 14px;
      text-align: left;
      border-bottom: 1px solid var(--line);
      white-space: nowrap;
    }

    tbody tr:last-child td {
      border-bottom: none;
    }

    tbody tr.total {
      background: rgba(182, 90, 42, 0.07);
      font-weight: 800;
    }

    .pill-row {
      display: flex;
      gap: 10px;
      flex-wrap: wrap;
      margin-top: 8px;
    }

    .pill {
      padding: 9px 12px;
      border-radius: 999px;
      background: rgba(255,255,255,0.8);
      border: 1px solid var(--line);
      color: var(--muted);
      font-size: 13px;
    }

    .pill strong {
      color: var(--text);
    }

    @keyframes rise {
      to {
        transform: translateY(0);
        opacity: 1;
      }
    }

    @media (max-width: 1180px) {
      .kpis { grid-template-columns: repeat(3, minmax(0, 1fr)); }
      .board { grid-template-columns: 1fr; }
    }

    @media (max-width: 720px) {
      .shell { width: min(100vw - 16px, 100%); margin: 16px auto 28px; }
      .hero, .panel { border-radius: 20px; }
      .hero { padding: 22px 18px; }
      .panel { padding: 18px; }
      .kpis { grid-template-columns: repeat(2, minmax(0, 1fr)); }
      .chart, .chart.tall { height: 300px; }
    }
  </style>
</head>
<body>
  <div class="shell">
    <section class="hero">
      <div class="hero-top">
        <div>
          <div class="eyebrow">湖南电销-账分 · 创收分析</div>
          <h1>创收分析完整看板</h1>
        </div>
        <div class="control-card">
          <div>
            <div class="label">月份切片器</div>
            <select id="monthSelect"></select>
          </div>
          <div class="meta" id="dataMeta"></div>
        </div>
      </div>
      <div class="kpis" id="kpis"></div>
    </section>

    <section class="board">
      <div class="stack">
        <article class="panel">
          <div class="panel-head">
            <div>
              <h2 class="panel-title">月度营收趋势</h2>
              <p class="panel-subtitle">横向观察实际营收、目标营收与达成率走势</p>
            </div>
          </div>
          <div id="trendChart" class="chart"></div>
        </article>
        <article class="panel">
          <div class="panel-head"><h2 class="panel-title">提前结清扣回创收趋势</h2></div>
          <div id="clawbackChart" class="chart"></div>
        </article>

        <article class="panel">
          <div class="panel-head">
            <div>
              <h2 class="panel-title">不同结算创收权重近12个月趋势</h2>
              ${combinedPreview ? '' : '<p class="panel-subtitle">按金额档位展示创收占比</p>'}
            </div>
          </div>
          <div id="mixChart" class="chart"></div>
          <div class="table-wrap" style="margin-top: 16px;">
            <table>
              <thead>
                <tr>
                  <th>客户类型</th>
                  <th>金额档次</th>
                  <th>创收</th>
                  <th>占比</th>
                </tr>
              </thead>
              <tbody id="mixTableBody"></tbody>
            </table>
          </div>
        </article>
      </div>

      <div class="stack">
        <article class="panel">
          <div class="panel-head">
            <div>
            <h2 class="panel-title">小组人均创收效率</h2>
              <p class="panel-subtitle">按小组有效人力计算人均创收</p>
            </div>
          </div>
          <div id="efficiencyChart" class="chart"></div>
          <div class="table-wrap" style="margin-top: 16px;">
            <table>
              <thead>
                <tr>
                  <th>小组</th>
                  <th>小组创收</th>
                  <th>占比</th>
                  <th>FTE人力</th>
                  <th>有效人力</th>
                  <th>人均创收</th>
                </tr>
              </thead>
              <tbody id="groupTableBody"></tbody>
            </table>
          </div>
        </article>
      </div>
    </section>
  </div>

  <script>
    const DATA = ${JSON.stringify(payload)};
    const combinedPreview = ${combinedPreview};
    const money = new Intl.NumberFormat('zh-CN', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
    const pct = new Intl.NumberFormat('zh-CN', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
    const integer = new Intl.NumberFormat('zh-CN', { maximumFractionDigits: 0 });

    const charts = {
      trend: echarts.init(document.getElementById('trendChart')),
      clawback: echarts.init(document.getElementById('clawbackChart')),
      mix: echarts.init(document.getElementById('mixChart')),
      efficiency: echarts.init(document.getElementById('efficiencyChart')),
    };

    function moneyText(value) { return money.format(value) + ' 元'; }
    function laborText(value) { return money.format(value) + ' 人天'; }
    function avgLaborText(value) { return value == null ? '待补数据' : money.format(value) + ' 人'; }
    function perCapitaText(value) { return value == null ? '待补数据' : money.format(value) + ' 元/人'; }
    function wanText(value, unit = '万元') { return value == null ? '待补数据' : money.format(value / 10000) + ' ' + unit; }
    function percentText(value) { return pct.format(value) + '%'; }

    function kpiCard(title, value, foot) {
      return '<div class="kpi"><div class="kpi-title">' + title + '</div><div class="kpi-value">' + value + '</div>' +
        (foot ? '<div class="kpi-foot">' + foot + '</div>' : '') + '</div>';
    }

    function renderMixTable(rows, totalRevenue) {
      const tbody = document.getElementById('mixTableBody');
      tbody.innerHTML = rows.map(row => {
        const share = totalRevenue ? (row.revenue / totalRevenue * 100) : 0;
        return '<tr>' +
          '<td>' + row.customerType + '</td>' +
          '<td>' + row.amountRange + '</td>' +
          '<td>' + moneyText(row.revenue) + '</td>' +
          '<td>' + percentText(share) + '</td>' +
        '</tr>';
      }).join('') + '<tr class="total"><td colspan="2">合计</td><td>' + moneyText(totalRevenue) + '</td><td>100.00%</td></tr>';
    }

    function renderGroupTable(groups) {
      const tbody = document.getElementById('groupTableBody');
      tbody.innerHTML = groups.map(row => '<tr>' +
          '<td>' + row.group + '</td>' +
          '<td>' + moneyText(row.revenue) + '</td>' +
          '<td>' + percentText(row.share * 100) + '</td>' +
          '<td>' + laborText(row.workingDays) + '</td>' +
          '<td>' + avgLaborText(row.avgLabor) + '</td>' +
          '<td>' + perCapitaText(row.perCapitaRevenue) + '</td>' +
        '</tr>').join('');
    }

    function renderTrendChart(data, selectedMonth) {
      charts.trend.setOption({
        animationDuration: 500,
        grid: { left: 60, right: 30, top: 50, bottom: 55 },
        tooltip: { trigger: 'axis' },
        legend: { top: 8, textStyle: { color: '#74614e' } },
        xAxis: {
          type: 'category',
          data: data.months,
          axisLine: { lineStyle: { color: 'rgba(110,79,46,0.25)' } },
          axisLabel: {
            color: params => params === selectedMonth ? '#7d3413' : '#74614e',
            fontWeight: params => params === selectedMonth ? 800 : 500,
          }
        },
        yAxis: [
          {
            type: 'value',
            name: '营收(元)',
            axisLabel: { color: '#74614e', formatter: value => integer.format(value / 10000) + '万' },
            splitLine: { lineStyle: { color: 'rgba(110,79,46,0.12)' } }
          },
          {
            type: 'value',
            name: '达成率',
            axisLabel: { color: '#74614e', formatter: value => value + '%' },
            splitLine: { show: false }
          }
        ],
        series: [
          {
            name: '实际营收',
            type: 'bar',
            data: data.trend.map(item => combinedPreview && item.month === selectedMonth
              ? { value: item.actualRevenue, itemStyle: { color: '#b65a2a' } }
              : item.actualRevenue),
            itemStyle: {
              borderRadius: [8, 8, 0, 0],
              color: combinedPreview ? '#e6b583' : params => data.months[params.dataIndex] === selectedMonth ? '#b65a2a' : '#e6b583'
            }
          },
          {
            name: '目标营收',
            type: 'line',
            smooth: true,
            data: data.trend.map(item => item.targetRevenue),
            symbolSize: 8,
            lineStyle: { width: 3, color: '#7d3413' },
            itemStyle: { color: '#7d3413' }
          },
          {
            name: '达成率',
            type: 'line',
            smooth: true,
            yAxisIndex: 1,
            data: data.trend.map(item => +(item.achievementRate * 100).toFixed(2)),
            symbolSize: 7,
            lineStyle: { width: 2, type: 'dashed', color: '#1f7a4f' },
            itemStyle: { color: '#1f7a4f' }
          }
        ]
      });
    }

    function recentClawbackRows(rows, selectedMonth) {
      const [year, month] = selectedMonth.split('-').map(Number);
      const byMonth = new Map(rows.map(row => [row.month, row]));
      // 以所选月为终点，保留缺数月份，让折线自然断开。
      return Array.from({ length: 12 }, (_, index) => {
        const period = new Date(Date.UTC(year, month - 12 + index, 1)).toISOString().slice(0, 7);
        return byMonth.get(period) || { month: period, amount: null, share: null };
      });
    }

    function renderClawbackChart(rows) {
      charts.clawback.setOption({
        color: ['#b87534', '#4b846f'],
        title: { show: !rows.some(row => Number.isFinite(row.amount) || Number.isFinite(row.share)),
          text: '待刷新提前结清创收数据', left: 'center', top: 'middle', textStyle: { fontSize: 14 } },
        tooltip: { trigger: 'axis' },
        legend: { top: 0 },
        grid: { left: 80, right: 65, bottom: 52, top: 55 },
        xAxis: { type: 'category', data: rows.map(row => row.month), axisLabel: { rotate: 22 } },
        yAxis: [
          { type: 'value', name: '元', axisLabel: { formatter: value => money.format(value) } },
          { type: 'value', name: '占比', axisLabel: { formatter: value => percentText(value * 100) } },
        ],
        series: [
          { name: '提前结清扣回创收', type: 'line', connectNulls: false,
            data: rows.map(row => row.amount), tooltip: { valueFormatter: value => Number.isFinite(value) ? moneyText(value) : '待补数据' } },
          { name: '提前结清扣回创收占比', type: 'line', yAxisIndex: 1, connectNulls: false,
            data: rows.map(row => row.share), tooltip: { valueFormatter: value => Number.isFinite(value) ? percentText(value * 100) : '待补数据' } },
        ],
      });
    }

    function renderMixChart(rows, labels) {
      charts.mix.setOption({
        color: ['#c17c37', '#2e765f', '#8e536e'],
        tooltip: { trigger: 'axis', valueFormatter: value => Number.isFinite(value) ? percentText(value * 100) : '待补数据' },
        legend: { top: 0 },
        grid: { left: 55, right: 18, top: 42, bottom: 42 },
        xAxis: { type: 'category', data: rows.map(row => row.month), axisLabel: { rotate: 25 } },
        yAxis: { type: 'value', axisLabel: { formatter: value => percentText(value * 100) } },
        series: labels.map((name, index) => ({
          name, type: 'line', connectNulls: false, data: rows.map(row => row.weights[index])
        })),
      });
    }

    function renderEfficiencyChart(groups) {
      charts.efficiency.setOption({
        animationDuration: 500,
        tooltip: { trigger: 'axis', axisPointer: { type: 'shadow' } },
        grid: { left: 18, right: 20, top: 16, bottom: 46, containLabel: true },
        xAxis: {
          type: 'category',
          data: groups.map(item => item.group),
          axisLabel: { color: '#74614e', rotate: 20 },
          axisLine: { lineStyle: { color: 'rgba(110,79,46,0.25)' } }
        },
        yAxis: {
          type: 'value',
          axisLabel: { color: '#74614e', formatter: value => integer.format(value / 1000) + 'k' },
          splitLine: { lineStyle: { color: 'rgba(110,79,46,0.12)' } }
        },
        series: [{
          type: 'bar',
          data: groups.map(item => item.perCapitaRevenue),
          barWidth: 28,
          itemStyle: {
            color: new echarts.graphic.LinearGradient(0, 0, 0, 1, [
              { offset: 0, color: combinedPreview ? '#b65a2a' : '#1f7a4f' },
              { offset: 1, color: combinedPreview ? '#e6b583' : '#93d1ad' }
            ]),
            borderRadius: [10, 10, 0, 0]
          },
          label: {
            show: true,
            position: 'top',
            color: combinedPreview ? '#7d3413' : '#1f7a4f',
            formatter: params => integer.format(params.value)
          }
        }]
      });
    }

    function bootstrap() {
      const data = DATA;
      const monthSelect = document.getElementById('monthSelect');
      monthSelect.innerHTML = data.months.map(month => '<option value="' + month + '">' + month + '</option>').join('');
      monthSelect.value = data.defaultMonth;

      function render(month) {
        const monthData = data.monthly[month];
        const kpis = document.getElementById('kpis');
        kpis.innerHTML = [
          kpiCard('项目月度收入', combinedPreview ? wanText(monthData.kpis.actualRevenue) : moneyText(monthData.kpis.actualRevenue),
            combinedPreview ? '' : '创收表校验口径：' + moneyText(monthData.kpis.revenueGenerationTotal)),
          kpiCard('目标营收', combinedPreview ? wanText(monthData.kpis.targetRevenue) : moneyText(monthData.kpis.targetRevenue),
            combinedPreview ? '' : '来自经理绩效表'),
          kpiCard('营收达成率', percentText(monthData.kpis.achievementRate * 100), combinedPreview ? '' : '仅使用 actu_per = 实际'),
          combinedPreview ? '' : kpiCard('序时创收达成率', monthData.kpis.ytdAchievement === null ? '待补数据' : percentText(monthData.kpis.ytdAchievement * 100), '年初至当月实际营收 ÷ 同期目标营收'),
          kpiCard('FTE人力', laborText(monthData.kpis.totalWorkingDays), combinedPreview ? '' : '整体考勤有效人天'),
          kpiCard('整体有效人力', avgLaborText(monthData.kpis.avgLabor), (combinedPreview ? 'FTE人力' : '整体有效人天') + ' / ' + monthData.kpis.daysInMonth + ' 天'),
          kpiCard('一线有效人力', avgLaborText(monthData.kpis.frontlineAvgLabor), (combinedPreview ? '一线FTE人力' : '一线有效人天') + ' / ' + monthData.kpis.daysInMonth + ' 天'),
          kpiCard('整体人均创收', combinedPreview ? wanText(monthData.kpis.perCapitaRevenue, '万元/人') : perCapitaText(monthData.kpis.perCapitaRevenue),
            '项目月度收入 / 整体有效人力')
        ].join('');

        document.getElementById('dataMeta').innerHTML = '数据生成时间：' + data.generatedAt + '<br>默认展示月份：' + data.defaultMonth + '<br>完整口径月份：' + data.months[0] + ' 至 ' + data.months[data.months.length - 1];

        renderTrendChart(data, month);
        if (combinedPreview) renderClawbackChart(recentClawbackRows(data.clawbackTrend || [], month));
        renderMixChart(monthData.bandTrend, data.bandLabels);
        renderEfficiencyChart(monthData.groups);
        renderMixTable(monthData.structure, monthData.kpis.revenueGenerationTotal);
        renderGroupTable(monthData.groups);
      }

      monthSelect.addEventListener('change', event => render(event.target.value));
      if (!combinedPreview) renderClawbackChart(data.clawbackTrend || []);
      render(data.defaultMonth);
      window.addEventListener('resize', () => Object.values(charts).forEach(chart => chart.resize()));
    }

    bootstrap();
  </script>
</body>
</html>`;
}

function buildMarkdown(payload) {
  const sampleMonth = payload.months.includes('2025-12')
    ? '2025-12'
    : payload.defaultMonth;
  const sample = payload.monthly[sampleMonth];

  return `# 创收分析标准文档

## 文档信息
| 项目 | 内容 |
|------|------|
| 版本 | V1.1 |
| 更新日期 | ${new Date().toLocaleDateString('zh-CN')} |
| 适用项目 | ${payload.bizType} |
| 生成脚本 | \`scripts/generators/generate_revenue_dashboard.js\` |
| HTML 报告 | \`output/revenue_dashboard.html\` |

---

## 一、关键指标
| 指标名称 | 公式 | 说明 |
|---------|------|------|
| 月度实际营收 | \`actu_revenue\` | 来自经理绩效表的实际营收 |
| 月度目标营收 | \`target_revenue\` | 来自经理绩效表的目标营收 |
| 营收达成率 | \`revenue_achievement_rate\` | 经理绩效表原始指标 |
| 序时创收达成率 | 年初至当月实际营收合计 ÷ 同期目标营收合计 | 经理绩效表月度数据 |
| 创收汇总 | \`sum(revenue_generation)\` | 创收明细按项目名单过滤后的汇总 |
| 提前结清扣回创收 | 同月负值合计取相反数 | dwa_gz_hndx_revenue_generation_all |
| 提前结清扣回创收占比 | 当月扣回金额 ÷ 同表当月创收净额 | 以 businessdate 归月，净额为零时留空 |
| FTE人力 | 整体考勤有效人天合计 | 单位人天 |
| 整体有效人力 | 整体考勤有效人天 ÷ 当月自然天数 | 与成本页共用考勤口径 |
| 一线有效人力 | 一线考勤有效人天 ÷ 当月自然天数 | 与成本页共用一线岗位 |
| 整体人均创收 | 月度实际营收 ÷ 整体有效人力 | 单位元/人 |
| 小组创收权重 | \`小组创收 / 项目创收汇总\` | 小组创收相对项目总创收的占比 |

---

## 二、指标口径与计算公式
### 1. 营收达成
\`\`\`
月度实际营收 = actu_revenue
月度目标营收 = target_revenue
营收达成率 = revenue_achievement_rate
\`\`\`
数据来源：\`ods_gz_hnzf_manager_performance\`

### 2. 创收结构
\`\`\`
创收汇总 = sum(revenue_generation)
客户类型 = new_oldEmployee
金额档次 = amountRange
\`\`\`
- 客户类型展示为“新客户 / 老客户 / 未分类”。
- 金额档次固定排序为：${AMOUNT_RANGE_ORDER.join('、')}。
- 结构表按客户类型与金额档次汇总。金额档位权重趋势合并客户类型。

### 3. 日均有效人力与人均创收
\`\`\`
整体有效人力 = sum(考勤 effective_labor) / 当月自然天数
一线有效人力 = sum(一线考勤 effective_labor) / 当月自然天数
整体人均创收 = 月度实际营收 / 整体有效人力
小组有效人力 = sum(该组考勤 effective_labor) / 当月自然天数
小组人均创收 = 小组创收 / 小组有效人力
\`\`\`

### 4. 小组创收权重
\`\`\`
小组创收权重 = 小组创收 / 项目创收汇总
\`\`\`

---

## 三、数据来源汇总
| 数据表 | 用途 |
|-------|------|
| \`ods_gz_hnzf_manager_performance\` | 实际营收、目标营收、达成率 |
| \`dwa_gz_hndx_revenue_generation_area\` | 创收明细、客户类型、金额档次 |
| \`ods_gz_hnzf_draft_data_alldata\` | 项目底稿名单、小组归属、去重 roster |
| \`ods_gz_hr_attendance\` | effective_labor 有效人天、考勤岗位 |

---

## 四、筛选与去重逻辑
- 业务类型固定为 \`${payload.bizType}\`。
- 经理绩效、底稿与考勤仅使用 \`actu_per = 实际\`。
- 经理绩效表按 \`businessdate\` 取最新一条“实际”记录。
- 底稿表按 \`businessdate + username\` 去重，作为项目名单与小组归属口径。
- 创收明细通过“实际底稿名单”关联过滤，避免历史月份 \`businesstype\` 缺失带来的遗漏。
- 考勤按 \`businessdate + username\` 取最大 effective_labor 和岗位。整体保留全部项目实际考勤，一线按考勤岗位筛选。
- 小组创收及小组考勤均使用同月最新实际底稿的非空小组。未匹配小组的考勤纳入整体。

---

## 五、样例月份（${sampleMonth}）
| 指标 | 值 |
|------|------|
| 月度实际营收 | ${formatMoney(sample.kpis.actualRevenue)} |
| 月度目标营收 | ${formatMoney(sample.kpis.targetRevenue)} |
| 营收达成率 | ${(sample.kpis.achievementRate * 100).toFixed(2)}% |
| 创收汇总 | ${formatMoney(sample.kpis.revenueGenerationTotal)} |
| FTE人力（人天） | ${formatMoney(sample.kpis.totalWorkingDays)} |
| 整体有效人力 | ${formatMoney(sample.kpis.avgLabor)} |
| 一线有效人力 | ${formatMoney(sample.kpis.frontlineAvgLabor)} |
| 人均创收 | ${formatMoney(sample.kpis.perCapitaRevenue)} |

---

## 六、输出物
- \`output/revenue_dashboard.html\`：创收分析看板。
- \`docs/创收分析标准文档.md\`：当前标准文档。
- \`scripts/generators/generate_revenue_dashboard.js\`：重新生成 HTML 与标准文档的脚本。
`;
}

async function main() {
  const conn = await mysql.createConnection(loadDbConfig());

  try {
    ensureOutputAssets();
    const [managerRows] = await conn.query(`
      SELECT businessdate, revenue AS actu_revenue, target_revenue, revenue_achievement_rate, actu_per, creatDate, updateDate
      FROM ods_gz_hnzf_manager_performance
      WHERE HEX(businesstype) = ?
        AND actu_per = '实际'
      ORDER BY businessdate ASC
    `, [BIZ_TYPE_HEX]);

    const [revenueRows] = await conn.query(`
      WITH actual_roster AS (
        SELECT businessdate, username
        FROM ods_gz_hnzf_draft_data_alldata
        WHERE HEX(businesstype) = ?
          AND actu_per = '实际'
        GROUP BY businessdate, username
      )
      SELECT r.businessdate, r.new_oldEmployee, r.amountRange, SUM(r.revenue_generation) AS revenue_generation
      FROM dwa_gz_hndx_revenue_generation_area r
      JOIN actual_roster a
        ON r.businessdate = a.businessdate
       AND r.username = a.username
      GROUP BY businessdate, new_oldEmployee, amountRange
      ORDER BY businessdate ASC
    `, [BIZ_TYPE_HEX]);

    const [groupRevenueRows] = await conn.query(`
      WITH ranked AS (
        SELECT businessdate, username, grouptype,
               ROW_NUMBER() OVER (PARTITION BY businessdate, username ORDER BY ${latestDraftOrder}) AS rn
        FROM ods_gz_hnzf_draft_data_alldata WHERE HEX(businesstype)=? AND actu_per='实际'
      )
      SELECT r.businessdate, d.grouptype, SUM(r.revenue_generation) AS group_revenue
      FROM dwa_gz_hndx_revenue_generation_area r
      JOIN (SELECT businessdate, username, grouptype FROM ranked WHERE rn=1 AND grouptype IS NOT NULL AND grouptype <> '') d
        ON r.businessdate=d.businessdate AND r.username=d.username
      GROUP BY r.businessdate,d.grouptype ORDER BY r.businessdate,group_revenue DESC
    `, [BIZ_TYPE_HEX]);
    const attendanceRows = await fetchActualAttendanceLabor(conn, BIZ_TYPE_HEX);
    const draftGroups = await fetchActualDraftGroups(conn, BIZ_TYPE_HEX);

    const managerByMonth = new Map();
    for (const row of managerRows) {
      const month = row.businessdate;
      if (!managerByMonth.has(month)) {
        managerByMonth.set(month, []);
      }
      managerByMonth.get(month).push(row);
    }

    const selectedManagerByMonth = new Map(
      [...managerByMonth.entries()].map(([month, rows]) => [month, selectManagerRow(rows)])
    );

    const revenueByMonth = new Map();
    for (const row of revenueRows) {
      const month = row.businessdate;
      if (!revenueByMonth.has(month)) {
        revenueByMonth.set(month, []);
      }
      revenueByMonth.get(month).push({
        customerType: row.new_oldEmployee || '未分类',
        amountRange: row.amountRange || '未分类',
        revenue: parseNumber(row.revenue_generation),
      });
    }

    const groupRevenueByMonth = new Map();
    for (const row of groupRevenueRows) {
      const month = row.businessdate;
      if (!groupRevenueByMonth.has(month)) {
        groupRevenueByMonth.set(month, []);
      }
      groupRevenueByMonth.get(month).push({
        group: row.grouptype || '未分组',
        revenue: parseNumber(row.group_revenue),
      });
    }

    const byBusinessMonth = rows => {
      const result = new Map();
      for (const row of rows) {
        if (!result.has(row.businessdate)) result.set(row.businessdate, []);
        result.get(row.businessdate).push(row);
      }
      return result;
    };
    const laborByMonth = byBusinessMonth(attendanceRows);
    const draftByMonth = byBusinessMonth(draftGroups);

    const fullMonths = [...selectedManagerByMonth.keys()]
      .filter(month => revenueByMonth.has(month) && groupRevenueByMonth.has(month) && laborByMonth.has(month))
      .sort();

    const monthly = {};
    const trend = [];

    for (const month of fullMonths) {
      const manager = selectedManagerByMonth.get(month);
      const structure = revenueByMonth.get(month)
        .sort((a, b) => {
          const customerCompare = a.customerType.localeCompare(b.customerType, 'zh-CN');
          if (customerCompare !== 0) return customerCompare;
          return AMOUNT_RANGE_ORDER.indexOf(a.amountRange) - AMOUNT_RANGE_ORDER.indexOf(b.amountRange);
        });
      const revenueGenerationTotal = structure.reduce((sum, item) => sum + item.revenue, 0);
      const actualRevenue = parseNumber(manager.actu_revenue);
      const targetRevenue = parseNumber(manager.target_revenue);
      const achievementRate = parseNumber(manager.revenue_achievement_rate);
      const groups = groupRevenueByMonth.get(month)
        .map(item => ({ ...item, share: revenueGenerationTotal ? item.revenue / revenueGenerationTotal : 0 }))
        .sort((a, b) => b.revenue - a.revenue);

      monthly[month] = {
        kpis: {
          actualRevenue,
          targetRevenue,
          achievementRate,
          revenueGenerationTotal,
        },
        structure,
        groups,
        amountRangeOrder: AMOUNT_RANGE_ORDER,
        managerMeta: {
          actuPer: manager.actu_per || '未知',
          updateDate: manager.updateDate,
          createDate: manager.creatDate,
        },
      };

      applyLaborScope(monthly[month], month, summarizeAttendance(draftByMonth.get(month) || [], laborByMonth.get(month)));

      trend.push({
        month,
        actualRevenue,
        targetRevenue,
        achievementRate,
      });
    }

    const clawbackTrend = await fetchClawbackTrend(conn);
    const payload = {
      bizType: BIZ_TYPE,
      generatedAt: new Date().toLocaleString('zh-CN', { hour12: false }),
      months: fullMonths,
      defaultMonth: fullMonths[fullMonths.length - 1],
      trend,
      monthly,
      clawbackTrend,
      notes: [
        '完整月份定义：经理绩效、创收明细、小组归属与工作日数据同时存在。',
        '经理绩效表、底稿表与考勤口径仅使用 actu_per = 实际 的数据参与计算。',
        '整体及一线有效人力与成本页共用考勤有效人天及自然日折算。小组使用同月最新实际底稿归属。'
      ]
    };

    fs.mkdirSync(path.dirname(DOC_PATH), { recursive: true });
    fs.mkdirSync(OUTPUT_DIR, { recursive: true });
    fs.writeFileSync(DOC_PATH, buildMarkdown(payload), 'utf8');
    const managerMetrics = new Map([...selectedManagerByMonth].map(([month, row]) => [month, { actualRevenue: row.actu_revenue, targetRevenue: row.target_revenue }]));
    fs.writeFileSync(HTML_PATH, buildHtml(payload, managerMetrics, revenueByMonth), 'utf8');

    console.log(JSON.stringify({
      docPath: DOC_PATH,
      htmlPath: HTML_PATH,
      months: fullMonths,
      defaultMonth: payload.defaultMonth,
    }, null, 2));
  } finally {
    await conn.end();
  }
}

module.exports = { buildHtml, buildMarkdown, applyLaborScope, buildClawbackTrend, fetchClawbackTrend };

if (require.main === module) main().catch(error => {
  console.error(error);
  process.exit(1);
});
