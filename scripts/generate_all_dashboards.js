const { execFileSync } = require('child_process');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const scripts = [
  path.join('scripts', 'generators', 'generate_revenue_dashboard.js'),
  path.join('scripts', 'generators', 'generate_labor_cost_dashboard.js'),
  path.join('scripts', 'generators', 'generate_productivity_newcomer_dashboards.js'),
];

for (const script of scripts) {
  const scriptPath = path.join(ROOT, script);
  console.log(`开始生成：${path.basename(script)}`);
  execFileSync(process.execPath, [scriptPath], {
    cwd: ROOT,
    stdio: 'inherit',
  });
}

console.log('全部独立看板已生成完成。');
