// 修订版工作台浏览器验证套件（Playwright + 预装 Chromium）。
// 运行：tests/run.sh ；产物写入 records/。
import { createRequire } from "node:module";
import { spawn } from "node:child_process";
import { mkdir, writeFile, readFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import path from "node:path";
import process from "node:process";

// 优先本地依赖，其次容器预装的全局 Playwright（NODE_PATH 由 run.sh 注入）。
const require = createRequire(import.meta.url);
let chromium;
try {
  ({ chromium } = require("playwright"));
} catch {
  ({ chromium } = require("/opt/node-22/lib/node_modules/playwright"));
}

const ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), "..");
const RECORDS = path.join(ROOT, "records");
const SHOTS = path.join(RECORDS, "screenshots");
const HAR_DIR = path.join(RECORDS, "har");
const TRACE_DIR = path.join(RECORDS, "traces");
const DOWNLOAD_DIR = path.join(RECORDS, "downloads");
for (const d of [RECORDS, SHOTS, HAR_DIR, TRACE_DIR, DOWNLOAD_DIR]) {
  if (!existsSync(d)) await mkdir(d, { recursive: true });
}

const KIB = 1024;
const results = [];
const traffic = [];

function check(name, cond, detail = "") {
  results.push({ name, pass: Boolean(cond), detail });
  const tag = cond ? "PASS" : "FAIL";
  console.log(`[${tag}] ${name}${detail ? " — " + detail : ""}`);
  if (!cond) process.exitCode = 1;
}

function startServer() {
  const py = spawn("/opt/python-3.12/bin/python3", [path.join(ROOT, "server/lab.py"), "--port", "0"], {
    cwd: ROOT,
    stdio: ["ignore", "pipe", "inherit"],
  });
  return new Promise((resolve, reject) => {
    py.stdout.on("data", (chunk) => {
      const url = chunk.toString().trim().split(/\s+/).find((s) => s.startsWith("http://"));
      if (url) resolve({ py, url });
    });
    py.on("exit", (code) => reject(new Error("server exited " + code)));
  });
}

// 每个场景一个全新浏览器上下文（= 空缓存冷开），独立 HAR/trace。
async function withContext(browser, name, fn) {
  const harPath = path.join(HAR_DIR, `${name}.har`);
  const context = await browser.newContext({
    recordHar: { path: harPath, content: "embed" },
    acceptDownloads: true,
  });
  await context.tracing.start({ screenshots: true, snapshots: true });
  const reqLog = [];
  context.on("requestfinished", async (req) => {
    try {
      const resp = await req.response();
      const buf = await resp.body();
      reqLog.push({
        scenario: name,
        method: req.method(),
        url: req.url().replace(/http:\/\/127\.0\.0\.1:\d+/, ""),
        status: resp.status(),
        bytes: buf.length,
        contentType: resp.headers()["content-type"] || "",
        fromCache: resp.fromServiceWorker || false,
      });
    } catch {
      /* 被中止的请求可能无响应体 */
    }
  });
  context.on("requestfailed", (req) => {
    reqLog.push({ scenario: name, method: req.method(), url: req.url().replace(/http:\/\/127\.0\.0\.1:\d+/, ""), failed: req.failure()?.errorText });
  });
  const page = await context.newPage();
  const consoleErrors = [];
  page.on("console", (m) => { if (m.type() === "error") consoleErrors.push(m.text()); });
  page.on("pageerror", (e) => consoleErrors.push("pageerror: " + e.message));
  try {
    await fn({ context, page, reqLog, consoleErrors });
  } finally {
    await context.tracing.stop({ path: path.join(TRACE_DIR, `${name}.zip`) });
    await context.close();
    traffic.push(...reqLog);
  }
}

const sumBytes = (log, pred) => log.filter(pred).reduce((s, r) => s + (r.bytes || 0), 0);
const apiCalls = (log) => log.filter((r) => r.url.startsWith("/api/"));
const mailDataCalls = (log) =>
  log.filter((r) => r.url.startsWith("/api/accounts") || r.url.startsWith("/api/inbox/"));
