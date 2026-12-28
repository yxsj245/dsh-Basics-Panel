# dsh-basics-panel

DSH Web 插件「基础能力面板」：在 **设置 → 基础能力** 中可视化管理 **MCP 服务器、技能、规则与归档会话**。

## 当前兼容版本

**插件 0.4.7 要求 DSH `^0.3.0-rc.2 || ^0.4.0-rc.1`、Node `^24.22.3 || >=26.13.1`。** 本次在 DSH `0.4.0-rc.1` 实测，保留 0.3 兼容范围；DSH 0.2.x 请用对应旧版插件。

- 管理路由使用 WebServer 已准入的 Peer，只允许所有者；客户端改用 React 19 和宿主管理的样式元数据。
- MCP 组合行显示激活状态与可核实的已登记工具数；DSH 托管服务器由内置管理器提供连接状态与工具数。
- 技能兜底跳过子代理；归档删除保留已装载会话和旧格式迁移所需的日志。

详细操作见 [使用文档](<docs/使用文档.md>) 和 [0.4.0 兼容记录](<docs/dsh-0.4.0-compatibility.md>)。

## 功能与范围

| 页签 | 功能与边界 |
|---|---|
| MCP | 按 profile / preset 分组、配置脱敏、启用与禁用、修改配置。预设修改对新会话生效。托管服务器状态只读展示。 |
| 技能 | 按当前会话 Agent 的作用域列出技能、查看与编辑可写技能；内置/运行时技能只读。作用域兜底时提示实际使用的会话。 |
| 规则 | 两个全局根和项目根至 cwd 的规则链；查看、编辑、新建。规则基线通常对新会话生效。 |
| 归档会话 | 查看和确认后删除，不提供恢复；已装载、待迁移及非 JSONL 会话拒绝文件级删除。事件条数仅在后端提供时显示。 |

配置文件、规则和会话产物使用 **DSH 宿主本地文件系统**，不是当前远程工作区的 SSH 文件系统。归档删除不清理附件、查询 SQLite 索引等派生数据，也不承诺协调其他进程的会话写入锁；有其他进程使用同一会话时不要删除。

## 安装与更新

此包当前没有 npm registry 发布包。先在源码目录构建，再用官方 CLI 安装本地依赖：

```bash
pnpm install
pnpm typecheck
pnpm build
pnpm test
dsh plugin --profile web add file:<源码目录绝对路径>
```

当前 web profile 已经是 `file:` 依赖时，可使用本仓库的定向同步通道；构建本身不会更新安装副本：

```bash
pnpm run sync
pnpm run sync:check
```

同步目标默认为 `$DSH_HOME/profiles/web/node_modules/dsh-basics-panel`，可用 `--profile`、`DSH_PROFILE`、`DSH_HOME` 覆盖。同步前请备份安装副本和 profile；同步脚本会整体替换本插件的发布目录，不修改其他插件。不要把尚未完成的构建同步到运行环境。

更新后在原 DSH 中启用插件并确认已应用，再刷新当前页面；如果插件管理器提示需重启，则重启原进程，不要另开 Web 服务。401 时通过 DSH 启动提供的登录链接重新进入，不要关闭认证。

## 开发与回归

```bash
pnpm typecheck
pnpm build
pnpm test
```

真实宿主契约测试需要将 `DSH_RUNTIME_NODE_MODULES` 指向所测试 DSH 的 `node_modules`；未指定时该组明确跳过，指定无效路径或宿主缺少服务时必须失败。PowerShell 示例：

```powershell
$env:DSH_RUNTIME_NODE_MODULES = '<当前 DSH 安装目录>/node_modules'
pnpm test
dsh --profile web --dump-config
```

真实测试加载官方 Cordis、WebServer、Connection 和 Token Provider，使用临时回环端口与隔离内存凭据；不会读取用户凭据、调用模型或启动替代 GUI。`--dump-config` 只是组合预检，不等同于全部服务实际激活或浏览器点击验收。

### 可选服务必须在调用时刻解析

`workspaceRegistry`、`sessionPersistence`、`agentPresets` 等可能晚于本插件就绪，因此各功能每次请求重新 `ctx.get()`，不在启动时固化空值，也不将可选服务变成强制依赖。

## 安全

- 每个管理请求先通过宿主认证和来源校验，拒绝后不读取请求体、不调用功能后端。
- MCP 配置敏感值脱敏；文件写入须重新发现路径白名单；技能/规则保存有大小与 mtime 检查。
- `readOnly` 禁止所有修改；`allowSessionDelete: false` 可单独禁止删除归档。
- 归档删除只接受归档集合里的 ID，重新定位并验证宿主本地会话目录；不是上游会话删除 API，也不是跨进程回收服务。

## License

MIT
