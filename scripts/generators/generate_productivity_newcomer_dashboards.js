const fs = require('fs');
const path = require('path');
const mysql = require('mysql2/promise');
const { loadDbConfig } = require('../../lib/dashboard_db_config');
const { FRONTLINE, FEE_LABELS, FEE_BAND_RANGES, ratio, numberOrNull, shiftMonth, feeDistribution, draftDailyProductivity } = require('../../lib/dashboard_metric_rules');
const { STAGES, indexHires, calculateNewHireMonth } = require('../../lib/dashboard_new_hire_metrics');

const ROOT = path.resolve(__dirname, '..', '..');
const OUT = path.join(ROOT, 'output');
const BIZ = '湖南电销-账分';
const DAILY_EFFICIENCY_DEFINITION = 'draft-nonzero-identified';
const HEX = 'E6B996E58D97E794B5E994802DE8B4A6E58886';
const ECHARTS_SRC = path.join(ROOT, 'node_modules', 'echarts', 'dist', 'echarts.min.js');
const ECHARTS_OUT = path.join(OUT, 'echarts.min.js');

const PROD_DOC = path.join(ROOT, 'docs', '产能分析标准文档.md');
const NEW_DOC = path.join(ROOT, 'docs', '新人分析标准文档.md');
const PROD_HTML = path.join(OUT, 'productivity_dashboard.html');
const NEW_HTML = path.join(OUT, 'newcomer_dashboard.html');

