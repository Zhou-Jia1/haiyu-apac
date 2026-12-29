# 参与开发

[Contributing in English](docs/en/operations.md#contributing)

按 [源码安装指南](docs/setup.zh-CN.md) 安装到独立工作副本。使用项目根目录的 `.venv` 和 `dashboard/node_modules`，不要复用带有私有配置的目录。修改研究逻辑时请说明信号可用时间、缺价处理、成交规则、费用与对照组。

## 验证

从 `dashboard` 运行：

```sh
npm run check:public
npm test
```

默认测试按环境跳过需要图形浏览器或特定平台的检查。浏览器用例依赖开发依赖 `playwright-core` 和本机 Chromium 内核浏览器，不需要向浏览器登录。以下是 Windows PowerShell 示例（按本机安装位置调整）：

```powershell
$env:APAC_AUTOPILOT_BROWSER = '1'
$env:APAC_BROWSER_EXE = 'C:\Program Files (x86)\Microsoft\Edge\Application\msedge.exe'
node --test --test-concurrency=1
```

GitHub 检查在 Windows 上安装依赖、从固定种子重建演示、检查产物差异，运行模拟工具、逐笔对账和包含 Edge 浏览器的完整回归。本机 `npm test` 仍需显式启用上述浏览器变量。新增截图必须来自独立的合成环境，检查每一帧，再按文件更新审核摘要。

运行 Python 工具链自检时，从仓库根目录执行，使用可编辑安装以便定位仓库内的配置和工作流：

```powershell
$env:APAC_MCP_PROVIDER = 'mock'
$env:PYTHON_DOTENV_DISABLED = '1'
.\.venv\Scripts\python.exe -m apac_mcp.smoke all
```

## 提交检查

1. 用最小合成输入补充回归用例。不要引入需真实 API 密钥、个人行情或网络才能通过的必跑测试。
2. 若修改研究生成器或页面，运行 `npm run samples`，复查变更后的示例和离线页。仅修改界面不应改变成交或净值。
3. 新增或删除公开文件时人工复核路径，并更新根目录的 `public-files.json`。逐个暂存预期文件，再运行 `npm run check:public`。不要通过扩大忽略范围绕过检查。
4. PR 写明变更原因、复现命令、通过及跳过的测试；动到账本、退出条件或授权时写明兼容性与回滚方式。截图只用合成数据。敏感问题按 [安全说明](SECURITY.md) 私下报告。
