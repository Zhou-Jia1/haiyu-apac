# 通达信语言适配层

当前系统已经补上了通达信语言适配 + 公式执行层，不再只是 `blocknew/*.blk` 文件导出。

## 已支持

- 通达信/券商常见代码写法归一化
  - `600744`
  - `SH600744`
  - `SZ000001`
  - `BJ430047`
  - `HK00700`
  - `0700.HK`
  - `T7203`
  - `7203.T`
  - `KS005930`
  - `KQ035420`
  - `005930.KS`
- 通达信公式基础语法解析
  - 赋值：`VAR1:=MA(C,5)`
  - 输出：`XG:CROSS(MA(C,5),MA(C,10))`
  - 表达式：`C>MA(C,20) AND V>MA(V,5)`
  - 注释：`{ ... }`、`// ...`
- 公式分类
  - 条件选股公式
  - 指标/画线公式
  - 一般表达式/辅助变量公式
- 公式摘要
  - 输出字段
  - 中间变量
  - 关键函数
  - 依赖的行情字段
- 通达信公式直接回测
  - 单票历史回测
  - 胜率 / 回撤 / Sharpe / 利润因子
  - 滚动 walk-forward 样本外验证
  - 参数扰动鲁棒性验证
  - 轻量参数网格搜索
- 通达信官方环境变量 / 上下文
  - `CAPITAL`
  - `HYBLOCK`
  - `DYBLOCK`
  - 支持字符串比较，如 `HYBLOCK='电力行业'`
  - 支持字符串变量继续传给板块函数，如 `INBLOCK(HYBLOCK)`
- 公式批量扫描
  - 按当前模式扫描样本池
  - 排出当前激活信号
  - 生成可同步到通达信的观察池
- 复盘文本中的代码抽取
  - A 股裸码会被识别，如 `600744`
  - 港股/日股/韩股为了避免误抓年份和普通数字，要求带前缀或后缀，如 `HK00700`、`7203.T`、`005930.KS`

## 已接入系统的位置

- 后端解析器：`dashboard/lib/tdx-language.js`
- 通达信解析接口
  - `GET /api/tdx/parse?text=...&mode=...`
  - `POST /api/tdx/parse`
- 通达信执行 / 扫描接口
  - `POST /api/tdx/backtest`
  - `POST /api/tdx/scan`
- 通达信桥接接口
  - `GET /api/market-hub/connector/tdx/files`
  - `POST /api/market-hub/connector/tdx/import`
  - `POST /api/market-hub/strategy/tdx/sync`
- 代码归一化
  - 市场识别
  - `market-hub` / 个股页输入
  - 复盘日志代码抽取
- 前端输入框
  - A 股页支持直接输入 `SH600744` / `SZ000001`
  - 跨市场支持直接输入 `HK00700` / `T7203` / `KS005930`
- 策略实验室
  - 公式直接接入策略实验室
  - 与内置策略统一评分
  - 可导出研究包
  - 可切换扫描来源：模式样本 / 自选池 / 通达信 blk
  - 可同步激活信号到 TongDaXin `blocknew/*.blk`

## 当前函数词典

当前已经内置常用函数词典与执行器：

- 均线/趋势：`MA` `EMA` `EXPMA` `SMA` `DMA` `WMA`
- 历史/区间：`REF` `HHV` `HHVBARS` `LLV` `LLVBARS` `MAX` `MIN`
- 波动：`STD` `AVEDEV` `TR` `ATR`
- 条件/信号：`COUNT` `EVERY` `EXIST` `FILTER` `BARSLAST` `BARSLASTCOUNT` `LAST` `BARSCOUNT` `CURRBARSCOUNT` `CROSS` `LONGCROSS`
- 逻辑：`IF` `IFF` `IFN` `BETWEEN` `VALUEWHEN` `CONST` `AND` `OR` `NOT`
- 数学：`ABS` `POW` `SQRT` `LOG` `LN` `EXP` `INTPART`
- 指标：`MACD` `RSI` `BIAS` `ROC` `MTM` `CCI`
- 指标选择器：`MACD(...,'DIF'/'DEA')` `KDJ(...,'K'/'D'/'J')` `BOLL(...,'MID'/'UPPER'/'LOWER')` `WR(...)`
- 通达信环境函数：`FINANCE(n)` `DYNAINFO(n)` `CODELIKE('...')` `NAMELIKE('...')` `INBLOCK('...')`
- 画图：`DRAWTEXT` `DRAWTEXT_FIX` `DRAWICON` `DRAWLINE` `STICKLINE` `COLORSTICK`

## 当前真实映射

当前已经接上的真实上下文，不再是前端硬编码：

- `CAPITAL`
  - 当前映射为流通股本
  - 来源：A 股实时快照 + 总市值 / 流通市值 / 换手率推导
- `HYBLOCK`
  - 当前映射为 A 股所属行业字符串
  - 来源：Eastmoney `CompanySurveyAjax`
- `DYBLOCK`
  - 当前映射为 A 股所属地域字符串
  - 来源：Eastmoney `CompanySurveyAjax`
- `INBLOCK('板块名')`
  - 当前匹配真实模式板块、OpenClaw 热区板块、行业名、地域名和市场别名
- `CODELIKE('前缀或代码')`
  - 当前匹配真实归一化代码，如 `600744`、`SH600744`、`0700.HK`
- `NAMELIKE('名称片段')`
  - 当前匹配真实标的名称
- `FINANCE(1)`
  - 当前映射为总股本
- `FINANCE(7)`
  - 当前映射为流通股本
- `DYNAINFO(4/5/6/7/8)`
  - 当前分别映射为开盘价 / 最高价 / 最低价 / 最新价 / 成交量

## 当前语义说明

- `HYBLOCK` 和 `DYBLOCK` 按通达信官方语义作为字符串环境变量处理，不要求写成函数调用
- 公式里的字符串比较现在可以直接执行，例如：
  - `XG:HYBLOCK='电力行业' AND DYBLOCK='湖南';`
  - `XG:INBLOCK(HYBLOCK) AND CODELIKE('600744');`
- `FINANCE / DYNAINFO` 在回测里使用“最新真实快照映射到历史窗口”的方式
  - 适合做条件筛选、复盘、当前信号验证
  - 不等同逐日财务回放，也不等同逐分钟盘口重建

## 当前边界

这层现在已经不是纯“语言理解层”了，而是已经能做“公式执行 + 单票回测 + 样本池扫描”。

当前未完成的部分：

- 没有完整覆盖通达信全部系统函数、财务函数、板块函数
- 没有兼容通达信客户端的全部私有脚本文件格式
- 还没有把任意通达信公式做成“全市场全历史全参数优化器”
- 当前已经有轻量参数扰动验证和轻量网格搜索，但还没做大范围多组参数优化
- `HYBLOCK / DYBLOCK` 当前只对 A 股接了真实公司资料源，港股 / 日股 / 韩股还没有同等级地域 / 行业资料回放
- `FINANCE` 当前只稳定覆盖第一批真实字段：`1 / 7`
- `DYNAINFO` 当前只稳定覆盖第一批真实字段：`4 / 5 / 6 / 7 / 8`

也就是说：

- 现在可以“读懂、归一化、分类、摘要、执行、回测、扫描、同步”
- 但仍不能宣称“100% 兼容通达信原生公式生态”

## 后续可继续补的方向

- 通达信公式 AST 到内部统一策略 DSL 的转换
- 更多真实财务字段、板块字段和跨市场公司资料源
- 更大的样本池与更深的参数扰动 / walk-forward 强化验证
- 指标公式映射到图表叠加层
- 通达信公式导入器