const num = (v) => Number.isFinite(Number(v)) ? Number(v) : 0;
const div = (a, b) => b ? a / b : 0;
const sum = (arr, fn) => arr.reduce((t, x) => t + fn(x), 0);
const fm = (v) => num(v).toLocaleString('zh-CN', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const fp = (v) => (num(v) * 100).toLocaleString('zh-CN', { minimumFractionDigits: 2, maximumFractionDigits: 2 }) + '%';
const fi = (v) => num(v).toLocaleString('zh-CN', { maximumFractionDigits: 0 });
const daysInMonth = (m) => { const [y, mm] = m.split('-').map(Number); return new Date(y, mm, 0).getDate(); };


function ensureOutputAssets() { fs.mkdirSync(OUT, { recursive: true }); fs.copyFileSync(ECHARTS_SRC, ECHARTS_OUT); }

function cfg() { return loadDbConfig(); }

async function fetchAll(conn) {
  const [draftFields] = await conn.query(`
    SELECT COLUMN_NAME AS field_name FROM information_schema.COLUMNS
    WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME='ods_gz_hnzf_draft_data_alldata'
      AND LOWER(COLUMN_NAME) IN ('workingdays','totaltransamount','totalhandfees')
  `);
  const draftFieldNames = new Set(draftFields.map(row => row.field_name.toLowerCase()));
  const draftWorkdayColumn = draftFieldNames.has('workingdays') ? 'workingDays' : null;
  const draftDailyFields = {
    trans: draftFieldNames.has('totaltransamount'),
    fees: draftFieldNames.has('totalhandfees'),
  };
  const readDraft = withFees => conn.query(`
    WITH ranked AS (
      SELECT businessdate, username, grouptype, position, hire_date, actu_per, updateDate, creatDate,
             ${withFees ? 'feesOverFive' : 'NULL AS feesOverFive'},
             ${draftWorkdayColumn ? `CASE WHEN TRIM(CAST(${draftWorkdayColumn} AS CHAR)) REGEXP '^[0-9]+([.][0-9]+)?$' THEN CAST(${draftWorkdayColumn} AS DECIMAL(20,6)) END` : 'NULL'} AS draftWorkingDay,
             ${draftDailyFields.trans ? 'totalTransAmount' : 'NULL'} AS draftTransAmount,
             ${draftDailyFields.fees ? 'totalHandFees' : 'NULL'} AS draftHandFees,
             ROW_NUMBER() OVER (
               PARTITION BY businessdate, username
               ORDER BY CASE WHEN actu_per='实际' THEN 1 ELSE 0 END DESC,
                        COALESCE(updateDate, creatDate) DESC,
                        creatDate DESC
             ) rn
      FROM ods_gz_hnzf_draft_data_alldata
      WHERE HEX(businesstype)=?
        AND actu_per='实际'
    )
    SELECT businessdate, username, grouptype, position, hire_date, actu_per, updateDate, creatDate, feesOverFive, draftWorkingDay, draftTransAmount, draftHandFees
    FROM ranked WHERE rn=1
    ORDER BY businessdate, username
  `, [HEX]);
  let draft;
  let feeFieldMissing = false;
  try {
    [draft] = await readDraft(true);
  } catch (error) {
    if (error.code !== 'ER_BAD_FIELD_ERROR') throw error;
    [draft] = await readDraft(false);
    feeFieldMissing = true;
    console.warn('产能：底稿查询未找到 feesOverFive，手续费档位图显示待补。');
  }

  const [attendanceFields] = await conn.query(`
    SELECT COLUMN_NAME AS field_name
    FROM information_schema.COLUMNS
    WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME='ods_gz_hr_attendance'
      AND LOWER(COLUMN_NAME) IN ('actualworkingday','leave_date')
  `);
  const fields = new Set(attendanceFields.map(row => row.field_name.toLowerCase()));
  const hasActualDays = fields.has('actualworkingday');
  const hasLeaveDate = fields.has('leave_date');
  const maxNonnegativeDays = column => `
    MAX(CASE WHEN TRIM(CAST(${column} AS CHAR)) REGEXP '^[0-9]+([.][0-9]+)?$'
             THEN CAST(${column} AS DECIMAL(20,6)) END)`;
  const actualDaysSql = hasActualDays ? maxNonnegativeDays('actualworkingDay') : 'NULL';
  const [attendance] = await conn.query(`
    SELECT businessdate, username,
           MAX(employeeID) AS employeeID,
           MAX(position) AS position,
           MAX(hire_date) AS hire_date,
           MAX(CAST(effective_labor AS DECIMAL(20, 6))) AS effective_labor,
           ${actualDaysSql} AS actualworkingDay,
           MAX(actu_per) AS actu_per,
           MAX(updateDate) AS updateDate,
           MAX(creatDate) AS creatDate
    FROM ods_gz_hr_attendance
    WHERE HEX(businesstype)=?
      AND actu_per='实际'
    GROUP BY businessdate, username
    ORDER BY businessdate, username
  `, [HEX]);

  const [original] = await conn.query(`
    SELECT businessdate, username,
           SUM(totalTransAmount) AS totalTransAmount,
           SUM(COALESCE(totalHandFees, 0)) AS totalHandFees,
           SUM(COALESCE(totalOrders, 0)) AS totalOrders,
           MAX(monthtype) AS monthtype,
           MAX(actu_per) AS actu_per,
           MAX(updateDate) AS updateDate,
           MAX(creatDate) AS creatDate
    FROM ods_gz_hnzf_original_data_alldata
    WHERE actu_per='实际'
    GROUP BY businessdate, username
    ORDER BY businessdate, username
  `);

  const [hireEvents] = await conn.query(`
    SELECT DISTINCT username, hire_date, ${hasLeaveDate ? 'leave_date' : 'NULL'} AS leave_date
    FROM ods_gz_hr_attendance
    WHERE HEX(businesstype)=? AND actu_per='实际'
      AND (hire_date IS NOT NULL ${hasLeaveDate ? 'OR leave_date IS NOT NULL' : ''})
  `, [HEX]);
  return { draft, attendance, original, hireEvents, hasActualDays, draftWorkdayColumn, draftDailyFields, hasLeaveDate, feeFieldMissing };
}

function byMonth(rows) {
  const map = new Map();
  for (const row of rows) {
    if (!map.has(row.businessdate)) map.set(row.businessdate, []);
    map.get(row.businessdate).push(row);
  }
  return map;
}

function compareFrontlineAttendance(month, frontline, drafts) {
  const draftDays = new Map(drafts.map(row => [row.username, row.draftWorkingDay]));
  const pairs = frontline.map(row => ({
    actual: numberOrNull(row.actualworkingDay),
    working: numberOrNull(draftDays.get(row.username)),
  }));
  const withActual = pairs.filter(row => row.actual !== null && row.actual >= 0);
  const withWorking = pairs.filter(row => row.working !== null && row.working >= 0);
  const paired = withActual.filter(row => row.working !== null && row.working >= 0);
  return {
    month, frontline_count: pairs.length,
    actual_valid: withActual.length, working_valid: withWorking.length,
    actual_days_total: withActual.length ? sum(withActual, row => row.actual) : null,
    working_days_total: withWorking.length ? sum(withWorking, row => row.working) : null,
    working_fills_actual: withWorking.length - paired.length,
    actual_only_count: withActual.length - paired.length,
    paired_count: paired.length,
    paired_actual_days: paired.length ? sum(paired, row => row.actual) : null,
    paired_working_days: paired.length ? sum(paired, row => row.working) : null,
  };
}

function buildProductivityPayload(src) {
  const draftMap = byMonth(src.draft);
  const attMap = byMonth(src.attendance);
  const origMap = byMonth(src.original);
  const months = [...new Set([...draftMap.keys(), ...attMap.keys(), ...origMap.keys()])]
    .filter((m) => draftMap.has(m) && attMap.has(m) && origMap.has(m))
    .sort();

  const monthly = {};
  const trend = [];
  const attendanceFieldComparison = {
    sourceField: src.draftWorkdayColumn ? 'ods_gz_hnzf_draft_data_alldata.' + src.draftWorkdayColumn : null,
    checkedDraftColumns: ['workingDays'],
    status: src.hasActualDays === true && src.draftWorkdayColumn ? 'available' :
      src.draftWorkdayColumn === null ? 'draftWorkingDayMissing' : 'notAvailable',
    rows: [],
  };

  for (const month of months) {
    const dayCount = daysInMonth(month);
    const drafts = draftMap.get(month) || [];
    const draftGroup = new Map(drafts.map((r) => [r.username, r.grouptype || '未分组']));
    const attendance = (attMap.get(month) || []).map((r) => ({ ...r, grouptype: draftGroup.get(r.username) || '未分组' }));
    const originals = (origMap.get(month) || []).filter((r) => draftGroup.has(r.username)).map((r) => ({ ...r, grouptype: draftGroup.get(r.username) || '未分组' }));

    const totalTrans = sum(originals, (r) => num(r.totalTransAmount));
    const totalFees = sum(originals, (r) => num(r.totalHandFees));
    const totalOrders = sum(originals, (r) => num(r.totalOrders));
    const laborDays = sum(attendance, (r) => num(r.effective_labor));
    const avgLabor = div(laborDays, dayCount);
    const frontline = attendance.filter(row => FRONTLINE.has(row.position));
    if (attendanceFieldComparison.status === 'available') {
      attendanceFieldComparison.rows.push(compareFrontlineAttendance(month, frontline, drafts));
    }
    const frontlineAvg = sum(frontline, row => num(row.effective_labor)) / dayCount;
    const actualDays = frontline.map(row => numberOrNull(row.actualworkingDay));
    const missingActualDays = actualDays.filter(value => value === null || value < 0).length;
    const frontlineActualDays = frontline.length && missingActualDays === 0 ? sum(actualDays, value => value) : null;
    const fees = feeDistribution(drafts);
    const dailyEfficiency = {
      trans: draftDailyProductivity(drafts, 'draftTransAmount', src.draftWorkdayColumn && src.draftDailyFields?.trans),
      fees: draftDailyProductivity(drafts, 'draftHandFees', src.draftWorkdayColumn && src.draftDailyFields?.fees),
    };

    const groupNames = [...new Set([...attendance.map((r) => r.grouptype), ...originals.map((r) => r.grouptype)])];
    const groups = groupNames.map((group) => {
      const gOrig = originals.filter((r) => r.grouptype === group);
      const gAtt = attendance.filter((r) => r.grouptype === group);
      const trans = sum(gOrig, (r) => num(r.totalTransAmount));
      const fees = sum(gOrig, (r) => num(r.totalHandFees));
      const orders = sum(gOrig, (r) => num(r.totalOrders));
      const gLaborDays = sum(gAtt, (r) => num(r.effective_labor));
      const gAvgLabor = div(gLaborDays, dayCount);
      const groupFrontlineAvg = sum(gAtt.filter(row => FRONTLINE.has(row.position)), row => num(row.effective_labor)) / dayCount;
      return {
        group,
        trans,
        fees,
        orders,
        laborDays: gLaborDays,
        avgLabor: gAvgLabor,
        perCapitaTrans: ratio(trans, groupFrontlineAvg),
        perCapitaFees: ratio(fees, groupFrontlineAvg),
        weight: div(trans, totalTrans),
        avgTicket: div(trans, orders),
        feeRatio: div(fees, trans)
      };
    }).filter((g) => g.trans || g.fees || g.orders || g.laborDays).sort((a, b) => b.trans - a.trans);

    monthly[month] = {
      kpi: {
        totalTrans,
        totalFees,
        totalOrders,
        laborDays,
        avgLabor,
        frontlineAvg,
        frontlineActualDays,
        actualDaysCoverage: { frontline: frontline.length, missing: missingActualDays, fieldAvailable: src.hasActualDays !== false },
        perCapitaTrans: ratio(totalTrans, frontlineAvg),
        perCapitaFees: ratio(totalFees, frontlineAvg),
        perCapitaOrders: div(totalOrders, avgLabor),
        avgTicket: div(totalTrans, totalOrders),
        feeRatio: div(totalFees, totalTrans)
      },
      groups,
      dailyEfficiency,
      feeCounts: fees.counts,
      feeCoverage: { eligible: fees.eligible, missing: fees.missing, fieldMissing: Boolean(src.feeFieldMissing) },
    };

    trend.push({
      month,
      totalTrans,
      totalFees,
      totalOrders,
      perCapitaTrans: ratio(totalTrans, frontlineAvg),
      perCapitaFees: ratio(totalFees, frontlineAvg),
      dailyPerCapitaTrans: dailyEfficiency.trans.value,
      dailyPerCapitaFees: dailyEfficiency.fees.value,
      avgTicket: div(totalTrans, totalOrders),
      feeRatio: div(totalFees, totalTrans)
    });
  }

  const defaultMonth = months[months.length - 1];
  const sampleMonth = months.includes('2025-12') ? '2025-12' : defaultMonth;
  return {
    biz: BIZ,
    generatedAt: new Date().toLocaleString('zh-CN', { hour12: false }),
    months,
    defaultMonth,
    sampleMonth,
    trend,
    monthly,
    dailyEfficiencyDefinition: DAILY_EFFICIENCY_DEFINITION,
    attendanceFieldComparison,
    notes: [
      '原始数据表历史月份的 businesstype 多为空值，因此看板采用同月底稿名单回连原始表来锁定“湖南电销-账分”人员范围。',
      '原始数据表按 businessdate + username 汇总 totalTransAmount、totalHandFees、totalOrders，保留 4/5 月的负手续费调整记录。',
      'effective_labor 为月度人天口径，人均交易额、手续费使用一线有效人力，人均单量使用整体有效人力。',
      '各小组指标使用底稿表 dedupe 后的 grouptype 做映射。'
    ]
  };
}

function buildNewcomerPayload(src) {
  const drafts = byMonth(src.draft);
  const attendance = byMonth(src.attendance);
  const original = byMonth(src.original);
  const months = [...drafts.keys()].filter(month => attendance.has(month) && original.has(month)).sort();
  const hires = indexHires(src.hireEvents || src.attendance, src.draft);
  const monthly = {};
  for (const month of months) {
    const roster = new Set(drafts.get(month).map(row => row.username));
    const trans = new Map(original.get(month).filter(row => roster.has(row.username))
      .map(row => [row.username,numberOrNull(row.totalTransAmount)]));
    const attendanceRows = attendance.get(month);
    const labor = new Map(attendanceRows.map(row => [row.username,num(row.effective_labor)]));
    const actualDays = new Map(attendanceRows.map(row => [row.username,numberOrNull(row.actualworkingDay)]));
    monthly[month] = { cohorts: calculateNewHireMonth(month, hires, trans, labor, src.hasLeaveDate === true, actualDays),
      leaveDateAvailable: src.hasLeaveDate === true };
  }
  return { biz:BIZ, generatedAt:new Date().toLocaleString("zh-CN",{hour12:false}), months,
    defaultMonth:months.at(-1), monthly };
}

function buildProductivityMarkdown(payload) {
  const s = payload.monthly[payload.sampleMonth];
  const groupRows = s.groups.map((g) => `| ${g.group} | ${fm(g.trans)} 元 | ${fm(g.perCapitaTrans)} 元 | ${fp(g.weight)} | ${fm(g.avgTicket)} 元 | ${fp(g.feeRatio)} |`).join('\n');
  return `# 产能分析标准文档

## 文档信息
| 项目 | 内容 |
|------|------|
| 版本 | V1.0 |
| 更新日期 | ${new Date().toLocaleDateString('zh-CN')} |
| 适用项目 | ${payload.biz} |
| 生成脚本 | \`generate_productivity_newcomer_dashboards.js\` |
| HTML 报告 | \`productivity_dashboard.html\` |

---

## 一、关键指标
| 指标名称 | 公式 | 说明 |
|---------|------|------|
| 月度总交易额 | \`sum(totalTransAmount)\` | 来自原始数据表 |
| 人均交易额 | 月度总交易额 / 一线有效人力 | \`effective_labor\` 按日均有效人力折算 |
| 月度总手续费 | \`sum(totalHandFees)\` | 来自原始数据表 |
| 人均手续费 | 月度总手续费 / 一线有效人力 | 同上 |
| 日人均交易额 | 非零 totalTransAmount 合计 / 同批 workingDays 合计 | 项目最新实际底稿，剔除空员工标识 |
| 日人均手续费 | 非零 totalHandFees 合计 / 同批 workingDays 合计 | 项目最新实际底稿，剔除空员工标识 |
| 月度总成功单量 | \`sum(totalOrders)\` | 来自原始数据表 |
| 人均单量 | 月度总成功单量 / 日均有效人力 | 同上 |
| 户均 | 月度总交易额 / 月度总成功单量 | 反映单户平均交易额 |
| 中收比 | 月度总手续费 / 月度总交易额 | 反映手续费产出效率 |

---

## 二、指标口径与计算公式
### 1. 月度总交易额
\`\`\`
月度总交易额 = sum(totalTransAmount)
人均交易额 = 月度总交易额 / 一线有效人力
各小组人均交易额 = 各小组总交易额 / 对应小组一线有效人力
各小组交易额权重 = 各小组总交易额 / 月度总交易额
\`\`\`

### 2. 月度总手续费
\`\`\`
月度总手续费 = sum(totalHandFees)
人均手续费 = 月度总手续费 / 一线有效人力
各小组人均手续费 = 各小组总手续费 / 对应小组一线有效人力
\`\`\`

### 3. 月度总成功单量
\`\`\`
月度总成功单量 = sum(totalOrders)
人均单量 = 月度总成功单量 / 日均有效人力
\`\`\`

### 4. 户均与中收比
\`\`\`
户均 = 月度总交易额 / 月度总成功单量
各小组户均 = 各小组总交易额 / 各小组总成功单量
中收比 = 月度总手续费 / 月度总交易额
各小组中收比 = 各小组总手续费 / 各小组总交易额
\`\`\`

---

## 三、数据来源与过滤逻辑
| 数据表 | 用途 |
|-------|------|
| \`ods_gz_hnzf_original_data_alldata\` | 交易额、手续费、成功单量（仅使用 \`actu_per=实际\`） |
| \`ods_gz_hr_attendance\` | 有效人力、hire_date（仅使用 \`actu_per=实际\`） |
| \`ods_gz_hnzf_draft_data_alldata\` | 小组映射、项目 roster 过滤（仅使用 \`actu_per=实际\`） |

### 特别说明
- 历史月份原始数据表的 \`businesstype\` 多为空，因此看板采用“同月底稿名单回连原始表”的方式锁定“湖南电销-账分”人员。
- 原始数据表仅使用 \`actu_per=实际\` 的记录后，再按 \`businessdate + username\` 汇总，以保留 4/5 月出现的负手续费调整行。
- \`effective_labor\` 是月度人天口径，先按当月自然天数折算为有效人力。

---

## 四、筛选条件
- 业务日期（\`businessdate\`）：按月份切片器筛选
- 业务类型：通过底稿表过滤为“${payload.biz}”
- 记录类型（\`actu_per\`）：仅使用 \`实际\`
- 小组口径：底稿表 dedupe 后的 \`grouptype\`

---

## 五、样例输出（${payload.sampleMonth}）
| 指标 | 数值 |
|------|------|
| 月度总交易额 | ${fm(s.kpi.totalTrans)} 元 |
| 人均交易额 | ${fm(s.kpi.perCapitaTrans)} 元 |
| 月度总手续费 | ${fm(s.kpi.totalFees)} 元 |
| 人均手续费 | ${fm(s.kpi.perCapitaFees)} 元 |
| 月度总成功单量 | ${fi(s.kpi.totalOrders)} |
| 人均单量 | ${fm(s.kpi.perCapitaOrders)} |
| 户均 | ${fm(s.kpi.avgTicket)} 元 |
| 中收比 | ${fp(s.kpi.feeRatio)} |

### ${payload.sampleMonth} 小组效率样例
| 小组 | 小组总交易额 | 小组人均交易额 | 交易额权重 | 户均 | 中收比 |
|------|--------------|----------------|-----------|------|--------|
${groupRows}
`;
}

function buildNewcomerMarkdown() {
  return `# 新人分析标准文档

- 以所选自然月为锚点。T 月入职窗口为上月 15 日至所选月月末。T+1 与 T+2 各向前移动一个月。
- 每个入职窗口同一员工计一次。窗口互有重叠，各自统计。
- 入职批次当月流失率 = 窗口内入职且在所选自然月离职的人数 ÷ 窗口入职人数。离职日期取 ods_gz_hr_attendance.leave_date。
- 入职批次人均产能 = 窗口内人员在所选自然月交易额合计 ÷ 同批人员在所选自然月有效人力。有效人力为考勤有效人天合计除以当月自然天数。
- 日人均产能卡片按入职批次汇总所选月有效交易额和同批实出勤天数，计算交易额合计 ÷ 实出勤天数合计（万元/天）。有效出勤大于 0 的零交易额计入。实出勤为 0 或交易额、实出勤缺失时，该记录不参与计算。分母为 0 时显示「待补数据」。
- 六张指标卡展示所选月。流失率趋势展示截至所选月的近 12 个自然月。
- 当月新人产能分布按 T 月、T+1 月、T+2 月展示个人当月交易额 ÷ 实出勤天数（万元/天）。交易额取实际底稿名单内同月同员工的原始交易额汇总。交易额为 0 且实出勤大于 0 时画在 0，交易额缺失或实出勤缺失、为 0 时不画点。
- 点击点位后展示对应员工的姓名、该批次入职日期、所选自然月离职状态、实出勤天数、交易额和日均交易额。沿用现有员工标识。若同一员工有多个符合窗口的入职日期，列出这些日期，保留一人一个点。若缺离职字段，状态显示「待核实」。实名下钻字段随公开快照发布。
- 当月实出勤天数取 ods_gz_hr_attendance.actualworkingDay，按同月同员工关联，沿用同人同月最大非负有效值。0 天按实显示，缺值显示「暂无数据」。
- 散点图按三个批次分别绘制日均交易额基准线。基准 = 所选月之前 6 个完整自然月的有效交易额合计 ÷ 同批记录的有效实出勤天数合计。零交易额且出勤大于 0 的记录计入。基准期月快照不完整或没有有效记录时，基准线留空。
- 散点图的菱形旁显示当月日人均产能（万元/天）和当月 ÷ 基准的百分比。产能与同批次卡片一致。百分比用未舍入的当月值和前 6 个月基准计算，基准不大于 0 或缺数时留空。
- 流失率基准按 T 月、T+1 月、T+2 月逐月计算。每个月的基准为其前 6 个完整自然月的离职人数合计 ÷ 入职人数合计。已确认的 0 人计入，任一月缺人数或 6 个月入职合计为 0 时留空。趋势图以同色平滑虚线连接各月基准，指标卡以百分点显示所选月与该月基准的差。
- 流失率卡片并列显示当月值和基准，低于基准显示绿色对勾，高于基准显示橙红色提示。百分点差基于未舍入的流失率，卡片保留当月离职与入职人数。
- 缺分母或未取得源数据的指标留空。
`;
}

function buildProductivityHtml(payload, { combinedPreview = false } = {}) {
  payload.feeLabels = FEE_LABELS;
  payload.feeBandRanges = FEE_BAND_RANGES;
  payload.dailyEfficiencyNeedsRefresh = payload.dailyEfficiencyDefinition !== DAILY_EFFICIENCY_DEFINITION;
  // 只使用新版底稿口径，旧快照的日人均不混入趋势图。
  for (const row of payload.trend) {
    const efficiency = payload.monthly[row.month]?.dailyEfficiency;
    row.dailyPerCapitaTrans = efficiency?.trans?.value ?? null;
    row.dailyPerCapitaFees = efficiency?.fees?.value ?? null;
  }
  return `<!DOCTYPE html><html lang="zh-CN"><head><meta charset="UTF-8"/><meta name="viewport" content="width=device-width,initial-scale=1"/><title>产能分析看板</title><script src="./echarts.min.js"></script><style>
body{margin:0;font-family:"Microsoft YaHei","PingFang SC",sans-serif;background:#f5f1ea;color:#271f18}.wrap{max-width:1500px;margin:18px auto;padding:0 12px;display:grid;gap:18px}.top,.panel{background:#fffaf4;border:1px solid #e5d9c8;border-radius:22px;box-shadow:0 12px 28px rgba(70,45,24,.08)}.top{padding:24px}.row{display:flex;justify-content:space-between;gap:16px;flex-wrap:wrap}.title{display:grid;gap:10px}.eyebrow{font-size:12px;letter-spacing:.08em;text-transform:uppercase;color:#6d5d4d;font-weight:700}.title h1{margin:0;font-size:36px;letter-spacing:-.03em}.desc{margin:0;color:#6d5d4d;font-size:15px;line-height:1.7;max-width:920px}.control{min-width:280px;display:grid;gap:8px;align-content:start}.label{font-size:12px;color:#6d5d4d;letter-spacing:.08em;text-transform:uppercase;font-weight:700}.meta{color:#6d5d4d;font-size:13px;line-height:1.7}.chips{display:flex;gap:8px;flex-wrap:wrap}.chip{padding:8px 12px;border-radius:999px;background:#fff;border:1px solid #e5d9c8;color:#6d5d4d;font-size:13px}.chip strong{color:#271f18}select{padding:12px 14px;border-radius:14px;border:1px solid #d8c8b5;background:#fff;font-size:15px;font-weight:700}.kpis{display:grid;grid-template-columns:repeat(6,minmax(0,1fr));gap:12px;margin-top:16px}.kpi{padding:16px;border:1px solid #eadfce;border-radius:18px;background:linear-gradient(180deg,rgba(255,255,255,.92),rgba(255,248,241,.96));display:grid;gap:8px}.kpi .t{font-size:13px;color:#6d5d4d;font-weight:700}.kpi .v{font-size:30px;font-weight:800;letter-spacing:-.03em}.kpi .f{font-size:13px;color:#6d5d4d;line-height:1.5}.board{display:grid;grid-template-columns:1.14fr .86fr;gap:18px}.stack{display:grid;gap:18px}.panel{padding:18px}.ph{display:flex;justify-content:space-between;gap:12px;align-items:flex-end;flex-wrap:wrap;margin-bottom:12px}.pt{margin:0;font-size:20px}.ps{margin:6px 0 0;color:#6d5d4d;font-size:13px;line-height:1.6;max-width:760px}.grid2{display:grid;grid-template-columns:1fr 1fr;gap:12px}.chart{width:100%;height:340px}.chart.tall{height:460px}.table{overflow:auto;border:1px solid #eadfce;border-radius:16px;background:rgba(255,255,255,.8)}table{width:100%;border-collapse:collapse;font-size:14px}thead{background:rgba(217,177,118,.22)}th,td{padding:10px 12px;text-align:left;border-bottom:1px solid #eadfce;white-space:nowrap}tbody tr:last-child td{border-bottom:none}.good{color:#1f7a4f;font-weight:700}.warn{color:#8f5634;font-weight:700}@media(max-width:1320px){.kpis{grid-template-columns:repeat(3,minmax(0,1fr))}.board{grid-template-columns:1fr}}@media(max-width:860px){.kpis{grid-template-columns:repeat(2,minmax(0,1fr))}.grid2{grid-template-columns:1fr}.chart,.chart.tall{height:300px}}@media(max-width:560px){.kpis{grid-template-columns:1fr}}</style></head><body><div class="wrap"><section class="top"><div class="row"><div class="title"><div class="eyebrow">Productivity Dashboard</div><h1>产能分析看板</h1></div><div class="control"><div class="label">月份切片器</div><select id="month"></select><div class="meta" id="meta"></div></div></div><div class="kpis" id="kpis"></div></section><section class="board"><div class="stack"><article class="panel"><div class="ph"><div><h2 class="pt">月度总量趋势</h2><p class="ps">同时观察交易额、手续费和成功单量，判断规模变化是否来自产出扩张还是手续费结构变化。</p></div></div><div id="trend" class="chart"></div></article><article class="panel"><div class="ph"><div><h2 class="pt">小组交易额权重</h2>${combinedPreview ? '' : '<p class="ps">按小组展示交易额权重，标签同步给出交易额和权重，便于快速识别主要产能来源。</p>'}</div></div><div id="weight" class="chart tall"></div><div class="table"><table><thead><tr><th>小组</th><th>交易额</th><th>人均交易额</th><th>手续费</th><th>人均手续费</th><th>成功单量</th><th>权重</th><th>户均</th><th>中收比</th></tr></thead><tbody id="groupBody"></tbody></table></div></article></div><div class="stack"><article class="panel"><div class="ph"><div><h2 class="pt">效率趋势</h2><p class="ps">按月对比日人均交易额和日人均手续费。</p><p class="ps" id="effStatus"></p></div></div><div id="eff" class="chart"></div></article><article class="panel"><div class="ph"><h2 class="pt">各小组户均及中收比</h2></div><div id="groupEfficiency" class="chart"></div></article><article class="panel"><div class="ph"><h2 class="pt">一线手续费档位人数</h2><p class="ps" id="feeStatus"></p></div><div id="feeBands" class="chart"></div></article></div></section></div><script>
const D=${JSON.stringify(payload)};const NF=new Intl.NumberFormat('zh-CN',{minimumFractionDigits:2,maximumFractionDigits:2});const money=v=>v == null ? "待补数据" : NF.format(Number(v||0))+' 元';const wan=v=>v == null ? "待补数据" : NF.format(Number(v||0)/10000)+' 万';const pct=v=>NF.format(Number(v||0)*100)+'%';const qty=v=>v == null ? '待补数据' : NF.format(Number(v||0));const cls=v=>Number(v||0)>=.25?'warn':'good';const card=(t,v,f)=>'<div class="kpi"><div class="t">'+t+'</div><div class="v">'+v+'</div><div class="f">'+f+'</div></div>';const C={trend:echarts.init(document.getElementById('trend')),eff:echarts.init(document.getElementById('eff')),weight:echarts.init(document.getElementById('weight')),groupEfficiency:echarts.init(document.getElementById('groupEfficiency')),feeBands:echarts.init(document.getElementById('feeBands'))};
function meta(month){const m=D.monthly[month];document.getElementById('meta').innerHTML='生成时间：'+D.generatedAt+'<br>默认月份：'+D.defaultMonth+'<br>日均有效人力：'+qty(m.kpi.avgLabor)+' 人';}
const combinedPreview = ${combinedPreview};
const scaledMoney = (value, divisor, unit) => value == null ? '待补数据' : NF.format(value / divisor) + ' ' + unit;
function kpis(month){const m=D.monthly[month];document.getElementById('kpis').innerHTML=[card('月度总交易额',combinedPreview ? scaledMoney(m.kpi.totalTrans, 100000000, '亿元') : wan(m.kpi.totalTrans),'户均 '+money(m.kpi.avgTicket)),card('人均交易额',wan(m.kpi.perCapitaTrans),'一线有效人力 '+qty(m.kpi.frontlineAvg)),card('月度总手续费',wan(m.kpi.totalFees),'中收比 '+pct(m.kpi.feeRatio)),card('人均手续费',combinedPreview ? scaledMoney(m.kpi.perCapitaFees, 10000, '万元') : money(m.kpi.perCapitaFees),'总手续费 '+money(m.kpi.totalFees)),card('月度总成功单量',qty(m.kpi.totalOrders),'人均单量 '+NF.format(Number(m.kpi.perCapitaOrders||0))),card('各小组权重峰值',pct(Math.max(0,...m.groups.map(x=>x.weight))),'头部小组交易额占比')].join('');}
function trend(){
  const moneyTooltip = combinedPreview ? { valueFormatter: value => scaledMoney(value, 10000, '万') } : undefined;
  const ordersTooltip = combinedPreview ? { valueFormatter: value => scaledMoney(value, 1000, 'k') } : undefined;
  C.trend.setOption({color:['#d9ad70','#b86533','#5f8d77'],tooltip:{trigger:'axis'},legend:{top:0,textStyle:{color:'#725e49'}},grid:{left:70,right:70,top:48,bottom:40},xAxis:{type:'category',data:D.trend.map(x=>x.month),axisLabel:{color:'#725e49'}},yAxis:[{type:'value',axisLabel:{color:'#725e49',formatter:v=>(v/10000).toFixed(0)+'万'},splitLine:{lineStyle:{color:'rgba(109,81,48,.08)'}}},{type:'value',axisLabel:{color:'#725e49',formatter:v=>(v/1000).toFixed(0)+'k'},splitLine:{show:false}}],series:[{name:'总交易额',type:'bar',barWidth:22,tooltip:moneyTooltip,data:D.trend.map(x=>x.totalTrans),itemStyle:{borderRadius:[10,10,0,0],color:'#d9ad70'}},{name:'总手续费',type:'bar',barWidth:22,tooltip:moneyTooltip,data:D.trend.map(x=>x.totalFees),itemStyle:{borderRadius:[10,10,0,0],color:'#b86533'}},{name:'总成功单量',type:'line',smooth:true,yAxisIndex:1,tooltip:ordersTooltip,data:D.trend.map(x=>x.totalOrders),itemStyle:{color:'#5f8d77'}}]});}
function efficiency(){
  const fields=[['日人均交易额','dailyPerCapitaTrans'],['日人均手续费','dailyPerCapitaFees']];
  const values=D.trend.flatMap(row=>fields.map(([,key])=>row[key])).filter(Number.isFinite);
  // 跨两个数量级时使用对数显示，保留原金额及异常月份，避免单点压扁其他月份。
  const logScale=values.length>0 && Math.min(...values)>0 && Math.max(...values)/Math.min(...values)>=100;
  C.eff.setOption({
    title:values.length?undefined:{text:'暂无可计算的日人均数据',left:'center',top:'middle',textStyle:{fontSize:14}},
    color:['#c08b54','#579174'],tooltip:{trigger:'axis',valueFormatter:money},legend:{top:0},
    grid:{left:20,right:22,top:58,bottom:35,containLabel:true},
    xAxis:{type:'category',data:D.trend.map(row=>row.month)},
    yAxis:{type:logScale?'log':'value',name:logScale?'元/人天（对数）':'元/人天',
      axisLabel:{formatter:v=>Math.abs(Number(v))>=10000?wan(v):fmtAxis(v)}},
    series:fields.map(([name,key])=>({name,type:'line',connectNulls:false,data:D.trend.map(row=>row[key]??null)}))
  });
}
function fmtAxis(value){return Number(value).toLocaleString('zh-CN',{maximumFractionDigits:2});}
function structure(month){
  const m=D.monthly[month];
  const assignedGroups=m.groups.filter(row=>row.group!=='未分组');
  C.groupEfficiency.setOption({color:['#c08b54','#579174'],tooltip:{trigger:'axis'},legend:{top:0},grid:{left:65,right:55,bottom:62},xAxis:{type:'category',data:assignedGroups.map(row=>row.group),axisLabel:{rotate:20}},yAxis:[{type:'value',name:'元/单'},{type:'value',name:'中收比',axisLabel:{formatter:v=>pct(v)}}],series:[{name:'户均',type:'bar',data:assignedGroups.map(row=>row.avgTicket)},{name:'中收比',type:'line',yAxisIndex:1,data:assignedGroups.map(row=>row.feeRatio)}]});
  const coverage=m.feeCoverage;
  const hasCounts=m.feeCounts?.length===D.feeLabels.length;
  const status=hasCounts
    ? '已分档 '+(coverage.eligible-coverage.missing)+' / '+coverage.eligible+' 人 · 零及负数计入一档'
    : !coverage || coverage.fieldMissing ? '待刷新：底稿 feesOverFive'
      : coverage.eligible ? '当月一线人员的 feesOverFive 均缺失' : '当月底稿未识别到一线人员';
  document.getElementById('feeStatus').textContent=status;
  C.feeBands.setOption({color:['#c08b54'],tooltip:{trigger:'axis',formatter:points=>{
    const bar=points[0];
    return bar.name+'（'+D.feeBandRanges[bar.dataIndex]+' 万元）<br>人数：'+bar.value;
  }},grid:{left:48,right:20,top:32,bottom:40},xAxis:{type:'category',data:D.feeLabels},yAxis:{type:'value',minInterval:1},series:[{name:'人数',type:'bar',label:{show:true,position:'top'},data:hasCounts?m.feeCounts:[]}]});
}
function weight(month){
  const groups = D.monthly[month].groups;
  const visibleGroups = combinedPreview ? groups.filter(row => row.group !== '未分组') : groups;
  const gs = [...visibleGroups].sort((a,b) => a.trans-b.trans);
  C.weight.setOption({tooltip:{trigger:'axis',axisPointer:{type:'shadow'},formatter:p=>{const x=gs[p[0].dataIndex];return[x.group,'交易额：'+money(x.trans),'交易额权重：'+pct(x.weight),'人均交易额：'+money(x.perCapitaTrans),'人均手续费：'+money(x.perCapitaFees),'户均：'+money(x.avgTicket),'中收比：'+pct(x.feeRatio)].join('<br>')}},grid:{left:116,right:170,top:26,bottom:26},xAxis:{type:'value',axisLabel:{color:'#725e49',formatter:v=>(v*100).toFixed(0)+'%'},splitLine:{lineStyle:{color:'rgba(109,81,48,.08)'}}},yAxis:{type:'category',data:gs.map(x=>x.group),axisLine:{show:false},axisTick:{show:false},axisLabel:{color:'#725e49',fontSize:14}},series:[{type:'bar',barWidth:32,clip:false,data:gs.map(x=>({value:x.weight,trans:x.trans})),label:{show:true,position:'right',distance:10,color:'#8f5634',fontSize:13,formatter:p=>wan(p.data.trans)+' / '+pct(p.data.value)},itemStyle:{borderRadius:[16,16,16,16],color:new echarts.graphic.LinearGradient(0,0,1,0,[{offset:0,color:'#edd29d'},{offset:1,color:'#b96d39'}])}}]});document.getElementById('groupBody').innerHTML=visibleGroups.map(x=>'<tr><td>'+x.group+'</td><td>'+money(x.trans)+'</td><td>'+money(x.perCapitaTrans)+'</td><td>'+money(x.fees)+'</td><td>'+money(x.perCapitaFees)+'</td><td>'+qty(x.orders)+'</td><td class="'+cls(x.weight)+'">'+pct(x.weight)+'</td><td>'+money(x.avgTicket)+'</td><td>'+pct(x.feeRatio)+'</td></tr>').join('');}

function efficiencyStatus(month){
  const efficiency=D.monthly[month].dailyEfficiency;
  const summary=(name,metric)=>{
    if(metric?.employeeCount==null) return name+'待刷新底稿字段';
    if(!metric.employeeCount) return name+'无非零记录';
    if(metric.missingWorkingDays) return name+'对应 '+qty(metric.missingWorkingDays)+' 人缺底稿工作天数';
    return name+'对应 '+qty(metric.employeeCount)+' 人、'+qty(metric.workingDays)+' 人天；'+money(metric.value);
  };
  const message=D.dailyEfficiencyNeedsRefresh?'（改口径前快照，待刷新）':'';
  document.getElementById('effStatus').textContent=month+message+'：'+summary('交易额',efficiency?.trans)+' / '+summary('手续费',efficiency?.fees);
}

function refresh(month){meta(month);kpis(month);structure(month);weight(month);efficiencyStatus(month);}const month=document.getElementById('month');month.innerHTML=D.months.map(m=>'<option value="'+m+'">'+m+'</option>').join('');month.value=D.defaultMonth;trend();efficiency();refresh(D.defaultMonth);month.addEventListener('change',e=>refresh(e.target.value));window.addEventListener('resize',()=>Object.values(C).forEach(c=>c.resize()));</script></body></html>`;
}

function buildNewcomerHtml(payload, { combinedPreview = false } = {}) {
  const view = { biz: payload.biz, generatedAt: payload.generatedAt, months: payload.months,
    defaultMonth: payload.defaultMonth, stageLabels: STAGES, monthly: {} };
  for (const month of payload.months) {
    const row = payload.monthly[month];
    const cohorts = row?.cohorts?.every((cohort, index) => cohort.label === STAGES[index]) ? row.cohorts : null;
    view.monthly[month] = { cohorts, periods: Array.from({length:12},(_,i)=>shiftMonth(month,i-11)) };
  }
  // 旧快照只有汇总值，保留原趋势图直至生成了真实的员工级点位。
  const hasDistributions = Object.values(view.monthly).some(row =>
    row.cohorts?.some(cohort => Array.isArray(cohort.transactionAmounts)));
  const hasTransactionDetails = Object.values(view.monthly).some(row =>
    row.cohorts?.some(cohort => cohort.transactionDetails?.length));
  const hasActualAttendanceDetails = Object.values(view.monthly).some(row =>
    row.cohorts?.some(cohort => cohort.transactionDetails?.some(detail => Object.hasOwn(detail, 'actualWorkingDays'))));
  const transactionTable = hasTransactionDetails ? `
    <div id="transactionDrilldown" hidden>
      <h3 class="pt">员工当月明细</h3>
      <div class="table">
        <table>
          <thead><tr><th scope="col">姓名</th><th scope="col">入职时间</th><th scope="col">当月是否离职</th>${hasActualAttendanceDetails ? '<th scope="col">当月实出勤天数</th>' : ''}<th scope="col">当月交易额</th>${hasActualAttendanceDetails ? '<th scope="col">日均交易额</th>' : ''}</tr></thead>
          <tbody><tr><td id="drillName"></td><td id="drillHireDate"></td><td id="drillDeparture"></td>${hasActualAttendanceDetails ? '<td id="drillActualDays"></td>' : ''}<td id="drillAmount"></td>${hasActualAttendanceDetails ? '<td id="drillDailyAmount"></td>' : ''}</tr></tbody>
        </table>
      </div>
    </div>` : '';
  const distributionNote = hasActualAttendanceDetails
    ? '<strong>◆ 当月日人均产能 - 达成比例</strong> · 虚线为前 6 个月基准。'
    : '虚线为各批次前 6 个完整月的个人平均交易额，零值计入，缺失剔除。';
  const productivityPanel = hasDistributions
    ? '<h2 class="pt">当月新人产能分布</h2><p class="ps">' + distributionNote + '</p><p class="ps" id="distributionStatus"></p>'
    : '<h2 class="pt">入职批次人均产能近12个月</h2>';
  return `<!DOCTYPE html><html lang="zh-CN"><head><meta charset="UTF-8"/><meta name="viewport" content="width=device-width,initial-scale=1"/><title>新人分析看板</title><script src="./echarts.min.js"></script><style>
body{margin:0;font-family:"Microsoft YaHei","PingFang SC",sans-serif;background:#f4f0eb;color:#251f19}.wrap{max-width:1500px;margin:18px auto;padding:0 12px;display:grid;gap:18px}.top,.panel{background:#fffaf4;border:1px solid #e5d9c8;border-radius:22px;box-shadow:0 12px 28px rgba(70,45,24,.08)}.top{padding:24px}.row{display:flex;justify-content:space-between;gap:16px;flex-wrap:wrap}.title{display:grid;gap:10px}.eyebrow{font-size:12px;letter-spacing:.08em;text-transform:uppercase;color:#6d5d4d;font-weight:700}.title h1{margin:0;font-size:36px;letter-spacing:-.03em}.desc{margin:0;color:#6d5d4d;font-size:15px;line-height:1.7;max-width:920px}.control{min-width:280px;display:grid;gap:8px;align-content:start}.label{font-size:12px;color:#6d5d4d;letter-spacing:.08em;text-transform:uppercase;font-weight:700}.meta{color:#6d5d4d;font-size:13px;line-height:1.7}.chips{display:flex;gap:8px;flex-wrap:wrap}.chip{padding:8px 12px;border-radius:999px;background:#fff;border:1px solid #e5d9c8;color:#6d5d4d;font-size:13px}.chip strong{color:#251f19}select{padding:12px 14px;border-radius:14px;border:1px solid #d8c8b5;background:#fff;font-size:15px;font-weight:700}.kpis{display:grid;grid-template-columns:repeat(6,minmax(0,1fr));gap:12px;margin-top:16px}.kpi{padding:16px;border:1px solid #eadfce;border-radius:18px;background:linear-gradient(180deg,rgba(255,255,255,.92),rgba(255,248,241,.96));display:grid;gap:8px}.kpi .t{font-size:13px;color:#6d5d4d;font-weight:700}.kpi .v{font-size:30px;font-weight:800;letter-spacing:-.03em}.kpi .f{font-size:13px;color:#6d5d4d;line-height:1.5}.board{display:grid;grid-template-columns:1fr;gap:18px}.grid2{display:grid;grid-template-columns:1fr 1fr;gap:18px}.stack{display:grid;gap:18px}.panel{padding:18px}.ph{display:flex;justify-content:space-between;gap:12px;align-items:flex-end;flex-wrap:wrap;margin-bottom:12px}.pt{margin:0;font-size:20px}.ps{margin:6px 0 0;color:#6d5d4d;font-size:13px;line-height:1.6;max-width:760px}.chart{width:100%;height:340px}.chart.tall{height:430px}.table{overflow:auto;border:1px solid #eadfce;border-radius:16px;background:rgba(255,255,255,.8)}table{width:100%;border-collapse:collapse;font-size:14px}thead{background:rgba(160,124,83,.18)}th,td{padding:10px 12px;text-align:left;border-bottom:1px solid #eadfce;white-space:nowrap}tbody tr:last-child td{border-bottom:none}.tag{display:inline-flex;padding:4px 8px;border-radius:999px;background:rgba(185,109,57,.1);color:#8f5634;font-weight:700}.good{color:#1f7a4f;font-weight:700}@media(max-width:1320px){.kpis{grid-template-columns:repeat(3,minmax(0,1fr))}}@media(max-width:900px){.kpis{grid-template-columns:repeat(2,minmax(0,1fr))}.grid2{grid-template-columns:1fr}.chart,.chart.tall{height:300px}}@media(max-width:560px){.kpis{grid-template-columns:1fr}}
.turnover-values{display:flex;align-items:baseline;gap:6px;line-height:1.2}
.turnover-current{font-size:clamp(21px,1.65vw,29px);white-space:nowrap}
.turnover-reference{color:#6d5d4d;font-size:13px;font-weight:600;letter-spacing:0;white-space:nowrap}
.turnover-status{display:inline-flex;align-items:baseline;gap:4px;font-weight:700}
.turnover-status--below{color:#176348}
.turnover-status--above{color:#9b3519;background:#fbe6db;border-radius:6px;padding:2px 6px}
.turnover-status--neutral{color:#6d5d4d}
.turnover-counts{margin-top:4px}
</style></head><body><div class="wrap">
<section class="top"><div class="row"><h1>新人分析看板</h1><div class="control"><label class="label" for="month">月份切片器</label><select id="month"></select><div class="meta" id="meta"></div></div></div><div class="kpis" id="kpis"></div></section>
<section class="board"><article class="panel"><h2 class="pt">入职批次流失率近12个月</h2><p class="ps">虚线为各月的前 6 个月基准，按离职人数合计 ÷ 入职人数合计计算。</p><div class="chart" id="turnoverChart"></div></article><article class="panel">${productivityPanel}<div class="chart" id="productivityChart"></div>${transactionTable}</article></section></div>
<script>
const D = ${JSON.stringify(view)};
const C={turnover:echarts.init(document.getElementById('turnoverChart')),productivity:echarts.init(document.getElementById('productivityChart'))};
const fmt=new Intl.NumberFormat('zh-CN',{minimumFractionDigits:2,maximumFractionDigits:2});
const rate=v=>Number.isFinite(v)?fmt.format(v*100)+'%':'待补数据';
const money=v=>Number.isFinite(v)?fmt.format(v)+' 元/人':'待补数据';
const combinedPreview = ${combinedPreview};
const hasDistributions = ${hasDistributions};
const useDailyTransactions = ${hasActualAttendanceDetails};
const productivityCardMoney = combinedPreview
  ? value => Number.isFinite(value) ? fmt.format(value / 10000) + ' 万元/人' : '待补数据'
  : money;
const card=(title,value,foot)=>'<div class="kpi"><div class="t">'+title+'</div><div class="v">'+value+'</div>'+
  (foot ? '<div class="f">'+foot+'</div>' : '')+'</div>';
const stageColors = ['#c08b54','#579174','#867399'];
const transactionDrilldown = document.getElementById('transactionDrilldown');
const drillActualDays = document.getElementById('drillActualDays');
const drillDailyAmount = document.getElementById('drillDailyAmount');
const dayFormat = new Intl.NumberFormat('zh-CN',{maximumFractionDigits:6});
let selectedMonth;
if (transactionDrilldown) {
  C.productivity.on('click', 'series.scatter', point => {
    // 过滤无有效出勤的点位后，仍按原明细序号定位员工。
    const detailIndex = point.data?.detailIndex;
    if (!Number.isInteger(detailIndex)) return;
    const detail = D.monthly[selectedMonth]?.cohorts?.[point.seriesIndex]?.transactionDetails?.[detailIndex];
    if (!detail) {
      transactionDrilldown.hidden = true;
      return;
    }
    document.getElementById('drillName').textContent = detail.name;
    document.getElementById('drillHireDate').textContent = detail.hireDate;
    document.getElementById('drillDeparture').textContent = detail.departedThisMonth === null ? '待核实' : detail.departedThisMonth ? '是' : '否';
    if (drillActualDays) drillActualDays.textContent = Number.isFinite(detail.actualWorkingDays)
      ? dayFormat.format(detail.actualWorkingDays) + ' 天' : '暂无数据';
    document.getElementById('drillAmount').textContent = fmt.format(detail.amount / 10000) + ' 万元';
    if (drillDailyAmount) drillDailyAmount.textContent = canCalculateDaily(detail)
      ? fmt.format(detail.amount / detail.actualWorkingDays / 10000) + ' 万元/天' : '暂无数据';
    transactionDrilldown.hidden = false;
    if (combinedPreview) {
      transactionDrilldown.dispatchEvent(new Event('dashboard-reveal',{bubbles:true}));
    } else requestAnimationFrame(() => {
      if (!transactionDrilldown.hidden) transactionDrilldown.scrollIntoView({block:'nearest',behavior:'smooth'});
    });
  });
}
function priorSixMonths(month) {
  const [year, monthNumber] = month.split('-').map(Number);
  return Array.from({length:6}, (_, index) =>
    new Date(Date.UTC(year, monthNumber - 7 + index, 1)).toISOString().slice(0, 7));
}

function turnoverBaselines(month) {
  // 每个趋势点使用它自己的前六个自然月，基准可以读取横轴起点之前的月份。
  const reference = priorSixMonths(month);
  return D.stageLabels.map((_, index) => {
    let departed = 0;
    let hires = 0;
    for (const period of reference) {
      const cohort = D.monthly[period]?.cohorts?.[index];
      if (!Number.isInteger(cohort?.departed) || !Number.isInteger(cohort?.hires)
          || cohort.departed < 0 || cohort.hires < cohort.departed) return null;
      departed += cohort.departed;
      hires += cohort.hires;
    }
    return hires > 0 ? departed / hires : null;
  });
}

function turnoverStatus(actual, baseline) {
  const neutral = '<span class="turnover-status turnover-status--neutral">';
  if (!Number.isFinite(baseline)) return neutral + '基准数据不足</span>';
  if (!Number.isFinite(actual)) return neutral + '当月数据不足</span>';
  const difference = actual - baseline;
  const points = Math.round(Math.abs(difference) * 10000) / 100;
  if (points === 0) return neutral + '持平（0.00 个百分点）</span>';
  const tone = difference > 0 ? 'above' : 'below';
  const icon = difference > 0 ? '▲' : '✓';
  const direction = difference > 0 ? '高' : '低';
  return '<span class="turnover-status turnover-status--' + tone + '"><span aria-hidden="true">' + icon +
    '</span> ' + direction + ' ' + fmt.format(points) + ' 个百分点</span>';
}

function turnoverCard(cohort, baseline) {
  const reference = Number.isFinite(baseline) ? rate(baseline) : '—';
  const values = '<span class="turnover-values"><span class="turnover-current">' + rate(cohort.turnover) +
    '</span><span class="turnover-reference">/ 基准 ' + reference + '</span></span>';
  const counts = Number.isFinite(cohort.departed) && Number.isFinite(cohort.hires)
    ? cohort.departed + ' 人离职 / ' + cohort.hires + ' 人入职' : '离职／入职人数待补';
  return card(cohort.label + '流失率', values, turnoverStatus(cohort.turnover, baseline) +
    '<div class="turnover-counts">' + counts + '</div>');
}

function renderChart(key,month,formatter,baselineHistory){
  const periods=D.monthly[month].periods;
  const series = D.stageLabels.map((name, index) => ({
    name,type:'line',connectNulls:false,data:periods.map(period=>D.monthly[period]?.cohorts?.[index]?.[key]??null),
  }));
  if (baselineHistory) {
    series.push(...D.stageLabels.map((label, index) => ({
      name: label+'基准',
      type:'line',
      smooth: true,
      smoothMonotone: 'x',
      showSymbol: false,
      connectNulls: false,
      data: baselineHistory.map(values => values[index]),
      lineStyle: {type:'dashed',color:stageColors[index],opacity:0.85},
      itemStyle: {color:stageColors[index]},
    })));
  }
  C[key].setOption({color:stageColors,tooltip:{trigger:'axis',valueFormatter:formatter},legend:{top:0,type:baselineHistory?'scroll':'plain'},grid:{left:80,right:25,top:45,bottom:50},
    xAxis:{type:'category',data:periods,axisLabel:{rotate:25}},yAxis:{type:'value',axisLabel:{formatter}},
    series});
}

function canCalculateDaily(detail) {
  return Number.isFinite(detail?.amount) && Number.isFinite(detail.actualWorkingDays) && detail.actualWorkingDays > 0;
}

function dailyAverageWan(details = []) {
  let amount = 0;
  let days = 0;
  for (const detail of details) {
    if (!canCalculateDaily(detail)) continue;
    amount += detail.amount;
    days += detail.actualWorkingDays;
  }
  return days > 0 ? amount / days / 10000 : null;
}

function distributionBaselines(reference) {
  return D.stageLabels.map((_, index) => {
    if (useDailyTransactions) {
      const months = reference.map(month => D.monthly[month]?.cohorts?.[index]?.transactionDetails);
      return months.every(Array.isArray) ? dailyAverageWan(months.flat()) : null;
    }
    const batches = reference.map(month => D.monthly[month]?.cohorts?.[index]?.transactionAmounts);
    if (!batches.every(Array.isArray)) return null;
    const amounts = batches.flat().filter(Number.isFinite);
    return amounts.length ? amounts.reduce((total, amount) => total + amount, 0) / amounts.length / 10000 : null;
  });
}

function renderDistribution(month, cohorts) {
  const reference = priorSixMonths(month);
  const baselines = distributionBaselines(reference);
  const summaries = useDailyTransactions ? D.stageLabels.map((_, index) => {
    const current = dailyAverageWan(cohorts?.[index]?.transactionDetails);
    const baseline = baselines[index];
    return {index,current,comparison:current !== null && baseline > 0 ? current / baseline : null};
  }) : [];
  const unit = useDailyTransactions ? '万元/天' : '万元';
  const metric = useDailyTransactions ? '个人日均交易额' : '个人当月交易额';
  const series = D.stageLabels.map((name, index) => {
    const cohort = cohorts?.[index];
    const amounts = cohort?.transactionAmounts ?? [];
    const baseline = baselines[index];
    // 小幅横向错开重叠点，并保留原明细序号供点击下钻。
    const data = amounts.flatMap((amount, detailIndex) => {
      const detail = cohort?.transactionDetails?.[detailIndex];
      if (useDailyTransactions && !canCalculateDaily(detail)) return [];
      const value = useDailyTransactions ? detail.amount / detail.actualWorkingDays : amount;
      const offset = amounts.length > 1 ? ((detailIndex * 0.61803398875) % 1 - 0.5) * 0.44 : 0;
      return [{value:[index + offset,value / 10000],detailIndex}];
    });
    return {
      name,
      type:'scatter',
      symbolSize:9,
      itemStyle:{color:stageColors[index],opacity:0.8},
      data,
      markLine: {
        silent:true,
        symbol:'none',
        lineStyle:{type:'dashed',color:stageColors[index],width:2},
        label:{show:true,position:'middle',formatter:baseline === null ? '' : '基准 ' + fmt.format(baseline) + ' ' + unit},
        data:baseline === null ? [] : [[{coord:[index - 0.32,baseline]}, {coord:[index + (useDailyTransactions ? 0.44 : 0.32),baseline]}]],
      },
    };
  });
  const hasPoints = series.some(item => item.data.length > 0);
  if (useDailyTransactions) {
    series.push({
      name:'当月日人均产能',
      type:'scatter',
      silent:true,
      symbol:'diamond',
      symbolSize:24,
      z:8,
      label:{show:true,position:'top',distance:7,color:'#173e34',fontSize:12,fontWeight:'bold',
        backgroundColor:'#edf4ee',borderColor:'#bdcfc2',borderWidth:1,borderRadius:4,padding:[4,4],
        formatter:point => {
          const amount=fmt.format(point.value[1]) + unit;
          if (point.data.comparison === null) return amount;
          const separator=C.productivity.getWidth()<500 ? '\\n- ' : ' - ';
          return amount + separator + rate(point.data.comparison);
        }},
      data:summaries.filter(item => item.current !== null).map(item => ({
        value:[item.index + 0.36,item.current],
        comparison:item.comparison,
        itemStyle:{color:'#173e34',borderColor:'#fff9f2',borderWidth:2,opacity:1},
      })),
    });
  }
  document.getElementById('distributionStatus').textContent = '基准期 ' + reference[0] + ' 至 ' + reference.at(-1);
  const values = [...series.flatMap(item => item.data.map(point => point.value[1])), ...baselines.filter(Number.isFinite)];
  const min = Math.min(0, ...values);
  const max = Math.max(0, ...values);
  const padding = Math.max((max - min) * 0.12, 1);
  C.productivity.setOption({
    grid:{left:22,right:26,top:46,bottom:30,containLabel:true},
    tooltip:{trigger:'item',formatter:point => point.seriesName + '<br>' + metric + ' ' + fmt.format(point.value[1]) + ' ' + unit},
    title:{show:!hasPoints,text:'暂无可绘制的' + metric,left:'center',top:'middle',textStyle:{fontSize:14}},
    xAxis:{type:'value',min:-0.5,max:2.5,interval:0.5,axisTick:{show:false},
      axisLabel:{formatter:value => D.stageLabels[value] || ''},splitLine:{show:false}},
    yAxis:{type:'value',name:metric+'（'+unit+'）',min:min < 0 ? Math.floor(min - padding) : 0,
      max:Math.ceil(max + padding)},
    series,
  });
}

function render(month){
  const row=D.monthly[month];
  selectedMonth = month;
  if (transactionDrilldown) transactionDrilldown.hidden = true;
  const baselineHistory = row.periods.map(turnoverBaselines);
  const baselines = baselineHistory.at(-1);
  document.getElementById('meta').textContent=month+(row.cohorts ? '' : ' · 待刷新入职、离职及产能数据');
  const groups=D.stageLabels.map((label,index)=>row.cohorts?.[index]??{label});
  document.getElementById('kpis').innerHTML=groups.map((cohort, index) => turnoverCard(cohort, baselines[index])).join('')
    +groups.map(cohort => {
      if (useDailyTransactions) {
        const daily = dailyAverageWan(cohort.transactionDetails);
        return card(cohort.label+'日人均产能', daily === null ? '待补数据' : fmt.format(daily)+' 万元/天', '');
      }
      return card(cohort.label+'人均产能',productivityCardMoney(cohort.productivity),combinedPreview ? '' : '所选自然月交易额 / 有效人力');
    }).join('');
  renderChart('turnover',month,rate,baselineHistory);
  if (hasDistributions) renderDistribution(month,row.cohorts);
  else renderChart('productivity',month,money);
}
const selector=document.getElementById('month');
selector.innerHTML=D.months.map(month=>'<option value="'+month+'">'+month+'</option>').join('');
selector.value=D.defaultMonth;render(D.defaultMonth);selector.addEventListener('change',event=>render(event.target.value));
window.addEventListener('resize',()=>Object.values(C).forEach(chart=>chart.resize()));
</script></body></html>`;
}

async function main() {
  const conn = await mysql.createConnection(cfg());
  try {
    ensureOutputAssets();
    const src = await fetchAll(conn);
    const productivity = buildProductivityPayload(src);
    const newcomer = buildNewcomerPayload(src);
    fs.mkdirSync(path.dirname(PROD_DOC), { recursive: true });
    fs.mkdirSync(OUT, { recursive: true });
    fs.writeFileSync(PROD_DOC, buildProductivityMarkdown(productivity), 'utf8');
    fs.writeFileSync(NEW_DOC, buildNewcomerMarkdown(newcomer), 'utf8');
    fs.writeFileSync(PROD_HTML, buildProductivityHtml(productivity), 'utf8');
    fs.writeFileSync(NEW_HTML, buildNewcomerHtml(newcomer), 'utf8');
    console.log(`已生成：${PROD_DOC}`);
    console.log(`已生成：${NEW_DOC}`);
    console.log(`已生成：${PROD_HTML}`);
    console.log(`已生成：${NEW_HTML}`);
    console.log(`产能默认月份：${productivity.defaultMonth}`);
    console.log(`新人默认月份：${newcomer.defaultMonth}`);
  } finally {
    await conn.end();
  }
}

module.exports = { buildProductivityPayload, buildNewcomerPayload, buildProductivityHtml, buildNewcomerHtml, buildProductivityMarkdown, buildNewcomerMarkdown };
if (require.main === module) main().catch((err) => {
  console.error(err);
  process.exit(1);
});
