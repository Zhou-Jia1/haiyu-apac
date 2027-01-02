# Haiyu APAC · Windows x64

**Extract the entire ZIP** to a short, writable folder, for example `D:\Haiyu`. Do not run the shortcuts inside the ZIP. No separate Python, Node.js, account, API key or package installation is needed. The application launchers are not code-signed. Verify the archive against the matching [release](https://github.com/sionmodis/haiyu-apac/releases) before running it. Do not disable security protections.

| Double-click | Local page if your browser does not open | Purpose |
| --- | --- | --- |
| `Start-Haiyu.cmd` | http://127.0.0.1:3188/#desk?view=overview | Read-only research; select a window and inspect its fills. |
| `Start-Paper.cmd` | http://127.0.0.1:3191/autopilot.html | Writable local simulation. Choose 首次设置账户 and 保存模拟账户. For a replay, choose 收益验证 and 运行历史回放. |

Keep the terminal open while using the app. To stop, press Ctrl+C in that terminal and confirm if prompted. Closing a browser tab does not stop the server. If the port is busy, check your existing session; never stop an unidentified process. The commands accept `--no-browser` for manual navigation.

Both modes use simulated data, with no live trading, automatic jobs or paid inference. Read-only applies to trading and account actions; the server still creates local files. These folders are independent and reused across launches:

- `dashboard/output/fusion-preview-3188/` — research.
- `dashboard/output/autopilot-preview-3191/` — paper accounts and reports.

Stop the app before copying your data. Keep your entire old folder as a backup, extract updates to **new** folders and never publish a used installation. If startup fails, check folder permissions, free ports, complete extraction and the [English troubleshooting guide](https://github.com/sionmodis/haiyu-apac/blob/main/docs/en/operations.md). For the standalone explorer, open `dashboard/public/fusion-offline.html` in a browser.

## 中文

将整个 ZIP 解压到可写的短路径。先对照同版本 SHA-256 清单核验文件；启动脚本未签名，请勿关闭安全防护。无需安装 Node.js、Python，也不用配置密钥。

- 双击 `Start-Haiyu.cmd` 打开只读研究，查看每个窗口的盈亏、调仓与成交。
- 双击 `Start-Paper.cmd` 打开可写模拟账户。选择「首次设置账户 → 保存模拟账户 → 收益验证 → 运行历史回放」。两种入口均不启用实盘、付费模型和后台调度。

保留命令窗口，按 Ctrl+C 停止，出现终止提示时确认。浏览器未打开时访问表内地址。端口被占用时先检查已有窗口。账户数据保存在上面第二个目录，退出后再备份。更新请另建文件夹，切勿直接覆盖旧版或分享已使用的安装目录。
