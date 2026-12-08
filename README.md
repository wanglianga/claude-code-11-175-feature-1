# 本地多账号邮件工作台（含共享服务交接 S41）

一个纯本地、纯前端 + 标准库 Python 服务的多账号邮件工作台，用于在公用电脑上安全地在
**客服甲 / 客服乙 / 客户箱 / 密送箱**之间切换，并在 v2.1 增加**共享服务箱案件 S41 的两人交接**：
甲已领取案件、乙有读取与写建议权限，正式答复只能由当前责任人以**共享服务地址**发出，
交接后前任客服的旧页面再点发送会被服务端拒绝。所有地址、邮件与投递均为**虚构样本**
（`*.example.test`），不连接任何真实邮件服务。

---

## 1. 本次新增：共享服务交接 S41

### 1.1 题面场景与实现对照

| 题面要求 | 本工程实现（均有自动化断言） |
| --- | --- |
| 两名客服交接一件在办邮件；保留每个操作者自己的账号和邮箱 | 主任务的甲箱 `agent-a@example.test`、乙箱 `agent-b@example.test`、客户箱、密送箱与原有 7 场景 45 断言原样保留；S41 视图通过 `?who=A/B` 或顶部切换以**甲/乙本人账号身份**操作，账号数据取自 `data/lab.json` |
| 样本中甲已领取 S41，乙有读取和写建议权限 | 初始案件 `owner=A、version=1`；乙（B）可读全部材料、查看甲的建议与未发稿、提交自己的建议；`GET /api/case/S41?viewer=B` 的 `permissions.canSend=false` |
| 正式答复只能由当前责任人发 | `POST /api/case/S41/send` 服务端强校验：`owner !== viewer` → **403 `not-owner`**。交接前乙在页面点发送真实被拒并显示红色横幅（H3 断言） |
| 客户在交接过程中又回一封，乙确认接班后该封仍归同一案件 | “演练：客户交接中来信”生成 `kind=duringHandover`、`caseId=S41` 的入站消息，进入 `GET /api/service-inbox`；乙随后 `takeover`，该信仍在 S41 时间线 |
| 甲的建议和未发稿可以查阅 | 案件载荷含 `suggestions`（种子 S41-S1 甲建议）与 `drafts`（种子 S41-D1「甲未发旧稿…」），界面卡片 + “载入到回复框”按钮；载入仅填充文本，不自动发送 |
| 乙实际送出的正文只包含自己确认的内容 | 发送体**原样**保存回复框 `#ho-text` 的当前文本；不拼接任何建议/旧稿。E2E 逐字断言 `sent-body === 乙输入` 且不含 `甲未发旧稿` 标记 |
| 发件人是服务地址，回执记录乙为经办人 | 正式回复信封 `from = 共享服务箱 <service@example.test>`；回执含 `handler=B、handlerName=客服乙、handlerAddress=agent-b@example.test` 与 `X-Handler` 头 |
| 交接后甲旧页再点发送也须被拒 | 每次渲染携带案件 `version`；交接/建议/来信都会推进版本。甲旧页仍持 `baseVersion=1`，发送 → **409 `stale-version`**；旧页收到拒绝后自动刷新出“当前责任人：客服乙” |
| 后续客户按实际发件头回复仍进入服务箱 | 乙发出的回复带 `Message-ID: …@service.example.test`；“客户按发件头回信”生成 `kind=afterReply`、`to=service@example.test`、`In-Reply-To=<该 Message-ID>` 的消息，落入服务箱并归属 S41 |
| 390×844 手机冷开，资料晚到，无近期输入 CLS ≤ 0.01 | 客户资料为独立延迟接口（700ms），槽位首屏即按种子高度预留（骨架同盒替换），时间线/建议/未发稿/状态区同样预留；Playwright `PerformanceObserver` 实测 **CLS=0**，回复入口前后 Y 位移 **0px** |
| 1024×844 可逐项读完原请求、最新回复、交接说明并继续办理 | 桌面双栏；三段材料逐项 `scrollIntoView` 断言可读；同一视口下完成写建议→客户来信→接班→发送→客户回信全流程 |
| 记录两端资料到达前后回复入口位置、同时可读内容、读完移动距离；交付实际回复及到箱记录 | `records/handover-metrics.json`、`records/handover-report.md`、`records/handover/实际回复.txt`、`records/handover/到箱记录.txt` 等（见第 6 节） |

### 1.2 案件状态机与接口权限

