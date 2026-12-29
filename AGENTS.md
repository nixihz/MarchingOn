<!-- skillset:begin id=project-rules schema=1 -->
## Agent skills
### Issue tracker
事项使用本地 Markdown，保存在 `.scratch/<feature>/`。创建、读取或更新事项前，先读 `docs/agents/issue-tracker.md`。
### Domain docs
采用 single-context：根目录 `GLOSSARY.md` 和 `docs/adr/`。探索代码、讨论领域术语或架构决策前，先读 `docs/agents/domain.md`。
- 涉及 UI 界面相关的应用，必须要有 DESIGN.md，否则，提示用户去生成
- 设计 UI 界面相关，需要调用 emil 相关skill
<!-- skillset:end id=project-rules -->

## MarchingOn

MarchingOn 项目：MarchingOn

复用已接入的 MarchingOn MCP。每次调用把上述声明作为 `project`，取得正式项目 ID 后沿用该 ID。先获取项目上下文，继续工作时先核对原任务。形成明确决定、成果、阻塞或待办时按授权增量记录，沿用原任务与依据版本。只读请求只查阅。
