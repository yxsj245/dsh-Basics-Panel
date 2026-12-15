# DSH 0.3.0-rc.2 兼容记录

日期：2026-12-15。基础能力面板从 0.4.3 升级到 0.4.4；实际验证的宿主是 Web profile 的 DSH `0.3.0-rc.2`，运行 Node `24.24.0`。上游源码已是最新，npm 无同名发布包，本次交付为本地构建。

## 0.4.6：恢复 MCP 工具计数

普通组合行在确认 Loader 已激活后，以宿主公开的 `tools.getAll()` 统计根注册表中可以明确归属的 MCP 工具。显示为「N 个已登记工具」，不是服务器端工具总数、会话可用工具数或连接检查结果。按需、PTC、预设专属以及命名空间重叠时，不把不可见的工具计成 0；内置 MCP 管理器明确报告的数量（包括 0）仍照常展示。

## 0.4.5：MCP 激活状态修复

0.4.4 使用工具 Shell 的 `DSH_PROFILE` 环境变量判断当前 profile；DSH 宿主进程并不依赖这个变量，导致已经激活的组合行被显示为「未观测到激活状态」。0.4.5 使用宿主 `profileContext` 给出的补丁路径匹配 Loader 行，不借用其他 profile 的同名行状态，也不把激活状态当成网络连接结果。回归用例在没有 `DSH_PROFILE`、另一个 profile 存在同名行时验证两者能正确区分。

## 变更

| 范围 | 适配 |
| --- | --- |
| 版本门禁 | 原 `>=0.2.2-rc.1 <0.3.0-0` 明确排斥 0.3；两个清单都改为 `^0.3.0-rc.2`。开发环境对齐 Cordis 4.2、schemastery 3.20 和 React 19，Node 要求随宿主前移。没有设置版本豁免。 |
| Web 准入 | 路由显式声明 `auth: required`，由 WebServer 与 Token Provider 校验来源和凭据；面板只接受路由传入的已准入所有者 Peer，不重复认证。 |
| 设置页 | `settings.section`、会话列表 `retainedBy.mainView` 仍可用。两种客户端产物都把 CSS 交给宿主管理，不在模块工厂中插入样式；运行时测试加载宿主实际的动态 SlotRegistry 产物。 |
| MCP | 移除已废弃的 `tools.schemas()`。普通组合行只核对 Loader/预设激活状态，不把工具数当作联网证明；内置管理器托管的服务器显示公开运行状态与工具数，仅供查看。组合编辑检查作用域和行身份，拒绝无效字段，保留未修改的脱敏凭据和其他配置。 |
| 技能和规则 | 技能列表/读取仍按 live Agent 作用域；找不到当前会话时从新的 `agents.list()` 选最近顶级 Agent，并取其工作目录。规则仍采用宿主默认候选和本地文件系统，不接管自定义远端规则提供方。 |
| 归档 | `sessions.get()`、`workspaceRegistry` 和 `sessionPersistence.list()` 依旧可用。除原有 JSONL 位置校验外，拒绝删除已装载会话、待迁移的旧日志，以及旧父会话迁移需要的子代理日志。仍可恢复归档；不自动触发迁移、不删除 SQLite 后端记录。 |

核对的升级条目包括「Token Provider 与路由准入」「Client 模块元信息」「Loader 条目验证」「Node.js 版本要求」「工具根注册表」「React 19」「动态 Client 包」「Session Store / Session Data」「Agent 注册表」。未使用的聊天渲染、Cua、Forge、投影读写、设置内置行替换和远端执行主机等变更未引入本插件。

## 复验

```powershell
pnpm install --frozen-lockfile
pnpm typecheck
pnpm build
$env:DSH_RUNTIME_NODE_MODULES = '<当前 DSH 安装的 node_modules>'
pnpm test
dsh --profile web --dump-config
```

14 个测试文件、126 项通过，未跳过。真实宿主契约覆盖隔离回环 WebServer 的 503/401/403、Token Cookie、所有者访问及卸载、真实 JSONL 的物化与关闭；客户端契约覆盖两个构建入口、React 19、动态插槽与样式元数据。测试仅操作内存和临时目录，不使用用户凭据、不修改真实 MCP 或归档数据。

文件级删除仍不协调其他 DSH 进程的写入，也不会清理附件和派生索引。MCP 托管服务的写入、重连及授权留在 DSH 内置管理器。安装与入口见 [使用文档](<使用文档.md>)。