```
种子(owner=A 甲, v1, 含三段材料/甲建议/甲旧稿/2 条时间线)
   │  乙 POST /suggest            → 追加建议，v+1（任何操作者可写建议）
   │  POST /customer-message      → 交接中客户来信入 S41 服务箱，v+1
   │  乙 POST /takeover{baseVersion}
   ▼
owner=B 乙, status=handed, v+1    （baseVersion 过期 → 409）
   │  乙 POST /send{viewer:B,text,baseVersion}
   │     · baseVersion 不符 → 409 stale-version（甲旧页场景）
   │     · owner≠viewer      → 403 not-owner（交接前乙 / 交接后甲）
   │     · 通过 → 以 service@example.test 发件，回执 handler=乙，v+1
   ▼
客户 POST /customer-message{kind:afterReply}
   → to=service@example.test，In-Reply-To=正式回复 Message-ID，仍归 S41
```

交接相关 HTTP 接口（均为本地虚构数据，`/api/reset` 一键回到种子）：

- `GET /api/handover`：案件摘要列表。
- `GET /api/case/S41?viewer=A|B`：案件全量（三段材料、客户资料以外的时间线、建议、未发稿、回复、事件）+ `actors` + `permissions`。
- `GET /api/case/S41/profile`：**晚到客户资料**（`data/lab.json` 配置 700ms 延迟）。
- `POST /api/case/S41/takeover`：`{viewer, baseVersion}` 乙确认接班。
- `POST /api/case/S41/suggest`：`{viewer, text}` 写建议。
- `POST /api/case/S41/draft`：`{viewer, text}` 保存本人未发稿（按操作者 upsert）。
- `POST /api/case/S41/send`：`{viewer, text, baseVersion}` 正式答复（版本 + 责任人双校验）。
- `POST /api/case/S41/customer-message`：`{kind:"duringHandover"|"afterReply", text?}` 模拟客户来信。
- `GET /api/service-inbox`：共享服务箱 `service@example.test` 全部到箱邮件（带 `caseId`）。

> 主任务接口（`/api/accounts`、`/api/inbox/<A|B|from|bcc>`、`/api/mail/...`、`/api/read/...`、
> `/api/attachment/...`、`/api/send`、`/api/copies/...`）行为与 v2.0 完全一致；
> S41 正式回复会额外同步一份到主工作台“客户箱”副本视图（标签“S41 交接答复”），
> 但不会改动任何主任务已读边界。

---

## 2. 目录结构

```
.
├── data/
│   ├── lab.json            # 账号、原信信封、邮件归属、各接口延迟（含 /api/case/S41/profile=700ms）
│   ├── handover.json       # 【新】S41 种子：服务地址、三段材料、客户资料、时间线、甲建议/旧稿、演练来信文案
│   └── mail/               # 主任务每封邮件正文 JSON 与附件 .txt
├── server/lab.py           # 标准库 HTTP 服务：静态托管 + 主任务 API + S41 交接状态机 + 延迟 + 持久化
├── site/
│   ├── index.html          # 工作台 + S41 交接视图（含稳定布局预留与响应式 CSS、首屏模式内联脚本）
│   ├── app.js              # 主任务邮箱工作台（懒加载/竞态隔离/独立副本）
│   └── handover.js         # 【新】S41 交接前端：身份切换、权限驱动、建议/草稿/接班/发送/演练来信/回执
├── tests/
│   ├── run-checks.mjs      # 主任务 Playwright 套件（7 场景 45 断言）
│   ├── handover-checks.mjs # 【新】S41 套件（54 断言 + 390/1024 布局度量 + 交付记录生成）
│   └── run.sh              # 一键运行两套套件，日志写入 records/check-run.log
├── records/                # 验证产物（HAR/trace/截图/流量/状态/handover 交付记录）
├── Dockerfile
└── docker-compose.yml
```

---

## 3. 本地启动

### 方式 A：容器自带 Python（无第三方运行时依赖）

```bash
/opt/python-3.12/bin/python3 server/lab.py --port 8000
# 打开 http://127.0.0.1:8000 ；--port 0 则随机分配；--host 0.0.0.0 供容器/局域网
```

### 方式 B：Docker / Compose（一键启动）

```bash
docker compose up --build
# 浏览器访问 http://127.0.0.1:8000
```

> 本交付容器内没有 Docker 守护进程，因此未实际构建镜像；已用与 Dockerfile `CMD` 完全等价的
> `/opt/python-3.12/bin/python3 server/lab.py --host 0.0.0.0 --port 8000` 实测启动，
> `/`、`/handover.js`、`/api/case/S41` 均返回 200，`/api/reset` 正常。

