# 一次性网页私稿

供已经有 ChatGPT Plus 或 Pro 订阅、只需要文字私稿的单用户工作站使用。登录工作台的所有者逐项指定题目、来源网址和截止时间。运营者在受控配置中登记同一组网址和逐字摘录。稿件只回到该任务的「私有草稿」。这条路径不授权公开 Claim、官网内容、远端写入或签章。普通宿主、每日新闻和演练保持原有配置。

## 启动

1. 按[运行手册](OPERATIONS.md)准备独立的正式实例、HTTPS 入口、管理员密码哈希、私有数据目录和单独持久日志卷。为本用途单独建库，禁止复用其他实例。专用入口不处理其他类型的任务。
2. 在工作站登录获准的 ChatGPT 订阅。使用支持 [Codex 非交互模式](https://developers.openai.com/codex/noninteractive/) 和 [App Server](https://developers.openai.com/codex/app-server/) 的受控本机客户端。仅在已核实订阅内使用、没有额外付费授权或自动购买的工作站启用。材料和私稿会提交给订阅模型，须有相应的数据处理授权。
3. 在 BOT_CONFIG 文件中使用 real 模式，添加以下 articleDesk 对象。将两个模型替换为客户端实际列出的不同模型，使用拥有者或系统拥有的可执行文件绝对路径。来源须为已经核实归属的公开 HTTPS 静态页面。示例字段需要按实际资料替换。

```json
{
  "articleDesk": {
    "subscriptionOnly": true,
    "executable": "/opt/bin/codex",
    "writer": "<writer-model>",
    "reviewer": "<review-model>",
    "sources": [
      { "url": "<exact-page-url>", "quotes": ["<exact sentence from page>"] }
    ]
  }
}
```

4. 不配置 BOT_MODEL_KEY、外发、新闻、通知、轮询来源、浏览器工位或付费模型配额。用 `node scripts/bot-article.mjs` 启动。该入口装配原 BOT 宿主、工作台和调度器。工作台原有的模型就绪字段只表示常规付费路由的状态。订阅授权在每笔派发前独立读取。

## 交办和读取

通过 HTTPS 对 `/api/bot/v1/session` 以 POST 提交管理员登录，保留会话 Cookie。后续写请求须带同源 Origin、会话返回的 X-CSRF-Token、分步稳定的 Idempotency-Key 和 JSON 请求体。步骤如下。

1. POST `/api/bot/v1/mandates`，提供 objective、未来的 expiresAt、workMode 取 draft_only、budget 取 `{"currency":"CNY","limitMinor":1}`。trustScope.articleDesk 设为 `{"subscriptionOnly":true,"title":"准确标题","urls":["<exact-page-url>"]}`。网址顺序与后台相同。不授予任何渠道和公开成果，不设循环。
2. POST `/api/bot/v1/tasks`，提供上一步的 mandateId 和相同的 title，不传 claimIds。不要把摘录或审定结论塞进任务。交办响应丢失后沿同一请求键回查。
3. GET `/api/bot/v1/tasks/<id>` 读取 succeeded 的 prepare 步及其 output.privateWork.body。正文已含 Markdown 一级标题。逐字节计算 UTF-8 SHA-256，应等于 output.contentHash 和数据目录 article-desk 下同 jobId 获准版本的 review.snapshotHash。GET `/api/bot/v1/dashboard` 按任务查询 costs。receipt 中的 thread 是 CLI 线程编号，不能当作付费 API 的账单号。

## 审核与核销

- 支持 1 到 4 个静态 UTF-8 网页，限公网 IPv4、无参数、无重定向。每页正文取 article 或 main，按标签和空白折叠后核对逐字引文。每条 20 到 800 字符，总共最多 16 条。保留原始页面摘要、提取文本与采集时间。支持范围外停止处理。现场核验来源归属仍由运营者负责。
- 独立模型核对每条摘录与正文语境。通过后才在这项任务内生成依据编号。选题模型决定是否继续。编辑只根据经核验的摘录撰稿。独立模型按同一套审核工作单标准核对具体版本、来源、场景、边界和可读性。拒绝后最多按意见修订两轮。证据不足、来源不符或未批准时不交稿。订阅审核不进入常规付费模型和公开签章的信任域。
- 每次调用使用新临时会话。专用入口不传 API 密钥，不启动购买，不在额度不足时切换提供方。模型调用前后检查订阅、模型目录和用量窗口，任一窗口使用率达到 80% 即停。额度快照是按账户的观测，无法代替供应商账单或为并发用户创造独立限额。
- 账本使用原有最小 1 分预占，每次只允许一项顺序调用，按已包含在订阅中的增量金额 0 分核销。保留线程、用量和原始回复的摘要绑定。一次私稿至多八次调用。缺少结果、点数变化或计量异常时保留预占与待对账状态，按原订单查证。不要换键、换目录或删除回执重发。
- 停用时关闭专用宿主，保留主数据和独立意图卷。应用测试默认使用临时数据。Linux 使用可用的独立 /dev/shm 测试卷，其他平台可将 BOT_TEST_VOLUME 指向独立可写测试卷并运行 `node --test tests/bot-article-desk.test.mjs`。测试不启动订阅推理。

## 订阅异常时查原单

1. 登录后从 dashboard 的 costs 取得原任务、costId 和 requestKey。对照私有数据目录 article-desk 中同一请求键的文件。记录的 requestHash 对应模型、提示、输出定义与提供方。ledgerHash 对应账本 requestHash，另含预占额、币种与请求键。
2. [客户端事件](https://learn.chatgpt.com/docs/non-interactive-mode)到达时分别写入 thread- 和 completion- 记录。前者保留线程号，后者保留消息摘要和用量数字。退出异常时检查 failure- 文件的阶段、错误类别、退出码和信号。标准错误仅分类，诊断不保存其原文和部分回复。客户端明确标为 warning 的提示可以继续接收同一轮结果。实际错误、意外工具调用、异常退出和用量缺失仍然阻断。进程被强制中止或磁盘不可写时可能只有部分记录。
3. 仅 call- 文件包含完整私有回复。若后续额度核验中断，allowance-failure- 额外绑定该回复的摘要。已获授权的同一步骤再次进入调用层时，核对原订单、输入、回复、线程和限额后才能复用。已结算的原单直接核对账本凭证。诊断文件不能当作审核决定，不会自动解锁待对账任务。
4. 缺少原回复时，保留预占、日志卷和任务库。按原线程和时间向获准的供应商对账渠道核对完整结果及用量，或获取可验证的未执行证明。仅本地派发标记、客户端警告、窗口百分比或线程号均不能证明实际用量。不要编辑数据库、补造文件、重发或改用新任务。临时会话不保证有可回读的客户端历史。
