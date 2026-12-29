import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { AppError } from './errors.mjs';
const digest = value => createHash('sha256').update(value).digest('hex');
export const scenarioIds = ['demo-list-recovery', 'demo-mobile-layout'];
const files = ['browser-scenarios.mjs', 'preview.mjs', 'preview-fixture.mjs', 'browser-verification-manager.mjs'];
const loadedFiles = files.map(name => [name, digest(readFileSync(new URL(name, import.meta.url)))]);
const implementationDigest = digest(JSON.stringify(loadedFiles));
const fixtureDigest = loadedFiles.find(([name]) => name === 'preview-fixture.mjs')[1];
export function scenarioDefinition(scenarioId) {
  if (!scenarioIds.includes(scenarioId)) throw new AppError(409, 'scenario_unavailable', '未登记此固定浏览器检查。');
  for (const [name, expected] of loadedFiles) {
    if (digest(readFileSync(new URL(name, import.meta.url))) !== expected)
      throw new AppError(409, 'check_implementation_changed', '固定检查代码已变化，请重启服务后重新证明与启用。');
  }
  return { kind: 'registered-browser', scenarioId, implementationDigest, fixtureId: 'demo-demand-list', fixtureDigest,
    assertionIds: scenarioId === 'demo-list-recovery'
      ? ['initial-list', 'business-error', 'recovery-before-network', 'network-error', 'recovery', 'empty-list', 'page-errors']
      : ['initial-list', 'mobile-overflow', 'page-errors'] };
}
export function completeScenario(report, definition) {
  return report.outcome === 'passed' && report.status === 'succeeded'
    && report.checks.length === definition.assertionIds.length
    && definition.assertionIds.every(id => report.checks.filter(item => item.id === id && item.passed === true).length === 1);
}
export function ownedUrl(value) {
  let url;
  try { url = new URL(value); } catch { throw new AppError(409, 'preview_unavailable', '当前自有预览地址无效。'); }
  if (url.protocol !== 'http:' || url.hostname !== '127.0.0.1' || !url.port
    || url.username || url.password || url.search || url.hash || url.pathname !== '/') {
    throw new AppError(409, 'preview_boundary', '浏览器验证仅访问平台当前持有的本机预览。');
  }
  return url;
}

export async function verifyHealth(observation, signal) {
  const url = ownedUrl(observation.url);
  const response = await fetch(new URL('/__marchingon/health', url), {
    redirect: 'error', signal: AbortSignal.any([signal, AbortSignal.timeout(5000)]),
  });
  if (!response.ok) throw new AppError(409, 'preview_unavailable', '当前自有预览健康接口不可访问。');
  const body = await response.json();
  if (body.status !== 'ok' || body.fixture !== 'demo-demand-list'
    || body.revisionId !== observation.revisionId || body.artifactDigest !== observation.artifactDigest
    || response.headers.get('x-marchingon-revision') !== observation.revisionId
    || response.headers.get('x-marchingon-artifact-digest') !== observation.artifactDigest) {
    throw new AppError(409, 'preview_identity_mismatch', '预览实际版本、产物或测试数据配置与登记不一致。');
  }
  return url;
}

async function waitForIdle(page) {
  await page.getByRole('button', { name: '查询', exact: true }).waitFor({ state: 'visible' });
  await page.waitForFunction(() => !document.querySelector('button.arco-btn-loading'));
}

async function tableFacts(page) {
  return page.evaluate(() => {
    const rows = [...document.querySelectorAll('tbody tr')]
      .map(row => row.textContent || '').filter(text => /测试接口\s+\d+/.test(text));
    const totalText = document.querySelector('.arco-pagination-total')?.textContent || '';
    const matchedTotal = totalText.match(/共\s*(\d+)\s*条/);
    return { rowCount: rows.length, rows: rows.slice(0, 10), total: matchedTotal ? Number(matchedTotal[1]) : null,
      totalVisible: Boolean(totalText), emptyStateVisible: document.body.innerText.includes('暂无数据') };
  });
}

