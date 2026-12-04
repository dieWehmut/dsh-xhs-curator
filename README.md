# dsh-xhs-digest

用于 DeepSeek Harness（DSH）的小红书笔记精选与 OneBot 推送插件。

> **当前状态：0.1.0 基础骨架。** 本提交建立包结构、配置补丁、文档和测试/CI 约定。Spider_XHS 调用、扫码登录、笔记抓取、LLM 精选、状态存储和 OneBot 推送尚在后续集成；当前 Cordis 入口是空操作，不会启动任务、读取 Cookie 或发起网络请求。

## 目标功能

- 通过独立的 Python 3.11+ 适配层调用 Spider_XHS；Node.js 负责插件生命周期、配置、精选、状态和推送编排。
- 扫码登录并持久化会话 Cookie；Cookie 不进入插件清单、日志或 Git。
- 使用 DSH 的 `@deepseek-ai/dsh-llm-pi-ai` 适配器进行内容精选。
- 通过 OneBot HTTP API 向 QQ 群发送合并转发消息。
- 可选接入 `dsh-shared-memory`，用于多机状态协作。

请遵守数据源的服务条款、robots 规则和适用法律。不得绕过访问控制，不得将本插件用于未经用户授权的账号操作。

## 环境要求

- Node.js 22 或更新版本（开发机已验证 Node.js 24）。
- Python 3.11 或更新版本。
- 一个支持本项目的 DSH 安装；本骨架按 DSH `0.2.2-rc.5` 的 bundle 文档编写。
- 后续运行完整功能时，需要单独安装并核对 Spider_XHS 的许可证、版本和依赖。本骨架不会自动下载该第三方项目。

## 安装

### 当前源码目录

```bash
cd /root/.dsh/plugins/dsh-xhs-digest
npm run test:scaffold
npm run check
```

无需执行 `npm install`：Node.js 主逻辑只使用 `node:` 内置模块。

待核心功能集成后，在 DSH **Plugins → Add plugin** 中选择此目录，由插件管理器安装并启用 bundle。不要手动修改 DSH profile 的 `package.json` 或全局 `cordis.patch.yml`。本次初始化没有安装或启用插件，也没有发布到 npm。

### Python 开发环境（后续 Spider_XHS 集成）

```bash
python3 -m venv .venv
source .venv/bin/activate
python --version  # 必须为 3.11+
```

第三方 Python 依赖及其锁定文件将在适配器实现时提供；不要把 `.venv/`、Cookie 或 `.env` 提交到仓库。

## 配置

[cordis.patch.yml](./cordis.patch.yml) 是 bundle 的入口模板。默认条目使用空配置；完整配置 schema 与默认值将在核心模块接入时以 `lib/config.mjs` 导出为准。

规划中的配置如下，**当前空入口不会读取或验证这些字段**：

| 字段 | 类型 / 默认值 | 用途 |
| --- | --- | --- |
| `enabled` | `boolean` / `false` | 是否允许自动任务；只有核心实现接入后才有效。 |
| `schedule` | `string` / `"0 9 * * *"` | 计划任务表达式，格式以最终调度适配器为准。 |
| `keywords` | `string[]` / `[]` | 待筛选的主题关键词。 |
| `maxNotes` | `integer` / `10` | 单次精选的最大笔记数。 |
| `oneBot.baseUrl` | `string` / `"http://127.0.0.1:3000"` | 用户自己部署的 OneBot HTTP 服务地址。 |
| `oneBot.groupId` | `string` / `""` | 目标 QQ 群；不配置时不得发送。 |
| `oneBot.accessTokenEnv` | `string` / `"ONEBOT_ACCESS_TOKEN"` | **环境变量名**，不是访问令牌本身。 |
| `spider.executable` | `string` / `"python3"` | 用户配置的 Python 3.11+ 解释器路径。 |
| `spider.modulePath` | `string` / `""` | 用户本地 Spider_XHS 的路径，由适配层校验。 |
| `cookieFile` | `string` / `""` | 用户提供的 Cookie 存储路径，须位于受限权限目录。 |
| `llm.model` | `string` / `""` | DSH 已配置的 LLM 模型标识；插件不保存 API 密钥。 |

