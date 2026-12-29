# 上下文清单工具

`tools/context_inventory.py` 使用 Python 标准库，只读扫描指定目录，向标准输出写入一个 JSON 文档。发现结果只是**证据线索**，不表示知识已经验证，也不推断系统职责、服务依赖或部署状态。

```bash
python3 tools/context_inventory.py > /tmp/context-inventory.json

python3 tools/context_inventory.py \
  --root /path/to/workspace \
  --root /path/to/org/codetree \
  --max-depth 7 > /tmp/context-inventory.json
```

省略 `--root` 时扫描以下三个根目录：

- `/path/to/workspace`
- `/path/to/org/codetree`
- `/path/to/acme/public/infra/refactor/conduit`

`--root` 可以重复。`--max-depth` 默认为 7，取值为 0 到 32；根目录深度为 0，目录深度按解析后的真实路径相对根目录计算。达到深度上限时会登记警告，避免把部分扫描误认为完整盘点。

## 输出内容

| 字段 | 内容 |
| --- | --- |
| `schema_version` | 当前为 `1.0` |
| `generated_at` | UTC 生成时间 |
| `discovery_status` | 固定为 `evidence-candidates`，表示未经语义验证的线索 |
| `max_depth` | 本次扫描深度 |
| `roots` | 输入根路径、存在性、是否为目录、解析后的路径；权限等原因无法判断时 `exists` 为 `null` |
| `repositories` | 仓库路径、`.git` 标记类型、HEAD、分支；分离 HEAD 的分支值为 `HEAD` |
| `documents` | 文档入口路径 `path`、目标路径 `resolved_path`、类型、字节数、UTC 修改时间、SHA-256、所属仓库 |
| `warnings` | 缺失路径、权限错误、Git 查询失败、越界符号链接、深度上限等 |

文档范围包括 `AGENTS.md`、`README` 及其文本扩展、`GLOSSARY.md`、`CONTEXT.md`、`CONTEXT-MAP.md`、`SPEC.md`、`DESIGN.md`、`Taskfile.yml/yaml`、`SKILL.md`，以及 `docs/agents/`、`docs/adr/`、`knowledge/` 内的 Markdown、RST、TXT、YAML 文档。名称大小写不敏感。不会抓取一般源码、生成代码、二进制文件或网页文章。

只登记扫描范围内发现 `.git` 目录或普通文件的仓库。`.git` 文件兼容 Git worktree 和子模块；仅凭标记类型无法区分二者。文档按入口路径判断类型，并归属到入口路径最近的仓库根，未发现仓库时为 `null`。例如 `AGENTS.md` 链接到 `shared-rules.md` 时，仍登记为 Agent 规则；指向同一文件的不同入口分别保留。如果指定根位于某个仓库内部，工具不会向上越界寻找仓库。

## 只读边界

- 不输出文档正文。为计算 SHA-256，会分块读取所选文档的字节。
- 最终文件使用 `O_NOFOLLOW` 打开，并通过 `fstat` 核对设备、inode 和普通文件类型；读取前后检查大小与时间，变化时跳过。当前实现面向支持这些打开标志的 macOS/Linux。
- Git 只运行 `rev-parse --verify HEAD` 和 `rev-parse --abbrev-ref HEAD`，每次查询最多 5 秒；不运行 fetch、仓库脚本、hooks、构建或发布。
- 不查询 remote，不输出 Git 错误正文；清除继承的 `GIT_*` 环境变量，并关闭可选锁和终端提示。
- 不遍历 `.git` 内容。Git 自身可读取 worktree 标记指向的 Git 元数据，以解析 HEAD 和分支。
- 排除 `.git`、`node_modules`、`target`、`dist`、构建产物、常见缓存、虚拟环境和本地状态目录；排除名称包含 env、secret、credential、password、token、私钥等特征或证书、密钥扩展名的路径。
- 扫描根本身为符号链接时会跳过并警告，请显式指定目标目录。根目录下的符号链接仅在目标位于当前扫描根内时跟随；越界、失效或循环链接会跳过或警告。同一根内重复指向的目录只扫描一次。
- 权限错误等局部失败记录到 `warnings`，仍输出其余结果。参数错误返回非零退出码；有警告的扫描仍返回 0，调用者应检查警告。

名称排除是保守的扫描规则，不是秘密识别器。工具不会校验任意文档正文中是否误放了秘密；清单也包含内部路径和仓库提交信息，应按内部工程资料管理。

工具适用于可信且相对稳定的本地工作目录。最终文件校验不能完全消除父目录被并发替换的竞态，也不将 worktree 或目录边界视为安全沙箱。

## 验证

```bash
python3 -m unittest discover -s tests -p 'test_context_inventory.py' -v
```

行为测试使用临时目录和真实 Git 仓库，检查普通仓库、worktree、嵌套仓库归属、文档指纹、排除目录、符号链接角色与深度、文件替换、权限错误和失效根路径。无 Git 时仍运行文件扫描测试，并验证仓库版本为空的降级行为。测试用 Git 会清除继承的 `GIT_*` 变量、隔离全局及系统配置并禁用 hooks 与签名；测试不连接网络，也不访问外部仓库。
