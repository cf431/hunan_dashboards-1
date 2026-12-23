const fs=require('fs');
const path=require('path');
const mysql=require('mysql2/promise');
const { loadDbConfig } = require('../../lib/dashboard_db_config');
const { FRONTLINE } = require('../../lib/dashboard_metric_rules');
const { latestDraftOrder, fetchActualAttendanceLabor, sumEffectiveLabor, mapAttendanceToGroups } = require('../../lib/dashboard_labor_scope');

const ROOT=path.resolve(__dirname,'..','..');
const OUT=path.join(ROOT,'output');
const DOC=path.join(ROOT,'docs','人力成本分析标准文档.md');
const HTML=path.join(OUT,'labor_cost_dashboard.html');
const ECHARTS_SRC=path.join(ROOT,'node_modules','echarts','dist','echarts.min.js');
const ECHARTS_OUT=path.join(OUT,'echarts.min.js');
const BIZ='湖南电销-账分';
const HEX='E6B996E58D97E794B5E994802DE8B4A6E58886';
const SECOND=['E794B52DE794B5E99480E9A1B9E79BAEE8B49FE8B4A3E4BABA','E794B52DE794B5E99480E4B8BBE7AEA1','E794B52DE794B5E99480E59FB9E8AEADE5B297','E794B52DE794B5E99480E7BBBCE59088E5B297','E794B52DE8B4A8E6A380E5B297','E4BF9DE6B481'];
const MANAGER='E794B52DE794B5E99480E9A1B9E79BAEE8B49FE8B4A3E4BABA';
const FIRST_POS=[...FRONTLINE];
const SECOND_POS=['电-电销项目负责人','电-电销主管','电-电销培训岗','电-电销综合岗','电-质检岗','保洁'];
const firstSet=new Set(FIRST_POS.map(position=>Buffer.from(position,'utf8').toString('hex').toUpperCase())), secondSet=new Set(SECOND);
const num=v=>Number.isFinite(Number(v))?Number(v):0;
const div=(a,b)=>b?a/b:0;
const days=m=>{const [y,mm]=m.split('-').map(Number);return new Date(y,mm,0).getDate();};
const sum=(arr,fn)=>arr.reduce((t,x)=>t+fn(x),0);
const fm=v=>num(v).toLocaleString('zh-CN',{minimumFractionDigits:2,maximumFractionDigits:2});
const fp=v=>(num(v)*100).toLocaleString('zh-CN',{minimumFractionDigits:2,maximumFractionDigits:2})+'%';
function ensureOutputAssets(){fs.mkdirSync(OUT,{recursive:true});fs.copyFileSync(ECHARTS_SRC,ECHARTS_OUT);}
function cfg(){return loadDbConfig();}
function metric(name,draft,att,revenue,dayCount){const salary=sum(draft,r=>num(r.totalPaLaborCost));const social=sum(draft,r=>num(r.insuranceFund));const fixed=sum(draft,r=>num(r.totalFixSalary));const variable=sum(draft,r=>num(r.totalVariableSalary));const laborDays=sumEffectiveLabor(att);const avg=div(laborDays,dayCount);const cost=salary+social;return{name,salary,social,fixed,variable,cost,laborDays,avg,perCapita:div(cost,avg),perFix:div(fixed,avg),perVar:div(variable,avg),ratio:div(cost,revenue)};}
async function fetchAll(conn){
  const [mgr]=await conn.query(`WITH ranked AS (
    SELECT businessdate,revenue AS actu_revenue,target_labor_cost AS target_abor_cost,labor_cost AS actu_labor_cost,actu_per,updateDate,creatDate,
           ROW_NUMBER() OVER (PARTITION BY businessdate ORDER BY CASE WHEN actu_per='实际' THEN 1 ELSE 0 END DESC, COALESCE(updateDate,creatDate) DESC, creatDate DESC) rn
    FROM ods_gz_hnzf_manager_performance WHERE HEX(businesstype)=? AND actu_per='实际')
    SELECT businessdate,actu_revenue,target_abor_cost,actu_labor_cost,actu_per,updateDate,creatDate FROM ranked WHERE rn=1 ORDER BY businessdate`,[HEX]);
  const [draft]=await conn.query(`WITH ranked AS (
    SELECT businessdate,username,grouptype,position,HEX(position) posHex,totalPaLaborCost,insuranceFund,totalFixSalary,totalVariableSalary,actu_per,updateDate,creatDate,
           ROW_NUMBER() OVER (PARTITION BY businessdate,username ORDER BY ${latestDraftOrder}) rn
    FROM ods_gz_hnzf_draft_data_alldata WHERE HEX(businesstype)=? AND actu_per='实际')
    SELECT businessdate,username,grouptype,position,posHex,totalPaLaborCost,insuranceFund,totalFixSalary,totalVariableSalary,actu_per,updateDate,creatDate FROM ranked WHERE rn=1 ORDER BY businessdate,username`,[HEX]);
  const att=await fetchActualAttendanceLabor(conn,HEX);
  const [grpRev]=await conn.query(`WITH ranked AS (
    SELECT businessdate,username,grouptype,actu_per,updateDate,creatDate,
           ROW_NUMBER() OVER (PARTITION BY businessdate,username ORDER BY ${latestDraftOrder}) rn
    FROM ods_gz_hnzf_draft_data_alldata WHERE HEX(businesstype)=? AND actu_per='实际')
    SELECT r.businessdate,d.grouptype,SUM(r.revenue_generation) revenue
    FROM dwa_gz_hndx_revenue_generation_area r
    JOIN (SELECT businessdate,username,grouptype FROM ranked WHERE rn=1 AND grouptype IS NOT NULL AND grouptype<>'') d
      ON r.businessdate=d.businessdate AND r.username=d.username
    GROUP BY r.businessdate,d.grouptype ORDER BY r.businessdate,d.grouptype`,[HEX]);
  const [employeeRevenue] = await conn.query(`
    SELECT r.businessdate, r.username, SUM(r.revenue_generation) AS revenue
    FROM dwa_gz_hndx_revenue_generation_area r
    JOIN (
      SELECT DISTINCT businessdate, username FROM ods_gz_hnzf_draft_data_alldata
      WHERE HEX(businesstype)=? AND actu_per='实际'
    ) d ON r.businessdate=d.businessdate AND r.username=d.username
    GROUP BY r.businessdate,r.username
  `, [HEX]);
  return{mgr,draft,att,grpRev,employeeRevenue};
}
function buildPayload(src){
  const mgrMap=new Map(src.mgr.map(r=>[r.businessdate,r]));
  const draftMap=new Map(),attMap=new Map(),revMap=new Map();
  for(const r of src.draft){if(!draftMap.has(r.businessdate))draftMap.set(r.businessdate,[]);draftMap.get(r.businessdate).push(r);} 
  for(const r of src.att){if(!attMap.has(r.businessdate))attMap.set(r.businessdate,[]);attMap.get(r.businessdate).push(r);} 
  for(const r of src.grpRev){if(!revMap.has(r.businessdate))revMap.set(r.businessdate,[]);revMap.get(r.businessdate).push({group:r.grouptype,revenue:num(r.revenue)});} 
  const months=[...mgrMap.keys()].filter(m=>draftMap.has(m)&&attMap.has(m)&&revMap.has(m)).sort();
  const monthly={},trend=[];
  const employeeRevenueByMonth = new Map();
  for (const row of src.employeeRevenue || []) {
    if (!employeeRevenueByMonth.has(row.businessdate)) employeeRevenueByMonth.set(row.businessdate,new Map());
    employeeRevenueByMonth.get(row.businessdate).set(row.username,num(row.revenue));
  }
  for(const month of months){
    const mgr=mgrMap.get(month),draft=draftMap.get(month)||[],att=attMap.get(month)||[],dayCount=days(month),revenue=num(mgr.actu_revenue);
    const personRevenue = employeeRevenueByMonth.get(month);
    const people = personRevenue ? draft.map(row => {
      const revenue = personRevenue.get(row.username) || 0;
      const cost = num(row.totalPaLaborCost) + num(row.insuranceFund);
      const tax = revenue * 0.068;
      return { name: row.username, group: row.grouptype || '未分组', frontline: firstSet.has(row.posHex), revenue, cost, tax, profit: revenue - cost - tax };
    }) : null;
    const projectProfit = people ? sum(people.filter(row => row.cost !== 0), row => row.profit) : null;
    const frontlineProfit = people?.filter(row => row.frontline).sort((a,b) => b.profit - a.profit) ?? null;
    const overall=metric('整体',draft,att,revenue,dayCount);
    const frontline=metric('一线',draft.filter(r=>firstSet.has(r.posHex)),att.filter(r=>firstSet.has(r.posHex)),revenue,dayCount);
    const secondInc=metric('二线（含经理）',draft.filter(r=>secondSet.has(r.posHex)),att.filter(r=>secondSet.has(r.posHex)),revenue,dayCount);
    const secondEx=metric('二线（不含经理）',draft.filter(r=>secondSet.has(r.posHex)&&r.posHex!==MANAGER),att.filter(r=>secondSet.has(r.posHex)&&r.posHex!==MANAGER),revenue,dayCount);
    const manager=metric('经理',draft.filter(r=>r.posHex===MANAGER),att.filter(r=>r.posHex===MANAGER),revenue,dayCount);
    const other=metric('其他',draft.filter(r=>!firstSet.has(r.posHex)&&!secondSet.has(r.posHex)),att.filter(r=>!firstSet.has(r.posHex)&&!secondSet.has(r.posHex)),revenue,dayCount);
    const dByGroup=new Map(),aByGroup=mapAttendanceToGroups(draft,att),gRev=new Map((revMap.get(month)||[]).map(r=>[r.group,r.revenue]));
    for(const r of draft){if(!r.grouptype)continue;if(!dByGroup.has(r.grouptype))dByGroup.set(r.grouptype,[]);dByGroup.get(r.grouptype).push(r);} 
    const groups=[...new Set([...dByGroup.keys(),...gRev.keys()])].map(g=>{const m=metric(g,dByGroup.get(g)||[],aByGroup.get(g)||[],gRev.get(g)||0,dayCount);return{group:g,cost:m.cost,revenue:gRev.get(g)||0,ratio:div(m.cost,gRev.get(g)||0),laborDays:m.laborDays,avg:m.avg,perCapita:m.perCapita};}).filter(g=>g.cost||g.revenue).sort((a,b)=>b.ratio-a.ratio||b.cost-a.cost);
    monthly[month]={projectProfit,frontlineProfit,kpi:{cost:overall.cost,salary:overall.salary,social:overall.social,revenue,overallRatio:overall.ratio,frontlineRatio:frontline.ratio,secondRatio:secondInc.ratio,managerRatio:manager.ratio,laborDays:overall.laborDays,avg:overall.avg,perCapita:overall.perCapita,perFix:overall.perFix,perVar:overall.perVar,frontlinePerCapita:frontline.perCapita,frontlineAvg:frontline.avg,days:dayCount},roles:{overall,frontline,secondInc,secondEx,manager,other},groups,managerMeta:{actuPer:mgr.actu_per||'未标注',targetRatio:num(mgr.target_abor_cost),fieldRatio:num(mgr.actu_labor_cost)}};
    trend.push({month,cost:overall.cost,revenue,overallRatio:overall.ratio,frontlineRatio:frontline.ratio,secondRatio:secondInc.ratio,managerRatio:manager.ratio,perCapita:overall.perCapita});
  }
  const defaultMonth=months[months.length-1];
  const sampleMonth=months.includes('2025-12')?'2025-12':defaultMonth;
  return{biz:BIZ,generatedAt:new Date().toLocaleString('zh-CN',{hour12:false}),months,defaultMonth,sampleMonth,trend,monthly,notes:[
    '经理表、底稿表与考勤表仅使用 actu_per=实际 的数据参与计算。',
    '考勤表按 businessdate + username 在实际数据子集内去重后，effective_labor 取最大值，避免重复记录放大人天。',
    '月度人力成本统一按 totalPaLaborCost + insuranceFund 计算。',
    '顶部“月度人力成本占比”展示整体人力成本占比；“一线人力成本占比”卡片的大字展示一线占比，小字展示二线占比。',
    'effective_labor 在源表中是月度人天口径，所以看板中的“人均”指标按日均有效人力展示。',
    '小组创收沿用 revenue_generation 与底稿 grouptype 关联后的口径。'
  ]};
}