### 密钥与环境变量

- 密钥只通过环境变量或 DSH 的受支持凭据机制注入，不写入 YAML、Git 或日志。
- 典型变量：`ONEBOT_ACCESS_TOKEN`。 Spider_XHS 所需变量以其安装版本的官方文档为准。
- 不得把真实 Cookie、令牌或个人笔记数据提交为测试夹具。

## API 文档

### 当前 Cordis API

`index.js` 使用 ESM，导出：

```js
export const name = 'dsh-xhs-digest';
export function apply(ctx) {}
```

当前 `apply` 为空操作，不注册定时器、服务、路由或副作用。`package.json` 的 `main` 和默认导出路径均指向 `./index.js`。

### 核心模块的集成约定（规划中，尚非稳定 API）

核心服务将从 `lib/index.mjs` 接入，并在入口接线后提供 `apply`、`createDigestService`、`runDigest`、`fetchNotes` 和 `login` 等能力。配置和错误模块分别约定为 `lib/config.mjs` 与 `lib/errors.mjs`。在实现和测试合并前，外部调用方不应依赖这些名称、参数或返回值。

完成接线后，必须在本节补充每个公开函数的参数、返回值、错误码、权限要求及调用示例，并将本节状态改为稳定或实验性。

### 内部架构边界

```text
Cordis lifecycle (Node.js ESM)
        |
        +-- configuration / structured errors / state
        +-- selection through configured DSH LLM adapter
        +-- OneBot HTTP publisher
        |
        +-- stdin/stdout JSON adapter --> Python 3.11+ --> Spider_XHS
```

Python 子进程必须通过参数化进程调用通信，不拼接 shell 命令；使用有界输入/输出、超时、退出码检查和结构化错误。任何网络、登录或发送动作都需要核心功能完成并通过测试后才可启用。

## 开发与测试

```text
index.js                 Cordis 入口（当前为空操作）
lib/                     核心 Node.js ESM 模块（后续集成）
client/                  设置页客户端预留目录
scripts/                 构建、测试、发布及 Spider_XHS 适配脚本
scripts/spider_xhs/      Python 包预留目录
tests/unit/              单元测试（后续集成）
tests/integration/       集成测试
tests/e2e/               端到端测试
locale/                  插件展示元数据
.github/workflows/       CI 与发布工作流
```

- Node.js 使用 `node:test`，不使用第三方运行时依赖；Python 使用类型注解、Black 格式化和 `unittest`。
- `npm test`：完整 Node.js 单元与集成测试命令；`tests/unit/*.test.mjs` 到位后使用。
- `npm run test:scaffold`：当前骨架可独立运行的集成测试。
- `npm run test:unit`：运行已提交的 Node.js 单元测试。骨架阶段尚无该测试实现。
- `npm run test:integration`：运行 Node.js 集成测试，覆盖不会访问真实账号或真实群组的核心流程。
- `npm run test:python`：发现 `tests/` 下的 Python 单元测试；当前尚无 Python 测试文件。
- `npm run check`：检查当前入口和客户端预留模块的 JavaScript 语法。
- `npm run build`：验证骨架元数据与补丁文件；不是浏览器客户端打包器。
- 真实扫码、真实平台抓取和真实 OneBot 发送不得进入默认 CI；端到端测试必须使用用户明确提供的隔离测试环境。

## 错误与日志约定

后续核心实现应使用统一错误码和结构化日志，区分配置错误、认证失效、上游不可用、LLM 失败、推送失败及持久化失败。日志不得包含 Cookie、访问令牌、完整私人文本或可用于重放会话的内容。

## 发布

`npm publish` 不是初始化流程的一部分，当前包标记为 `private: true`。发布前需要移除该标记、确认仓库/作者元数据、实现功能并通过验证，再由维护者提供 npm 凭据。GitHub Release 工作流只打包源码，不会自动发布 npm 或修改 DSH profile。

## 许可证

[MIT](./LICENSE)。Spider_XHS、DSH 及其他第三方组件分别遵循其各自许可证；使用前请独立核查。
