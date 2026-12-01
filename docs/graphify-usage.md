# 结构索引（graphify）用法

定位：工作区**代码 AST 结构索引**，服务 `@codebase` 与 Host `code_search`。不是文档库，不替代 Language Service。

## 分工

| 层 | 职责 |
|----|------|
| graphify | contains / imports / calls 子图 |
| code-index | BM25 / 可选嵌入 |
| ripgrep | 精确文本 |
| LS | 定义 / 引用 / 补全 |

`@codebase:关键词` = 结构 → 语义 → 文本；任一层失败须在结果中可见。

## 语料

由仓库根 `.graphifyignore` 决定。默认排除 docs、plugins、媒体与构建产物，主图为可执行代码。

## 运维

- 「扩展 → 项目图谱」在工作台内置浏览器标签展示 `graphify-out/graph.json`。大型项目按目录聚合，搜索仍覆盖完整索引。节点详情包含调用方向、关系来源、可核验的能力与源码证据。首次可在页面内构建，保存源码后已打开的图谱会自动刷新。
- 全图按实际目录和索引关系分区，独立节点紧凑显示。选中目录后可展开，选中代码节点后可查看按关系方向排列的邻接图。
- 「生成中文名称」使用已启用的本机聊天模型处理当前视图。索引自带的中文名优先，语义无法确认时保留原名。显示别名保存在本地应用数据中，可切回原名。
- 本机结构提取使用 `graphify update <工作区> --no-cluster`。文件事件短暂合并，更新期间的新事件进入下一批；失败时保留待更新标记和面板上次可用的结果。
- 图谱工具解析顺序为 `WORKBENCH_GRAPHIFY`、PATH 上的 `graphify`、`WORKBENCH_GRAPHIFY_PYTHON` 或系统 Python 的 `python -m graphify`。
- 大改 `.graphifyignore` 后需全量重建（`--force`）
- 查询只读 `graph.json`（`file_type=code` 加权）；无匹配 / 无图返回错误，不静默降级

## Agent 约定

有 `graphify-out/graph.json` 时，编码问题先查结构子图再读文件。图谱任务本身除外。
