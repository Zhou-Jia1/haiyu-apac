# 第三方依赖与数据

## Windows 便携版 / Windows distribution

源码包不包含运行时。独立的 Windows x64 发行包额外包含 Node.js、Python、SQLite 原生模块和启动所需依赖。原组件许可保留在各自目录。详见 [构建与验证](packaging/windows/README.md)。

The ISC license covers this project's own code. The **portable ZIP**, unlike the source archive, also distributes Node.js 22.24.0 (see `runtime/node/LICENSE`), embedded Python 3.13.17 (`runtime/python/LICENSE.txt`), the better-sqlite3 native module and their supporting libraries. Consult license and notice files under `dashboard/node_modules` and `runtime/python/Lib/site-packages` for the terms of each dependency. The version inventories are [package-lock.json](dashboard/package-lock.json) and [the wheel lock](packaging/windows/requirements.txt). Development-only Playwright and a browser are not bundled. No external feed, brokerage or AI service rights are included.

## 源码及第三方数据

[ISC](LICENSE) 对应本仓库的自有代码。依赖由安装者单独获取，具体版本与许可请核对所安装版本的许可文件。源码包不含 `node_modules`、Python 虚拟环境、浏览器或本机服务。

| 直接依赖 | 主要用途 | 锁定包元数据中的许可 |
| --- | --- | --- |
| better-sqlite3 12.8.0 | 本地数据库 | MIT |
| express 5.2.1 | 本地 HTTP 服务 | MIT |
| echarts 5.5.0 | 图表 | Apache-2.0 |
| iconv-lite 0.6.3 | 文本编码 | MIT |
| playwright-core 1.57.0 | 开发用浏览器测试 | Apache-2.0 |

Node 版本和传递依赖见 [package-lock.json](dashboard/package-lock.json)。Python 的 feedparser、httpx、mcp（含 cli 扩展）和 python-dotenv 等由 [pyproject.toml](pyproject.toml) 指定兼容范围；可在虚拟环境运行 `python -m pip show feedparser httpx mcp python-dotenv`。可选爬虫脚本的额外库与外部服务不属于启动演示的必要条件。

证券代码、机构名称、服务名称及交易日仅作为输入标识。附带的价格和成交量由 [合成生成器](dashboard/scripts/community-samples.js) 产生。没有随包转授权第三方行情、资讯、模型或外部接口。接入、缓存或分发外部材料前，请自行确认来源条件。
