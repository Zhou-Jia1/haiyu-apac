# 海隅 · Haiyu APAC

**[English](README.en.md) · [在线演示](https://sionmodis.github.io/haiyu-apac/) · [Windows x64 免安装版](https://github.com/sionmodis/haiyu-apac/releases/download/v6.5.0/Haiyu-APAC-6.5.0-windows-x64.zip) · [全部下载与校验](https://github.com/sionmodis/haiyu-apac/releases/tag/v6.5.0)**

[![Community checks](https://github.com/sionmodis/haiyu-apac/actions/workflows/ci.yml/badge.svg?branch=main)](https://github.com/sionmodis/haiyu-apac/actions/workflows/ci.yml)
[![Release](https://img.shields.io/github/v/release/sionmodis/haiyu-apac)](https://github.com/sionmodis/haiyu-apac/releases/tag/v6.5.0)
[![ISC](https://img.shields.io/badge/license-ISC-365580.svg)](LICENSE)

用同一份行情对照选股和买卖时机，再把收益拆回每一笔成交。海隅是本地运行的亚太股票研究与模拟交易工作台，含 Python MCP 工具、Node.js 研究引擎和 SQLite 模拟账本。

*Local-first APAC equity research and paper trading. [Explore the interactive archive](https://sionmodis.github.io/haiyu-apac/) or [read the English developer guide](docs/en/README.md).*

**[卖价更高，为什么还亏了 11.51 港元？](https://sionmodis.github.io/haiyu-apac/#desk?view=terminal&period=earlier&size=24&filter=loss&start=2019-03-21&detail=1&group=X&code=00001&flip=1)** 在这笔合成交易中，`00001` 的价差赚了 33.53 港元，交易费和滑点合计 45.04 港元。点「筛选 CSV」只看这一笔，或用「整窗 JSON」核查全部六组策略。 [复盘说明](docs/research.md)

[![海隅真实界面：合成行情下的逐窗收益、回撤、交易成本与结算状态](docs/screenshots/overview.png)](https://sionmodis.github.io/haiyu-apac/)

> 页面和截图使用**合成行情**。日期与代码是场景标识，不代表真实报价、AI 实绩或未来回报。项目不连接券商；目标收益只是模拟退出条件。

## 用一笔亏损试试

[打开 2019-03-21 窗口](https://sionmodis.github.io/haiyu-apac/#desk?view=terminal&size=24&filter=loss&start=2019-03-21) · [直接看逐笔成交](https://sionmodis.github.io/haiyu-apac/#desk?view=terminal&size=24&filter=loss&start=2019-03-21&detail=1&group=X) · [查看缺价窗口](https://sionmodis.github.io/haiyu-apac/#desk?view=terminal&size=24&filter=gap&start=2020-07-16)

在「研究终端」选择扩展池 24 和「亏损」，打开第 08 窗的「决策与成交」。这一窗的价格损益为 **−32.77 港元**，交易费和滑点合计 **202.34 港元**，结算后净亏 **235.11 港元**。在买卖配对中点 `00941`，对照计划日与实际模拟开盘成交日。切到「缺口」，你会看到缺报价的窗口被标为不可比，而非零收益。

[![12 秒实机操作：筛选亏损、切换策略、查看 FIFO 买卖配对与报价缺口](docs/screenshots/walkthrough.gif)](https://sionmodis.github.io/haiyu-apac/#desk?view=terminal&size=24&filter=loss&start=2019-03-21&detail=1&group=X)

不启动服务器也能验证这组数字。安装 Node.js 22.14+ 后，在源码根目录运行 `node examples/reconcile.js`，用 [对账脚本](examples/reconcile.js) 复算 10 笔成交、5 段先进先出配对和净损益。

## 选择运行方式

| 我想做什么 | 入口 | 能力与边界 |
| --- | --- | --- |
| 先看看研究结果 | [浏览器演示](https://sionmodis.github.io/haiyu-apac/) 或 [单文件 HTML](https://github.com/sionmodis/haiyu-apac/releases/download/v6.5.0/Haiyu-APAC-6.5.0-offline.html) | 免登录、免安装；浏览 64 个合成窗口，不创建账户 |
| 用 Windows 运行 | [下载 x64 ZIP](https://github.com/sionmodis/haiyu-apac/releases/download/v6.5.0/Haiyu-APAC-6.5.0-windows-x64.zip)，全部解压 | 双击 `Start-Haiyu.cmd` 只读研究，或 `Start-Paper.cmd` 创建本地模拟账户 |
| 修改策略、接入工具 | [源码安装与配置](docs/setup.zh-CN.md) | Node.js 22.x、Python 3.12；可重建示例、运行测试、扩展研究引擎 |

便携版已包含运行时，不需要另外安装环境。先核对[校验文件](https://github.com/sionmodis/haiyu-apac/releases/download/v6.5.0/SHA256SUMS.txt)，解压到可写目录，保留启动窗口，按 Ctrl+C 停止。两种本地预览分别使用 3188、3191 端口，模型调用和自动调度默认关闭。[Windows 使用说明](packaging/windows/START-HERE.md)

## 在本机验证一个策略

1. 打开 [模拟托管](http://127.0.0.1:3191/autopilot.html)，选择「首次设置账户 → 保存模拟账户」。这只创建一个本地账本。
2. 选择「收益验证 → 运行历史回放」，查看无 AI 策略、等权持有和市场参照的可比结果。AI 组没有可验证决策时留空。
3. 切换调仓频率、分层研究或 V7 低换手实验前，先看[实验口径](docs/research.md)。独立窗口和连续结转不能直接混算。

| 本地模拟账户 | 收益验证与四组对照 |
| --- | --- |
| [![仅模拟的本地账户，初始授权关闭](docs/screenshots/paper.png)](docs/screenshots/paper.png) | [![收益验证，未提供 AI 证据时不判定 AI 增益](docs/screenshots/profit.png)](docs/screenshots/profit.png) |

## 开发入口

- [工作台与 API](dashboard/server.js) · [研究与风控](dashboard/lib) · [Python MCP / Bridge](src/apac_mcp) · [固定种子报告](examples/synthetic)
- [通达信适配范围](docs/tdx-language.md) · [英文研究手册](docs/en/research.md) · [架构与开发实例](docs/en/architecture.md)
- [贡献与测试](CONTRIBUTING.md) · [安全与隐私](SECURITY.md) · [第三方组件](THIRD_PARTY.md) · [ISC 许可](LICENSE)

工作台版本为 **6.5.0**，V7 是独立研究模块。外部行情、模型和定时检查均为另行配置的高级功能，可能产生费用。不要公开本地端口、密钥或使用过的工作目录。
