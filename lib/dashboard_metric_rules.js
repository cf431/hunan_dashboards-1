const FRONTLINE = new Set(['电-电销专员', '电-电销账单分期', '电-电销现金分期']);
const AMOUNT_BANDS = [
  { label: '5千以下', source: ['5千以内', '5千以下'] },
  { label: '5千-2万', source: ['5千-2万'] },
  { label: '2万以上', source: ['2万以上'] },
];
const FEE_LIMITS = [18, 22, 26, 30, 35, 40, 44, 48, 53, 58];
const FEE_LABELS = ['一','二','三','四','五','六','七','八','九','十','十一'].map(x => x + '档');
const FEE_BAND_RANGES = [
  'X < 18（含零及负数）', ...FEE_LIMITS.slice(1).map((upper, index) => FEE_LIMITS[index] + ' ≤ X < ' + upper),
  'X ≥ ' + FEE_LIMITS.at(-1),
];

function numberOrNull(value) {
  if (value === null || value === undefined || String(value).trim() === '') return null;
  const number = Number(value);
  return Number.isFinite(number) ? number : null;
}

function ratio(numerator, denominator) {
  const a = numberOrNull(numerator), b = numberOrNull(denominator);
  return a !== null && b > 0 ? a / b : null;
}

function shiftMonth(month, offset) {
  const [y, m] = month.split('-').map(Number);
  const d = new Date(Date.UTC(y, m - 1 + offset, 1));
  return d.toISOString().slice(0, 7);
}

function ytdAchievement(month, managerMetrics) {
  const count = Number(month.slice(5));
  let actual = 0, target = 0;
  for (let i = 1; i <= count; i++) {
    const row = managerMetrics.get(month.slice(0, 4) + '-' + String(i).padStart(2, '0'));
    const currentActual = numberOrNull(row?.actualRevenue);
    const currentTarget = numberOrNull(row?.targetRevenue);
    if (currentActual === null || currentTarget === null) return null;
    actual += currentActual;
    target += currentTarget;
  }
  return ratio(actual, target);
}

function revenueBandTrend(month, structures) {
  return Array.from({ length: 12 }, (_, index) => {
    const period = shiftMonth(month, index - 11);
    const rows = structures.get(period);
    const total = rows?.reduce((sum, row) => sum + row.revenue, 0);
    const weights = AMOUNT_BANDS.map(({ source }) => ratio(
      rows?.reduce((sum, row) => sum + (source.includes(row.amountRange) ? row.revenue : 0), 0), total
    ));
    return { month: period, weights };
  });
}

function newcomerStage(month, hireDate) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(hireDate)) return null;
  for (let stage = 1; stage <= 3; stage++) {
    const start = shiftMonth(month, -stage) + '-15';
    const end = shiftMonth(month, 1 - stage) + '-15';
    if (hireDate >= start && hireDate < end) return stage;
  }
  return null;
}

function inspectWorkingDays(values) {
  const positive = new Set(values.map(numberOrNull).filter(value => value > 0));
  if (positive.size > 1) return { days: null, status: 'conflict' };
  if (positive.size === 0) return { days: null, status: 'noPositiveValue' };
  return { days: positive.values().next().value, status: 'available' };
}

function draftDailyProductivity(rows, amountField, available) {
  let amount = 0;
  let workingDays = 0;
  let employeeCount = 0;
  let missingWorkingDays = 0;
  if (!available) return { amount: null, workingDays: null, employeeCount: null, missingWorkingDays: null, value: null };
  for (const row of rows) {
    // 只有可归属到员工的底稿能同时进入员工金额和工作人天的统计。
    if (!String(row.username ?? '').trim()) continue;
    const currentAmount = numberOrNull(row[amountField]);
    if (currentAmount === null || currentAmount === 0) continue;
    employeeCount++;
    amount += currentAmount;
    const days = numberOrNull(row.draftWorkingDay);
    if (days === null || days < 0) missingWorkingDays++;
    else workingDays += days;
  }
  const denominator = employeeCount > 0 && missingWorkingDays === 0 ? workingDays : null;
  return { amount, workingDays: denominator, employeeCount, missingWorkingDays, value: ratio(amount, denominator) };
}

// 底稿已按同人同月去重，feesOverFive 为个人当月 5000 元以上手续费（元）。
function feeDistribution(drafts) {
  const counts = FEE_LABELS.map(() => 0);
  let eligible = 0;
  let missing = 0;
  for (const row of drafts) {
    if (!FRONTLINE.has(row.position)) continue;
    eligible++;
    const amount = numberOrNull(row.feesOverFive);
    if (amount === null) {
      missing++;
      continue;
    }
    const index = FEE_LIMITS.findIndex(upper => amount < upper * 10000);
    counts[index < 0 ? FEE_LABELS.length - 1 : index]++;
  }
  return { counts: eligible > missing ? counts : null, eligible, missing };
}

function turnoverRate(record) {
  const start = numberOrNull(record?.opening);
  const end = numberOrNull(record?.closing);
  const departed = numberOrNull(record?.departed);
  if ([start, end, departed].some(value => value === null || value < 0 || !Number.isInteger(value))) return null;
  return ratio(departed, (start + end) / 2);
}

module.exports = {
  FRONTLINE, AMOUNT_BANDS, FEE_LABELS, FEE_BAND_RANGES, numberOrNull, ratio, shiftMonth, ytdAchievement,
  revenueBandTrend, newcomerStage, inspectWorkingDays, feeDistribution, turnoverRate, draftDailyProductivity,
};
