# codetree 查询接入

核查日期：2026-11-14。第三阶段复用 codetree 的环境发现和状态查询；适配实现位于 `apps/workbench/server/codetree-adapter.mjs`。

## 实际环境

| 对象 | 观测 |
| --- | --- |
| 可执行文件 | `/opt/homebrew/bin/codetree` |
| 已安装版本 | `0.7.1`，构建提交 `5744bbe6272d7536dba72ff12717805edfa25500` |
| 本地源码 | `/path/to/org/codetree`，HEAD `172829ba4b03fb0ffc427c2be1d03f2ccdfe4198`；与已安装版本不同，协议以安装版本源码和实测为准 |
| 固定配置 | `/path/to/workspace/.codetree.yaml` |
| 路径环境 | `MY_WORKSPACE=/path/to/workspace`、`MY_WORKTREES=/opt/worktrees` |
| Git | `2.56.0` |
| workspace | `develop`，HEAD `b86a2108995c0b8304d003b9fffe1a8842b7f6ad`；核查时含未跟踪文件在内均干净 |
| demo-demand | `develop`，HEAD `483a5edc160ff146364dac865b9626a8fb201d43`；核查时含未跟踪文件在内均干净 |

这些是观测时事实，不表示持续不变。执行代码操作前仍需核实当前基线和修改。

正式 `list -o json`、`status -o json` 均成功返回 11 个环境，没有 demo-demand 模块。多个主项目或业务模块已有修改，不能因某个模块显示干净就自动接管整套环境。抽取一个已存在环境执行 `info` 成功；不存在环境返回退出码 1 和 `ERR_FEATURE_NOT_FOUND`。

## 固定查询与返回

适配器只提供：

- `discover()`：先核实版本，再执行 `list -c <服务端固定配置> -o json`，返回 `{version,observedAt,status,features,error}`。
- `inspect(featureDirName)`：先重新发现，确认标识存在后执行固定 `info`，返回 `{version,observedAt,status,feature,error}`。不能将任意路径、分支或命令直接作为检查目标。

`status` 为 `ok | unavailable`。环境结构包含 `name`、`dirName`、`branch`、`base`、`mainProject` 和 `modules`；代码副本包含 `name`、`path`、`branch`、`isDirty`、`error`。任一副本的状态错误、脏状态缺失或分支未知时，`isDirty:null`，不显示为干净。整体 `ok` 仅表示查询协议成功，不代表所有副本可写。

已安装版本的 JSON 列表会刷新代码状态，因此不再额外重复整批 `status` 查询。`list -a -o json` 会输出两个 JSON 值，当前不使用。列表中的 `name` 可能是目录名，`info` 的 `name` 可能是输入分支；以 `dirName` 标识发现的环境，以 `branch` 记录实际分支。

codetree 不返回提交 SHA，`base` 实测为空。对应版本必须由独立 Git 检查补齐；不能把分支名称当作成果版本。固定子进程关闭 shell，设置超时和合计输出上限；stderr 不进入页面。环境变量固定 workspace 路径，并禁止 Git 状态监视脚本及交互式认证。codetree 自身可能写运行日志，但适配器不调用仓库变更操作。

## 新建、接手与查询分开

本轮适配不调用 `create`、`checkout`、`init`、`update` 或 `delete`。

- codetree 没有接入任意外部 worktree 的 `attach/register` 命令。模块配置只有 `name/url/base-branch`，模块路径固定为 `workspace/name`；默认环境发现还依赖 workspace 主项目工作树布局。
- 由其他已授权工具创建或已有本地分支提供的代码现场，单独登记来源并用 Git 核实。它不在 codetree 清单中时必须如实显示，不伪称由 codetree 创建或管理。
- 安装版本源码中，`create` 对已有目录与显式模块列表的处理可能先删除已有模块；没有进行破坏性复现。因此不能用重复 `create` 充当接续、刷新或重试。`create` 成功响应的 `results` 也可能为空，退出码不能证明期望模块已经齐全。
- 未来开放创建能力前，必须单独修正并验证目标冲突、目录归属、分支占用、部分失败和重复调用；不得为了迁就查询而伪造模块、增加符号链接或改动正式配置。

## 验证

`tests/codetree.test.mjs` 使用真实独立子进程，检查固定参数与环境、先发现再检查、状态错误不假报干净、输入与路径边界、目录变化、未知版本、损坏输出、非零退出、stderr 输出上限及超时后的 PID 已结束。测试替身验证适配器行为；前述已安装 codetree 的查询结果另作真实接入证据。

新增 15 项测试全部通过；合并当时已有测试，共 70 项通过、0 失败。适配器直接调用本机安装的 codetree，实际发现 11 个环境，并成功检查一个包含 4 个模块的已有环境；没有触发仓库变更命令。后续其他并行功能增加测试时，总数以阶段最终验证记录为准。

codetree 管理代码副本；运行环境、预览、测试和业务验收分别留证。worktree 不等同于安全沙箱。
