# 海隅 · Haiyu APAC

本地运行的亚太股票研究与模拟交易工作台。用同一份行情对照策略，沿着调仓计划、模拟成交、费用和持仓变化，核对某一轮为什么赚或亏。

**Local-first stock research & paper trading.** Explore synthetic market data, compare strategies and inspect order-level attribution. No brokerage connection, real trading or model credentials are required for the demo.

[离线研究页](dashboard/public/fusion-offline.html) · [实验与数据口径](docs/research.md) · [贡献指南](CONTRIBUTING.md) · [安全与隐私](SECURITY.md) · [ISC](LICENSE)

## 先看一轮交易

下载源码并解压，在本机浏览器直接打开 `dashboard/public/fusion-offline.html`。无需安装依赖。GitHub 文件预览只显示源代码。选择 **研究终端 → 24 只 → 亏损 → 2019-03-21**，打开逐笔明细，搜索 `00941`，对照信号日、成交日、买卖价和成本。切到缺口筛选，观察报价不完整的窗口如何被排除。

所有示例金额都来自**合成行情**。日期与证券代码用于标识模拟场景，不对应真实价格、个人账本或实际模型表现。目标收益是退出条件，不是承诺。

## 运行本地工作台

建议使用 Node.js 22.14+（22.x）、npm 和 Python 3.12。首次安装需访问软件包仓库。`better-sqlite3` 是原生模块；切换 Node 版本后请重新运行 `npm ci`。从仓库根目录开始，不需要创建 `.env`。

**Windows PowerShell**

```powershell
py -3.12 -m venv .venv
.\.venv\Scripts\python.exe -m pip install -e .
cd dashboard
npm ci
npm start
```

如果 `py -3.12` 找不到解释器，且已安装 uv，可改用下面这组命令（从仓库根目录开始）：

```powershell
uv venv --python 3.12 .venv
uv pip install --python .venv/Scripts/python.exe -e .
cd dashboard
npm ci
npm start
```

**macOS / Linux**

```sh
python3.12 -m venv .venv
.venv/bin/python -m pip install -e .
cd dashboard
npm ci
npm start
```

Windows 安装依赖后也可以双击 `dashboard/start-dashboard.cmd`，它在前台运行相同的只读演示。只在本机访问 [127.0.0.1:3188](http://127.0.0.1:3188/)，按 Ctrl+C 停止。如端口已被占用，换用 `node scripts/preview-fusion.js 3192` 并访问对应端口，不要关闭占用者。

| 想做什么 | 在 `dashboard` 中执行 | 数据和权限 |
| --- | --- | --- |
| 浏览工作台、比较研究窗口 | `npm start` | 3188，只读演示，模型和后台调度关闭 |
| 新建模拟账户、手动推进、查看收益验证 | `npm run paper:demo` | [3191 模拟账户](http://127.0.0.1:3191/autopilot.html) · [收益验证](http://127.0.0.1:3191/profit.html)，可写，模型和后台调度关闭 |
| 重建示例与离线页 | `npm run samples` | 覆写仓库中的合成产物，不拉取行情 |
| 查看 V7 研究命令 | `npm run profit:edge -- --help` | 只显示参数，未启动研究 |
| 检查公开文件、运行测试 | `npm run check:public`、`npm test` | 详见贡献指南，浏览器回归需单独开启 |

“只读”指禁止账户和交易写操作，服务仍会初始化自己的本地运行文件。两个预览分别使用 `dashboard/output/fusion-preview-3188/` 和 `dashboard/output/autopilot-preview-3191/`。重启同一入口会复用对应目录。请勿将运行目录、会话、报告或密钥提交到 Git。

## 包含哪些源码

- `dashboard/server.js`、`dashboard/public/`：本地 HTTP 服务、研究终端、账户与决策视图、模拟交易和复盘页面。
- `dashboard/lib/`：行情质量检查、研究任务、目标账户、模型适配、独立风控、模拟撮合、FIFO 归因和 V7 费后对照。
- `src/apac_mcp/`：Python 行情、新闻公告、报告、运维工具与 Bridge。`config/openclaw/` 和 `skills/` 是项目工作流定义。
- `examples/synthetic/`：由固定种子价格和项目算法生成的报告，不是行情源下载文件。`dashboard/test/` 包含算法、接口、发布与浏览器回归。

社区版以工作台 6.4.0 为应用版本，V7 是独立的研究模块版本。两者不代表模型版本。保留完整研究代码，不分发真实行情快照、私人研报、账户、模型账本、第三方安装包或旧仓库历史。

## 可选的外部服务

普通试用到这里即可。`npm run start:workbench` 是保留的高级启动方式，会读取本地配置，可能启用外部数据或已有任务；它与上述隔离预览不同。`.env.example` 只列出配置项，演示入口不会从中读取模型密钥。

融合版的 Responses 适配器只接受固定的服务与模型。发行版只带不可用的示例地址。需要接入时，请使用**独立的非发布副本**：在 `dashboard/lib/astra-responses.js` 指定自有 HTTPS API 根地址和模型 ID，核对兼容性，再从 `dashboard` 运行 Windows 脚本 `.\scripts\set-opencode-go.ps1 -Provider astra`，按隐藏提示保存个人密钥。不要把密钥写入源码。更改该配置后公开检查应失败。

`npm run fusion:live` 使用外部行情和模型；`npm run fusion:auto` 另外开启已授权托管账户的定时模拟检查。两者共用 3189 的私有模拟数据，不能同时启动，可能产生费用。**这里的 live 指数据来源，不是实盘交易。** 不需要外部服务时请保持默认设置。详见 [安全说明](SECURITY.md) 和 [第三方组件](THIRD_PARTY.md)。
