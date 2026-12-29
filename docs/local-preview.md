# 本地预览

预览读取真实前端的构建产物，并冻结为内存快照。启动前将实际快照重新计算指纹，与登记的产物指纹不一致时拒绝启动。服务仅监听 `127.0.0.1` 的独立端口；页面和响应头均标注成果版本与产物指纹。工作台调用 `createPreview` 时，目录与版本来自服务端登记，浏览器不能指定目录。

```js
const preview = await createPreview({
  directory: '/绝对路径/构建产物',
  revisionId: '成果版本 ID',
  artifactDigest: '产物指纹',
  fixture: 'demo-demand-list',
});
// preview.url：登记的本机地址
// preview.health()：当前进程内运行状态
// await preview.close()：关闭当前服务；重复调用不报错
```

未传入 `fixture` 时，仅提供静态资源。预览要求目录内存在 `index.html`，拒绝符号链接、目录越界与写入请求。CSP 只允许同源脚本和连接，不允许访问生产接口或外部 CDN。预览的运行状态与启动操作是否成功分别记录；服务关闭后，历史启动成功不代表地址仍然可访问。

## demo-demand 列表检查

对真实前端执行本地构建时，设置 `VITE_ASSET_BASE_URL=/` 和 `VITE_API_BASE_URL=/api`，避免生产 CDN 地址进入预览产物。业务首页中的外部风控脚本会被 CSP 阻止；列表检查不依赖这个脚本。

`demo-demand-list` 仅提供用户信息、菜单和接口列表的固定测试数据，不转发请求。打开 `/asset/interfaces`，在“接口名称”中输入以下内容并查询：

| 输入 | 接口返回 | 预期观察 |
| --- | --- | --- |
| 默认条件或“恢复” | 18 条记录，每页 10 条 | 显示当前条件的记录，可翻页 |
| 业务错误 | HTTP 200，业务错误字段 | 清空旧结果及总数，允许再次查询 |
| 网络错误 | HTTP 503 | 清空旧结果及总数，允许再次查询 |
| 空结果 | HTTP 200，0 条记录 | 显示空结果，加载状态结束 |

这些检查只证明真实前端在固定数据下的行为。后端、真实鉴权、数据库与线上业务仍需单独验收。

## 独立运行

在 `apps/workbench` 目录执行，使用 Node 24：

```sh
node scripts/preview.mjs --directory /绝对产物目录 --revision 成果ID --artifact-digest 产物指纹 --fixture demo-demand-list
```

启动后输出本机地址、版本和 PID。按 `Ctrl+C` 或向该 PID 发送 `SIGTERM` 可停止；只停止本次启动的预览进程。

```sh
node scripts/verify-preview.mjs --url http://127.0.0.1:端口/ --revision 成果ID --artifact-digest 产物指纹
node --test tests/preview.test.mjs
```

产物指纹算法与工程归档一致：逐个计算文件内容的 SHA256，将 `[相对路径, 文件SHA256]` 按路径 `localeCompare` 排序，最后计算该数组 JSON 字符串的 SHA256。页面附加的版本说明不计入构建指纹。

独立命令的成果版本由调用者提供；它会核对产物指纹，但不会自行证明成果与源码的对应关系。工作台通过构建快照及源码指纹核对完成对应关系检查，随后才允许启动预览。