export async function runBrowserScenario({ chromium, observation, scenarioId, directory, report, save, signal, onBrowser, assertAuthorized = null }) {
  const base = await verifyHealth(observation, signal);
  if (signal.aborted) throw new AppError(409, 'verification_interrupted', '检查已停止。');
  assertAuthorized?.(); scenarioDefinition(scenarioId);
  const browser = await chromium.launch({ headless: true, timeout: 20000 });
  onBrowser(browser);
  const abort = () => { void browser.close().catch(() => {}); };
  signal.addEventListener('abort', abort, { once: true });
  try {
    if (signal.aborted) throw new AppError(409, 'verification_interrupted', '浏览器验证已停止。');
    const context = await browser.newContext({
      viewport: { width: scenarioId === 'demo-mobile-layout' ? 390 : 1440, height: 900 },
      serviceWorkers: 'block', acceptDownloads: false,
    });
    // 预览页面的脚本也不能将固定验证扩展为访问任意外部系统。
    await context.route('**/*', route => {
      const request = route.request();
      let allowed = false;
      try { allowed = new URL(request.url()).origin === base.origin && request.method() === 'GET'; } catch {}
      return allowed ? route.continue() : route.abort('blockedbyclient');
    });
    const page = await context.newPage();
    page.setDefaultTimeout(10000);
    const pageErrors = [];
    page.on('pageerror', error => pageErrors.push(error.name));
    if (signal.aborted) throw new AppError(409, 'verification_interrupted', '检查已停止。');
    assertAuthorized?.();
    const response = await page.goto(new URL('/asset/interfaces', base).href, { waitUntil: 'networkidle' });
    if (!response?.ok() || response.headers()['x-marchingon-revision'] !== report.revisionId
      || response.headers()['x-marchingon-artifact-digest'] !== report.artifactDigest) {
      throw new AppError(409, 'page_identity_mismatch', '浏览器页面响应的实际版本与登记不一致。');
    }
    await waitForIdle(page);
    async function screenshot(label) {
      const fileName = `${String(report.screenshots.length + 1).padStart(2, '0')}.png`;
      const bytes = await page.screenshot({ path: resolve(directory, fileName), fullPage: true, timeout: 10000 });
      report.screenshots.push({ fileName, label, sha256: digest(bytes), bytes: bytes.length });
      await save();
    }
    async function check(id, label, passed, expected, actual) {
      report.checks.push({ id, label, passed, expected, actual });
      await save();
    }
    const initial = await tableFacts(page);
    await check('initial-list', '默认条件展示固定测试列表', initial.rowCount === 10 && initial.total === 18,
      { rowCount: 10, total: 18 }, initial);
    await screenshot('默认列表');
    if (scenarioId === 'demo-list-recovery') {
      async function query(name) {
        await waitForIdle(page);
        await page.getByPlaceholder('请输入接口名称', { exact: true }).fill(name);
        const received = page.waitForResponse(item => {
          const url = new URL(item.url());
          return url.origin === base.origin && url.pathname === '/api/v1/interfaces/list' && url.searchParams.get('name') === name;
        });
        await page.getByRole('button', { name: '查询', exact: true }).click();
        const result = await received;
        if (result.headers()['x-marchingon-revision'] !== report.revisionId
          || result.headers()['x-marchingon-artifact-digest'] !== report.artifactDigest) {
          throw new AppError(409, 'response_identity_mismatch', '列表响应不属于本次固定预览。');
        }
        await waitForIdle(page);
        return { ...await tableFacts(page), responseStatus: result.status() };
      }
      for (const [id, name, status] of [['business-error', '业务错误', 200], ['network-error', '网络错误', 503]]) {
        // 每次失败前都重新放入有结果的列表，避免第二次失败仅观察到第一次的空态。
        if (id === 'network-error') {
          const recovered = await query('恢复');
          await check('recovery-before-network', '网络失败前重新载入列表',
            recovered.rowCount === 10 && recovered.total === 18,
            { rowCount: 10, total: 18 }, recovered);
        }
        const facts = await query(name);
        await check(id, `${name}后不再展示旧结果和总数`,
          facts.rowCount === 0 && (facts.total === 0 || !facts.totalVisible) && facts.responseStatus === status,
          { rowCount: 0, total: '0 或隐藏', responseStatus: status }, facts);
        await screenshot(`${name}后的列表`);
      }
      const recovered = await query('恢复');
      await check('recovery', '失败后可重新查询成功', recovered.rowCount === 10 && recovered.total === 18
        && recovered.rows.every(text => text.includes('恢复 · 测试接口')), { rowCount: 10, total: 18 }, recovered);
      await screenshot('恢复查询');
      const empty = await query('空结果');
      await check('empty-list', '无匹配结果时展示空列表', empty.rowCount === 0 && (empty.total === 0 || !empty.totalVisible)
        && empty.responseStatus === 200, { rowCount: 0, total: '0 或隐藏', responseStatus: 200 }, empty);
      await screenshot('空结果');
    } else {
      const dimensions = await page.evaluate(() => ({
        viewportWidth: window.innerWidth, clientWidth: document.documentElement.clientWidth,
        scrollWidth: document.documentElement.scrollWidth,
      }));
      await check('mobile-overflow', '390px 下页面无横向溢出',
        dimensions.viewportWidth === 390 && dimensions.clientWidth === 390 && dimensions.scrollWidth <= 390,
        { viewportWidth: 390, clientWidth: 390, maximumScrollWidth: 390 }, dimensions);
      await screenshot('390px 接口列表页面');
    }
    await check('page-errors', '浏览器无未处理的页面异常', pageErrors.length === 0, [], pageErrors);
    await verifyHealth(observation, signal);
  } finally {
    signal.removeEventListener('abort', abort);
    await browser.close();
  }
}
