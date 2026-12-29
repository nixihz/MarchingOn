# 安全策略

## 报告方式

不要开公开 Issue。请在 GitHub 仓库的 Security 页使用「Report a vulnerability」提交私密通告（仓库需启用 Private Vulnerability Reporting）。该入口不可用时，请在 Issue 中只说明需要私下沟通安全问题，不要贴出细节。

## 响应

- 7 天内确认收到并给出初步判断。
- 修复发布前不要公开细节。修复后会在通告中致谢，除非你要求匿名。

## 范围

- 托管身份验签与请求绑定规则：`apps/workbench/server/hosted-identity.mjs`。
- 个人 MCP Token 的签发、存储与撤销。
- 工作台 API 的权限判定与项目隔离。
- 本机单用户模式只绑定本机地址，不做身份认证。把它暴露到公网不属于支持用法。

## 支持版本

只维护 `main` 分支的最新提交。
