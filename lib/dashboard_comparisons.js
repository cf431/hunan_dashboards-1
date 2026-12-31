const { shiftMonth } = require('./dashboard_metric_rules');

const format2 = new Intl.NumberFormat('zh-CN', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const numeric = Number.isFinite;
const amount = (value, divisor, unit) => format2.format(value / divisor) + ' ' + unit;
const signed = (value, unit) => (value > 0 ? '+' : value < 0 ? '−' : '') + format2.format(Math.abs(value)) + unit;
const label = (title, text, tone = 'neutral') => ({ title, text, tone });

function comparePrevious(title, current, previous, display, difference) {
  if (!numeric(current)) return label(title, '当月暂无可比数据');
  if (!numeric(previous)) return label(title, '暂无上月可比数据');
  const delta = difference(current, previous);
  return label(title, '上月 ' + display(previous) + (delta === null ? ' · 环比不可算' : ' · ' + delta));
}

const percentChange = (current, previous) => previous > 0 ? signed((current / previous - 1) * 100, '%') : null;
const pointChange = (current, previous) => signed((current - previous) * 100, ' 个百分点');

function newcomerDaily(cohorts, index) {
  const batches = cohorts.map(groups => groups?.[index]?.transactionDetails);
  if (!batches.every(Array.isArray)) return null;
  let transactions = 0;
  let days = 0;
  for (const row of batches.flat()) {
    if (!numeric(row.amount) || !numeric(row.actualWorkingDays) || row.actualWorkingDays <= 0) continue;
    transactions += row.amount;
    days += row.actualWorkingDays;
  }
  return days > 0 ? transactions / days : null;
}

function buildDashboardComparisons(page, snapshot) {
  const months = new Map(Object.entries(snapshot.monthly));
  const latestClawback = page === 'revenue'
    ? snapshot.clawbackTrend?.filter(row => numeric(row.amount)).at(-1)?.month : null;
  return Object.fromEntries(snapshot.months.map(month => {
    const current = months.get(month);
    const previous = months.get(shiftMonth(month, -1));
    const indicators = [], notices = [];
    if (!current) return [month, { indicators, notices }];

    switch (page) {
      case 'revenue': {
        const now = current.kpis;
        if (numeric(now.actualRevenue) && now.targetRevenue > 0) {
          const gap = now.actualRevenue - now.targetRevenue;
          const message = gap === 0 ? '与目标持平' : (gap > 0 ? '超目标 ' : '距目标 ') + amount(Math.abs(gap), 10000, '万元');
          indicators.push(label('项目月度收入', '目标 ' + amount(now.targetRevenue, 10000, '万元') + ' · ' + message,
            gap >= 0 ? 'positive' : 'attention'));
        } else indicators.push(label('项目月度收入', '暂无可比目标'));
        indicators.push(comparePrevious('整体人均创收', now.perCapitaRevenue, previous?.kpis.perCapitaRevenue,
          value => amount(value, 10000, '万元/人'), percentChange));
        const clawback = snapshot.clawbackTrend?.find(row => row.month === month);
        if (!numeric(clawback?.amount)) notices.push('提前结清扣回创收当月暂无数据' + (latestClawback ? '，已有数据截至 ' + latestClawback : '') + '。');
        else if (!numeric(clawback.share)) notices.push('提前结清扣回占比缺少可用的当月创收净额。');
        if (!numeric(now.perCapitaRevenue)) notices.push('整体人均创收暂无可用的当月收入或有效人力。');
        break;
      }
      case 'cost': {
        const now = current.kpi;
        indicators.push(
          comparePrevious('月度人力成本', now.cost, previous?.kpi.cost, value => amount(value, 10000, '万元'), percentChange),
          comparePrevious('月度人力成本占比', now.revenue > 0 ? now.overallRatio : null,
            previous?.kpi.revenue > 0 ? previous.kpi.overallRatio : null, value => format2.format(value * 100) + '%', pointChange),
          comparePrevious('项目当月盈亏', current.projectProfit, previous?.projectProfit,
            value => amount(value, 10000, '万元'), (value, prior) => signed((value - prior) / 10000, ' 万元')));
        if (!(now.revenue > 0)) notices.push('月度人力成本占比缺少大于 0 的当月创收分母。');
        if (!numeric(current.projectProfit)) notices.push('项目当月盈亏暂无可用的员工盈亏汇总。');
        break;
      }
      case 'productivity': {
        const now = current.kpi;
        indicators.push(
          comparePrevious('月度总交易额', now.totalTrans, previous?.kpi.totalTrans, value => amount(value, 100000000, '亿元'), percentChange),
          comparePrevious('月度总手续费', now.totalFees, previous?.kpi.totalFees, value => amount(value, 10000, '万元'), percentChange));
        const mix = comparePrevious('月度总手续费', now.totalTrans > 0 ? now.feeRatio : null,
          previous?.kpi.totalTrans > 0 ? previous.kpi.feeRatio : null, value => format2.format(value * 100) + '%', pointChange);
        indicators.push({ ...mix, text: '中收比 · ' + mix.text });
        if (!numeric(now.perCapitaTrans) || !numeric(now.perCapitaFees)) notices.push(now.frontlineAvg > 0
          ? '人均交易额或人均手续费当月暂无可用数据。' : '人均交易额及人均手续费缺少大于 0 的一线有效人力。');
        if (!numeric(current.dailyEfficiency?.trans?.value) || !numeric(current.dailyEfficiency?.fees?.value)) {
          notices.push('效率趋势中有日人均指标缺少可用的底稿金额或工作人天。');
        }
        if (!current.feeCounts) notices.push('一线手续费档位人数当月暂无可分档记录。');
        break;
      }
      case 'newcomer': {
        const history = Array.from({ length: 6 }, (_, index) => months.get(shiftMonth(month, index - 6))?.cohorts);
        const stages = snapshot.stageLabels || ['T月', 'T+1月', 'T+2月'];
        for (const [index, stage] of stages.entries()) {
          const now = newcomerDaily([current.cohorts], index);
          const base = newcomerDaily(history, index);
          const title = stage + '日人均产能';
          if (now === null) indicators.push(label(title, '当月暂无可比数据'));
          else if (!(base > 0)) indicators.push(label(title, '暂无可比的前 6 个月基准'));
          else indicators.push(label(title, '6 个月基准 ' + amount(base, 10000, '万元/天') +
            ' · 达成 ' + format2.format(now / base * 100) + '%', now >= base ? 'positive' : 'attention'));
        }
        if (!current.cohorts || current.cohorts.some(cohort => !numeric(cohort.turnover))) notices.push('部分批次当月流失率缺少可用的入职或离职数据。');
        if (current.cohorts?.some(cohort => Array.isArray(cohort.transactionDetails) &&
          cohort.transactionDetails.filter(row => numeric(row.amount) && row.actualWorkingDays > 0).length < cohort.hires)) {
          notices.push('部分新人缺少可用的当月交易额或实出勤记录，未纳入散点和日人均。');
        }
        break;
      }
    }
    return [month, { indicators, notices }];
  }));
}

module.exports = { buildDashboardComparisons };