### 入口 URL

| 入口 | URL | 说明 |
| --- | --- | --- |
| 主任务邮箱工作台（默认） | `http://127.0.0.1:8000/` | 与 v2.0 一致，默认甲箱；顶部可切甲箱/乙箱/客户箱/密送箱，也可切到“S41 交接”模式 |
| S41 交接 · 甲 | `http://127.0.0.1:8000/?mode=handover&who=A` | 甲是初始责任人；可看到自己的旧稿 |
| S41 交接 · 乙（题面主视角） | `http://127.0.0.1:8000/?mode=handover&who=B` | 手机布局度量使用的冷开入口 |
| 复现附件兼容 | `http://127.0.0.1:8000/?B` | 与 `fixture/复现入口.md` 的“地址带 ?B 时为乙”约定一致，直接进 S41 乙视角 |

页面顶部“邮箱工作台 / 共享服务交接 · S41”两个模式页签可随时切换；S41 视图右上角可在
**客服甲 / 客服乙**两个操作者账号间切换（各自显示本人 `*.example.test` 邮箱）。

### 测试账号（全部虚构样本）

| 角色 | 名称 | 地址 | 在 S41 中的角色 |
| --- | --- | --- | --- |
| 甲（operator A） | 客服甲 | `agent-a@example.test` | S41 初始领取人/当前责任人，留有建议 S41-S1 与未发稿 S41-D1 |
| 乙（operator B） | 客服乙 | `agent-b@example.test` | 初始有读取+写建议权限；确认接班后成为当前责任人与回执经办人 |
| 共享服务箱 | 共享服务箱 | `service@example.test` | **S41 正式答复的固定发件头**，也是客户回信的到箱地址 |
| 客户箱 | 客户箱（林女士资料） | `customer@example.test` | S41 原发件人、交接中来信与按发件头回信人 |
| 密送箱 | 审计密送 | `audit-bcc@example.test` | 仅主任务原信密送副本，不参与 S41 信封 |

### 重置数据

```bash
curl -X POST http://127.0.0.1:8000/api/reset
```

该接口同时重置主任务 `records/state.json`（已读/副本）与 S41 `records/handover-state.json`
（案件回到甲负责 v1 的种子）。删除这两个文件也会在下次启动时重建种子。

---

## 4. 验证方式（实际执行过的结论）

### 4.1 一键运行

```bash
bash tests/run.sh
```

脚本自动启动服务、为每个场景创建**全新空缓存浏览器上下文**，使用预装 Chromium
（Playwright 1.65.1，`chromium-1255`）执行；日志同时写入 `records/check-run.log`。
最近一次完整执行（2026-12-08，本容器内）结果：

```
===== [1/2] 主任务套件 tests/run-checks.mjs =====
=== 45 passed, 0 failed, 45 total ===
===== [2/2] S41 共享服务交接套件 tests/handover-checks.mjs =====
=== HANDOVER 54 passed, 0 failed, 54 total ===
```

合计 **99 条断言全部通过，`run.sh` 退出码 0**。也可单独运行交接套件：

```bash
NODE_PATH=/opt/node-22/lib/node_modules \
PLAYWRIGHT_BROWSERS_PATH=$HOME/.cache/ms-playwright \
/opt/node-22/bin/node tests/handover-checks.mjs
```

### 4.2 S41 套件覆盖的 54 条断言（摘要）

- **布局度量 H1（390×844 手机冷开，乙视角，空缓存）**：三段材料首屏渲染、资料到达前骨架可见、
  晚到资料正文可读（林女士 / SVC-41-NEW-07）、CLS、回复入口坐标前后一致、滚动距离、无控制台错误。
- **桌面 H2（1024×844）**：CLS 与入口位移；三段材料逐项滚动后原文可读且在视口内；
  浏览器内真实完成“乙写建议 → 客户交接中来信 → 乙确认接班 → 填写并发送本人正文 → 客户按发件头回信”；
  回执含服务地址与经办人乙、正文逐字一致且不含甲旧稿。
- **双页面 H3**：同一服务端开甲、乙两个页面（甲页停在交接前 v1 快照）；
  交接前乙点发送收到 403 横幅且无回执；乙完成建议/来信/接班后，甲旧页载入自己的旧稿点发送收到
  409 横幅、随后自动刷新为乙负责；服务端确认两次非法发送 0 落库；乙发送成功；
  服务端终态与服务箱到箱（含 `In-Reply-To` 关联）全部核对；预期的 403/409 资源日志之外无控制台错误。
