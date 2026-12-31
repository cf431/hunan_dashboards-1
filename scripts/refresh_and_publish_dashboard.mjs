// 一键刷新并发布到现有 GitHub Pages。--publish-existing 复用本机已验证的四页快照。
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const root = fileURLToPath(new URL('..', import.meta.url));
const output = path.join(root, 'output');
const nestedCheckout = path.join(root, 'github-release', 'hunan_dashboards-1');
const checkout = await fs.access(path.join(nestedCheckout, '.git')).then(
  () => nestedCheckout,
  error => {
    if (error.code === 'ENOENT') return root;
    throw error;
  },
);
const pagesPath = 'docs/index.html';
const pagesUrl = 'https://cf431.github.io/hunan_dashboards-1/';
const remoteUrl = 'https://github.com/cf431/hunan_dashboards-1.git';
const preview = path.join(output, '湖南电销综合看板_预览.html');
const filenames = ['revenue_dashboard.html', 'labor_cost_dashboard.html', 'productivity_dashboard.html', 'newcomer_dashboard.html'];
const commitMessage = 'Publish refreshed Hunan dashboard snapshot';
const env = { ...process.env, GIT_TERMINAL_PROMPT: '0', GCM_INTERACTIVE: 'never' };
assert.ok(process.argv.slice(2).every(arg => arg === '--publish-existing'), '不支持的参数');

function git(...args) {
  return execFileSync('git', args, { cwd: checkout, env, encoding: 'utf8', timeout: 60000 }).trim();
}

async function refreshSourceDashboards() {
  const localRefresh = path.join(root, 'lib', 'dashboard_refresh.js');
  const hasLocalRefresh = await fs.access(localRefresh).then(() => true, error => {
    if (error.code === 'ENOENT') return false;
    throw error;
  });
  if (hasLocalRefresh) {
    const { runRefresh } = require(localRefresh);
    await runRefresh({ trigger: 'windows-manual-pages' });
    return;
  }
  // 公开仓库可直接使用独立看板生成器刷新四个页面。
  execFileSync(process.execPath, [path.join(root, 'scripts', 'generate_all_dashboards.js')], {
    cwd: root,
    stdio: 'inherit',
  });
}

function readBundle(html) {
  const match = html.match(/<script[^>]+type="application\/json"[^>]*>([^\r\n]+)<\/script>/);
  assert.ok(match, '综合看板缺少数据快照');
  return JSON.parse(match[1]);
}

function snapshotTime(text) {
  // 生成器以本地时间输出，比较时保留相同的日历时间口径。
  const parts = text.match(/^(\d{4})[/-](\d{1,2})[/-](\d{1,2})[ T](\d{1,2}):(\d{2}):(\d{2})$/);
  assert.ok(parts, '无法识别快照时间：' + text);
  const [, year, month, day, hour, minute, second] = parts.map(Number);
  return Date.UTC(year, month - 1, day, hour, minute, second);
}

async function readSourceFiles() {
  return Promise.all(filenames.map(async filename => {
    const file = path.join(output, filename);
    return { contents: await fs.readFile(file, 'utf8'), stat: await fs.stat(file, { bigint: true }) };
  }));
}

function validateBundle(candidate, previous, sources) {
  const ids = ['revenue', 'cost', 'productivity', 'newcomer'];
  assert.deepEqual(candidate.pages.map(page => page.id), ids, '综合看板页面有缺失');
  for (const [index, page] of candidate.pages.entries()) {
    const old = previous.pages.find(item => item.id === page.id);
    assert.ok(old.months.every(month => page.months.includes(month)), page.label + ' 有历史月份缺失，停止发布');
    const snapshot = sources[index].contents.match(/^\s*const (?:D|DATA)\s*=\s*(\{[^\r\n]+?\});/m);
    assert.ok(snapshot, page.label + ' 缺少本机快照');
    assert.equal(page.generatedAt, JSON.parse(snapshot[1]).generatedAt, page.label + ' 未采用本机最新快照');
    assert.ok(snapshotTime(page.generatedAt) >= snapshotTime(old.generatedAt), page.label + ' 快照生成时间早于线上');
  }
}

