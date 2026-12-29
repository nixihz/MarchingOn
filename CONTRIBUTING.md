# 参与贡献

## 环境

- Node.js 24（`apps/workbench/.nvmrc` 固定 24.11.0）、pnpm 10、Task 3.54 或更新版本。
- Python 3：清单工具与任务脚本只用标准库。
- Playwright Chromium：浏览器测试需要，执行 `pnpm exec playwright install chromium` 安装。

## 常用命令

在仓库根目录执行：

```bash
task setup   # 按锁文件安装工作台依赖
task check   # 静态检查、验证映射审计、测试与构建，任一步失败即停止
task test    # Python 工具、工作台 Node 套件与浏览器套件
task dev     # 开发模式，访问 http://127.0.0.1:5173
task start   # 运行已构建的工作台，访问 http://127.0.0.1:4140
task stop    # 核实并关闭当前仓库工作台，保留本地数据
```

完整命令与副作用见 [Task 命令](docs/task-commands.md)。

## 提交前

- `task check` 必须通过。
- 新增或改动功能时同步更新 `apps/workbench/verification-map.json`，登记实现文件、套件与用例标题。`task verification:map` 会核对文件是否存在、用例是否静态声明、是否被跳过或标为待办。
- 服务端功能放在 `apps/workbench/server/features/<功能>/`，路由在 `feature.mjs` 静态登记，契约放 `apps/workbench/contracts/`。依赖边界检查会拒绝越界导入、目录外交互和未登记的运行时依赖。
- 注释用中文，只解释为什么这么做，不复述代码。
- 测试不得同义反复：断言要能区分正确实现与错误实现，只验证实现细节的用例不算验收。

## 提交信息

使用 Conventional Commits，描述用中文：

```text
feat: 为任务验收清单增加逐项判断
fix: 修正旧库升级后重复补号
docs: 补充托管身份验签约定
```

## 拉取请求

- 说明动机与影响范围，并附上验证方式：命令、记录或截图。
- 涉及数据迁移、权限或发布路径的改动，先在 Issue 里说明方案再动手。
- 不要提交本机数据。`.local/`、`.scratch/`、`dist/`、`artifacts/` 已被忽略。

## 报告问题

- 缺陷与需求使用 Issue 模板。
- 安全问题按[安全策略](SECURITY.md)私下报告，不要开公开 Issue。
