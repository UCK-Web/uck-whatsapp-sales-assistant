# UCK AI Sales Assistant for WhatsApp

The assistant answers WhatsApp enquiries about product categories, catalogue prices and stock in the AutoCount **TESTING COMPANY** book. The live phone workflow is **read-only**. It cannot save an invoice, change stock or send an invoice PDF. The Rev09 demo simulates those actions locally.

## Start here

| Your task | Where to start | What you need |
| --- | --- | --- |
| Work on the code or run the simulator | [Install and test locally](#1-install-and-test-locally) | Git, Node.js and npm. No service credentials. |
| Check the existing WhatsApp server | [Operate the Windows host](#7-operate-the-windows-host) | The original checkout and Windows sign-in. Keep the existing relay profile. |
| Test real catalogue queries | [Set up AutoCount](#2-set-up-autocount) | The test book, Windows read access and the compiled bridge. |
| Bring a new Windows host online | [Install](#1-install-and-test-locally) → [AutoCount](#2-set-up-autocount) → [OpenAI](#3-connect-the-openai-agents) → [Cloudflare](#4-configure-the-cloudflare-relay) → [Meta](#5-configure-meta-whatsapp) → [Phone test](#6-test-on-whatsapp) | Access to the existing company projects and a coordinated handover from the old host. |

> [!IMPORTANT]
> Only one PC can serve the fixed webhook at a time. A second authenticated relay connection replaces the first. A fresh clone does not contain the working PC's local credentials. Leave the current host running while you develop offline.

## How a message travels

```mermaid
flowchart TD
    Phone[WhatsApp user] -->|Private text| Meta[Meta WhatsApp Cloud API]
    Meta -->|Signed HTTPS webhook| Worker[Cloudflare Worker and Durable Object]
    Worker <-->|WebSocket opened by the PC| Backend[Windows Node.js backend]
    Backend -->|Message and sender history| General[OpenAI General Agent]
    General -->|Reply or sales intent| Backend
    Backend <-->|Sales enquiry and tool results| Sales[OpenAI Sales Agent]
    Backend <-->|Read-only queries| Bridge["Local C# bridge"]
    Bridge <-->|Windows authentication| Book[(AutoCount test book)]
    Backend -->|Reply via Graph API| Meta
    Meta -->|Delivery| Phone
```

The Windows PC hosts the backend. Cloudflare relays webhook traffic. The backend verifies Meta signatures, keeps a separate queue and history for each sender, runs the tools and sends replies. The agents have no direct database connection.

**Data and cost.** AI mode sends the message, relevant conversation history and requested catalogue results to OpenAI. A model call can consume credit even if Meta rejects the reply. Use test data and check [OpenAI usage](https://platform.openai.com/usage), [Meta pricing](https://developers.facebook.com/documentation/business-messaging/whatsapp/pricing) and [Cloudflare limits](https://developers.cloudflare.com/durable-objects/platform/pricing/) before live tests. The offline checks need no payment method.

[Installation](#1-install-and-test-locally) · [AutoCount](#2-set-up-autocount) · [OpenAI](#3-connect-the-openai-agents) · [Cloudflare](#4-configure-the-cloudflare-relay) · [Meta](#5-configure-meta-whatsapp) · [Phone tests](#6-test-on-whatsapp) · [Troubleshooting](#troubleshooting)

## 1. Install and test locally

Use Windows x64 and PowerShell. Install [Git for Windows](https://git-scm.com/download/win) and [Node.js 24 x64](https://nodejs.org/en/download) with npm. The tested toolchain uses Node.js 24.21.0 and npm 12.2.0. The root lockfile pins the OpenAI SDK to `7.82.1`.

```powershell
git clone https://github.com/UCK-Web/uck-whatsapp-sales-assistant.git
Set-Location .\uck-whatsapp-sales-assistant
git branch --show-current
node --version
npm.cmd --version
npm.cmd ci --ignore-scripts --no-audit --no-fund
npm.cmd test
node .\relay-check.mjs
```

Run subsequent commands from the repository root unless a step changes directory. Stop if a command fails. The expected branch is `main`. The handover build passed **119 tests** with zero failures. The relay check should report `"pass":true` and `"localOnly":true`. It uses loopback requests and a simulated connection.

### Try the simulator

1. Run `node .\control.mjs status`. If port `8787` is already serving another checkout, leave it running and use a different PC for this exercise. The start and stop commands target the port, regardless of the current folder.
2. In a fresh clone with a free port, run `node .\server.mjs`. Open [the local simulator](http://127.0.0.1:8787/). Keep the terminal open.
3. Enter `Hello` and select **Send simulated message** (`发送模拟消息`). Expect HTTP 200 and the same text. Select **Run three checks** (`运行三项检查`). The verification and receipt checks should return 200. The invalid signature should return 403.
4. Press **Ctrl+C** in this terminal to stop the simulator before starting the background service.

The simulator does not send a WhatsApp message or call OpenAI. Keep the management interface on `127.0.0.1:8787`. Never forward that port to the Internet.

## 2. Set up AutoCount

The phone service runs the [C# bridge](autocount/Bridge.cs) as a local child process. The bridge compiles against installed AutoCount assemblies. Catalogue reads use parameterized SQL with the Windows identity running Node.js.

1. Install **AutoCount Accounting 2.2 x64** in `%ProgramFiles%\AutoCount\Accounting 2.2` and the [.NET Framework 4.8 Developer Pack](https://dotnet.microsoft.com/en-us/download/dotnet-framework/net48). The build needs the targeting assemblies, AutoCount and DevExpress DLLs and `Accounting.exe.config`. Vendor software and the database are not bundled.
2. Have the database owner confirm the existing SQL Server instance `(local)\A2006`, database `ABC_TESTING` and company `TESTING COMPANY`. The bridge checks the database and company names. It also compares `service_broker_guid` with the `TestBook` constant in `Bridge.cs`. If the identity differs, stop and confirm the correct book. Do not bypass the check or point this build at production.
3. Use a Windows account that can read the book identity in `sys.databases` and the required tables in `dbo` — `Profile`, `Item`, `ItemUOM`, `Location` and `ItemBatchBalQty`. Phone queries need no new tables, SQL password, invoice SDK login or write permissions.
4. Build the adapter and run the offline checks.

```powershell
.\autocount\Build.ps1
node --test .\autocount\bridge.test.mjs
```

The build creates `autocount\bin\WhatsAppAutoCount.exe` and its runtime configuration, then runs a synthetic self-test. Run the next check separately to verify SQL access.

### Verify the test book

The first command prints only the number of categories. The second runs the seven-step Rev09 demo. Both read the local test book.

```powershell
node --input-type=module -e "import {checkSalesCategories} from './phone-chat.mjs'; console.log((await checkSalesCategories()).categories.length)"
node .\local-check.mjs
```

Expect a nonzero category count for the populated test book and a `PASS` message. The demo uses `DESKTOP` and `ASUS-T009 UNIT HQ`. Check those fixtures if the catalogue has changed. Use `.\Test-Rev09.cmd` for the interactive demo, then enter `exit`. Agent replies, orders, invoices, PDF bytes and outbound delivery are simulated here. `SIM-1` is a fictional document number. Try `catalogue LAPTOP` or `stock ASUS-T009 UNIT HQ` in the interactive demo.

**Interpreting results.** `ItemUOM.Price` is the catalogue unit price. Customer pricing, discounts and taxes are outside this flow. `onHand` sums matching batch balances for the exact item, unit and location. A missing balance is unknown. The reader returns `available: null` because it cannot determine stock available to promise. See the [adapter notes](autocount/README.md).

## 3. Connect the OpenAI agents

1. In [OpenAI Platform](https://platform.openai.com/), select the team's **WhatsApp** project. Under **Agents**, find **General Agent** and **Sales Agent**. Compare their IDs with `GENERAL_AGENT_ID` and `SALES_AGENT_ID` in [openai-client.mjs](openai-client.mjs).
2. Use an approved project key that can read the saved agents and run their sessions. If the team needs a new key, create it in the correct project's [API keys](https://platform.openai.com/api-keys) page. Keep existing working keys in place during a routine restart.
3. On a new host, create a UTF-8 file named `.env.local` next to `package.json`. Replace the placeholder in a local editor. Ensure Windows did not append `.txt`.

```dotenv
OPENAI_API_KEY=replace_with_your_project_key
```

[phone-chat.mjs](phone-chat.mjs) reads this file directly. A shell environment variable alone will not enable phone chat. The key is stored in plain text. Restrict access to the intended Windows user. Verify Git excludes it with `git check-ignore .env.local`. The command should print `.env.local`. Never put keys in source, screenshots, issues or command arguments.

### Check access without starting a conversation

This optional network check retrieves the two saved definitions. It does not generate a reply, contact Meta or read AutoCount.

```powershell
node --input-type=module -e "import {parseEnv} from 'node:util'; import {readFileSync} from 'node:fs'; import {checkAgentAccess} from './agent-access.mjs'; const key=parseEnv(readFileSync('.env.local','utf8')).OPENAI_API_KEY; console.log(await checkAgentAccess(key))"
```

Expect `{ general: 'ok', sales: 'ok' }`. This confirms read access only. The phone test verifies session execution and tool calls.

### Agent behaviour and tool contracts

The saved agents supply their model, instructions and output format. The backend supplies the tools for each session through [tool-contracts.mjs](tool-contracts.mjs). No manual tool registration on the website is needed. When moving projects, recreate or transfer the saved definitions with the project owner, update both ID constants together and repeat the tests. The repository does not contain the full hosted prompts.

| Agent | Expected behaviour | Output |
| --- | --- | --- |
| General | Answer greetings directly. Route product, price, stock and broad catalogue questions to Sales. | Plain customer text or one `route_to_specialist` call with the configured Sales `agent_id` and a nonempty `intent`. |
| Sales | Use the customer's language and the retrieved records. Ask for missing details. | A JSON object containing only `messages`, an array of one or two nonblank strings, each at most 4,096 characters. |

A valid Sales reply looks like `{"messages":["Which product group would you like to see?"]}`. Keep tool names and agent IDs out of customer text.

| Sales tool | Example arguments | Interpretation |
| --- | --- | --- |
| `list_categories` | `{}` | Nonempty sales groups and distinct item counts. An item with two selling units counts once. |
| `read_catalogue` | `{"ItemGroup":"DESKTOP","offset":0}` | Up to 50 rows. Continue with `nextOffset` for that group until it is `null`. |
| `get_products` | `{"keys":[{"ItemCode":"ASUS-T009","UOM":"UNIT","Location":"HQ"}]}` | Exact item, selling unit and location. Preserve spelling and case. |

## 4. Configure the Cloudflare relay

The company Worker `uck-whatsapp-webhook` provides the public HTTPS callback. [relay-client.mjs](relay-client.mjs) opens an outbound WebSocket to `/connect` over port 443. The [Worker](cloudflare/worker.mjs) passes webhook requests through the `WebhookRelay` Durable Object to a separate local listener. It does not queue messages for later delivery. An unavailable backend can produce HTTP 503.

### Existing host

Use the original directory and Windows account. Run `node .\fixed-config.mjs status`. A working profile normally shows `prepared: true`, `pending: false`, `paused: false` and `verified: true`. Verification records a previous callback challenge. Check the current connection in the [phone console](http://127.0.0.1:8787/reply#chat).

**Skip deployment** for routine restarts, temporary network outages or Meta token changes. If the profile cannot be read, first confirm the checkout and Windows user. A new profile creates different credentials.

<details>
<summary><strong>Maintainer only — provision or replace the fixed relay host</strong></summary>

The commands below target the shared company Worker. Schedule the cutover with its owner. Keep the old host, its local profile and the previous Worker version available for rollback. Never commit or transfer the contents of `.tools/` through Git.

1. Confirm the Cloudflare account owns the `uckinfo.workers.dev` subdomain and supports SQLite-backed Durable Objects. Review the current plan and limits. The fixed callback below is checked by [cloudflare/prepare.mjs](cloudflare/prepare.mjs). Another account or domain requires a coordinated configuration change.
2. From the **new host's** repository root, prepare a profile under the Windows user that will run the service. Preparation does not deploy or connect. For a code-only Worker rebuild on the existing host, keep its profile and start with `node .\cloudflare\prepare.mjs`.

```powershell
$callback = 'https://uck-whatsapp-webhook.uckinfo.workers.dev/webhook'
node .\fixed-config.mjs prepare $callback
node .\fixed-config.mjs status
node .\cloudflare\prepare.mjs
```

3. On a new host, expect `pending: true`. The staging command copies only the Worker files and generates `public-bindings.json` with the hostname and two digests. Run the build in the **staged site**, which has its own [dependencies](cloudflare/package.json). The tested build used `cf` 1.4.0, `@cloudflare/vite-plugin` 2.2.3 and Vite 8.4.6.

```powershell
Push-Location .\.tools\cf-cli\site
npm.cmd install --ignore-scripts --no-audit --no-fund
.\node_modules\.bin\vite.cmd build
.\node_modules\.bin\cf.cmd auth list
```

4. Inspect `.cloudflare/output/`. Check the Worker name, `WebhookRelay` SQLite class and bindings `WEBHOOK_HOST`, `RELAY_KEY_HASH` and `VERIFY_HASH`. The build uses the [Worker configuration](cloudflare/cloudflare.config.ts). Do not upload the repository root or add raw secrets to the bindings.
5. If the company CLI profile is missing, run `.\node_modules\.bin\cf.cmd auth create uckinfo-webhook` and complete sign-in with the authorized account. Check for conflicting Cloudflare environment variables. Run `.\node_modules\.bin\cf.cmd auth whoami --profile uckinfo-webhook` and verify the destination before deploying. [Cloudflare CLI profiles](https://developers.cloudflare.com/cf/get-started/)
6. For a host replacement, stop the old backend with `.\Stop-Local.cmd` in its original checkout at cutover. Keep it stopped during the switch. The next command updates the shared Worker. Run it only when the team is ready to switch traffic. Reuse the existing Durable Object and let the CLI manage migrations. [Prebuilt deployment](https://developers.cloudflare.com/api/tooling/deploy/)

```powershell
.\node_modules\.bin\cf.cmd deploy --prebuilt --profile uckinfo-webhook
Pop-Location
```

If you only built the Worker, run `Pop-Location` without deploying. Stop here on any build, authorization or deployment error.

7. After successful deployment, activate the matching profile on the new PC. If the new PC has an earlier copy of the backend running, stop that instance first. Use the same PowerShell session so `$callback` still has the value above.

```powershell
node .\fixed-config.mjs activate $callback
.\Start-Local.cmd
```

8. Confirm **Fixed webhook connected** (`固定 Webhook 已连接`). Reverify the callback with the new local Verify token in Meta, then enable replies. If the switch fails, stop the new backend, restore the previous Worker version and bindings, start the original host and verify the matching callback and reply mode again.

</details>

<details>
<summary>Optional temporary tunnel for an isolated test environment</summary>

Use a checkout with **no fixed profile** and a separate test callback. The repository excludes `.tools/cloudflared.exe`. The launcher checks the executable against the SHA-256 digest in [reply.mjs](reply.mjs). Use the matching [Windows x64 release](https://github.com/cloudflare/cloudflared/releases/tag/2026.12.2) and place the binary at that path. Keep the integrity check enabled.

Run `.\Start-Local.cmd`, choose **Start temporary tunnel** (`启动临时隧道`) and use the displayed callback and Verify token for the isolated app. The local session ends after 60 minutes. Restarting it changes the callback and token. Stop the tunnel after testing. Never replace a shared callback with a temporary URL. The test account and phone IDs must also match the code.

</details>

## 5. Configure Meta WhatsApp

### Match the app and test number

1. Open [Meta for Developers](https://developers.facebook.com/apps/) and select **UCK AI Sales Assistant**. Under **Use cases → Connect with customers through WhatsApp → Customize**, open **Basic setup → Step 1. Try it out** or **API Setup**. Use the existing test number.
2. Match the **Phone Number ID** to `PHONE_ID` in [meta.mjs](meta.mjs). Match the **Messaging Account ID** (also called WABA ID) to `WABA` in [reply.mjs](reply.mjs) and [agent-webhook.mjs](agent-webhook.mjs). They serve different purposes. The backend filters incoming events by both IDs and sends replies through `POST /v25.0/{PHONE_ID}/messages`.
3. Confirm the test sender displayed in the local console matches Meta. Add and verify each test recipient in Meta, up to five for this test setup. Use the recipient's WhatsApp number with country code. Keep production numbers and payment settings unchanged. This handover uses the team’s existing app. Publishing a different app or registering a company number is a separate change.

The sender and account IDs are fixed in this build. A different number requires updating the matching constants, console labels and test fixtures together. Changing only the token will not switch senders.

### Set up the system user

In [Meta Business Settings](https://business.facebook.com/settings/), select the business portfolio that owns the app. Under **Users → System users**, inspect the existing Employee system user and its assigned assets. If provisioning a separate environment, have the portfolio administrator create the dedicated system user.

| Check | Required result |
| --- | --- |
| Apps | The intended application is assigned and installed for the system user. |
| WhatsApp accounts → test number → People | The system user has permission to send messages for the test number. |
| Messaging accounts → linked test account → People | The same system user has explicit access to the account linked to that number. |
| Access token | It belongs to that system user and app and includes `whatsapp_business_messaging`. |

Meta Business Suite requires separate assignments for both account types. A personal administrator's access does not grant the system user access. Use the minimum permissions needed. Keep account-management credentials separate from the runtime sender. [Meta access tokens and asset assignment](https://developers.facebook.com/documentation/business-messaging/whatsapp/access-tokens/) · [Permission reference](https://developers.facebook.com/documentation/business-messaging/whatsapp/permissions)

Reuse a working system-user token. For initial provisioning or an authorized rotation, choose **Generate token**, select the correct app, choose the approved lifetime and grant the messaging permission. Store it in the team's approved secret store. Check its expiry and revocation status before replacing it. Never paste it into a URL or a support ticket.

### Verify the webhook and both subscriptions

Wait for the local host to show a connected relay. On the [phone console](http://127.0.0.1:8787/reply#chat), Step 1 supplies the callback URL and Verify token.

| Value | Source | Purpose |
| --- | --- | --- |
| Callback URL | Local Step 1, ending in `/webhook` | Public HTTPS endpoint Meta calls |
| Verify token | Local Step 1 | Verify Meta's initial GET challenge |
| App Secret | Meta app → **App settings → Basic** | Verify the signature on incoming POST bodies |
| WhatsApp Access Token | Authorized Meta system user | Send replies from the configured number |

1. In the WhatsApp use case, open **Configuration → Webhooks** or **Production setup → Configure Webhooks**. For a new or changed callback, paste the two Step 1 values and choose **Verify and save**. Leave a working, unchanged callback alone.
2. Subscribe to the **`messages`** field for the WhatsApp Business Account object. This delivers incoming messages and status updates.
3. Confirm the app is subscribed to the actual Messaging account. An authorized administrator can use Meta's Graph API Explorer with the correct app selected and `whatsapp_business_management` to check `GET /{WABA-ID}/subscribed_apps`. Only if the app is missing, use the authorized subscription flow or `POST /{WABA-ID}/subscribed_apps` for that app. Repeat the GET and preserve all existing subscriptions.
4. Continue to Step 2 in the local console. Verification alone does not enable replies. The listener rejects message POSTs until reply credentials are active.

[Meta setup](https://developers.facebook.com/documentation/business-messaging/whatsapp/get-started) · [Webhooks](https://developers.facebook.com/documentation/business-messaging/whatsapp/webhooks/overview) · [Account subscriptions](https://developers.facebook.com/documentation/business-messaging/whatsapp/reference/whatsapp-business-account/subscribed-apps-api)

## 6. Test on WhatsApp

On a **new setup**, use the [phone console](http://127.0.0.1:8787/reply#chat) to choose a mode in Step 2. Enter the App Secret and WhatsApp Access Token locally, then select the corresponding enable button. If the current server is already handling chats, test the existing mode without reconfiguring it.

| Mode in the console | Behaviour | When to use it |
| --- | --- | --- |
| `Hello · 一次固定回复` | One fixed reply to one specified number. No model or AutoCount calls. | Confirm basic WhatsApp delivery. |
| `OpenAI · 指定测试号码` | AI conversations with one to five specified, verified numbers. | Limit a pilot to named testers. |
| `OpenAI · 自动接待` | AI conversations for eligible signed private texts from the configured sender account. No local recipient list. | Use the existing automatic service. Meta's test-recipient rules still apply. |

For automatic replies, select **Save Meta credentials for this Windows user** (`用当前 Windows 账户加密保存 Meta 凭据`) if restart recovery is required, then choose **Enable automatic replies** (`启用自动接待`). The checkbox requires an active, verified fixed profile. Confirm both **Connected** (`固定 Webhook 已连接`) and **Automatic replies enabled** (`已启用自动接待`).

### Acceptance test

From a verified recipient, send a new **private text** to the Meta test number. Use AI mode for the full sequence. Check the phone and the agent/tool indicators after each message. Use test items from the configured book and substitute a valid item if the example has changed.

| Message | Expected observation |
| --- | --- |
| `Hello` | General Agent greets the sender. In Hello-only mode the fixed reply ends the test. |
| `What products do you sell?` or `目前有卖什么产品` | Sales Agent uses `list_categories` and offers categories from the test book. |
| `Show me DESKTOP products` | Sales Agent uses `read_catalogue` for the selected group. |
| `How much stock is there for ASUS-T009 UNIT HQ?` | `get_products` retrieves the matching record. Compare the answer with AutoCount. |
| `What is its unit price?` | The answer refers to that same item and its catalogue price. |
| Ask from a second verified phone | The new sender starts with independent context. The first sender can still follow up. |

There is no three-turn limit. The backend retains the last **12 accepted exchanges** per full phone number in memory. Messages from the same sender run in order. Displayed last-four digits are labels only. Check the actual reply on the device. **Accepted** means Meta took the request. **Delivered** or **Read** is stronger evidence, and an accepted error message can also increase the counter.

## 7. Operate the Windows host

Run commands from the directory used by the active Windows account. On an existing installation, start with the two status commands.

```powershell
node .\control.mjs status
node .\fixed-config.mjs status
```

| Task | Action |
| --- | --- |
| Start or open the console | Run `.\Start-Local.cmd`. A current server may be reused. If an older version prompts for replacement, pressing Enter keeps the existing connection. |
| Check local health | Open [local status](http://127.0.0.1:8787/local/status). Expect `uck-whatsapp-local-v1` and `loopback`. Confirm the relay and reply mode separately in the phone console. |
| Stop for maintenance | Wait for pending replies, then run `.\Stop-Local.cmd`. This preserves saved credentials. Closing a browser tab leaves the service running. |
| Apply backend changes | In a maintenance window, stop the running copy, update the source and dependencies, rebuild the bridge if it changed, then start again. Verify the phone flow. |
| Pause the relay | **Pause connection** (`暂停连接`) clears saved Meta credentials and conversations. **Resume** (`恢复连接`) requires setting up replies again. |

**Recovery.** The fixed relay reconnects automatically after short outages, with retry intervals up to about 30 seconds. The PC must stay awake and online. Restarting, pausing or re-enabling replies clears all phone histories and counts.

The local Windows DPAPI profile in `.tools/fixed-webhook/` protects the relay credentials and, optionally, the automatic reply credentials. A restart can restore the latter only on the matching active profile under the same Windows account. Saving does not extend a token's lifetime. Re-enabling without the save option removes previously saved Meta credentials.

### Optional start at Windows sign-in

Check first. Install the shortcut only on the designated host. The test command can start the live service.

```powershell
.\windows-startup.ps1 -Action Status
.\windows-startup.ps1 -Action Install
.\windows-startup.ps1 -Action Test
```

Expect `Installed` and `LocalCheck` to be true after the test. The shortcut runs at **user sign-in**, so a reboot with nobody signed in will not start the server. To remove it or change the checkout location, open `shell:startup` and remove only the matching `UCK WhatsApp Server.lnk`. Reinstall from the intended folder if needed.

## Troubleshooting

| Symptom | First checks |
| --- | --- |
| Port 8787 is in use | Check the existing server and its checkout before stopping anything. Use the simulator on another machine if the port serves the team. |
| Fixed profile missing or unreadable | Check the original directory, Windows user and `.tools/fixed-webhook/`. A clean clone has no profile. Avoid regenerating keys to fix a sign-in problem. |
| Relay offline or HTTP 503 | Check sleep, network access over HTTPS/WSS, the deployed Worker and the matching host profile. Ensure another PC has not taken the connection. |
| Verification fails or POST returns 403 | For GET, check the callback and Verify token. For POST, confirm Step 2 is enabled and the App Secret belongs to the correct Meta app. |
| Webhook verified but no inbound chat | Check `messages`, the account subscription, app status, the two IDs, the sender list and the PC clock. Send a fresh private text after enabling replies. |
| Meta error `10` | Check messaging permission and both system-user asset assignments before rotating a token. The code alone does not identify the missing permission. [Meta error codes](https://developers.facebook.com/documentation/business-messaging/whatsapp/support/error-codes) |
| Meta error `131030` | Verify the recipient in Meta. Automatic mode blocks further AI calls for that number after this error. Once verified, use **Reset** (`重新设置`) and enable automatic replies again when the team can lose the current session history. |
| Greeting works but products fail | Check both saved agents, the Sales JSON format and the local category probe. Verify the exact item, UOM and location against the book. |
| OpenAI reports authorization, quota or TLS errors | Check project membership, key access, usage limits and the Windows trust store. Do not disable certificate checks. |
| Bridge missing or book mismatch | Rebuild on the AutoCount host. Verify Windows read permissions and the pinned database identity with the book owner. |

When escalating a failure, record the time and time zone, mode, agent, tool, status and numeric error code. Keep credentials, customer messages, full numbers, database exports, `.env.local`, `.tools/` and generated binaries out of Git and support tickets.

## Source map

| Area | Entry points |
| --- | --- |
| Windows service and local controls | [control.mjs](control.mjs), [server.mjs](server.mjs), [public/](public/), [windows-startup.ps1](windows-startup.ps1) |
| Webhook, signature and reply delivery | [reply.mjs](reply.mjs), [webhook.mjs](webhook.mjs), [meta.mjs](meta.mjs), [agent-webhook.mjs](agent-webhook.mjs) |
| Agent routing and history | [phone-chat.mjs](phone-chat.mjs), [conversation.mjs](conversation.mjs), [openai-client.mjs](openai-client.mjs), [tool-contracts.mjs](tool-contracts.mjs) |
| Fixed relay | [fixed-config.mjs](fixed-config.mjs), [relay-client.mjs](relay-client.mjs), [cloudflare/](cloudflare/) |
| AutoCount and local demonstrations | [autocount/](autocount/), [local-check.mjs](local-check.mjs), [rev09.mjs](rev09.mjs), [test/](test/) |
