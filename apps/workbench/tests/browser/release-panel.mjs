// Run from the Workbench: node --test tests/browser/release-panel.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { build } from 'vite';
import { chromium } from 'playwright';

const root = fileURLToPath(new URL('../../', import.meta.url));
const date = '2026-11-18T01:00:00Z';
const revision = id => ({ id, createdAt: date, scopeVersion: 1, digest: id.repeat(64) });
const buildOp = (id, revisionId) => ({ id, revisionId, actionId: 'build', status: 'succeeded', result: { artifactDigest: id.repeat(64) }, createdAt: date });

// Bundle the actual component and styles, replacing only the API at the test boundary.
const entry = `import React from 'react'; import {createRoot} from 'react-dom/client';
import {ReleasePanel} from './src/components/ReleasePanel.tsx'; import {api} from './src/api.ts'; import './src/styles.css';
const task = {id:'t', version:1, scopeVersion:1, title:'演练任务'};
const f=window.fixture; window.writes=[];
Object.assign(api, { getTask:async()=>task, getReleases:async()=>f.release, getEngineering:async()=>f.engineering,
  getReleaseCapabilities:async()=>({conduit:{connected:true},configured:true}), getShipyardTargets:async()=>({targets:[]}),
  createReleaseManifest:async(_,input)=>{window.writes.push(input);return {task,manifest:{...input,id:'m',createdAt:'${date}',scopeVersion:1,checklist:[],digest:'manifest'}}},
  confirmRelease:async(...args)=>{window.writes.push(args);throw Error('test receipt')}
}); createRoot(document.getElementById('root')).render(React.createElement(ReleasePanel,{task,onTaskUpdated:()=>{}}));`;