const bodyCalls = (log) => log.filter((r) => r.url.startsWith("/api/mail/"));

async function resetState(base) {
  await fetch(base + "/api/reset", { method: "POST" });
}

async function readState(base) {
  const [a, b, from, bcc] = await Promise.all(
    ["/api/inbox/A", "/api/inbox/B", "/api/copies/from", "/api/copies/bcc"].map((p) =>
      fetch(base + p).then((r) => r.json()))
  );
  return {
    A: { read: a.items.filter((i) => !i.unread).map((i) => i.id), copies: a.copies.map((c) => c.kind + ":" + c.inReplyTo) },
    B: { read: b.items.filter((i) => !i.unread).map((i) => i.id), copies: b.copies.map((c) => c.kind + ":" + c.inReplyTo) },
    from: from.items.map((c) => ({ kind: c.kind, inReplyTo: c.inReplyTo, to: c.to.map((x) => x.address), cc: (c.cc || []).map((x) => x.address), from: c.from.address })),
    bccKinds: bcc.items.map((i) => i.kind),
  };
}

const browser = await chromium.launch({ headless: true });
const { py, url: BASE } = await startServer();
console.log("server:", BASE);

try {
  // ---------- 场景 1：冷开流量（导航 → 未读清单可操作） ----------
  await withContext(browser, "s1-cold-open", async ({ page, reqLog, consoleErrors }) => {
    await resetState(BASE);
    const t0 = Date.now();
    await page.goto(BASE + "/", { waitUntil: "domcontentloaded" });
    const firstItem = page.locator("[data-testid='mail-item']").first();
    await firstItem.waitFor({ state: "visible", timeout: 5000 });
    // 稳定窗口：再等一个事件循环周期，确认无额外请求落入。
    await page.waitForTimeout(400);
    const readyMs = Date.now() - t0;

    const mailBytes = sumBytes(reqLog, (r) => mailDataCalls([r]).length);
    const htmlBytes = sumBytes(reqLog, (r) => r.url === "/index.html" || r.url === "/");
    const jsBytes = sumBytes(reqLog, (r) => r.url === "/app.js");
    check("冷开未读清单可操作", await firstItem.isEnabled(), `ready=${readyMs}ms`);
    check("冷开不预取任何正文", bodyCalls(reqLog).length === 0, `正文请求数=${bodyCalls(reqLog).length}`);
    check("冷开不预取乙箱", !reqLog.some((r) => r.url.includes("/inbox/B")), "仅取当前甲箱摘要");
    check("邮件资料响应体 ≤ 24 KiB", mailBytes <= 24 * KIB, `${mailBytes} B（accounts+inbox/A）`);
    check("HTML 与脚本另记且不计入 24KiB", htmlBytes > 0 && jsBytes > 0, `html=${htmlBytes}B app.js=${jsBytes}B`);
    check("冷开无控制台错误", consoleErrors.length === 0, consoleErrors.join(" | "));
    await page.screenshot({ path: path.join(SHOTS, "s1-cold-open.png"), fullPage: true });
  });

  // ---------- 场景 2a：空缓存只读首封 ----------
  await withContext(browser, "s2a-only-first", async ({ page, reqLog }) => {
    await resetState(BASE);
    await page.goto(BASE + "/", { waitUntil: "domcontentloaded" });
    await page.locator("[data-testid='mail-item']").first().waitFor();
    const beforeOpen = sumBytes(reqLog, (r) => r.url.startsWith("/api/"));
    await page.locator("[data-testid='mail-item'][data-n='1']").click();
    await page.locator("#body-text").getByText("A1 正文").waitFor({ timeout: 5000 });
    await page.waitForTimeout(300);
    const added = sumBytes(reqLog, (r) => r.url.startsWith("/api/")) - beforeOpen;
    const badges = await page.locator("[data-testid='read-badge']").allInnerTexts();
    check("首封正文实际打开", (await page.locator("#body-title").innerText()).includes("A1"));
    check("仅首封记已读、第二封仍未读", badges.join(",") === "已读,未读", badges.join(","));
    check("只读首封：仅一条正文请求", bodyCalls(reqLog).length === 1 && bodyCalls(reqLog)[0].url === "/api/mail/A/1",
      bodyCalls(reqLog).map((r) => r.url).join(","));
    check("只读首封增量传输可核算", added > 0, `增量=${added}B（正文+已读+摘要刷新）`);
    const st = await readState(BASE);
    check("服务端仅 A1 已读", JSON.stringify(st.A.read) === '["A1"]' && st.B.read.length === 0, JSON.stringify({ A: st.A.read, B: st.B.read }));
    await page.screenshot({ path: path.join(SHOTS, "s2a-only-first.png"), fullPage: true });
  });

  // ---------- 场景 2b：空缓存连读两封，两封都能实际打开 ----------
  await withContext(browser, "s2b-open-second", async ({ page, reqLog }) => {
    await resetState(BASE);
    await page.goto(BASE + "/", { waitUntil: "domcontentloaded" });
    await page.locator("[data-testid='mail-item']").first().waitFor();
    await page.locator("[data-testid='mail-item'][data-n='1']").click();
    await page.locator("#body-text").getByText("A1 正文").waitFor();
    const t1 = Date.now();
    await page.locator("[data-testid='mail-item'][data-n='2']").click();
    await page.locator("#body-text").getByText("A2 正文").waitFor({ timeout: 5000 });
    const waitMs = Date.now() - t1;
    const secondReq = reqLog.filter((r) => r.url === "/api/mail/A/2");
    check("第二封正文实际打开且内容正确", (await page.locator("#body-title").innerText()).includes("A2"));
    check("第二封触发独立正文请求", secondReq.length === 1, `请求数=${secondReq.length} 等待=${waitMs}ms`);
    check("两封请求各自独立", bodyCalls(reqLog).map((r) => r.url).join(",") === "/api/mail/A/1,/api/mail/A/2");
    const st = await readState(BASE);
    check("两封均已读", JSON.stringify(st.A.read) === '["A1","A2"]', JSON.stringify(st.A.read));
    await page.screenshot({ path: path.join(SHOTS, "s2b-open-second.png"), fullPage: true });
  });

  // ---------- 场景 3：旧正文未返回即切箱，晚到响应不得污染乙箱 ----------
  await withContext(browser, "s3-race-switch", async ({ page, reqLog }) => {
    await resetState(BASE);
    await page.goto(BASE + "/", { waitUntil: "domcontentloaded" });
    await page.locator("[data-testid='mail-item']").first().waitFor();
    // 甲箱首封正文延迟 420ms；点击后 120ms 内切走。
    await page.locator("[data-testid='mail-item'][data-n='1']").click();
    await page.waitForTimeout(120);
    await page.locator("#switch-B").click();
    await page.locator("[data-testid='mail-item']").first().waitFor();
    // 乙箱继续阅读首封。
    await page.locator("[data-testid='mail-item'][data-n='1']").click();
    await page.locator("#body-text").getByText("B1 正文").waitFor({ timeout: 5000 });
    // 等待甲箱迟到的正文（420ms）已经返回。
    await page.waitForTimeout(650);
    const title = await page.locator("#body-title").innerText();
    check("晚到甲箱正文不覆盖乙箱阅读区", title.includes("B1"), title);
    const st1 = await readState(BASE);
    check("甲箱首封未被记已读（请求在渲染前被中止）", !st1.A.read.includes("A1"), JSON.stringify(st1.A.read));
    check("乙箱首封已读", st1.B.read.includes("B1"), JSON.stringify(st1.B.read));

    // 乙箱下载附件，操作对象必须仍是 B1。
    const [download] = await Promise.all([
      page.waitForEvent("download"),
      page.locator("#btn-file").click(),
    ]);
    const dlPath = path.join(DOWNLOAD_DIR, download.suggestedFilename());
    await download.saveAs(dlPath);
    const dlContent = (await readFile(dlPath, "utf8")).trim();
    check("切箱后下载归属乙箱附件", download.suggestedFilename() === "B1.txt" && dlContent === "B1 original",
      `${download.suggestedFilename()}=${dlContent}`);

    // 乙箱回全：客户 + 甲，排除乙；密送不在信封。
    await page.locator("#reply-text").fill("乙箱回全样本");
    await page.locator("#btn-reply-all").click();
    await page.locator("#receipt").getByText("回全").waitFor();
    const receipt = await page.locator("#receipt").innerText();
    const recipientLine = (await page.locator("#receipt div", { hasText: "收件：" }).last().innerText());
    check("乙箱回全含客户与甲箱", receipt.includes("customer@example.test") && receipt.includes("agent-a@example.test"));
    check("乙箱回全排除当前账号乙", !recipientLine.includes("agent-b@example.test"), "收件/抄送行无 agent-b，发件行保留本账号");
    check("回全不含密送箱", !receipt.includes("audit-bcc@example.test"));
    const st2 = await readState(BASE);
    check("密送箱只有原信副本、不收回复", JSON.stringify(st2.bccKinds) === '["original"]', JSON.stringify(st2.bccKinds));
    check("客户箱收到该回全副本", st2.from.some((c) => c.kind === "all" && c.inReplyTo === "B1"));
    check("甲箱收到回全抄送副本", st2.A.copies.some((c) => c.startsWith("all:B1")), JSON.stringify(st2.A.copies));
    check("回执不改变已读边界", !st2.A.read.includes("A1") && JSON.stringify(st2.B.read) === '["B1"]',
      JSON.stringify({ A: st2.A.read, B: st2.B.read }));
    await page.screenshot({ path: path.join(SHOTS, "s3-race-b-after-late-a.png"), fullPage: true });
  });

  // ---------- 场景 4：同名邮件的正文与附件归属 ----------
  await withContext(browser, "s4-same-name-ownership", async ({ page }) => {
    await resetState(BASE);
    await page.goto(BASE + "/", { waitUntil: "domcontentloaded" });
    await page.locator("[data-testid='mail-item']").first().waitFor();
    for (const [box, id, txt, attach] of [["A", "A2", "A2 正文", "A2.txt"], ["B", "B2", "B2 正文", "B2.txt"]]) {
      await page.locator(`#switch-${box}`).click();
      await page.locator("[data-testid='mail-item'][data-n='2']").click();
      await page.locator("#body-text").getByText(txt).waitFor();
      const title = await page.locator("#body-title").innerText();
      const hint = await page.locator("#file-hint").innerText();
      check(`${box} 箱同名邮件正文归属正确`, title.includes(id), title);
      check(`${box} 箱同名邮件附件归属正确`, hint.includes(attach), hint);
    }
    await page.screenshot({ path: path.join(SHOTS, "s4-b2-ownership.png"), fullPage: true });
  });

  // ---------- 场景 5：单回 / 回全信封与各收件箱副本边界 ----------
  await withContext(browser, "s5-reply-routing", async ({ page }) => {
    await resetState(BASE);
    await page.goto(BASE + "/", { waitUntil: "domcontentloaded" });
    await page.locator("[data-testid='mail-item']").first().waitFor();
    // 甲箱打开 A1 后单回。
    await page.locator("[data-testid='mail-item'][data-n='1']").click();
    await page.locator("#body-text").getByText("A1 正文").waitFor();
    await page.locator("#reply-text").fill("甲箱单回样本");
    await page.locator("#btn-reply").click();
    await page.locator("#receipt").getByText("单回").waitFor();
    let receipt = await page.locator("#receipt").innerText();
    check("单回只投原发件人", receipt.includes("customer@example.test") &&
      !receipt.includes("agent-b@example.test") && !receipt.includes("audit-bcc@example.test"));

    // 甲箱再回全 A2。
    await page.locator("[data-testid='mail-item'][data-n='2']").click();
    await page.locator("#body-text").getByText("A2 正文").waitFor();
    await page.locator("#reply-text").fill("甲箱回全样本");
    await page.locator("#btn-reply-all").click();
    await page.locator("#receipt").getByText("回全").waitFor();
    receipt = await page.locator("#receipt").innerText();
    const recipientLine = (await page.locator("#receipt div", { hasText: "收件：" }).last().innerText());
    check("回全投客户并抄送乙、排除甲", receipt.includes("customer@example.test") &&
      recipientLine.includes("agent-b@example.test") && !recipientLine.includes("agent-a@example.test") &&
      !receipt.includes("audit-bcc@example.test"), "发件行可含本账号，收件/抄送行排除本账号");

    const st = await readState(BASE);
    check("客户箱持有两条回复副本", st.from.length === 2 && st.from.every((c) => c.to.includes("customer@example.test")),
      JSON.stringify(st.from.map((c) => [c.kind, c.cc])));
    check("单回无抄送", st.from.find((c) => c.kind === "single").cc.length === 0);
    check("回全抄送乙且无密送", JSON.stringify(st.from.find((c) => c.kind === "all").cc) === '["agent-b@example.test"]');
    check("乙箱收到一条回全副本、甲箱无回复副本", st.B.copies.length === 1 && st.A.copies.length === 0,
      JSON.stringify({ A: st.A.copies, B: st.B.copies }));
    check("密送箱始终只有原信", JSON.stringify(st.bccKinds) === '["original"]');

    // 客户箱与密送箱视图。
    await page.locator("#switch-from").click();
    await page.locator("[data-testid='copy-card']").first().waitFor();
    const fromCards = await page.locator("[data-testid='copy-card']").count();
    check("客户箱视图可见两条回复副本", fromCards === 2, `count=${fromCards}`);
    await page.locator("#switch-bcc").click();
    await page.locator("[data-testid='bcc-card']").waitFor();
    const bccCards = await page.locator("[data-testid='bcc-card']").count();
    const replyCardsInBcc = await page.locator("[data-testid='copy-card']").count();
    check("密送箱视图仅一条原信密送副本", bccCards === 1 && replyCardsInBcc === 0);
    await page.screenshot({ path: path.join(SHOTS, "s5-bcc-view.png"), fullPage: true });
  });

  // ---------- 场景 6：切箱/摘要/回执均不改动其他副本已读 ----------
  await withContext(browser, "s6-read-boundary", async ({ page }) => {
    await resetState(BASE);
    await page.goto(BASE + "/", { waitUntil: "domcontentloaded" });
    await page.locator("[data-testid='mail-item']").first().waitFor();
    // 只打开甲箱 A1，随后反复切箱看摘要。
    await page.locator("[data-testid='mail-item'][data-n='1']").click();
    await page.locator("#body-text").getByText("A1 正文").waitFor();
    for (const id of ["B", "A", "B", "from", "bcc", "A"]) await page.locator(`#switch-${id}`).click();
    const st = await readState(BASE);
    check("反复切箱与摘要浏览后已读边界不变",
      JSON.stringify(st.A.read) === '["A1"]' && JSON.stringify(st.B.read) === "[]",
      JSON.stringify({ A: st.A.read, B: st.B.read }));
    await page.screenshot({ path: path.join(SHOTS, "s6-boundary.png"), fullPage: true });
  });

  // ---------- 场景 7：同箱快速换信，先点首封立即点第二封 ----------
  await withContext(browser, "s7-same-box-race", async ({ page, reqLog }) => {
    await resetState(BASE);
    await page.goto(BASE + "/", { waitUntil: "domcontentloaded" });
    await page.locator("[data-testid='mail-item']").first().waitFor();
    // 先点 A1（延迟 420ms），在其返回前立刻点 A2（延迟 150ms）。
    await page.locator("[data-testid='mail-item'][data-n='1']").click();
    await page.waitForTimeout(60);
    await page.locator("[data-testid='mail-item'][data-n='2']").click();
    await page.locator("#body-text").getByText("A2 正文").waitFor({ timeout: 5000 });
    // 等 A1 迟到响应回来后，阅读区仍应稳定停在 A2。
    await page.waitForTimeout(500);
    const title = await page.locator("#body-title").innerText();
    check("同箱换信后阅读区稳定停在 A2", title.includes("A2"), title);
    const a1 = reqLog.filter((r) => r.url === "/api/mail/A/1");
    check("A1 迟到请求已被中止", a1.some((r) => r.failed), a1.map((r) => r.failed || "ok").join(","));
    const st = await readState(BASE);
    check("仅 A2 落已读、A1 未渲染不记已读",
      JSON.stringify(st.A.read) === '["A2"]', JSON.stringify(st.A.read));
    // 当前操作对象锁定 A2：下载与回全都作用于 A2。
    const [dl] = await Promise.all([page.waitForEvent("download"), page.locator("#btn-file").click()]);
    check("同箱换信后下载归属 A2", dl.suggestedFilename() === "A2.txt", dl.suggestedFilename());
    await page.locator("#btn-reply").click();
    await page.locator("#receipt").getByText("单回").waitFor();
    const st2 = await readState(BASE);
    check("单回关联 A2 而非迟到的 A1", st2.from.some((c) => c.inReplyTo === "A2") && !st2.from.some((c) => c.inReplyTo === "A1"),
      JSON.stringify(st2.from.map((c) => c.inReplyTo)));
    await page.screenshot({ path: path.join(SHOTS, "s7-same-box-race.png"), fullPage: true });
  });

  await writeFile(path.join(RECORDS, "traffic.json"), JSON.stringify(traffic, null, 2));

  // 流量汇总（冷开口径）。
  const cold = traffic.filter((r) => r.scenario === "s1-cold-open");
  const slim = (r) => ({ url: r.url, bytes: r.bytes, status: r.failed ? `aborted:${r.failed}` : r.status });
  // 增量 = 剔除冷开基线（外壳 HTML/脚本、一次 accounts、一次 inbox）之后的 API 流量。
  const incremental = (log) => {
    const out = [];
    let skippedAccounts = false, skippedInbox = false;
    for (const r of log) {
      if (r.url === "/" || r.url === "/index.html" || r.url === "/app.js") continue;
      if (!skippedAccounts && r.url === "/api/accounts") { skippedAccounts = true; continue; }
      if (!skippedInbox && /^\/api\/inbox\/[AB]$/.test(r.url)) { skippedInbox = true; continue; }
      out.push(r);
    }
    return out;
  };
  const onlyFirstLog = traffic.filter((r) => r.scenario === "s2a-only-first");
  const secondLog = traffic.filter((r) => r.scenario === "s2b-open-second");
  const firstIncrement = incremental(onlyFirstLog);
  const secondIncrement = incremental(secondLog);
  const summary = {
    口径: "bytes 为 Playwright 实测响应体大小；HTML(/index.html) 与脚本(/app.js) 单独列示，不计入 24KiB 邮件资料上限",
    coldOpen: {
      邮件资料字节数: sumBytes(cold, (r) => mailDataCalls([r]).length),
      上限24KiB: 24 * KIB,
      HTML字节: sumBytes(cold, (r) => r.url === "/index.html" || r.url === "/"),
      脚本字节: sumBytes(cold, (r) => r.url === "/app.js"),
      requests: cold.map(slim),
    },
    onlyFirst: {
      冷开基线后增量字节: sumBytes(firstIncrement, () => true),
      增量请求: firstIncrement.map(slim),
      全部API: apiCalls(onlyFirstLog).map(slim),
    },
    secondMail: {
      第二封自身请求字节: sumBytes(secondLog.filter((r) => r.url.includes("/A/2")), () => true),
      第二封相关请求: secondLog.filter((r) => r.url.includes("/A/2")).map(slim),
      再开第二封后的全部增量: secondIncrement.map(slim),
    },
  };
  await writeFile(path.join(RECORDS, "traffic-summary.json"), JSON.stringify(summary, null, 2));
} finally {
  py.kill();
  await browser.close();
}

const passed = results.filter((r) => r.pass).length;
const failed = results.length - passed;
console.log(`\n=== ${passed} passed, ${failed} failed, ${results.length} total ===`);
process.exit(process.exitCode || 0);