- **标准剧本 CANONICAL（干净重置后 API 级顺序执行并落交付记录）**：种子状态、三次拒绝
  （乙交接前 403、甲旧版本 409、甲新版本非责任人 403）、乙建议、交接中来信、接班版本匹配、
  乙正式回复字段与正文、客户 afterReply 归箱，并写出第 5 节的交付文件。

### 4.3 两端布局实测数据（Playwright 实测，摘自 `records/handover-metrics.json` / `handover-report.md`）

CLS 由页面内注入的 `PerformanceObserver({type:"layout-shift", buffered:true})` 采集
（此 Chromium 不通过 `getEntriesByType('layout-shift')` 暴露条目，已在探针中确认观察者链路有效），
统计到“客户资料正文可读 + 320ms 稳定”为止、且 `hadRecentInput=false` 的累计值。

| 口径 | 手机 390×844（移动模拟冷开） | 桌面 1024×844 |
| --- | --- | --- |
| 到资料可读累计 CLS（上限 0.01） | **0**（全部条目合计亦为 0） | **0**（全部条目合计亦为 0） |
| 发送按钮 `#ho-send` 到达前 rect `{x,y,w,h}` | `{49, 3063.95, 120, 38}` | `{639, 818.38, 120, 38}` |
| 发送按钮到达后 rect | `{49, 3063.95, 120, 38}` | `{639, 818.38, 120, 38}` |
| 回复入口 Y 位移 Δy / 卡片 Δy | **0 / 0 px** | **0 / 0 px** |
| 资料到达前首屏同时可读 | 「① 原请求：补寄清单」「乙确认接班」按钮（资料区在下方预留槽） | 三段材料 + 客户资料面板(骨架) + 回复入口卡片 + 发送/接班按钮 |
| 资料到达后首屏同时可读 | 同上（资料在下方槽位内原地填充，不推任何元素） | 增加「客户资料正文」（林女士等） |
| 页面总可滚动距离 `scrollHeight-innerHeight` | **2417 px**（3261−844） | **933 px**（1777−844） |
| 读完最后必读块所需滚动 `readAllScrollDistance` | **2344 px** | **676 px** |
| 逐项阅读路径累计滚动 | 2417 px（原请求 y=760 → 最新回复 936 → 交接说明 1157 → 客户资料 2417 → 回复入口 2417） | 933 px（413 → 567 → 720 → 客户资料 781 → 回复入口 933） |

> 开发期对照探针：在加入预留高度/静态首屏前，同一手机冷开曾实测到资料到达产生
> CLS=0.0727、发送按钮被下推 28.77px（桌面 28.76px、CLS=0.0037 来自状态行重排）；
> 通过“晚到槽位固定 `min-height` 预留 + 骨架同盒替换 + 动态列表容器预留 + 乙视角种子状态静态首屏”
> 修复后，复测两端位移与 CLS 均为 0。这与题面描述的“资料晚到把回复入口推到下方”缺陷对应。

### 4.4 实际回复与后续到箱记录（标准剧本产物，已落盘）

`records/handover/实际回复.txt` 摘录（完整字段见 `actual-reply.json`）：

```
From: 共享服务箱 <service@example.test>
To: 客户箱 <customer@example.test>
Subject: Re: S41 补寄清单
Message-ID: <s41-r1-…@service.example.test>
X-Handler（回执经办人）: 客服乙 <agent-b@example.test> (账号 B)
X-Case-Id: S41

乙确认并发出：S41 补寄清单已受理，新箱编号 SVC-41-NEW-07 为唯一查询编号；
客户交接中补充的 3 张发票联将与 12 项物料清单一并补寄。本正文由客服乙接班后逐条确认，
未采用甲的未发旧稿原文。

---- 被服务端拒绝、均未落库的尝试 ----
[HTTP 403 not-owner] 交接前乙尝试发送（viewer=B, baseVersion=1）
[HTTP 409 stale-version] 交接后甲旧页发送（viewer=A, baseVersion=1）
[HTTP 403 not-owner] 甲以新版本发送但已非责任人（viewer=A, baseVersion=4）
```

`records/handover/到箱记录.txt` / `inbox-records.json` 记录服务箱 3 封到箱：
① 客户原请求 S41-T1（2026-12-06）；② 交接中补充来信 `duringHandover`（缺 3 张发票联）；
③ 乙正式答复后的客户回信 `afterReply`，`In-Reply-To` 指向乙回复的 Message-ID，
收件均为 `service@example.test`、`caseId=S41`。

