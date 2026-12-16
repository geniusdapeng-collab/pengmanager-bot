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

## 所有者单独委托的待审私稿

当来源审核的唯一预占仍待对账，且编辑尚未启动时，所有者可以单独要求在该任务的冻结材料上起草一份阅读稿。该入口只供单用户工作站所有者本人使用，不作为多人服务。它不会批准来源、产生公开事实、解锁交办任务或触发发布。阅读稿始终带有 pending_review、sourceStatus 为 unapproved、publishable 为 false。默认的任务入口和发布规则不变。

先停止专用宿主。保留同一个正式数据目录、原独立日志卷、工作区和项目。使用原来受控的 BOT_CONFIG 和 BOT_OWNER_PASSWORD_HASH，从标准输入提供所有者密码。不要把密码写入命令行。仅在所有者另行明确委托和订阅内零增量费用的前提下，在专用配置中增加 manuscriptGrant。

|字段|取值|
|---|---|
|taskId、taskKey、mandateId、ownerId|原交办、原始幂等键、原委托和原所有者|
|originalCostId、originalLedgerHash|来源待对账的成本编号和账本 requestHash|
|snapshotHash|用 core-store 的 hash 对原 pages 记录对象计算的摘要，包含原任务、政策、页面和逐字摘录|
|expiresAt、pendingReview、maxAdditionalMinor|不晚于任务截止的毫秒时间戳、true、0|
|write、review、revise|分别明确启用撰写、独立审读、离线修订。未授权项设为 false|

运行 `node scripts/bot-manuscript.mjs write` 只执行编辑岗位。把命令末尾的 write 换成 read 即可核对存稿，换成 review 可单独审读当前版。输出包含私密正文和回执，只可存入所有者私密目录。read 不调度模型。订阅编辑和审读使用原配置中的不同模型。订阅请求有意图却无完整回执时禁止重发。先按上节查单，保留独立卷上该任务的意图、线程、终态和错误记录。失败只记录实际收到的字段。

### 订阅编辑通信中断后的本机选项

当且仅当订阅编辑已有匹配的通信异常和线程记录，未收到终态或完整回复，所有者另行授权离线撰写时，才可增加 manuscriptGrant.local。离线任务不向订阅方发请求，也不修改原订单。该选项依赖可运行 [MLX LM](https://pypi.org/project/mlx-lm/) 的 Apple Silicon 工作站、本机隔离的 Python 环境、已获准的两套本地权重和可用的 macOS 断网沙盒。模型和可执行文件由工作站所有者维护。使用前对照可信来源核对模型包内每个文件、许可和运行环境。程序还会逐次校验单个 model.safetensors 的 SHA-256，不加载远程代码，不下载模型。

1. local.offlineOnly 设为 true，parentRequestHash 指向订阅编辑原意图的 requestHash，python 为解释器绝对路径。local.write 与 local.review 分别提供 model、directory 和 weights，依次为模型标识、模型目录绝对路径和权重 SHA-256。两个模型标识及权重摘要必须不同。可选 brief 限 1600 字符。执行 write 后，原始回复与标题、来源组成的正文分别保存。
2. 发现问题时，在 local.revisions 末尾追加一项。base 为前版 contentHash，feedback 为 10 至 2000 字符的编辑意见。sections 按顺序列出 1 至 16 段，每段提供 format（paragraph、heading 或 quote）、instruction（10 至 1200 字符的修订要求）和 sources（从 1 开始的页号、摘录号二元组数组）。纯示例的数组留空。修订仅生成段落，BOT 根据引用补上来源编号。第二次修订可用 `{"keep":true}` 原样保留上一版相同位置的段落。最多两次，旧记录不覆盖。使用 revise 运行，随后用 read 复核。
3. 对修订稿使用 review 按段独立审读，核对 review.snapshotHash 与正文 contentHash。审读意见只供参考，不能充当来源审核、正式批准或结算依据。保留各版配置，旧版可以用对应的配置读取。改变已绑定的指令、权重或材料时停止。失败或回执不完整时检查原记录，禁止删单后重发。

两次修订结束且第二版已有独立审读回执后，所有者如果明确要求定点校订，可单独授权一次校样。在 manuscriptGrant 中启用 proof，在 local.proof 填写第二版的 base、对应的 reviewRef（review.evidenceRef）、feedback 和同样数量的 sections。执行 revise、read，再独立执行 review。校样最多改六段，段落顺序、格式和来源范围不变。保留段使用 keep，要删节时可用 omit 数组指定段内唯一出现的原片段，最多四处且至少保留原段一半。至少一段须由原编辑模型根据指令修订。不接受外部替换正文。校样保存为第 3 版，绑定原审读回执，仍然只供所有者阅读。
