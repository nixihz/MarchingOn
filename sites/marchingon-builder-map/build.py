from pathlib import Path
from html import escape


root = Path(__file__).resolve().parent
shell = """<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; frame-src 'self'; connect-src 'none'; img-src data:; object-src 'none'; base-uri 'none'; form-action 'none'">
<title>__TITLE__</title>
<meta name="description" content="MarchingOn AI Builder 的全量建设蓝图、协作闭环与实施路径，覆盖知识、工具、Agent、Skill、资源、交付和组织能力。">
<style>
:root{color-scheme:light;--bg:#fafaf7;--fg:#25352f;--line:#dce3db;--muted:#5d6b63;--accent:#25644c}
*{box-sizing:border-box}body{margin:0;background:var(--bg);color:var(--fg);font-family:-apple-system,BlinkMacSystemFont,"PingFang SC",sans-serif}
.site-nav{max-width:1424px;margin:auto;padding:20px 40px;border-bottom:1px solid var(--line);display:flex;align-items:center;justify-content:space-between;gap:20px}
.brand{font-weight:600;font-size:15px;letter-spacing:-.02em}.nav-links{display:flex;gap:22px;align-items:center;font-size:13px;flex-wrap:wrap}
a{color:var(--muted);text-decoration:none}a[aria-current=page]{color:var(--accent);font-weight:600}a:hover{text-decoration:underline}a:focus-visible{outline:3px solid var(--accent);outline-offset:5px}
.route-update{max-width:1344px;margin:18px auto 0;padding:12px 18px;border-left:3px solid #b1c8b7;background:#edf4ed;font-size:13px;color:var(--muted)}.route-update a{color:var(--accent);text-decoration:underline;font-weight:600}
iframe{display:block;width:100%;height:2600px;border:0;background:var(--bg)}
@media(max-width:600px){.site-nav{padding:18px;gap:12px;flex-wrap:wrap}.nav-links{gap:18px}.route-update{margin:16px 16px 0;font-size:12px}}
</style>
</head><body>
<nav class="site-nav" aria-label="站点导航"><span class="brand">MarchingOn</span><div class="nav-links"><a href="/six-stages.html" __STAGES_CURRENT__>六阶段路线</a><a href="/blueprint.html" __BLUEPRINT_CURRENT__>全量蓝图</a><a href="/" __SWIM_CURRENT__>闭环泳道</a><a href="/mvp.html" __MVP_CURRENT__>第一版 MVP</a><a href="/build-plan.html" __BUILD_CURRENT__>首版开发清单</a><a href="/roles.html" __ROLES_CURRENT__>协作分工</a><a href="/builder-map.html">历史实现脑图 ↗</a></div></nav>
__ROUTE_NOTE__
<iframe id="collaboration-view" title="__TITLE__" sandbox="allow-scripts" srcdoc="__CONTENT__"></iframe>
<script>
const frame=document.getElementById("collaboration-view");
window.addEventListener("message",event=>{
  if(event.source!==frame.contentWindow)return;
  if(event.data?.type==="marchingon-content-height"){
    const height=event.data.height;
    if(Number.isFinite(height)&&height>=300&&height<=30000)frame.style.height=Math.ceil(height)+"px";
  }
  if(event.data?.type==="marchingon-scroll"){
    const top=event.data.top;
    if(Number.isFinite(top)&&top>=0&&top<=frame.getBoundingClientRect().height){
      window.scrollTo({top:Math.max(0,frame.getBoundingClientRect().top+window.scrollY+top-24),behavior:"instant"});
    }
  }
});
</script>
</body></html>
"""
pages = [
    ("swimlanes.html", "index.html", "MarchingOn · 需求研发、发版与反馈闭环", "SWIM"),
    ("operating-model.html", "roles.html", "MarchingOn · 流程、工具、人和 Agent", "ROLES"),
    ("mvp.html", "mvp.html", "MarchingOn · 第一版 MVP 实施计划", "MVP"),
    ("build-plan.html", "build-plan.html", "MarchingOn · 首版软件、工具、Agent 与 Skill 开发清单", "BUILD"),
    ("blueprint.html", "blueprint.html", "MarchingOn · AI Builder 全量建设蓝图", "BLUEPRINT"),
    ("six-stages.html", "six-stages.html", "MarchingOn · 六阶段实施路线", "STAGES"),
]
# 先核对全部来源，避免缺少文件时留下半套新旧混合的页面。
contents = {
    source: (root / "src" / source).read_text(encoding="utf-8")
    for source, _, _, _ in pages
}
builder_map = (root / "src" / "builder-map.html").read_bytes()
output = root / "dist"
output.mkdir(parents=True, exist_ok=True)
# 保留独立来源的执行边界，内层内容无法访问外层页面。
for source, target, title, current in pages:
    content = contents[source]
    page = shell.replace("__TITLE__", title)
    page = page.replace("__SWIM_CURRENT__", 'aria-current="page"' if current == "SWIM" else "")
    page = page.replace("__ROLES_CURRENT__", 'aria-current="page"' if current == "ROLES" else "")
    page = page.replace("__MVP_CURRENT__", 'aria-current="page"' if current == "MVP" else "")
    page = page.replace("__BUILD_CURRENT__", 'aria-current="page"' if current == "BUILD" else "")
    page = page.replace("__BLUEPRINT_CURRENT__", 'aria-current="page"' if current == "BLUEPRINT" else "")
    page = page.replace("__STAGES_CURRENT__", 'aria-current="page"' if current == "STAGES" else "")
    if current == "BLUEPRINT":
        route_note = '<p class="route-update">当前进展见<a href="/six-stages.html">统一项目接入与任务自动继承</a>：demo-demand 已验证固定接入版本、两个任务自动继承及真实分析与登记回归，生效来源与漂移可见。六阶段工程证据保留，组织终验与真实业务写发布继续推进。本页继续定义完整目标范围，A–D 保留为历史能力门槛参考。</p>'
    elif current != "STAGES":
        route_note = '<p class="route-update">进展更新：<a href="/six-stages.html">统一项目接入与任务继承已验证</a>，两个真实需求回放任务继承同一有效修订，实际分析、独立检查与登记回归通过；原上下文装配证据完整保留。六阶段工程证据保留，组织终验与真实业务写发布尚未完成。本页保留较早规划或业务验收基线。</p>'
    else:
        route_note = ""
    page = page.replace("__ROUTE_NOTE__", route_note)
    (output / target).write_text(page.replace("__CONTENT__", escape(content, quote=True)), encoding="utf-8")
(output / "builder-map.html").write_bytes(builder_map)
