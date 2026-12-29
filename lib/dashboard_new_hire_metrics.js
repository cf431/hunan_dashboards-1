const { ratio, shiftMonth } = require('./dashboard_metric_rules');

const STAGES = ['T月', 'T+1月', 'T+2月'];

function toDate(value) {
  if (!value) return '';
  if (typeof value === 'string') return /^\d{4}-\d{2}-\d{2}/.test(value) && !value.startsWith('0000') ? value.slice(0, 10) : '';
  const date = new Date(value);
  if (!Number.isFinite(date.getTime())) return '';
  return date.getFullYear() + '-' + String(date.getMonth() + 1).padStart(2, '0') + '-' + String(date.getDate()).padStart(2, '0');
}

function indexHires(attendanceRows, draftRows) {
  const hires = new Map();
  for (const row of [...attendanceRows, ...draftRows]) {
    const hired = toDate(row.hire_date);
    if (!row.username || !hired) continue;
    const key = JSON.stringify([row.username, hired]);
    if (!hires.has(key)) hires.set(key, { employee: row.username, hired, departures: new Set() });
    const left = toDate(row.leave_date);
    if (left && left >= hired) hires.get(key).departures.add(left);
  }
  // 考勤离职记录若缺入职日，只在该员工能唯一匹配一个入职批次时关联。
  const byEmployee = new Map();
  for (const hire of hires.values()) {
    if (!byEmployee.has(hire.employee)) byEmployee.set(hire.employee, []);
    byEmployee.get(hire.employee).push(hire);
  }
  for (const row of attendanceRows) {
    if (toDate(row.hire_date)) continue;
    const records = byEmployee.get(row.username);
    const left = toDate(row.leave_date);
    if (records?.length === 1 && left && left >= records[0].hired) records[0].departures.add(left);
  }
  return [...hires.values()];
}

function calculateNewHireMonth(month, hires, transactionByEmployee, laborByEmployee, leaveFieldAvailable) {
  const start = month + '-01';
  const end = shiftMonth(month, 1) + '-01';
  const [year, mm] = month.split('-').map(Number);
  const days = new Date(Date.UTC(year, mm, 0)).getUTCDate();
  return STAGES.map((label, index) => {
    const windowStart = shiftMonth(month, -index - 1) + '-15';
    const windowEnd = shiftMonth(month, 1 - index) + '-01';
    const members = new Set();
    const departures = new Set();
    for (const hire of hires) {
      if (hire.hired < windowStart || hire.hired >= windowEnd) continue;
      members.add(hire.employee);
      if ([...hire.departures].some(left => left >= start && left < end)) departures.add(hire.employee);
    }
    let transactions = 0;
    let effectiveDays = 0;
    const transactionAmounts = [];
    for (const name of members) {
      const amount = transactionByEmployee.get(name);
      if (Number.isFinite(amount)) {
        transactions += amount;
        transactionAmounts.push(amount);
      }
      effectiveDays += laborByEmployee.get(name) || 0;
    }
    const effectiveLabor = effectiveDays / days;
    return {
      label, hires: members.size,
      departed: leaveFieldAvailable ? departures.size : null,
      turnover: leaveFieldAvailable ? ratio(departures.size, members.size) : null,
      transactions,
      // 公开快照只存排序后的金额，避免暴露员工标识或底稿顺序。
      transactionAmounts: transactionAmounts.sort((a, b) => a - b),
      effectiveDays,
      effectiveLabor,
      productivity: ratio(transactions, effectiveLabor),
    };
  });
}

module.exports = { STAGES, indexHires, calculateNewHireMonth };