function buildMarkdown(payload){
  const s=payload.monthly[payload.sampleMonth];
  const sampleGroups=s.groups.map(g=>`| ${g.group} | ${fm(g.cost)} 元 | ${fm(g.revenue)} 元 | ${fp(g.ratio)} |`).join('\n');
  return `# 人力成本分析标准文档

## 文档信息
| 项目 | 内容 |
|------|------|
| 版本 | V1.3 |
| 更新日期 | ${new Date().toLocaleDateString('zh-CN')} |
| 适用项目 | ${payload.biz} |
| 生成脚本 | \`generate_labor_cost_dashboard.js\` |
| HTML 报告 | \`labor_cost_dashboard.html\` |

---

## 一、关键指标
| 指标名称 | 公式 | 说明 |
|---------|------|------|
| 月度人力成本 | \`totalPaLaborCost + insuranceFund\` | 月度工资与公司承担社金之和 |
| 整体人力成本占比 | 月度人力成本 / 月度创收 | 顶部“月度人力成本占比”卡片展示该指标 |
| 人均人力成本 | 月度人力成本 / 日均有效人力 | \`effective_labor\` 先折算为日均有效人力 |
| 一线人均成本 | 一线人力成本 / 一线日均有效人力 | 一线岗位见下方岗位定义 |
| 一线人力成本占比 | 一线人力成本 / 月度创收 | 顶部“一线人力成本占比”卡片大字展示 |
| 二线人力成本占比 | 二线人力成本 / 月度创收 | 顶部“一线人力成本占比”卡片小字展示 |
| 经理人力成本占比 | 经理人力成本 / 月度创收 | 经理岗位为“电-电销项目负责人” |

---

## 二、指标口径与计算公式
### 1. 月度人力成本
\`\`\`
月度人力成本 = sum(totalPaLaborCost + insuranceFund)
工资 = sum(totalPaLaborCost)
社金成本 = sum(insuranceFund)
\`\`\`
数据来源：\`ods_gz_hnzf_draft_data_alldata\`

### 2. 有效人力与人均成本
> 说明：\`effective_labor\` 在源表中是月度人天口径。为避免把结果解释成“每人天成本”，看板按“日均有效人力”展示人均成本。

\`\`\`
有效人力（人天） = sum(effective_labor)
日均有效人力 = 有效人力（人天） / 当月天数
人均人力成本 = 月度人力成本 / 日均有效人力
人均固定工资 = sum(totalFixSalary) / 日均有效人力
人均浮动绩效 = sum(totalVariableSalary) / 日均有效人力
\`\`\`
数据来源：\`ods_gz_hnzf_draft_data_alldata\`、\`ods_gz_hr_attendance\`

### 3. 岗位分层口径
| 分类 | 岗位 |
|------|------|
| 一线岗位 | ${FIRST_POS.join('、')} |
| 二线岗位 | ${SECOND_POS.join('、')} |
| 经理岗位 | 电-电销项目负责人 |

\`\`\`
一线人力成本 = sum(一线岗位 totalPaLaborCost + insuranceFund)
一线人均成本 = 一线人力成本 / 一线日均有效人力
一线人力成本占比 = 一线人力成本 / 月度创收
二线人力成本 = sum(二线岗位 totalPaLaborCost + insuranceFund)
二线人力成本占比 = 二线人力成本 / 月度创收
经理人力成本占比 = 经理人力成本 / 月度创收
\`\`\`

### 4. 各小组人力成本占比
\`\`\`
小组人力成本 = sum(底稿表中该 grouptype 的 totalPaLaborCost + insuranceFund)
小组月度创收 = revenue_generation 与底稿 grouptype 关联后的月度创收
小组人力成本占比 = 小组人力成本 / 小组月度创收
\`\`\`
数据来源：\`ods_gz_hnzf_draft_data_alldata\`、\`dwa_gz_hndx_revenue_generation_area\`

---

## 三、数据来源汇总
| 数据表 | 用途 |
|-------|------|
| \`ods_gz_hnzf_draft_data_alldata\` | 人力成本、工资、社金、固定工资、浮动绩效、小组、岗位 |
| \`ods_gz_hr_attendance\` | 有效人力（\`effective_labor\`） |
| \`ods_gz_hnzf_manager_performance\` | 月度创收（\`actu_revenue\`）、经理表记录类型（\`actu_per\`，仅取“实际”） |
| \`dwa_gz_hndx_revenue_generation_area\` | 小组创收明细，用于小组人力成本占比 |

---

## 四、筛选条件
- 业务日期（\`businessdate\`）：按月份切片器筛选，例如 \`${payload.sampleMonth}\`
- 业务类型（\`businesstype\`）：固定为“${payload.biz}”
- 记录类型（\`actu_per\`）：仅使用 \`实际\`
- 小组口径：\`grouptype\` 非空且能与创收明细关联

---

## 五、去重与口径说明
- 经理表、底稿表与考勤表仅使用 \`actu_per = 实际\` 的数据参与计算。
- 考勤表按 \`businessdate + username\` 在“实际”数据子集内去重，\`effective_labor\` 取最大值。
- 整体人力成本占比与一线/二线/经理占比都使用同一个月度创收分母。
- 顶部 KPI 不再展示“有效人力（人天）”卡片，但明细表中仍保留该字段，便于复核。

---

## 六、样例输出（${payload.sampleMonth}）
| 指标 | 数值 |
|------|------|
| 月度人力成本 | ${fm(s.kpi.cost)} 元 |
| 工资 | ${fm(s.kpi.salary)} 元 |
| 社金成本 | ${fm(s.kpi.social)} 元 |
| 月度创收 | ${fm(s.kpi.revenue)} 元 |
| 整体人力成本占比 | ${fp(s.kpi.overallRatio)} |
| 一线人力成本占比 | ${fp(s.kpi.frontlineRatio)} |
| 二线人力成本占比 | ${fp(s.kpi.secondRatio)} |
| 经理人力成本占比 | ${fp(s.kpi.managerRatio)} |
| 人均人力成本 | ${fm(s.kpi.perCapita)} 元 |
| 一线人均成本 | ${fm(s.kpi.frontlinePerCapita)} 元 |

### ${payload.sampleMonth} 小组人力成本占比
| 小组 | 小组人力成本 | 小组创收 | 人力成本占比 |
|------|--------------|----------|--------------|
${sampleGroups}

---

## 七、产出文件
- \`labor_cost_dashboard.html\`：可本地打开的人力成本分析看板，支持月份切片器。
- \`docs/人力成本分析标准文档.md\`：当前标准文档。
- \`generate_labor_cost_dashboard.js\`：重新生成 HTML 与标准文档的脚本。
`;
}
function buildHtml(payload, { combinedPreview = false } = {}){
for (const month of payload.months) {
  const row = payload.monthly[month];
  const { kpi, roles } = row;
  kpi.fixed = roles.overall.fixed;
  kpi.variable = roles.overall.variable;
  kpi.otherSalary = kpi.salary - kpi.fixed - kpi.variable;
  row.projectProfit ??= null;
  row.frontlineProfit ??= null;
}
return `<!DOCTYPE html><html lang="zh-CN"><head><meta charset="UTF-8"/><meta name="viewport" content="width=device-width,initial-scale=1"/><title>人力成本分析看板</title><script src="./echarts.min.js"></script><style>
body{margin:0;font-family:"Microsoft YaHei","PingFang SC",sans-serif;background:#f6f1ea;color:#2d261f} .wrap{max-width:1480px;margin:18px auto;padding:0 12px;display:grid;gap:18px} .top,.panel{background:#fffaf4;border:1px solid #e3d8ca;border-radius:22px;box-shadow:0 12px 28px rgba(83,58,34,.08)} .top{padding:24px} .row{display:flex;justify-content:space-between;gap:16px;flex-wrap:wrap} .control{min-width:280px;display:grid;gap:8px} .label{font-size:12px;color:#6d5d4d;letter-spacing:.08em;text-transform:uppercase;font-weight:700} select{padding:12px 14px;border:1px solid #d8c8b5;border-radius:14px;background:#fff;font-size:15px;font-weight:700} h1{margin:12px 0 0;font-size:36px} .sub{margin:10px 0 0;color:#6d5d4d;font-size:15px;line-height:1.7;max-width:900px} .meta{color:#6d5d4d;font-size:13px;line-height:1.6} .chips{display:flex;gap:8px;flex-wrap:wrap;margin-top:12px} .chip{padding:8px 12px;border-radius:999px;background:#fff;border:1px solid #e3d8ca;font-size:13px;color:#6d5d4d} .chip strong{color:#2d261f} .kpis{display:grid;grid-template-columns:repeat(5,minmax(0,1fr));gap:12px;margin-top:14px} .kpi{padding:16px;border:1px solid #eadfce;border-radius:18px;background:linear-gradient(180deg,rgba(255,255,255,.88),rgba(255,248,241,.96));display:grid;gap:8px} .kpi .t{font-size:13px;color:#6d5d4d;font-weight:700} .kpi .v{font-size:32px;font-weight:800;letter-spacing:-.03em} .kpi .f{font-size:13px;color:#6d5d4d;line-height:1.5} .board{display:grid;grid-template-columns:1.2fr 1fr;gap:18px} .stack{display:grid;gap:18px} .panel{padding:18px} .ph{display:flex;justify-content:space-between;gap:12px;align-items:flex-end;flex-wrap:wrap;margin-bottom:12px} .pt{margin:0;font-size:20px} .ps{margin:6px 0 0;color:#6d5d4d;font-size:13px;line-height:1.6;max-width:760px} .chart{width:100%;height:340px} .chart.tall{height:440px} .grid2{display:grid;grid-template-columns:.95fr 1.05fr;gap:12px} .table{overflow:auto;border:1px solid #eadfce;border-radius:16px;background:rgba(255,255,255,.78)} table{width:100%;border-collapse:collapse;font-size:14px} thead{background:rgba(215,178,135,.28)} th,td{padding:10px 12px;text-align:left;border-bottom:1px solid #eadfce;white-space:nowrap} tbody tr:last-child td{border-bottom:none} .good{color:#1f7a4f;font-weight:700}.warn{color:#8f5634;font-weight:700}@media(max-width:1260px){.kpis{grid-template-columns:repeat(3,minmax(0,1fr))}.board{grid-template-columns:1fr}}@media(max-width:860px){.kpis{grid-template-columns:repeat(2,minmax(0,1fr))}.grid2{grid-template-columns:1fr}.chart,.chart.tall{height:300px}}@media(max-width:560px){.kpis{grid-template-columns:1fr}}</style></head><body><div class="wrap"><section class="top"><div class="row"><div><div class="label">Labor Cost Dashboard</div><h1>人力成本分析看板</h1></div><div class="control"><div class="label">月份切片器</div><select id="month"></select><div class="meta" id="meta"></div></div></div><div class="kpis" id="kpis"></div></section><section class="board"><div class="stack"><article class="panel"><div class="ph"><div><h2 class="pt">月度趋势</h2><p class="ps">同时观察月度人力成本、月度创收，以及整体/一线/二线/经理占比的联动变化。</p></div></div><div id="trend" class="chart"></div></article><article class="panel"><div class="ph"><div><h2 class="pt">小组人力成本占比</h2><p class="ps">按小组展示“人力成本 / 创收”的比例，标签同时给出金额与占比，便于快速定位高成本小组。</p></div></div><div id="group" class="chart tall"></div><div class="table"><table><thead><tr><th>小组</th><th>小组人力成本</th><th>小组创收</th><th>人力成本占比</th><th>FTE</th><th>有效人力</th></tr></thead><tbody id="groupBody"></tbody></table></div></article></div><div class="stack"><article class="panel"><div class="ph"><div><h2 class="pt">成本结构</h2><p class="ps">展示固定工资、浮动绩效及社金。</p></div></div><div id="structure" class="chart"></div><p id="salaryAdjustment" class="ps"></p></article></div></section><article class="panel"><div class="ph"><h2 class="pt">当月一线员工盈亏明细</h2></div><div class="table"><table><thead><tr><th>员工</th><th>小组</th><th>创收</th><th>人力成本</th><th>税费</th><th>盈亏</th></tr></thead><tbody id="profitBody"></tbody></table></div></article></div><script>
const D=${JSON.stringify(payload)};const NF=new Intl.NumberFormat('zh-CN',{minimumFractionDigits:2,maximumFractionDigits:2});const money=v=>NF.format(Number(v||0))+' 元';const wan=v=>NF.format(Number(v||0)/10000)+' 万';const pct=v=>NF.format(Number(v||0)*100)+'%';const dayTxt=v=>NF.format(Number(v||0))+' 人天';const avgTxt=v=>NF.format(Number(v||0))+' 人';const cls=v=>Number(v||0)>=.6?'warn':'good';const C={trend:echarts.init(document.getElementById('trend')),structure:echarts.init(document.getElementById('structure')),group:echarts.init(document.getElementById('group'))};
const combinedPreview = ${combinedPreview};
const summaryMoney = value => combinedPreview ? NF.format(Number(value || 0) / 10000) + ' 万元' : money(value);
function card(title,value,foot) {
  return '<div class="kpi"><div class="t">'+title+'</div><div class="v">'+value+'</div>'+
    (foot?'<div class="f">'+foot+'</div>':'')+'</div>';
}
function meta(month){document.getElementById('meta').innerHTML='生成时间：'+D.generatedAt+'<br>默认月份：'+D.defaultMonth+'<br>说明：人均指标按日均有效人力展示';}
function kpis(month) {
  const m = D.monthly[month];
  const salaryDetails = '固定工资 '+money(m.kpi.fixed)+' / 浮动绩效 '+money(m.kpi.variable)+' / 社金 '+money(m.kpi.social)
    +(Math.abs(m.kpi.otherSalary)>=0.005?' / 其他工资 '+money(m.kpi.otherSalary):'');
  document.getElementById('kpis').innerHTML = [
    card('月度人力成本',summaryMoney(m.kpi.cost),combinedPreview?'':salaryDetails),
    card('月度人力成本占比',pct(m.kpi.overallRatio),combinedPreview?'':'整体人力成本 '+money(m.kpi.cost)),
    card('项目当月盈亏',m.projectProfit===null?'待补数据':summaryMoney(m.projectProfit),combinedPreview?'':'汇总所有有成本人员'),
    card('一线人均成本',money(m.kpi.frontlinePerCapita),combinedPreview?'':'一线日均有效人力 '+avgTxt(m.kpi.frontlineAvg)+' / 整体 '+avgTxt(m.kpi.avg)),
    card('一线人力成本占比',pct(m.kpi.frontlineRatio),'二线人力成本占比 '+pct(m.kpi.secondRatio))
  ].join('');
}
function trend(){C.trend.setOption({color:['#d7a76d','#b8642f','#5a8d73','#8f5634','#c98d5f','#7f5c47'],tooltip:{trigger:'axis'},legend:{top:0},grid:{left:70,right:80,top:48,bottom:42},xAxis:{type:'category',data:D.trend.map(x=>x.month),axisLabel:{color:'#725e49'}},yAxis:[{type:'value',axisLabel:{color:'#725e49',formatter:v=>(v/10000).toFixed(0)+'万'},splitLine:{lineStyle:{color:'rgba(109,81,48,.08)'}}},{type:'value',min:0,axisLabel:{color:'#725e49',formatter:v=>(v*100).toFixed(0)+'%'},splitLine:{show:false}}],series:[{name:'月度人力成本',type:'bar',barWidth:22,data:D.trend.map(x=>x.cost),itemStyle:{borderRadius:[10,10,0,0],color:'#d7a76d'}},{name:'月度创收',type:'bar',barWidth:22,data:D.trend.map(x=>x.revenue),itemStyle:{borderRadius:[10,10,0,0],color:'#b8642f'}},{name:'整体占比',type:'line',yAxisIndex:1,smooth:true,data:D.trend.map(x=>x.overallRatio)},{name:'一线占比',type:'line',yAxisIndex:1,smooth:true,data:D.trend.map(x=>x.frontlineRatio)},{name:'二线占比',type:'line',yAxisIndex:1,smooth:true,data:D.trend.map(x=>x.secondRatio)},{name:'经理占比',type:'line',yAxisIndex:1,smooth:true,data:D.trend.map(x=>x.managerRatio)}]});}
function structure(month){
  const k=D.monthly[month].kpi;
  const items=[{name:'固定工资',value:k.fixed},{name:'浮动绩效',value:k.variable},{name:'社金成本',value:k.social},{name:'其他工资',value:k.otherSalary}];
  C.structure.setOption({color:['#b8642f','#dcb277','#5a8d73','#8f6d97'],tooltip:{trigger:'item',valueFormatter:money},legend:{bottom:0},series:[{type:'pie',radius:['45%','70%'],data:items.filter(x=>x.value>0)}]});
  document.getElementById('salaryAdjustment').textContent=items.filter(x=>x.value<-.005).map(x=>x.name+'负向调整 '+money(x.value)).join(' / ');
}
function group(month){const m=D.monthly[month],gs=[...m.groups].sort((a,b)=>a.cost-b.cost);C.group.setOption({tooltip:{trigger:'axis',axisPointer:{type:'shadow'},formatter:p=>{const x=gs[p[0].dataIndex];return[x.group,'小组人力成本：'+money(x.cost),'小组创收：'+money(x.revenue),'人力成本占比：'+pct(x.ratio)].join('<br>')}},grid:{left:116,right:180,top:28,bottom:26},xAxis:{type:'value',axisLabel:{color:'#725e49',formatter:v=>(v/10000).toFixed(0)+'万'},splitLine:{lineStyle:{color:'rgba(109,81,48,.08)'}}},yAxis:{type:'category',data:gs.map(x=>x.group),axisLine:{show:false},axisTick:{show:false},axisLabel:{color:'#725e49',fontSize:14}},series:[{type:'bar',data:gs.map(x=>({value:x.cost,ratio:x.ratio})),barWidth:32,clip:false,label:{show:true,position:'right',distance:10,color:'#8f5634',fontSize:13,formatter:p=>wan(p.data.value)+' / '+pct(p.data.ratio)},itemStyle:{borderRadius:[16,16,16,16],color:new echarts.graphic.LinearGradient(0,0,1,0,[{offset:0,color:'#e9c183'},{offset:1,color:'#b76b37'}])}}]});document.getElementById('groupBody').innerHTML=m.groups.map(x=>'<tr><td>'+x.group+'</td><td>'+money(x.cost)+'</td><td>'+money(x.revenue)+'</td><td class="'+cls(x.ratio)+'">'+pct(x.ratio)+'</td><td>'+dayTxt(x.laborDays)+'</td><td>'+avgTxt(x.avg)+'</td></tr>').join('');}

function profit(month) {
  const rows=D.monthly[month].frontlineProfit;
  const body=document.getElementById('profitBody');
  body.replaceChildren();
  if (!rows?.length) {
    const cell=body.insertRow().insertCell();
    cell.colSpan=6;
    cell.textContent=rows ? '当月无一线员工记录' : '待补数据：需员工月度创收与成本明细';
    return;
  }
  for (const row of rows) {
    const tr=body.insertRow();
    for (const value of [row.name,row.group,money(row.revenue),money(row.cost),money(row.tax),money(row.profit)]) tr.insertCell().textContent=value;
  }
}
function refresh(month){meta(month);kpis(month);structure(month);group(month);profit(month);}const month=document.getElementById('month');month.innerHTML=D.months.map(m=>'<option value="'+m+'">'+m+'</option>').join('');month.value=D.defaultMonth;trend();refresh(D.defaultMonth);month.addEventListener('change',e=>refresh(e.target.value));window.addEventListener('resize',()=>Object.values(C).forEach(c=>c.resize()));</script></body></html>`;}
async function main(){const conn=await mysql.createConnection(cfg());try{ensureOutputAssets();const payload=buildPayload(await fetchAll(conn));fs.mkdirSync(path.dirname(DOC),{recursive:true});fs.mkdirSync(OUT,{recursive:true});fs.writeFileSync(DOC,buildMarkdown(payload),'utf8');fs.writeFileSync(HTML,buildHtml(payload),'utf8');console.log(`已生成：${HTML}`);console.log(`已生成：${DOC}`);console.log(`默认月份：${payload.defaultMonth}`);console.log(`样例月份：${payload.sampleMonth}`);}finally{await conn.end();}}
module.exports = { buildHtml, buildPayload };
if (require.main === module) main().catch(err=>{console.error(err);process.exit(1);});



