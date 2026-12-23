const { FRONTLINE } = require('./dashboard_metric_rules');

// 固定看板采用同一套底稿去重与考勤口径。
const latestDraftOrder = 'COALESCE(updateDate,creatDate) DESC, creatDate DESC';

async function fetchActualAttendanceLabor(conn, businessTypeHex) {
  const [rows] = await conn.query(`
    SELECT businessdate, username, MAX(position) AS position,
           HEX(MAX(position)) AS posHex,
           MAX(CAST(effective_labor AS DECIMAL(20,6))) AS effective_labor
    FROM ods_gz_hr_attendance
    WHERE HEX(businesstype)=? AND actu_per='实际'
    GROUP BY businessdate, username
    ORDER BY businessdate, username
  `, [businessTypeHex]);
  return rows;
}

async function fetchActualDraftGroups(conn, businessTypeHex) {
  const [rows] = await conn.query(`
    WITH ranked AS (
      SELECT businessdate, username, grouptype,
             ROW_NUMBER() OVER (PARTITION BY businessdate, username ORDER BY ${latestDraftOrder}) AS rn
      FROM ods_gz_hnzf_draft_data_alldata
      WHERE HEX(businesstype)=? AND actu_per='实际'
    )
    SELECT businessdate, username, grouptype
    FROM ranked WHERE rn=1
  `, [businessTypeHex]);
  return rows;
}

function sumEffectiveLabor(attendance) {
  return attendance.reduce((total, row) => {
    const value = Number(row.effective_labor);
    return total + (Number.isFinite(value) ? value : 0);
  }, 0);
}

function mapAttendanceToGroups(draft, attendance) {
  const roster = new Map(draft.filter(row => row.grouptype).map(row => [row.username, row.grouptype]));
  const groups = new Map();
  for (const row of attendance) {
    const group = roster.get(row.username);
    if (!group) continue;
    if (!groups.has(group)) groups.set(group, []);
    groups.get(group).push(row);
  }
  return groups;
}

function summarizeAttendance(draft, attendance) {
  return {
    totalDays: sumEffectiveLabor(attendance),
    frontlineDays: sumEffectiveLabor(attendance.filter(row => FRONTLINE.has(row.position))),
    groups: new Map([...mapAttendanceToGroups(draft, attendance)].map(([group, rows]) => [group, sumEffectiveLabor(rows)])),
  };
}

function scopeFromCostSnapshot(row) {
  if (!Number.isFinite(row?.kpi?.laborDays) || !Number.isFinite(row.roles?.frontline?.laborDays)) return null;
  return {
    totalDays: row.kpi.laborDays,
    frontlineDays: row.roles.frontline.laborDays,
    groups: new Map(row.groups.map(group => [group.group, group.laborDays])),
  };
}

module.exports = {
  latestDraftOrder, fetchActualAttendanceLabor, fetchActualDraftGroups,
  sumEffectiveLabor, mapAttendanceToGroups, summarizeAttendance, scopeFromCostSnapshot,
};
