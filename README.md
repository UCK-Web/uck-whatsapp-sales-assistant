# UCK AI Sales Assistant · WhatsApp 本机测试

## 固定 Webhook · uckinfo

Cloudflare 已在 **uckinfo** 的 **Workers Free** 计划部署 `uck-whatsapp-webhook`。在 Meta 的 UCK AI Sales Assistant 应用中已保存并复核固定 Callback URL `https://uck-whatsapp-webhook.uckinfo.workers.dev/webhook`，`messages` v27.0 已订阅。本机负责签名验证、对话和 AutoCount 操作。

Meta 测试号码已完成手机收发验证。Webhook 在线和 AI 已启用是两个独立状态，自动接待模式下请确认第 2 步显示「已启用自动接待」。

1. 在运行 AutoCount 的 Windows 账户下双击 `Start-Local.cmd`，打开[手机实测页](http://127.0.0.1:8787/reply#chat)。如果旧版正在接待，先备好 App Secret 和 WhatsApp Access Token。看到更新提示时输入 `Y` 并回车会重启服务、清除旧对话和临时凭据。直接回车会保留原连接。更新后等页面显示「固定 Webhook 已连接」。若已暂停，点击「恢复连接」。
2. 首次接入时，在 Meta 的 UCK AI Sales Assistant 应用里找到 WhatsApp 的 Configuration / Webhooks。将上述 Callback URL 和本机页面复制的 Verify token 分别填入对应栏，点击 **Verify and save**，并核对 `messages` 已订阅。请保留其他应用的正式回调。固定网址及验证字符串未变时，重连或重启无需重复填写。这一步与发布 Meta App 分开。
3. 在 Meta 的 Step 1. Try it out 中添加并验证测试收件号码。当前测试号最多向 5 个已验证号码发消息。在本机第 2 步选择「OpenAI · 自动接待」，填写 App Secret 和 WhatsApp Access Token。要在重启后自动恢复接待，请在固定 Webhook 已验证后勾选加密保存，再点击「启用自动接待」。无需在本机重复填写手机号。每位测试者用自己的 WhatsApp 私聊测试号码 `+1 555 667 8471`。收到有效的私聊文字后，后台自动建立该号码的独立对话。也可在「指定测试号码」模式手动限制本机回复范围。

自动接待会处理 Meta 转发给当前测试号、通过签名验证的所有有效私聊文字。AI 调用会消耗额度，即使 Meta 最后拒绝发送也可能产生用量。若 Meta 返回 [131030](https://developers.facebook.com/documentation/business-messaging/whatsapp/support/error-codes)，后台暂停该号码的后续 AI 调用。请先在 Meta 验证该号码，再从本机「重新设置」启用自动接待。重新启用会清空所有人的对话和计数。

在本目录运行 `node control.mjs status` 可检查本机进程。`node fixed-config.mjs status` 仅显示配置状态，`pending: true` 表示当前本机配置尚未启用，`paused: true` 表示已手动暂停，`verified: true` 表示本机曾处理有效验证请求。实时连接看手机实测页，Meta 的最终保存和订阅状态以 Meta 后台为准。

### Windows 自动启动

已在当前用户的启动文件夹中添加 `UCK WhatsApp Server.lnk`。登录 UCK1 时它运行 `node control.mjs start`，已有后台时不会再启动一个。电脑仅开机但无人登录、关机或处于休眠状态时，这个用户启动项无法提供服务。后台仍只在本机 127.0.0.1 监听管理请求，不要把管理端口 8787 对外开放。

在 PowerShell 中从本目录运行 `.\windows-startup.ps1 -Action Status` 可检查快捷方式，使用 `-Action Test` 可以从快捷方式启动并核对后台。暂时停止后台可双击 `Stop-Local.cmd`。若要取消下次自动启动，在 Windows 中打开 `shell:startup`，仅移除 `UCK WhatsApp Server` 快捷方式。移动工程文件夹后需重新建立对应的快捷方式。

### 连接、凭据和离线自检

- 已激活且未暂停的固定配置会随本机后台启动，`relay-client.mjs` 主动建立加密 WebSocket 连接，无需对外开放 8787。短暂断网后自动重连，检测到断线后重试间隔最长约 30 秒。只要后台未重启，当前手机会话会保留。固定模式没有 60 分钟倒计时。
- 自动接待可将 App Secret 和 WhatsApp Access Token 用当前 Windows 用户的 DPAPI 加密保存。使用同一用户、同一固定 Webhook 配置重启后台时，程序会尝试恢复接待。若恢复失败，请检查本机第 2 步提示。未勾选加密保存时，重启后需重新填写凭据。指定号码和单次 Hello 模式还需重新填写测试手机号。
- 加密保存不会延长令牌有效期。长期运行请使用已获该测试账号消息权限的 System User Access Token。若令牌到期或被撤销，请在第 2 步重新设置并勾选加密保存。请勿把凭据发到聊天中。
- 页面「暂停连接」会清除已保存的接待凭据和所有测试会话，并停止自动连接。点击「恢复连接」后需要重新设置回复。重新启用时不勾选加密保存也会移除先前保存的接待凭据。`Stop-Local.cmd` 仅停止本机后台，保留加密保存的凭据。
- `fixed-config.mjs` 将连接密钥和 Verify token 保存在 `.tools/fixed-webhook/`，由当前 Windows 用户的 DPAPI 保护。请保留现有配置，勿重复初始化、删除或重建密钥。不要上传整个工程、`.tools/`、环境文件、CLI 登录资料或截图分享令牌。Verify token 仅用于验证回调，不能替代 App Secret 或 Access Token。
- `cloudflare/worker.mjs` 和 `cloudflare/relay.mjs` 通过 Durable Object 协调在线连接。电脑离线时，云端对有效回调返回 HTTP 503，不缓存聊天内容供稍后重放。本机尚未启用回复时会拒绝消息 POST。
- `node relay-check.mjs` 使用模拟连接和本机回环 HTTP 验证签名、断线重连及重复投递，不向外发消息，也不访问 OpenAI 或 AutoCount。此自检无法证明公网回调或手机收件成功。

### 仅在维护 Worker 源码时构建

日常开机、断线重连和更换 Meta Access Token 均无需重新部署。Worker 源文件在 `cloudflare/`。`cloudflare/prepare.mjs` 校验固定目标，把入口、转发逻辑、构建配置及依赖清单暂存到 `.tools/cf-cli/site/`。生成的 `public-bindings.json` 只含主机名和两个摘要。修改源文件后，可从本目录用已安装的依赖重新构建，以下命令不会发布。

```powershell
node .\cloudflare\prepare.mjs
if ($LASTEXITCODE -ne 0) { throw 'Worker staging failed' }
Push-Location .\.tools\cf-cli\site
try {
    .\node_modules\.bin\vite.cmd build
    if ($LASTEXITCODE -ne 0) { throw 'Worker build failed' }
} finally {
    Pop-Location
}
```

仅在确实需要且已获授权更新线上版本时，在 `.tools/cf-cli/site/` 核对 `.cloudflare/output/` 的构建结果、目标账户 `uckinfo` 和现有 Worker 名。使用官方 `cf` CLI 的 `uckinfo-webhook` 配置，确认没有其他环境凭据覆盖该配置，再执行 `.\node_modules\.bin\cf.cmd deploy --prebuilt --profile uckinfo-webhook`。沿用 `cloudflare.config.ts` 中的 `WebhookRelay`，不要新建项目、重复初始化或手动重放首次迁移。

## 多人连续对话与只读查询

- 每个完整号码对应独立的消息队列和对话上下文。不同人可以同时发送问题，同一个人的消息依次处理。可持续对话，每人最近 12 轮已成功提交给 Meta 的问答保存在内存。重新设置名单、暂停或重启时会清空全部上下文和计数，短暂断线自动重连时保留。
- 自动接待按首次消息到达顺序显示尾号、回复轮数、处理状态、最近使用的 Agent 和工具。指定号码按填写顺序显示。两人尾号相同仍独立。请以各自手机实际收到的消息为准。
- General Agent 处理问候和分类。Sales Agent 仅查询 TESTING COMPANY（ABC_TESTING）的商品分类、商品、目录单价及账面库存。目录价不代表客户专属报价。可用库存缺失时不会拿账面库存代替。手机端未开放开票、保存单据或发送 PDF 的权限，旧版开票配置也会被拒绝。
- 可以先问「目前有卖什么产品」，再追问「笔记本电脑有哪些」。也可让不同测试者各查一种货品，例如「ASUS-T009 UNIT HQ 还有多少库存」，再各自问「刚才那款的目录单价是多少」。
- 实际发给 Agent 的消息、相关上下文和查询结果会提供给 OpenAI 并消耗 API 额度。只测试 Meta 基本收发时可选 Hello 模式，仅为一个号码回复一次固定文本，无需模型调用。

## Rev09 本机验证

双击 `Test-Rev09.cmd`，或在本目录执行 `node local-check.mjs --chat`。先自动走七步测试，再可输入以下文字。输入 `exit` 离开。请使用账套中的准确大小写。

| 示例 | 本机结果 |
| --- | --- |
| Hello | 模拟 General Agent 直接回复 |
| 目录 DESKTOP、目录 LAPTOP | 分别输入其中一个，模拟 Sales Agent 查询分组 |
| 库存 ASUS-T009 UNIT HQ | 按货号、单位、地点读取目录价和账面库存。可用库存没有独立数据时留空 |
| 我要 2 台 ASUS-T009 → 改成 3 台 → 确认订单 | 依次输入三句。检查新数量、模拟确认及 PDF 发送结果 |

该入口固定为本机演示。目录与商品读取本机 TESTING COMPANY（ABC_TESTING）。消息通过临时回环端口走签名验证。分类使用固定规则，客户、订单条款、保存结果、PDF 测试字节和 Meta 回应均为模拟数据。不会登录开票 SDK、修改账套、调用 OpenAI、对外发送消息或建立新隧道。示例中的 SIM 编号只在内存中使用。若测试货号或账套发生变化，示例需要随之调整。

### 程序与验证

- Node.js 24.21.0。本机已安装依赖，复制源代码到其他目录时先运行 `npm ci --ignore-scripts`，然后按 `autocount/README.md` 编译本机适配器。运行 `npm test` 执行离线测试，`node local-check.mjs` 运行七步只读检查。
- `rev09.mjs` 将签名 Webhook、两层 Agent、业务数据、订单确认及消息发送组合起来。命令行演示使用模拟发送及 Agent。手机实测由 `reply.mjs` 和 `phone-chat.mjs` 在启用对应模式后处理。
- `openai-client.mjs` 使用已保存的 Agent ID。`tool-contracts.mjs` 在本机会话中注册工具，未修改 OpenAI 网站。转交使用 agent_id 和 intent。Sales Agent 的 `list_categories` 无参数，返回所有包含在售商品的非空 ItemGroup 和分类内不同货号数量。该数量不表示库存。`read_catalogue` 使用 ItemGroup 和 offset，`get_products` 使用 keys 中的 ItemCode、UOM、Location。
- `order-mapping.mjs` 只接收能从本轮商品记录核对的明确订单行，支持以逗号、分号或换行分隔的多行，以及单行数量修改。其余自由文字仍需澄清。未发送成功的确认清单、新的更改、无法唯一匹配的客户均不会授权开票。
- `conversation.mjs` 中的订单和发票流程可用合成数据离线测试。手机端只注册查询工具，不传入开单和导出能力。

## 原有的 Webhook 和 Hello 入口

以下临时隧道步骤仅适用于没有固定 Webhook 配置的旧环境。当前 uckinfo 固定连接无需执行本节步骤。

本机管理页仅监听 `127.0.0.1:8787`。默认模拟测试页与手机实测页的单次 Hello 模式均不调用 OpenAI 或 AutoCount，也不会开单。

### 旧环境临时隧道测试

1. 启动本机程序，打开[手机实测页](http://127.0.0.1:8787/reply)。点击「启动临时隧道」，等页面显示 Callback URL。此操作会使用 Cloudflare Quick Tunnel 公开独立的 Webhook 接口 60 分钟。测试事件经由 Cloudflare 传输，请只使用自己的测试号码。
2. 在 Meta 的 UCK AI Sales Assistant 应用中打开 WhatsApp 的 Configuration / Webhooks。已有其他正式应用在用的回调不要覆盖。复制本机页面中的 Callback URL 和 Verify token 到对应栏，点击 Verify and save，订阅 `messages`。每次重新启动隧道后都需要同步新的网址和验证字符串。
3. 在本机页面填写 Meta 已验证的测试收件号码（含国家码）、应用的 App Secret 及新生成的临时 Access Token，点击「启用一次自动回复」。应用密钥在 App settings → Basic，临时令牌在 Step 1. Try it out。两者不要发到聊天中，也不要与 Verify token 混用。
4. 从刚填的 WhatsApp 号码向 Meta 测试号码 +1 555 667 8471 发送 `Hello`。仅响应匹配测试账户、号码和签名的消息。每次启用只发一次固定测试回复。页面分别显示请求已接受、已送达或已读等状态，最终请查收手机消息。
5. 测试结束后，在 Meta 移除本次临时回调，并点击本机页面的「停止隧道」。关闭浏览器标签页不会关闭隧道。停止隧道或程序后会清除会话。若要换手机或重测，请重新设置。

临时隧道使用本地 `.tools/cloudflared.exe`（Windows x64，2026.12.2，程序会检查文件摘要）。如果将项目复制到其他电脑，须从 [Cloudflare 的对应版本](https://github.com/cloudflare/cloudflared/releases/tag/2026.12.2) 取得同版本的 cloudflared-windows-amd64.exe 并以该文件名放到 .tools 下。程序不安装系统服务。详见 [Quick Tunnels 使用说明](https://developers.cloudflare.com/tunnel/get-started/quick-tunnels/)。

## 启动、模拟测试和停止

1. 双击 `Start-Local.cmd` 启动后，点击「本机模拟测试」或打开[本机测试页](http://127.0.0.1:8787/)。
2. 输入 `Hello` 或选择示例，点击「发送模拟消息」。右侧应显示相同的文字和 HTTP 200。
3. 点击「运行三项检查」。需要对照数据时，展开「查看最近一次测试的请求和结果」。
4. 点击「清空」清除当前页面的输入和结果。关闭标签页后服务仍在运行，双击 `Stop-Local.cmd` 可停止。已安装启动快捷方式的 Windows 用户登录后会自动运行后台。

## 如何判断结果

| 检查项目 | 正常结果 | 含义 |
| --- | --- | --- |
| 模拟文字消息 | HTTP 200 | 本机后端已验证签名并从消息中取出文字。 |
| 订阅验证 | HTTP 200 | 验证通过后按原样返回 challenge，保留前导零。 |
| 送达回执 | HTTP 200 | 收到模拟的 delivered 状态，客户消息数为零。 |
| 无效签名 | HTTP 403 | 已拒绝错误签名的请求，这项测试通过。 |

## 开发说明

原来的本机模拟器和一次性 Hello 服务可独立运行。完整测试还需上方 Rev09 所列依赖。在此目录执行以下命令可运行测试、查看状态或前台调试。

```powershell
node --test test/*.test.mjs
node control.mjs status
```

如需前台调试，先停止后台实例，再运行 `node server.mjs`。前台调试可使用 Ctrl+C 停止。

- `server.mjs` 提供本机管理页。模拟测试使用随机生成的测试密钥。
- `reply.mjs` 将手机测试的 Webhook 与本机管理页分开。聊天上下文仅保留在内存中。自动接待可选择加密保存 Meta 凭据。App Secret 用来验证收到的消息签名，`meta.mjs` 仅向 Meta 官方 Graph API 提交测试回复及令牌。
- `simulator.mjs` 使用模拟数据进行一次本机 HTTP 请求。它不接受用户提供的目标网址。
- `webhook.mjs` 处理 GET 订阅验证、POST 原始请求体签名校验、文字解析和送达状态分类。
- `public/` 提供中文界面。测试内容只用于当前交互，应用不将消息写入文件或数据库。
- `test/` 涵盖消息、状态、验证、签名和本机访问限制。

请勿将 8787 管理端口或本机模拟接口公开。Meta 的 Callback URL 只能使用手机实测页提供的已部署 HTTPS 地址。本机自检使用模拟事件，不能证明真实消息已送达。

消息格式参考 [Meta Webhook 接口说明](https://developers.facebook.com/documentation/business-messaging/whatsapp/webhooks/create-webhook-endpoint) 和 [WhatsApp Cloud API 入门文档](https://developers.facebook.com/documentation/business-messaging/whatsapp/get-started)。