test('发布面板：唯一匹配、多版本选择、定位与显式确认', async t => {
  const id = `${root}release-panel-browser-entry.jsx`;
  const result = await build({root, configFile:false, logLevel:'error', define:{'process.env.NODE_ENV':'"production"'}, esbuild:{jsx:'automatic'},
    plugins:[{name:'release-fixture',resolveId(source){if(source===id)return id;},load(source){if(source===id)return entry;}}],
    build:{write:false,minify:false,lib:{entry:id,formats:['es'],fileName:'test'}}});
  const outputs=(Array.isArray(result)?result:[result]).flatMap(r=>r.output);
  const js=outputs.find(o=>o.type==='chunk').code;
  const css=outputs.find(o=>o.fileName.endsWith('.css')).source;
  const browser=await chromium.launch(); t.after(()=>browser.close());
  const page=await browser.newPage({viewport:{width:320,height:720}});
  page.setDefaultTimeout(5000);
  page.on('pageerror', error=>t.diagnostic(error.stack));
  const empty={manifests:[],preflights:[],links:[],observations:[]};
  async function show(engineering, release=empty) {
    await page.goto('about:blank'); await page.evaluate(f=>{window.fixture=f;},{engineering,release});
    await page.setContent('<meta charset="utf-8"><div id="root"></div>');
    await page.addStyleTag({content:css}); await page.addScriptTag({type:'module',content:js});
    await page.getByRole('button',{name:'刷新记录'}).waitFor();
    await page.waitForFunction(()=>!document.querySelector('.panel-heading button')?.disabled);
  }
  const unique={revisions:[revision('r')],operations:[buildOp('b','r'),buildOp('foreign','other'),{...buildOp('old','r'),stale:true},{...buildOp('failed','r'),status:'failed'}]};
  await show(unique);
  const currentStep = page.locator('[aria-current="step"]');
  await currentStep.hover();
  assert.deepEqual(await currentStep.evaluate(step => {
    const { backgroundColor, borderTopColor } = getComputedStyle(step);
    return { backgroundColor, borderTopColor };
  }), { backgroundColor: 'rgb(255, 255, 255)', borderTopColor: 'rgb(227, 25, 55)' }, '当前发布步骤悬停时仍为白底红边');
  assert.equal(await page.getByRole('combobox',{name:'成功构建'}).count(),0);
  assert.equal(await page.getByRole('combobox',{name:'成果快照'}).count(),0);
  assert.equal(await page.getByText('b'.repeat(64),{exact:true}).count(),1);
  assert.equal(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth),true);
  await page.getByRole('button',{name:'实际预检',exact:true}).focus();
  await page.keyboard.press('Enter');
  assert.match(await page.evaluate(()=>document.activeElement.textContent),/2\. 核对实际预检/);
  assert.deepEqual(await page.evaluate(()=>window.writes),[]);
  await show({revisions:[revision('r'),revision('s')],operations:[...unique.operations,buildOp('c','s'),buildOp('d','s')]});
  await page.getByLabel('成果快照').selectOption('s'); await page.getByLabel('成功构建').selectOption('d');
  await page.getByRole('button',{name:'刷新记录'}).click();
  assert.equal(await page.getByLabel('成果快照').inputValue(),'s');
  assert.equal(await page.getByLabel('成功构建').inputValue(),'d');
  await page.getByLabel('变更说明').fill('仅核对本机版本'); await page.getByLabel('回退方案').fill('停止演练');
  await page.getByRole('button',{name:'固定发布清单',exact:true}).click();
  await page.getByText('为所选清单运行本机演练预检。',{exact:false}).waitFor();
  const [saved]=await page.evaluate(()=>window.writes); assert.equal(saved.revisionId,'s'); assert.equal(saved.buildOperationId,'d');
  const manifest={id:'m',revisionId:'r',buildOperationId:'b',scopeVersion:1,digest:'M',title:'所选清单',createdAt:date,checklist:[]};
  await show(unique,{...empty,manifests:[{...manifest,revisionId:'other'}]});
  assert.equal(await page.locator('[aria-current="step"]').textContent(),'固定清单');
  await page.getByLabel('查看已固定的清单').selectOption('m');
  assert.equal(await page.locator('[aria-current="step"]').textContent(),'实际预检');
  const preflight={id:'p',manifestId:'m',manifestDigest:'M',observedAt:date,eligible:true,limitations:[],checks:[{key:'source.snapshot',label:'代码快照',state:'pass'}]};
  await show(unique,{...empty,manifests:[manifest],preflights:[{...preflight,manifestDigest:'other'}]});
  const createLink=page.getByRole('button',{name:'创建本机演练交付'});
  assert.equal(await createLink.isDisabled(),true);
  assert.equal(await page.locator('[aria-current="step"]').textContent(),'实际预检');
  await show(unique,{...empty,manifests:[manifest],preflights:[preflight]});
  assert.equal(await createLink.isEnabled(),true);
  assert.equal(await page.locator('[aria-current="step"]').textContent(),'本机演练确认');
  const link={id:'l',manifestId:'m',createdAt:date,status:'linked',deliveryId:'delivery',revisionNo:2,flowSha:'sha'};
  const detail={revision:{no:2,flow_sha256:'sha'},steps:[{key:'preflight',effective_state:'succeeded'},{key:'activate',effective_state:'ready',can_confirm:true}]};
  await show(unique,{...empty,manifests:[manifest],links:[link],observations:[{id:'o',linkId:'l',observedAt:date,detail}]});
  await page.getByRole('button',{name:'本机演练确认',exact:true}).click();
  const confirm=page.getByRole('button',{name:'确认本机演练',exact:true}); assert.equal(await confirm.isDisabled(),true);
  await page.getByRole('checkbox').check(); assert.equal(await confirm.isEnabled(),true);
  assert.deepEqual(await page.evaluate(()=>window.writes),[]);
  await show(unique,{...empty,manifests:[manifest],links:[link],observations:[{id:'o',linkId:'l',observedAt:date,detail:{...detail,revision:{no:3,flow_sha256:'changed'}}}]});
  assert.equal(await confirm.count(),0); assert.equal(await page.getByRole('button',{name:'回读 Conduit'}).isEnabled(),true);
});