### 4.5 主任务回归（45 断言仍全绿）

- `bash tests/run.sh` 的 `[1/2]` 仍为 **45 passed, 0 failed**，覆盖懒加载流量、竞态中止、
  同名邮件归属、已读边界、单回/回全信封与密送边界等原七场景。
- 冷开流量实测（Playwright 响应体字节，`records/traffic-summary.json`，22:40 最终运行）：
  `/`(index.html) 19056 B、`/app.js` 12170 B、新增 `/handover.js` 17157 B；
  邮件资料口径 `/api/accounts` 552 + `/api/inbox/A` 293 = **845 B**，仍 ≤ 24 KiB。
  （HTML/脚本因新增交接视图、样式与首屏模式脚本变大，按既有口径单独列示、不计入 24 KiB 邮件资料上限。）
- 原浏览器记录仍在 `records/har/s1…s7.har`、`records/traces/*.zip`、`records/screenshots/`、
  `records/downloads/B1.txt`、`records/traffic.json`、`records/traffic-summary.json`。

### 4.6 S41 新增记录位置

| 文件 | 内容 |
| --- | --- |
| `records/handover-metrics.json` | 54 条断言全量结果 + 两端度量原始坐标/CLS/滚动路径 + 交付物清单 |
| `records/handover-report.md` | 中文度量与验证报告（位置表、同时可读内容、距离表、断言表、复现命令） |
| `records/handover/actual-reply.json` | 乙实际回复完整信封、`envelopeHeaders`、经办人、三次被拒尝试 |
| `records/handover/实际回复.txt` | 可直接阅读的邮件头 + 乙确认正文 + 拒绝记录 |
| `records/handover/inbox-records.json` | 共享服务箱到箱消息（含关联 Message-ID） |
| `records/handover/到箱记录.txt` | 中文到箱流水 |
| `records/handover/case-final.json` | 标准剧本结束后的 S41 完整案件快照 |
| `records/handover/shots/ho-mobile-*.png`、`ho-desktop-*.png`、`ho-h3-*.png` | 两端前后截图、甲旧页拒绝横幅特写、乙回执截图 |
| `records/har/ho-h1-mobile-390.har`、`ho-h2-desktop-1024.har`、`ho-h3-stale-old-page.har` | 交接三场景 HAR（响应体内联） |
| `records/check-run.log` | `run.sh` 两套套件的完整断言日志 |

---

## 5. 人工核对要点（建议按题面顺序点一遍）

1. 开两个浏览器入口：甲 `/?mode=handover&who=A`、乙 `/?mode=handover&who=B`（或 `/?B`）。
2. 乙页可见三段材料与晚到的“客户资料”骨架→资料填入时回复入口不跳动；乙可看到甲的建议与
   「甲未发旧稿」，可写自己的建议。
3. 乙在**接班前**直接点“发送正式答复”→ 红色横幅 `HTTP 403 · not-owner`；甲页保持不动。
4. 在乙页点“演练：客户交接中来信”→ 时间线与服务箱出现该信且归属 S41；点“乙确认接班”
   → 责任人变客服乙、出现成功横幅。
5. 回到**甲的旧页**（不要刷新），点甲旧稿卡片的“载入到回复框”再点发送 →
   红色横幅 `HTTP 409 · stale-version`，页面自动刷新为乙负责、接班按钮消失。
6. 在乙页回复框输入**乙自己确认**的正文（不要载入甲稿），点发送 → 回执显示
   发件 `共享服务箱 <service@example.test>`、经办人 `客服乙 <agent-b@example.test>`、正文逐字。
7. 点“演练：客户按发件头回复”→ 服务箱新增回信，`In-Reply-To` 指向乙回复；
   也可切到顶部“邮箱工作台 → 客户箱”看到这条 S41 交接答复副本。
8. 手机宽度 390×844 与桌面 1024×844 下按第 4.3 节距离逐项滚动阅读，均可读完并继续办理。

## 6. 备注

- 全程仅使用 Python 标准库与容器预装的 Node/Playwright，无需联网安装运行时依赖；
  npm/pip 源与本任务无关，未引入任何第三方后端依赖。
- S41 状态持久化在 `records/handover-state.json`，主任务状态在 `records/state.json`；
  两者均由 `/api/reset` 重置，删除文件也可恢复种子。
- 本工程不执行 Git 提交/推送；Dockerfile 与 docker-compose 为一键启动交付物
  （当前验证容器无 Docker 守护进程，已用等价 CMD 验证）。
