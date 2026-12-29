import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises';
import { execFileSync } from 'node:child_process';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { chromium } from 'playwright';
import { openStore } from '../server/store.mjs';
import { createEngineeringManager } from '../server/engineering-manager.mjs';
import { defaultEngineeringTargets } from '../server/engineering-targets.mjs';
import { createBrowserVerificationManager } from '../server/browser-verification-manager.mjs';
import { createPreview } from '../server/preview.mjs';
import { authorizeProjectSetupCommit } from '../server/project-setup-commit.mjs';

export async function checkFixture(t, { broken = false, wide = false, hideZeroTotal = false, targetId = 'browser-fixture', previewFactory = createPreview, beforeAction = null } = {}) {
  const directory = await mkdtemp(join(tmpdir(), 'marchingon-browser-verification-'));
  const rootPath = join(directory, 'code');
  await mkdir(join(rootPath, 'frontend'), { recursive: true });
  const git = args => execFileSync('git', ['-C', rootPath, ...args], { encoding: 'utf8' }).trim();
  git(['init', '-q']); git(['config', 'user.name', '浏览器验证测试']); git(['config', 'user.email', 'browser@example.invalid']);
  await writeFile(join(rootPath, '.gitignore'), 'frontend/dist/\n');
  await writeFile(join(rootPath, 'frontend/index.html'), `<!doctype html><meta charset="utf-8">
    <meta name="viewport" content="width=device-width,initial-scale=1"><title>固定列表浏览器测试</title>
    <link rel="stylesheet" href="/main.css"><main><input placeholder="请输入接口名称">
    <button>查询</button><table><tbody></tbody></table><div class="arco-pagination-total"></div></main><script src="/main.js"></script>`);
  await writeFile(join(rootPath, 'frontend/main.css'), `body{margin:0}main{${wide ? 'width:1024px' : 'width:100%;overflow:auto'}}`);
  await writeFile(join(rootPath, 'frontend/main.js'), `
    const input=document.querySelector('input'),button=document.querySelector('button'),tbody=document.querySelector('tbody'),total=document.querySelector('.arco-pagination-total');
    let rows=[],count=0;
    function paint(){tbody.innerHTML=rows.map(row=>'<tr><td>'+row.name+'</td></tr>').join('');total.textContent=${hideZeroTotal ? "count===0?'':'共 '+count+' 条'" : "'共 '+count+' 条'"};}
    async function query(){
      if(button.classList.contains('arco-btn-loading'))return;
      button.classList.add('arco-btn-loading');
      try {const response=await fetch('/api/v1/interfaces/list?name='+encodeURIComponent(input.value));const result=await response.json();
        if(!response.ok||result.errors)throw new Error('固定失败');rows=result.data.list;count=result.data.pagination.count;
      }catch{${broken ? '' : 'rows=[];count=0;'}}
      finally{paint();button.classList.remove('arco-btn-loading');}
    }
    button.addEventListener('click',query);query();`);
  git(['add', '.']); git(['commit', '-qm', '固定页面基线']); git(['checkout', '-qb', 'test/browser']);
  const target = {
    id: targetId, name: '浏览器真实页面', rootPath, expectedBranch: 'test/browser',
    baseHead: git(['rev-parse', 'HEAD']), origin: 'registered-existing-checkout',
    includePaths: ['frontend'], artifactPath: 'frontend/dist', fixture: 'demo-demand-list',
    actions: defaultEngineeringTargets()[0].actions,
    commands: {
      verify: [{ executable: process.execPath, args: ['-e', 'process.exit(0)'] }],
      build: [{ executable: process.execPath, args: ['-e', `const fs=require('node:fs');fs.mkdirSync('frontend/dist',{recursive:true});for(const name of ['index.html','main.js','main.css'])fs.copyFileSync('frontend/'+name,'frontend/dist/'+name);`] }],
    },
  };
  const store = openStore({ dbPath: join(directory, 'workbench.sqlite'), projectRoot: directory });
  const values = { config: { engineering: { targetId, actions: target.actions } }, configDigest: 'initial' };
  const requestId = 'initial-setup'; const fingerprint = 'initial';
  const expectedState = store.projectSetups.state('checks-test');
  const commit = authorizeProjectSetupCommit({ id: 'checks-test', values, requestId, fingerprint, expectedState,
    expectedActiveRevisionId: null, review: null });
  const activated = store.projectSetups.activate('checks-test', values, requestId, fingerprint,
    { expectedState, expectedActiveRevisionId: null, commit });
  const setupRevision = store.projectSetups.revision(activated.revisionId);
  const task = store.createTask({ projectId: store.project.id, title: '浏览器检查', goal: '列表错误后清空', acceptance: '错误清空且恢复成功', owner: '测试', source: '真实浏览器固定用例' }, { projectBinding: { setupId: 'checks-test', revisionId: setupRevision.id, revision: 1, configDigest: setupRevision.configDigest } });
  const bundle = store.createBundle(task.id, { version: task.version, sourceIds: ['brief'] },
    [{ id: 'brief', title: '目标', content: '列表行为', sha256: 'fixed', bytes: 12 }]).bundle;
  const engineering = createEngineeringManager({
    store, targets: [target], artifactRoot: join(directory, 'artifacts'), previewFactory,
    codetree: { discover: async () => ({ status: 'ok', features: [] }) },
  });
  const { revision } = await engineering.revision(task.id, {
    version: store.getTask(task.id).version, targetId: target.id, bundleId: bundle.id, implementationRef: '固定测试页面',
  });
  let counter = 0;
  async function operation(actionId, selectedRevision = revision) {
    const { operation: started } = await engineering.start(task.id, {
      version: store.getTask(task.id).version, targetId: target.id, revisionId: selectedRevision.id,
      actionId, requestId: `browser-${++counter}-${actionId.replaceAll('.', '-')}`,
    });
    return engineering.wait(started.id);
  }
  assert.equal((await operation('build')).status, 'succeeded');
  assert.equal((await operation('preview')).status, 'succeeded');
  const reportRoot = join(directory, 'browser-reports');
  let manager = await createBrowserVerificationManager({
    store, engineeringManager: engineering, targets: [target], reportRoot, chromium, beforeAction,
  });
  const state = { directory, rootPath, store, engineering, target, revision, bundle, taskId: task.id, reportRoot, operation,
    get manager() { return manager; },
    async reopen() {
      await manager.close();
      manager = await createBrowserVerificationManager({ store, engineeringManager: engineering, targets: [target], reportRoot, chromium });
    },
  };
  t.after(async () => { await state.checks?.close(); await manager.close(); await engineering.close(); store.close(); await rm(directory, { recursive: true, force: true }); });
  return state;
}