async function verifyOnline(bytes, commit) {
  const url = new URL(pagesUrl);
  url.searchParams.set('v', commit);
  for (let attempt = 0; attempt < 24; attempt++) {
    try {
      const response = await fetch(url, { cache: 'no-store', signal: AbortSignal.timeout(8000) });
      if (response.ok && bytes.equals(Buffer.from(await response.arrayBuffer()))) return;
    } catch {
      // 发布构建或网络偶发失败时，继续核对同一提交。
    }
    if (attempt < 23) await new Promise(resolve => setTimeout(resolve, 5000));
  }
  throw Error('GitHub 已接收提交 ' + commit + '，但等待期间尚未核验到最新页面。');
}

async function publish() {
  assert.equal(git('remote', 'get-url', 'origin'), remoteUrl, '发布仓库地址不匹配');
  assert.equal(git('branch', '--show-current'), 'main', '发布仓库必须位于 main 分支');
  assert.equal(git('status', '--porcelain'), '', '发布仓库有未提交改动，请先核对');
  git('fetch', 'origin', 'main');
  const remote = git('rev-parse', 'origin/main');
  const head = git('rev-parse', 'HEAD');
  if (head !== remote) {
    assert.equal(git('merge-base', head, remote), remote, '发布仓库与远端不同步');
    assert.equal(git('log', '--format=%s', remote + '..HEAD'), commitMessage, '存在其他未推送提交');
    assert.equal(git('diff', '--name-only', remote, head), pagesPath, '未推送提交包含其他文件');
    // 上次只完成了本地提交时，先恢复该次推送，再继续处理当前快照。
    git('push', 'origin', 'main');
  }

  if (!process.argv.includes('--publish-existing')) {
    const before = await Promise.all(filenames.map(filename =>
      fs.stat(path.join(output, filename), { bigint: true }).catch(error => {
        if (error.code === 'ENOENT') return null;
        throw error;
      })));
    await refreshSourceDashboards();
    const after = await readSourceFiles();
    for (const [index, row] of after.entries()) {
      assert.ok(!before[index] || row.stat.mtimeNs > before[index].mtimeNs, filenames[index] + ' 未在本轮重新生成');
    }
  }

  const sources = await readSourceFiles();
  const scratch = await fs.mkdtemp(path.join(output, '.pages-build-'));
  try {
    const candidate = path.join(scratch, 'index.html');
    execFileSync(process.execPath, [path.join(root, 'scripts', 'generate_combined_preview.mjs'), candidate],
      { cwd: root, stdio: 'inherit', timeout: 60000 });
    const bytes = await fs.readFile(candidate);
    const pageFile = path.join(checkout, pagesPath);
    const before = await fs.readFile(pageFile);
    const bundle = readBundle(bytes.toString('utf8'));
    validateBundle(bundle, readBundle(before.toString('utf8')), sources);
    const current = await readSourceFiles();
    assert.ok(current.every((row, index) => row.contents === sources[index].contents), '构建期间源快照有变动，请重试');
    await fs.copyFile(candidate, preview);

    if (!bytes.equals(before)) {
      await fs.copyFile(candidate, pageFile);
      git('add', '--', pagesPath);
      assert.equal(git('diff', '--cached', '--name-only'), pagesPath, '暂存范围不是单一看板文件');
      git('commit', '-m', commitMessage);
      git('push', 'origin', 'main');
    }

    const commit = git('rev-parse', 'HEAD');
    console.log('已检查推送提交，等待 GitHub Pages 生效：' + commit.slice(0, 7));
    await verifyOnline(bytes, commit.slice(0, 12));
    console.log('线上快照与本次文件一致：' + pagesUrl);
    for (const page of bundle.pages) console.log(page.label + ' · ' + page.generatedAt + ' · 数据至 ' + page.months.at(-1));
  } finally {
    await fs.unlink(path.join(scratch, 'index.html')).catch(error => {
      if (error.code !== 'ENOENT') throw error;
    });
    await fs.rmdir(scratch);
  }
}

await fs.mkdir(output, { recursive: true });
const lockPath = path.join(output, '.pages-publish.lock');
let lock;
try {
  lock = await fs.open(lockPath, 'wx');
  await lock.writeFile(String(process.pid));
  await publish();
} catch (error) {
  console.error(error.code === 'EEXIST' && !lock ? '已有看板发布任务正在运行。' : error.message);
  process.exitCode = 1;
} finally {
  if (lock) {
    await lock.close();
    await fs.unlink(lockPath);
  }
}
